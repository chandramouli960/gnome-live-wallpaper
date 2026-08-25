import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {MpvPlayer} from './mpvPlayer.js';
import {FillMode, ChangeWallpaperMode} from './enums.js';
import {shuffle} from './playlist.js';

const BLUR_EFFECT_NAME = 'svwr-blur';

/* One video surface per monitor.
 *
 * The player is left where mutter puts it - an ordinary window in the window
 * group - and simply kept at the bottom of the stack, which is exactly where a
 * wallpaper belongs: above the shell's background, below every other window.
 * Earlier versions reparented the window actor into the background group; that
 * fought the shell on every restack, overview and workspace switch. The shell
 * is told to ignore this window instead (see lib/shellOverride.js). */
export class WallpaperSurface {
    constructor({monitorIndex, socketPath, appId, title, settings, logger, skipExtraArgs}) {
        this._skipExtraArgs = skipExtraArgs ?? false;
        this.monitorIndex = monitorIndex;
        this.appId = appId;
        this.title = title;

        this._settings = settings;
        this._log = logger;
        this._socketPath = socketPath;

        this._window = null;
        this._actor = null;
        this._blurEffect = null;
        this._blurProperty = 'sigma';
        this._actorSignals = [];
        this._describeActor = null;
        this._raisedId = 0;
        this._sizeChangedId = 0;
        this._positionChangedId = 0;
        this._unmanagedId = 0;
        this._geometryIdleId = 0;
        this._resumeSeekId = 0;
        this._settleId = 0;

        this._paused = false;
        this._pauseDelayId = 0;
        this._appliedFillMode = null;
        this._appliedColor = null;
        this._appliedHwdec = null;
        this._appliedAudioDevice = null;
        this._muted = null;
        this._volume = null;
        this._speed = null;
        this._currentSigma = 0;

        this.player = new MpvPlayer({
            argv: this._buildArgv(),
            socketPath,
            logger,
        });

        this.onPlayerExit = null;
        this.timePos = 0;
        this.path = '';
    }

    /* --- process --- */

    _buildArgv() {
        const s = this._settings;
        const fillMode = s.get_int('fill-mode');
        const volume = Math.round(s.get_double('volume') * 100);
        const color = s.get_string('background-color') || '#000000';
        const audioDevice = s.get_string('audio-output-device') || 'auto';
        const hwdec = s.get_string('hardware-decoding') || 'auto-safe';

        const argv = [
            'mpv',
            '--no-config',
            '--idle=yes',
            '--force-window=yes',
            '--no-terminal',
            '--really-quiet',
            '--no-input-terminal',
            '--input-builtin-bindings=no',
            '--input-default-bindings=no',
            '--input-vo-keyboard=no',
            '--input-cursor=no',
            '--cursor-autohide=no',
            '--osc=no',
            '--osd-level=0',
            '--no-osd-bar',
            '--no-border',
            '--title-bar=no',
            '--ontop=no',
            '--load-scripts=no',
            '--ytdl=no',
            '--stop-screensaver=no',
            '--audio-display=no',
            '--loop-playlist=inf',
            `--input-ipc-server=${this._socketPath}`,
            `--wayland-app-id=${this.appId}`,
            `--x11-name=${this.appId}`,
            `--title=${this.title}`,
            `--hwdec=${hwdec}`,
            `--volume=${volume}`,
            `--audio-device=${audioDevice}`,
            '--background=color',
            `--background-color=${color}`,
        ];

        if (fillMode === FillMode.STRETCH)
            argv.push('--keepaspect=no');
        else if (fillMode === FillMode.FIT)
            argv.push('--keepaspect=yes', '--panscan=0');
        else
            argv.push('--keepaspect=yes', '--panscan=1.0');

        const geometry = this._monitorGeometry();
        if (geometry)
            argv.push(`--geometry=${geometry.width}x${geometry.height}+${geometry.x}+${geometry.y}`);

        const extra = this._skipExtraArgs ? '' : s.get_string('mpv-extra-args').trim();
        if (extra.length > 0) {
            try {
                const [ok, parsed] = GLib.shell_parse_argv(extra);
                if (ok)
                    argv.push(...parsed);
            } catch (e) {
                this._log.warn(`could not parse mpv-extra-args: ${e}`);
            }
        }

        return argv;
    }

