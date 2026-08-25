import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import * as WorkspaceThumbnail from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';



const MIRROR_NAME = 'svwr-live-wallpaper';

/* The player is an ordinary window sitting at the bottom of the stack. That is
 * what draws the wallpaper, but the shell would otherwise treat it as a normal
 * window: list it in the overview and the switcher, count it as a running app,
 * and drag it into the workspace switch animation.
 *
 * These patches make the shell ignore it; everything is restored on disable.
 * Nothing here touches the shell's own layout or background actors - the
 * overview, the app grid and the workspace switcher keep their stock behaviour
 * and show the normal wallpaper. */
export class ShellOverride {
    constructor({logger, isPlayerWindow, getPlayerActor}) {
        this._log = logger;
        this._isPlayerWindow = isPlayerWindow;
        this._getPlayerActor = getPlayerActor;

        this._patches = [];
        this._mirrors = new Set();
        /* Every background actor the shell builds, whether it has a mirror yet
         * or not - one built before the player existed still needs one later. */
        this._backgrounds = new Map();
        this._enabled = false;

        /* Kept unpatched so the extension can still see its own windows. */
        this.originalWindowActors = () => Shell.Global.prototype.get_window_actors.call(global);
    }

    enable() {
        if (this._enabled)
            return;
        this._enabled = true;

        const isPlayer = window => {
            try {
                return window ? this._isPlayerWindow(window) : false;
            } catch {
                return false;
            }
        };
        const isPlayerActor = actor => isPlayer(actor?.meta_window);
        /* Some of these hooks are handed a window, others a window actor. */
        const argWindow = arg => (arg?.meta_window ?? arg);

        const original = Shell.Global.prototype.get_window_actors;
        this.originalWindowActors = () => original.call(global);

        this._patch(Shell.Global.prototype, 'get_window_actors', base =>
            function (...args) {
                return base.apply(this, args).filter(actor => !isPlayerActor(actor));
            });

        this._patch(Meta.Display.prototype, 'get_tab_list', base =>
            function (...args) {
                return base.apply(this, args).filter(window => !isPlayer(window));
            });

        this._patch(Workspace.Workspace.prototype, '_isOverviewWindow', base =>
            function (arg) {
                if (isPlayer(argWindow(arg)))
                    return false;
                return base.call(this, arg);
            });

        this._patch(WorkspaceThumbnail.WorkspaceThumbnail.prototype, '_isOverviewWindow', base =>
            function (arg) {
                if (isPlayer(argWindow(arg)))
                    return false;
                return base.call(this, arg);
            });

        this._patch(Shell.WindowTracker.prototype, 'get_window_app', base =>
            function (window) {
                if (isPlayer(window))
                    return null;
                return base.call(this, window);
            });

        this._patch(Shell.App.prototype, 'get_windows', base =>
            function () {
                return base.call(this).filter(window => !isPlayer(window));
            });

        this._patch(Shell.App.prototype, 'get_n_windows', base =>
            function () {
                return this.get_windows().length;
            });

        this._patch(Shell.AppSystem.prototype, 'get_running', base =>
            function () {
                return base.call(this).filter(app => app.get_n_windows() > 0);
            });

        /* The overview, the workspace thumbnails and the switch animation each
         * build their own background actors and draw the still wallpaper in
         * them. Mirror the video into those so it keeps playing there. */
        this._patch(Background.BackgroundManager.prototype, '_createBackgroundActor', base => {
            const self = this;
            return function () {
                const actor = base.call(this);
                self._mirrorInto(this, actor);
                return actor;
            };
        });

        this._log.debug(`shell overrides installed (${this._patches.length})`);
    }

    disable() {
        if (!this._enabled)
            return;
        this._enabled = false;

        for (const mirror of [...this._mirrors]) {
            try {
                mirror.destroy();
            } catch {
                /* already gone with its background actor */
            }
        }
        this._mirrors.clear();
        this._backgrounds.clear();

        for (const [object, name, original] of this._patches.reverse()) {
            try {
                object[name] = original;
            } catch (e) {
                this._log.warn(`could not restore ${name}: ${e}`);
            }
        }
        this._patches = [];
    }

    /* --- mirroring the video into the shell's own backgrounds --- */

    _mirrorInto(manager, backgroundActor) {
        try {
            /* The desktop background is already covered by the player window
             * itself; mirroring there would paint the video twice. */
            const desktopGroup = Main.layoutManager._backgroundGroup ??
                Main.layoutManager.backgroundGroup;
            if (manager._container === desktopGroup)
                return;

            const monitorIndex = backgroundActor.monitor ?? manager._monitorIndex ?? 0;
            this._backgrounds.set(backgroundActor, monitorIndex);
            backgroundActor.connect('destroy',
                () => this._backgrounds.delete(backgroundActor));

            const attached = this._attachMirror(backgroundActor, monitorIndex);
            this._log.debug(`background for monitor ${monitorIndex} ` +
                `(${Math.round(backgroundActor.width)}x${Math.round(backgroundActor.height)}): ` +
                `${attached ? 'mirrored' : 'no player yet, will retry'}; ` +
                `${this._backgrounds.size} known, ${this._mirrors.size} mirrored`);
        } catch (e) {
            this._log.debug(`could not mirror the video into a background: ${e}`);
        }
    }

    /* Attach to backgrounds that have no mirror yet (built before the player
     * existed, e.g. the previews of workspaces the user had not visited) and
     * re-source the ones whose player was restarted. */
    refreshMirrors() {
        let attached = 0;
        for (const [backgroundActor, monitorIndex] of [...this._backgrounds]) {
            const source = this._getPlayerActor(monitorIndex);
            if (!source)
                continue;

            const existing = backgroundActor.get_children()
                .find(child => child.name === MIRROR_NAME);
            if (existing?.videoClone?.source === source)
                continue;   // already showing this player

            if (this._attachMirror(backgroundActor, monitorIndex))
                attached++;
        }
        if (attached > 0) {
            this._log.debug(`mirrored the video into ${attached} background(s), ` +
                `${this._backgrounds.size} known`);
        }
    }

    _attachMirror(backgroundActor, monitorIndex) {
        const source = this._getPlayerActor(monitorIndex);
        if (!source)
            return false;

        for (const child of backgroundActor.get_children()) {
            if (child.name === MIRROR_NAME)
                child.destroy();
        }

        /* The wrapper carries an explicit size and the background actor gets a
         * BinLayout, so the mirror never contributes its own (window sized)
         * preferred size to the shell's layout - doing that by hand once broke
         * the overview and the app grid. */
        const mirror = new St.Widget({
            name: MIRROR_NAME,
            layout_manager: new Clutter.BinLayout(),
            width: backgroundActor.width,
            height: backgroundActor.height,
            x_expand: true,
            y_expand: true,
        });
        mirror.backgroundActor = backgroundActor;
        mirror.monitorIndex = monitorIndex;

        backgroundActor.layout_manager = new Clutter.BinLayout();
        backgroundActor.add_child(mirror);

        mirror.videoClone = new Clutter.Clone({source});
        mirror.add_child(mirror.videoClone);

        this._mirrors.add(mirror);
        mirror.connect('destroy', () => this._mirrors.delete(mirror));
        return true;
    }

    _patch(object, name, makeReplacement) {
        const original = object?.[name];
        if (typeof original !== 'function') {
            this._log.warn(`cannot patch ${name}, this shell version does not have it`);
            return;
        }
        this._patches.push([object, name, original]);
        object[name] = makeReplacement(original);
    }
}
