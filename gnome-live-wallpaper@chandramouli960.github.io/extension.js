import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {WallpaperSurface} from './lib/wallpaperSurface.js';
import {ShellOverride} from './lib/shellOverride.js';
import {Logger} from './lib/logger.js';
import {PowerMonitor, ScreenPowerMonitor} from './lib/powerMonitor.js';
import {expandEntries} from './lib/playlist.js';
import {BlurMode, MuteMode, ChangeWallpaperMode, windowConditionMet} from './lib/enums.js';

/* mutter renamed the maximize getters over the years; the properties are the
 * one spelling that has survived every version we support. */
function isMaximized(window) {
    if (window.maximized_horizontally !== undefined && window.maximized_vertically !== undefined)
        return window.maximized_horizontally && window.maximized_vertically;
    if (typeof window.get_maximize_flags === 'function')
        return window.get_maximize_flags() === Meta.MaximizeFlags.BOTH;
    if (typeof window.get_maximized === 'function')
        return window.get_maximized() === Meta.MaximizeFlags.BOTH;
    return false;
}

const PLAYER_APP_ID = 'smart-video-wallpaper-reborn';
const UPDATE_DEBOUNCE_MS = 80;
const POSITION_SAVE_INTERVAL_S = 15;

/* Only these change how mpv is *started*, so only these need the players
 * restarted - and even then not on every keystroke, see _queueRebuild(). */
const RESTART_KEYS = [
    'mpv-extra-args',
    'primary-monitor-only',
];

/* Applied to the running player over IPC. */
const LIVE_MPV_KEYS = [
    'fill-mode',
    'background-color',
    'hardware-decoding',
    'audio-output-device',
];

const REBUILD_DEBOUNCE_MS = 800;

/* Written by the extension itself; they must not trigger a state update. */
const INTERNAL_KEYS = ['last-video', 'last-video-position'];

/* Settings that only change what is playing. */
const PLAYLIST_KEYS = [
    'video-urls',
    'random-mode',
    'change-wallpaper-mode',
];

export default class SmartVideoWallpaperExtension extends Extension {
    enable() {
        this._log = new Logger('[smart-video-wallpaper]');
        this._settings = this.getSettings();
        this._log.enabled = this._settings.get_boolean('debug-enabled');

        this._surfaces = [];
        this._signals = [];
        this._settingsSignals = [];
        this._updateId = 0;
        this._slideshowTimerId = 0;
        this._positionSaveId = 0;
        this._rebuildId = 0;
        this._restartId = 0;
        this._adoptIdleId = 0;
        this._skipExtraArgs = false;
        this._instanceId = `${Date.now()}`.slice(-8);

        this._power = new PowerMonitor(this._log);
        this._power.onChanged = () => this._queueUpdate();
        this._power.start();

        this._screenPower = new ScreenPowerMonitor(this._log);
        this._screenPower.onChanged = () => this._queueUpdate();
        this._screenPower.start();

        this._override = new ShellOverride({
            logger: this._log,
            isPlayerWindow: window => this._isOurWindow(window),
            getPlayerActor: monitorIndex =>
                this._surfaces.find(surface => surface.monitorIndex === monitorIndex)?.actor ?? null,
        });
        this._override.enable();

        this._killStalePlayers();
        this._removeStaleSockets();
        this._connectShellSignals();
        this._connectSettings();
        this._rebuild();
    }