    start() {
        this.player.onProperty = (name, value) => {
            if (name === 'path' && typeof value === 'string')
                this.path = value;
        };
        this._startedAt = GLib.get_monotonic_time();
        this.player.onExit = () => {
            const lifetime = (GLib.get_monotonic_time() - this._startedAt) / 1000;
            if (lifetime < 3000 && !this._usedFallbackArgs) {
                this._log.warn('mpv exited immediately, retrying without the extra arguments');
                this._usedFallbackArgs = true;
            }
            if (this.onPlayerExit)
                this.onPlayerExit(this, this._usedFallbackArgs);
        };

        if (!this.player.start())
            return false;

        /* The shell unmaps the desktop while the overview is open, and mpv -
         * like any well behaved Wayland client - then stops rendering because
         * no frame callbacks arrive, so playback froze until the overview
         * closed. Driving vsync from mpv's own timer keeps it running. Set over
         * IPC rather than on the command line: an mpv too old to know the
         * option just fails this one command instead of refusing to start. */
        this.player.setProperty('wayland-internal-vsync', 'yes');

        /* `path` changes once per video; the position is polled instead of
         * observed so mpv does not push an IPC message per frame. */
        this.player.observeProperty('path');
        return true;
    }

    /* Settings mpv can change at runtime. Restarting the player for these used
     * to make the wallpaper flicker on every keystroke in the preferences. */
    applyMpvSettings() {
        const s = this._settings;

        const fillMode = s.get_int('fill-mode');
        if (this._appliedFillMode !== fillMode) {
            this._appliedFillMode = fillMode;
            this.player.setProperty('keepaspect', fillMode !== FillMode.STRETCH);
            this.player.setProperty('panscan', fillMode === FillMode.CROP ? 1.0 : 0.0);
        }

        const color = s.get_string('background-color').trim();
        if (this._appliedColor !== color) {
            this._appliedColor = color;
            if (/^#([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(color))
                this.player.setProperty('background-color', color);
            else if (color.length > 0)
                this._log.debug(`ignoring background colour "${color}", expected #RRGGBB`);
        }

        const hwdec = s.get_string('hardware-decoding').trim() || 'auto-safe';
        if (this._appliedHwdec !== hwdec) {
            this._appliedHwdec = hwdec;
            this.player.setProperty('hwdec', hwdec);
        }

        const device = s.get_string('audio-output-device').trim() || 'auto';
        if (this._appliedAudioDevice !== device) {
            this._appliedAudioDevice = device;
            this.player.setProperty('audio-device', device);
        }
    }

    /* --- the window --- */

    get socketPath() {
        return this._socketPath;
    }

    get hasWindow() {
        return this._window !== null;
    }

    get window() {
        return this._window;
    }

    get actor() {
        return this._actor;
    }

    adopt(window) {
        const actor = window.get_compositor_private();
        if (!actor) {
            this._log.debug('window has no actor yet, skipping adoption');
            return false;
        }

        this._window = window;
        this._actor = actor;

        try {
            window.stick();          // present on every workspace
            window.unmake_above();
        } catch (e) {
            this._log.debug(`could not set window state: ${e}`);
        }

        this.lowerWindow();
        this._raisedId = window.connect_after('raised', () => this.lowerWindow());

        actor.reactive = false;
        actor.show();

        this._blurEffect = this._createBlurEffect();
        if (this._blurEffect)
            actor.add_effect_with_name(BLUR_EFFECT_NAME, this._blurEffect);

        this._watchActor(actor);

        this._sizeChangedId = window.connect('size-changed', () => this._queueGeometrySync());
        this._positionChangedId = window.connect('position-changed', () => this._queueGeometrySync());
        this._unmanagedId = window.connect('unmanaged', () => this._onUnmanaged());

        /* Skip the shell's window-open animation; it animates scale and opacity
         * on the same actor whose transform we own. */
        try {
            Main.wm.skipNextEffect(actor);
        } catch (e) {
            this._log.debug(`skipNextEffect unavailable: ${e}`);
        }

        this.syncGeometry();

        /* Re-assert the transform once the shell is done with its own
         * animations for this window. */
        this._settleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 700, () => {
            this._settleId = 0;
            this.syncGeometry();
            return GLib.SOURCE_REMOVE;
        });

        this._log.debug(`adopted wallpaper window for monitor ${this.monitorIndex}`);
        return true;
    }

    /* A wallpaper belongs at the bottom of the stack; anything that raises it
     * (a click, an activation) is undone straight away. */
    lowerWindow() {
        if (!this._window)
            return;
        try {
            this._window.lower();
        } catch (e) {
            this._log.debug(`lower() failed: ${e}`);
        }
    }

