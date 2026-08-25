import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

const IPC_RETRY_MS = 150;
const IPC_MAX_RETRIES = 80;

/* Drives one mpv instance over its JSON IPC socket. mpv renders the video into
 * a regular toplevel window; the extension is what turns that window into a
 * wallpaper. */
export class MpvPlayer {
    constructor({argv, socketPath, logger}) {
        this._argv = argv;
        this._socketPath = socketPath;
        this._log = logger;

        this._proc = null;
        this._conn = null;
        this._inStream = null;
        this._outStream = null;
        this._writeBusy = false;
        this._writeQueue = [];
        this._preConnectQueue = [];
        this._retries = 0;
        this._retryId = 0;
        this._stopped = false;

        /* callbacks */
        this.onProperty = null;   // (name, value) => {}
        this.onEvent = null;      // (eventName, data) => {}
        this.onExit = null;       // () => {}

        this._observeIds = new Map();
        this._nextObserveId = 1;
        this._requests = new Map();
        this._nextRequestId = 1;
    }

    get connected() {
        return this._conn !== null;
    }

    start() {
        this._removeStaleSocket();

        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE,
        });

        try {
            this._proc = launcher.spawnv(this._argv);
        } catch (e) {
            this._log.error(`failed to launch mpv: ${e}`);
            return false;
        }

        this._proc.wait_async(null, (proc, res) => {
            try {
                proc.wait_finish(res);
            } catch {
                /* cancelled */
            }
            if (!this._stopped) {
                this._log.warn('mpv exited unexpectedly');
                if (this.onExit)
                    this.onExit();
            }
        });

        this._scheduleConnect();
        return true;
    }

    _removeStaleSocket() {
        try {
            const file = Gio.File.new_for_path(this._socketPath);
            if (file.query_exists(null))
                file.delete(null);
        } catch (e) {
            this._log.debug(`could not remove stale socket: ${e}`);
        }
    }

    _scheduleConnect() {
        if (this._stopped)
            return;
        this._retryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, IPC_RETRY_MS, () => {
            this._retryId = 0;
            this._tryConnect();
            return GLib.SOURCE_REMOVE;
        });
    }

    _tryConnect() {
        if (this._stopped)
            return;

        const client = new Gio.SocketClient();
        const address = new Gio.UnixSocketAddress({path: this._socketPath});

        client.connect_async(address, null, (source, res) => {
            if (this._stopped)
                return;
            let conn;
            try {
                conn = source.connect_finish(res);
            } catch (e) {
                this._retries++;
                if (this._retries > IPC_MAX_RETRIES) {
                    this._log.error(`giving up on the mpv IPC socket: ${e}`);
                    return;
                }
                this._scheduleConnect();
                return;
            }

            this._conn = conn;
            this._outStream = conn.get_output_stream();
            this._inStream = new Gio.DataInputStream({
                base_stream: conn.get_input_stream(),
                close_base_stream: true,
            });
            this._log.debug('mpv IPC connected');
            this._readNextLine();

            const queued = this._preConnectQueue;
            this._preConnectQueue = [];
            for (const payload of queued)
                this._write(`${JSON.stringify(payload)}\n`);
        });
    }

    _readNextLine() {
        if (!this._inStream)
            return;
        this._inStream.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, res) => {
            if (this._stopped || !this._inStream)
                return;
            let line;
            try {
                [line] = stream.read_line_finish_utf8(res);
            } catch (e) {
                this._log.debug(`IPC read failed: ${e}`);
                return;
            }
            if (line === null)
                return;   // socket closed

            if (line.length > 0)
                this._handleLine(line);

            this._readNextLine();
        });
    }

    _handleLine(line) {
        let msg;
        try {
            msg = JSON.parse(line);
        } catch {
            return;
        }

        if (msg.request_id !== undefined && this._requests.has(msg.request_id)) {
            const callback = this._requests.get(msg.request_id);
            this._requests.delete(msg.request_id);
            callback(msg.error === 'success' ? msg.data : null);
            return;
        }

        if (msg.event === 'property-change') {
            if (this.onProperty)
                this.onProperty(msg.name, msg.data);
        } else if (msg.event) {
            if (this.onEvent)
                this.onEvent(msg.event, msg);
        }
    }

    /* `callback` receives the command result, or null when it failed. */
    command(args, callback = null) {
        const payload = {command: args};
        if (callback) {
            const id = this._nextRequestId++;
            this._requests.set(id, callback);
            payload.request_id = id;
        }

        if (!this._conn) {
            this._preConnectQueue.push(payload);
            return;
        }
        this._write(`${JSON.stringify(payload)}\n`);
    }

    setProperty(name, value) {
        this.command(['set_property', name, value]);
    }

    observeProperty(name) {
        if (this._observeIds.has(name))
            return;
        const id = this._nextObserveId++;
        this._observeIds.set(name, id);
        this.command(['observe_property', id, name]);
    }

    getProperty(name, callback) {
        this.command(['get_property', name], callback);
    }

    _write(text) {
        this._writeQueue.push(text);
        this._flush();
    }

    _flush() {
        if (this._writeBusy || !this._outStream || this._writeQueue.length === 0)
            return;

        const text = this._writeQueue.shift();
        this._writeBusy = true;
        const bytes = new GLib.Bytes(new TextEncoder().encode(text));

        this._outStream.write_bytes_async(bytes, GLib.PRIORITY_DEFAULT, null, (stream, res) => {
            this._writeBusy = false;
            try {
                stream.write_bytes_finish(res);
            } catch (e) {
                this._log.debug(`IPC write failed: ${e}`);
                this._writeQueue = [];
                return;
            }
            this._flush();
        });
    }

    stop() {
        this._stopped = true;

        if (this._retryId) {
            GLib.source_remove(this._retryId);
            this._retryId = 0;
        }

        if (this._conn) {
            try {
                this.command(['quit']);
            } catch {
                /* ignore */
            }
        }

        this._requests.clear();
        this._inStream = null;
        this._outStream = null;
        if (this._conn) {
            try {
                this._conn.close(null);
            } catch {
                /* ignore */
            }
            this._conn = null;
        }

        if (this._proc) {
            try {
                this._proc.send_signal(15);
            } catch {
                /* already gone */
            }
            this._proc = null;
        }

        this._removeStaleSocket();
    }
}