    /* The extension keeps running in the `unlock-dialog` session mode. It has to:
     * the player is an external process, and being disabled on every lock would
     * kill it and restart the video from scratch on each unlock. Instead the
     * lock is treated as one more pause condition (see `lock-pauses-video`).
     * No keyboard or input handling exists here - the only signals connected are
     * window, workspace, overview, monitor and battery state - so nothing can
     * observe input while the screen is locked. */
    disable() {
        this._saveLastPosition();

        for (const [object, id] of this._signals) {
            try {
                object.disconnect(id);
            } catch {
                /* object already gone */
            }
        }
        this._signals = [];

        for (const id of this._settingsSignals)
            this._settings.disconnect(id);
        this._settingsSignals = [];

        for (const id of [this._updateId, this._slideshowTimerId, this._positionSaveId,
            this._rebuildId, this._restartId, this._adoptIdleId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._updateId = 0;
        this._slideshowTimerId = 0;
        this._positionSaveId = 0;
        this._rebuildId = 0;
        this._restartId = 0;
        this._adoptIdleId = 0;

        this._destroySurfaces();

        this._override?.disable();
        this._override = null;

        this._power?.stop();
        this._screenPower?.stop();
        this._power = null;
        this._screenPower = null;

        this._settings = null;
        this._log = null;
    }

    /* A shell crash orphans the mpv processes, so clear any leftovers from a
     * previous run before starting new ones. */
    /* Sockets from players that were killed rather than shut down pile up in
     * the runtime directory; clear the ones nothing is listening on. */
    _removeStaleSockets() {
        try {
            const dir = Gio.File.new_for_path(GLib.get_user_runtime_dir());
            const children = dir.enumerate_children('standard::name',
                Gio.FileQueryInfoFlags.NONE, null);
            const live = new Set(this._surfaces.map(surface => surface.socketPath));
            let info;
            while ((info = children.next_file(null)) !== null) {
                const name = info.get_name();
                if (!name.startsWith('svwr-') || !name.endsWith('.sock'))
                    continue;
                const path = `${GLib.get_user_runtime_dir()}/${name}`;
                if (live.has(path) || this._socketHasListener(path))
                    continue;   // belongs to a player that is still running
                try {
                    dir.get_child(name).delete(null);
                } catch {
                    /* already gone */
                }
            }
            children.close(null);
        } catch (e) {
            this._log.debug(`could not tidy stale sockets: ${e}`);
        }
    }

    /* A socket file with nobody listening is left over from a player that was
     * killed rather than shut down. */
    _socketHasListener(path) {
        try {
            const client = new Gio.SocketClient();
            const connection = client.connect(new Gio.UnixSocketAddress({path}), null);
            connection.close(null);
            return true;
        } catch {
            return false;
        }
    }

    _killStalePlayers() {
        try {
            const proc = Gio.Subprocess.new(
                ['pkill', '-f', `wayland-app-id=${PLAYER_APP_ID}`],
                Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
            proc.wait(null);
        } catch (e) {
            this._log.debug(`could not look for stale players: ${e}`);
        }
    }

    /* ------------------------------------------------------------------ */
    /* setup                                                               */
    /* ------------------------------------------------------------------ */

    _connect(object, signal, callback) {
        const id = object.connect(signal, callback);
        this._signals.push([object, id]);
        return id;
    }

    _connectShellSignals() {
        const wm = global.window_manager;
        const display = global.display;

        this._connect(display, 'window-created', (_d, window) => {
            this._onWindowCreated(window);
            this._keepStacking();
        });
        this._connect(display, 'notify::focus-window', () => this._queueUpdate());
        this._connect(display, 'restacked', () => this._queueUpdate());
        this._connect(display, 'window-entered-monitor', () => this._queueUpdate());
        this._connect(display, 'window-left-monitor', () => this._queueUpdate());

        this._connect(wm, 'map', () => this._queueUpdate());
        this._connect(wm, 'destroy', () => this._updateNow());
        this._connect(wm, 'minimize', () => this._updateNow());
        this._connect(wm, 'unminimize', () => this._updateNow());
        this._connect(wm, 'size-change', () => this._updateNow());
        this._connect(wm, 'switch-workspace', () => this._updateNow());

        this._connect(global.workspace_manager, 'active-workspace-changed', () => this._updateNow());

        this._connect(Main.overview, 'showing', () => this._queueUpdate());
        this._connect(Main.overview, 'hidden', () => this._updateNow());

        this._connect(Main.layoutManager, 'monitors-changed', () => this._rebuild());
        this._connect(Main.sessionMode, 'updated', () => this._queueUpdate());
    }

    _connectSettings() {
        const id = this._settings.connect('changed', (_settings, key) => {
            if (INTERNAL_KEYS.includes(key))
                return;

            this._log.enabled = this._settings.get_boolean('debug-enabled');
            this._log.debug(`setting changed: ${key}`);

            if (RESTART_KEYS.includes(key)) {
                this._queueRebuild();
            } else if (LIVE_MPV_KEYS.includes(key)) {
                for (const surface of this._surfaces)
                    surface.applyMpvSettings();
                this._queueUpdate();
            } else if (key === 'resume-last-video') {
                this._restartPositionSaver();
            } else if (PLAYLIST_KEYS.includes(key)) {
                this._loadPlaylists();
                this._restartSlideshowTimer();
                this._queueUpdate();
            } else if (key.startsWith('change-wallpaper-timer')) {
                this._restartSlideshowTimer();
            } else {
                this._queueUpdate();
            }
        });
        this._settingsSignals.push(id);
    }

    /* ------------------------------------------------------------------ */
    /* surfaces                                                            */
    /* ------------------------------------------------------------------ */

    /* A wallpaper belongs at the bottom; new windows get stacked above it. */
    _keepStacking() {
        for (const surface of this._surfaces)
            surface.lowerWindow();
    }

    _destroySurfaces() {
        for (const surface of this._surfaces)
            surface.destroy();
        this._surfaces = [];
    }

    /* Typing in a preferences entry writes the key on every keystroke; restarting
     * mpv that often makes the wallpaper flicker (and a half-typed value can kill
     * the player outright). */
    _queueRebuild() {
        if (this._rebuildId)
            GLib.source_remove(this._rebuildId);
        this._rebuildId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REBUILD_DEBOUNCE_MS, () => {
            this._rebuildId = 0;
            this._rebuild();
            return GLib.SOURCE_REMOVE;
        });
    }

    _rebuild() {
        this._destroySurfaces();

        const monitors = Main.layoutManager.monitors;
        const primaryOnly = this._settings.get_boolean('primary-monitor-only');
        const primaryIndex = Main.layoutManager.primaryIndex;
        this._log.debug(`rebuild: ${monitors.length} monitor(s), primary=${primaryIndex}, ` +
            `primaryOnly=${primaryOnly}`);

        const runtimeDir = GLib.get_user_runtime_dir();

        for (let i = 0; i < monitors.length; i++) {
            if (primaryOnly && i !== primaryIndex)
                continue;

            const appId = PLAYER_APP_ID;
            const title = `svwr-${this._instanceId}-${i}`;
            const surface = new WallpaperSurface({
                monitorIndex: i,
                socketPath: `${runtimeDir}/${title}.sock`,
                appId,
                title,
                settings: this._settings,
                logger: this._log,
                skipExtraArgs: this._skipExtraArgs,
            });
            surface.onPlayerExit = (s, skipExtraArgs) => this._onPlayerExit(s, skipExtraArgs);

            if (surface.start())
                this._surfaces.push(surface);
        }

        this._loadPlaylists();
        this._restartSlideshowTimer();
        this._restartPositionSaver();
        this._queueUpdate();
    }

    _onPlayerExit(surface, skipExtraArgs = false) {
        this._log.warn(`mpv for monitor ${surface.monitorIndex} died, restarting in 2s`);
        if (skipExtraArgs)
            this._skipExtraArgs = true;

        if (this._restartId)
            GLib.source_remove(this._restartId);
        this._restartId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            this._restartId = 0;
            if (this._settings)
                this._rebuild();
            return GLib.SOURCE_REMOVE;
        });
    }