    /* Debug aid: report anything the shell does to the player actor. */
    _watchActor(actor) {
        if (!this._log.enabled)
            return;

        const describe = () => {
            const parent = actor.get_parent();
            return `visible=${actor.visible} mapped=${actor.mapped} opacity=${actor.opacity} ` +
                `geom=${Math.round(actor.x)},${Math.round(actor.y)} ` +
                `${Math.round(actor.width)}x${Math.round(actor.height)} ` +
                `scale=${actor.scale_x.toFixed(2)},${actor.scale_y.toFixed(2)} ` +
                `parent=${parent ? parent.constructor.$gtype.name : 'none'}`;
        };

        this._actorSignals = [
            actor.connect('destroy', () => this._log.debug('actor: destroyed')),
            actor.connect('parent-set', () => this._log.debug(`actor: parent-set ${describe()}`)),
            actor.connect('notify::visible', () => this._log.debug(`actor: visible ${describe()}`)),
            actor.connect('notify::mapped', () => this._log.debug(`actor: mapped ${describe()}`)),
        ];
        this._describeActor = describe;
        this._log.debug(`actor: adopted ${describe()}`);
    }

    describe() {
        if (!this._describeActor)
            return 'no actor';
        return this._describeActor();
    }

    _onUnmanaged() {
        this._disconnectWindow();
        this._window = null;
        this._actor = null;
        this._blurEffect = null;
    }

    _monitorGeometry() {
        const monitors = Main.layoutManager.monitors;
        if (this.monitorIndex >= monitors.length)
            return null;
        const monitor = monitors[this.monitorIndex];
        return {x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height};
    }