    _surfaceForWindow(window) {
        const title = window.get_title();
        if (!title)
            return null;
        return this._surfaces.find(s => s.title === title) ?? null;
    }

    _isOurWindow(window) {
        /* Match by title too, so a player window counts as ours in the moment
         * between being created and being adopted. */
        return this._surfaces.some(s => s.window === window) ||
            this._surfaceForWindow(window) !== null;
    }

    _onWindowCreated(window) {
        const surface = this._surfaceForWindow(window);
        if (surface) {
            this._adopt(surface, window);
            return;
        }

        /* mpv sets its title slightly after the window is created. */
        if (window.get_title() === null || window.get_title() === '') {
            const id = window.connect('notify::title', () => {
                const match = this._surfaceForWindow(window);
                if (match) {
                    window.disconnect(id);
                    this._adopt(match, window);
                } else if (window.get_title()) {
                    window.disconnect(id);
                }
            });
        }

        this._queueUpdate();
    }

    _adopt(surface, window) {
        if (surface.hasWindow)
            return;

        /* The actor may not exist on the very first emission. */
        if (!window.get_compositor_private()) {
            this._adoptIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._adoptIdleId = 0;
                if (this._settings && !surface.hasWindow) {
                    surface.adopt(window);
                    surface.applyMpvSettings();
                    this._handOffInitialFocus();
                    this._override?.refreshMirrors();
                }
                this._queueUpdate();
                return GLib.SOURCE_REMOVE;
            });
            return;
        }

        surface.adopt(window);
        surface.applyMpvSettings();
        this._handOffInitialFocus();
        this._override?.refreshMirrors();
        this._updateNow();
    }

    /* The window mutter would have focused if the wallpaper were not in the
     * stack: most recently used, still on screen, not minimized. */
    _nextFocusCandidate() {
        const workspace = global.workspace_manager.get_active_workspace();
        let windows = [];
        try {
            windows = global.display.get_tab_list(Meta.TabList.NORMAL, workspace);
        } catch (e) {
            this._log.debug(`get_tab_list failed: ${e}`);
            return null;
        }

        return windows.find(window =>
            !this._isOurWindow(window) &&
            !window.minimized &&
            window.showing_on_its_workspace()) ?? null;
    }

    /* Called once, right after the player window appears: that is the only
     * moment it genuinely steals focus from whatever the user was using.
     *
     * It deliberately does NOT run on every focus change. Doing that used to
     * fight the user: when the last window was minimized, focus fell to the
     * wallpaper, and handing it on with activate() could re-activate the window
     * that was being minimized mid-animation - leaving it hidden but not
     * minimized, so it could not be restored and the pause conditions still
     * counted it. Holding the input focus costs nothing (the player ignores all
     * input), so the extension no longer touches focus at all after startup. */
    _handOffInitialFocus() {
        const focus = global.display.focus_window;
        if (!focus || !this._isOurWindow(focus))
            return;

        const next = this._nextFocusCandidate();
        if (!next)
            return;

        this._log.debug(`handing startup focus to ${next.get_title()}`);
        try {
            next.activate(global.get_current_time());
        } catch (e) {
            this._log.debug(`could not hand over focus: ${e}`);
        }
    }

    /* ------------------------------------------------------------------ */
    /* playlist                                                            */
    /* ------------------------------------------------------------------ */

    _loadPlaylists() {
        const entries = this._settings.get_strv('video-urls');
        const files = expandEntries(entries);
        if (files.length === 0)
            this._log.debug('no playable videos configured');

        const random = this._settings.get_boolean('random-mode');
        const changeMode = this._settings.get_int('change-wallpaper-mode');
        const resume = this._settings.get_boolean('resume-last-video');
        const resumePath = resume ? this._settings.get_string('last-video') : '';
        const resumePosition = resume ? this._settings.get_int('last-video-position') : 0;

        this._surfaces.forEach((surface, index) => {
            surface.loadPlaylist(files, {
                random,
                changeMode,
                /* Only the first monitor restores the saved position. */
                resumePath: index === 0 ? resumePath : '',
                resumePosition: index === 0 ? resumePosition : 0,
            });
        });
    }

    _restartSlideshowTimer() {
        if (this._slideshowTimerId) {
            GLib.source_remove(this._slideshowTimerId);
            this._slideshowTimerId = 0;
        }

        if (this._settings.get_int('change-wallpaper-mode') !== ChangeWallpaperMode.ON_A_TIMER)
            return;

        const seconds = this._settings.get_int('change-wallpaper-timer-seconds') +
            this._settings.get_int('change-wallpaper-timer-minutes') * 60 +
            this._settings.get_int('change-wallpaper-timer-hours') * 3600;

        if (seconds <= 0)
            return;

        this._log.debug(`slideshow timer: every ${seconds}s`);
        this._slideshowTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            for (const surface of this._surfaces) {
                if (surface.paused)
                    continue;
                this._log.debug(`slideshow timer: advancing monitor ${surface.monitorIndex}`);
                surface.next();
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _restartPositionSaver() {
        if (this._positionSaveId) {
            GLib.source_remove(this._positionSaveId);
            this._positionSaveId = 0;
        }

        if (!this._settings.get_boolean('resume-last-video'))
            return;

        this._positionSaveId = GLib.timeout_add_seconds(
            GLib.PRIORITY_LOW, POSITION_SAVE_INTERVAL_S, () => {
                const surface = this._surfaces[0];
                if (surface)
                    surface.queryPosition(() => this._saveLastPosition());
                return GLib.SOURCE_CONTINUE;
            });
    }

    _saveLastPosition() {
        if (!this._settings || this._surfaces.length === 0)
            return;
        if (!this._settings.get_boolean('resume-last-video'))
            return;

        const surface = this._surfaces[0];
        if (!surface.path)
            return;

        this._settings.set_string('last-video', surface.path);
        this._settings.set_int('last-video-position', Math.max(0, Math.floor(surface.timePos)));
    }

    /* ------------------------------------------------------------------ */
    /* state                                                               */
    /* ------------------------------------------------------------------ */

    /* Anything that can bring the video back runs the state machine straight
     * away; the debounce is only there to coalesce bursts of window events. */
    _updateNow() {
        if (this._updateId) {
            GLib.source_remove(this._updateId);
            this._updateId = 0;
        }
        this._update();
    }

    _queueUpdate() {
        if (this._updateId)
            return;
        this._updateId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, UPDATE_DEBOUNCE_MS, () => {
            this._updateId = 0;
            this._update();
            return GLib.SOURCE_REMOVE;
        });
    }

    _relevantWindows(monitorIndex) {
        const workspace = global.workspace_manager.get_active_workspace();
        const perMonitor = this._settings.get_boolean('check-windows-active-screen');

        return global.get_window_actors()
            .map(actor => actor.meta_window)
            .filter(window => {
                if (!window || this._isOurWindow(window))
                    return false;

                const type = window.get_window_type();
                if (type !== Meta.WindowType.NORMAL &&
                    type !== Meta.WindowType.DIALOG &&
                    type !== Meta.WindowType.MODAL_DIALOG)
                    return false;

                if (window.minimized)
                    return false;
                if (!window.located_on_workspace(workspace))
                    return false;
                if (!window.showing_on_its_workspace())
                    return false;
                if (perMonitor && window.get_monitor() !== monitorIndex)
                    return false;

                return true;
            });
    }

    _windowState(monitorIndex) {
        const windows = this._relevantWindows(monitorIndex);
        const focus = global.display.focus_window;

        const hasMaximizedOrFullscreen = windows.some(window =>
            window.is_fullscreen() || isMaximized(window));

        return {
            hasVisibleWindow: windows.length > 0,
            hasActiveWindow: focus !== null && windows.includes(focus),
            hasMaximizedOrFullscreen,
        };
    }

    _isLocked() {
        if (Main.sessionMode.isLocked !== undefined)
            return Main.sessionMode.isLocked;
        return Main.screenShield?.locked ?? false;
    }

    _update() {
        if (!this._settings || this._surfaces.length === 0)
            return;

        const s = this._settings;
        const pauseMode = s.get_int('pause-mode');
        const blurMode = s.get_int('blur-mode');
        const muteMode = s.get_int('mute-mode');
        const altMode = s.get_int('alternative-playback-rate-mode');
        const pauseDelay = s.get_int('pause-delay');
        const blurRadius = s.get_int('blur-radius');
        const blurDuration = s.get_int('blur-animation-duration');
        const volume = s.get_double('volume');
        const rate = s.get_double('playback-rate');
        const altRate = s.get_double('alternative-playback-rate');

        const batteryLow = this._power.isLow(s.get_int('pause-battery-level'));
        const batteryPauses = batteryLow && s.get_boolean('battery-pauses-video');
        const batteryStopsBlur = batteryLow && s.get_boolean('battery-disables-blur');
        const screenOff = this._screenPower.screenOff && s.get_boolean('screen-off-pauses-video');
        const locked = this._isLocked() && s.get_boolean('lock-pauses-video');
        const inOverview = Main.overview.visible;
        const overviewPauses = inOverview && s.get_boolean('overview-pauses-video');
        const overviewBlurs = inOverview && s.get_boolean('overview-shows-blur');

        for (const surface of this._surfaces) {
            const state = this._windowState(surface.monitorIndex);

            /* Every reason is listed rather than or-ed together, so the log can
             * answer "why is it paused" exactly. No reason means playing. */
            const reasons = [];
            if (windowConditionMet(pauseMode, state))
                reasons.push('windows');
            if (batteryPauses)
                reasons.push('battery');
            if (screenOff)
                reasons.push('screen-off');
            if (locked)
                reasons.push('locked');
            if (overviewPauses)
                reasons.push('overview');

            const paused = reasons.length > 0;
            surface.setPaused(paused, pauseDelay);

            let blur;
            switch (blurMode) {
            case BlurMode.ALWAYS:
                blur = true;
                break;
            case BlurMode.NEVER:
                blur = false;
                break;
            case BlurMode.VIDEO_PAUSED:
                blur = paused;
                break;
            default:
                blur = windowConditionMet(blurMode, state);
                break;
            }
            if (overviewBlurs)
                blur = true;
            if (batteryStopsBlur)
                blur = false;
            surface.setBlur(blur ? blurRadius : 0, blurDuration);

            let muted;
            switch (muteMode) {
            case MuteMode.ALWAYS:
                muted = true;
                break;
            case MuteMode.NEVER:
                muted = false;
                break;
            default:
                muted = windowConditionMet(muteMode, state);
                break;
            }
            surface.setMuted(muted);
            surface.setVolume(volume);

            const speed = windowConditionMet(altMode, state) ? altRate : rate;
            surface.setSpeed(speed);
            surface.syncGeometry();

            if (this._log.enabled) {
                const others = global.get_window_actors()
                    .map(actor => actor.meta_window)
                    .filter(window => window && !this._isOurWindow(window))
                    .map(window => `${window.get_title()}:${window.minimized ? 'min' : 'shown'}`);
                this._log.debug(`monitor ${surface.monitorIndex}: ` +
                    `paused=${paused}${paused ? ` (${reasons.join(', ')})` : ''} ` +
                    `blur=${blur}/${blur ? blurRadius : 0} muted=${muted} speed=${speed} ` +
                    `pauseMode=${pauseMode} windows=${state.hasVisibleWindow} ` +
                    `max=${state.hasMaximizedOrFullscreen} overview=${inOverview} ` +
                    `locked=${locked} screenOff=${screenOff} battery=${batteryLow} | ` +
                    `${surface.describe()} | others=[${others.join(', ')}]`);
            }
        }
    }
}