    _queueGeometrySync() {
        if (this._geometryIdleId)
            return;
        this._geometryIdleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 120, () => {
            this._geometryIdleId = 0;
            this.syncGeometry();
            return GLib.SOURCE_REMOVE;
        });
    }

    syncGeometry() {
        if (!this._window)
            return;
        const target = this._monitorGeometry();
        if (!target)
            return;

        let rect;
        try {
            rect = this._window.get_frame_rect();
        } catch {
            return;
        }

        const matches = Math.abs(rect.x - target.x) <= 1 && Math.abs(rect.y - target.y) <= 1 &&
            Math.abs(rect.width - target.width) <= 1 && Math.abs(rect.height - target.height) <= 1;
        if (!matches) {
            try {
                this._window.move_resize_frame(false, target.x, target.y, target.width, target.height);
            } catch (e) {
                this._log.debug(`move_resize_frame failed: ${e}`);
            }
        }

        this._syncActorTransform();
    }

    /* mutter keeps normal windows inside the work area, so the window is
     * shorter than the monitor (the top bar's strut). Stretch the actor back
     * over the whole monitor. */
    _syncActorTransform() {
        if (!this._actor || !this._window)
            return;

        const target = this._monitorGeometry();
        if (!target)
            return;

        let frame, buffer;
        try {
            frame = this._window.get_frame_rect();
            buffer = this._window.get_buffer_rect();
        } catch {
            return;
        }
        if (frame.width <= 0 || frame.height <= 0)
            return;

        const scaleX = target.width / frame.width;
        const scaleY = target.height / frame.height;
        const x = target.x - (frame.x - buffer.x) * scaleX;
        const y = target.y - (frame.y - buffer.y) * scaleY;

        if (Math.abs(this._actor.scale_x - scaleX) < 0.001 &&
            Math.abs(this._actor.scale_y - scaleY) < 0.001 &&
            Math.abs(this._actor.x - x) < 0.5 && Math.abs(this._actor.y - y) < 0.5)
            return;

        this._actor.set_pivot_point(0, 0);
        this._actor.set_scale(scaleX, scaleY);
        this._actor.set_position(x, y);
    }

    /* --- blur --- */

    _createBlurEffect() {
        try {
            const effect = new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR});
            this._blurProperty = 'sigma' in effect ? 'sigma' : 'radius';
            effect[this._blurProperty] = 0;
            return effect;
        } catch (e) {
            this._log.warn(`blur effect unavailable: ${e}`);
            return null;
        }
    }

    setBlur(sigma, duration) {
        if (!this._blurEffect || !this._actor)
            return;
        if (Math.abs(this._currentSigma - sigma) < 0.5)
            return;
        this._currentSigma = sigma;

        this._log.debug(`blur: ${this._blurProperty} -> ${sigma} over ${duration}ms`);
        const property = `@effects.${BLUR_EFFECT_NAME}.${this._blurProperty}`;
        if (duration > 0) {
            this._actor.ease_property(property, sigma, {
                duration,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            this._blurEffect[this._blurProperty] = sigma;
        }
    }

    /* --- playback --- */

    loadPlaylist(files, {random, changeMode, resumePath, resumePosition}) {
        if (files.length === 0) {
            this.player.command(['playlist-clear']);
            this.player.command(['stop']);
            return;
        }

        let ordered = random ? shuffle(files) : files;

        let resumeFirst = false;
        if (resumePath && ordered.includes(resumePath)) {
            ordered = ordered.slice();
            ordered.splice(ordered.indexOf(resumePath), 1);
            ordered.unshift(resumePath);
            resumeFirst = true;
        }

        this.player.command(['playlist-clear']);
        this.player.command(['stop']);
        ordered.forEach((file, index) => {
            this.player.command(['loadfile', file, index === 0 ? 'replace' : 'append']);
        });

        const loopFile = changeMode === ChangeWallpaperMode.NEVER ? 'inf' : 'no';
        this._log.debug(`playlist: ${ordered.length} file(s), changeMode=${changeMode}, loop-file=${loopFile}`);
        this.player.setProperty('loop-file', loopFile);
        this.player.setProperty('loop-playlist', 'inf');

        if (resumeFirst && resumePosition > 0) {
            /* The seek has to wait until the file is actually loaded. */
            this._resumeSeekId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
                this._resumeSeekId = 0;
                this.player.command(['seek', resumePosition, 'absolute']);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    queryPosition(callback = null) {
        this.player.getProperty('time-pos', value => {
            if (typeof value === 'number')
                this.timePos = value;
            if (callback)
                callback();
        });
    }

    next() {
        this.player.command(['playlist-next', 'force']);
    }

    /* Pausing waits out a grace period: flicking past a maximized window or
     * stepping through workspaces should not stop the video, and resuming a
     * player that never actually paused is instant. Resuming is never delayed. */
    setPaused(paused, delay = 0) {
        if (this._pauseDelayId) {
            GLib.source_remove(this._pauseDelayId);
            this._pauseDelayId = 0;
        }

        if (this._paused === paused)
            return;

        if (paused && delay > 0) {
            this._pauseDelayId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                this._pauseDelayId = 0;
                this._applyPaused(true);
                return GLib.SOURCE_REMOVE;
            });
            return;
        }

        this._applyPaused(paused);
    }

    _applyPaused(paused) {
        this._paused = paused;
        this.player.setProperty('pause', paused);
    }

    get paused() {
        return this._paused;
    }

    /* Only write to mpv when something actually changed - state updates run on
     * every restack, and a chatty socket costs frames. */
    setMuted(muted) {
        if (this._muted === muted)
            return;
        this._muted = muted;
        this.player.setProperty('mute', muted);
    }

    setVolume(volume) {
        const value = Math.round(volume * 100);
        if (this._volume === value)
            return;
        this._volume = value;
        this.player.setProperty('volume', value);
    }

    setSpeed(speed) {
        if (this._speed === speed)
            return;
        this._speed = speed;
        this.player.setProperty('speed', speed);
    }

    /* --- teardown --- */

    _disconnectWindow() {
        if (this._actor) {
            for (const id of this._actorSignals) {
                try {
                    this._actor.disconnect(id);
                } catch {
                    /* actor already gone */
                }
            }
        }
        this._actorSignals = [];
        this._describeActor = null;

        if (!this._window)
            return;
        for (const id of [this._raisedId, this._sizeChangedId, this._positionChangedId,
            this._unmanagedId]) {
            if (id) {
                try {
                    this._window.disconnect(id);
                } catch {
                    /* window already gone */
                }
            }
        }
        this._raisedId = 0;
        this._sizeChangedId = 0;
        this._positionChangedId = 0;
        this._unmanagedId = 0;
    }

    destroy() {
        for (const id of [this._geometryIdleId, this._resumeSeekId, this._settleId,
            this._pauseDelayId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._geometryIdleId = 0;
        this._resumeSeekId = 0;
        this._settleId = 0;
        this._pauseDelayId = 0;

        this._disconnectWindow();

        if (this._actor) {
            if (this._blurEffect)
                this._actor.remove_effect_by_name(BLUR_EFFECT_NAME);
            this._actor.set_scale(1, 1);
            this._actor.reactive = true;
        }

        this._blurEffect = null;
        this._actor = null;
        this._window = null;

        this.player.stop();
    }
}
