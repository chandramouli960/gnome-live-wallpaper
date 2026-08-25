# Publishing to extensions.gnome.org

```sh
./make-zip.sh          # writes gnome-live-wallpaper@chandramouli960.github.io.shell-extension.zip
```

Upload it at <https://extensions.gnome.org/upload/> (an account is required).
Every upload is read by a human reviewer, so the notes below exist to answer the
questions this extension is likely to raise.

## Before uploading

- **`shell-version` currently lists `50` only.** That is the only release this
  has been tested on. Widen it after actually running it on the others - the
  shell internals it patches move between versions.
- Check the description on the upload form matches `metadata.json`.
- A screenshot or short screen recording helps enormously; the repository has
  none yet.

## Notes for the reviewer

**Why an external process.** GNOME Shell cannot decode video in the compositor
process, so playback is done by `mpv`, which the user installs from their
distribution. Nothing is bundled: no binaries, no scripts, no downloads. Each
monitor gets one `mpv`, launched with `Gio.Subprocess` and controlled over its
JSON IPC socket. Every player is terminated in `disable()`, and stale players
from a previous session (a shell crash orphans them) are cleaned up on `enable()`.

**Why the shell is patched.** The player is an ordinary window kept at the bottom
of the stack - that is what draws the wallpaper. The shell would otherwise treat
it as a normal window, so `lib/shellOverride.js` filters it out of the window
lists and mirrors the video into the shell's own background actors:

| Patched | Purpose |
| --- | --- |
| `Shell.Global.get_window_actors` | hide the player from window enumeration |
| `Meta.Display.get_tab_list` | keep it out of Alt+Tab |
| `Workspace._isOverviewWindow` | keep it out of the overview |
| `WorkspaceThumbnail._isOverviewWindow` | keep it out of workspace thumbnails |
| `Shell.WindowTracker.get_window_app` | do not associate it with an app |
| `Shell.App.get_windows` / `get_n_windows` | do not count it as an app window |
| `Shell.AppSystem.get_running` | keep it out of the dash |
| `Background.BackgroundManager._createBackgroundActor` | mirror the video into overview and workspace-switch backgrounds |

Every original is stored and restored in `ShellOverride.disable()`, together
with the mirrored actors. Each patch is feature-detected and logs a warning
instead of throwing if a future release renames the method.

**Session mode.** `unlock-dialog` is declared deliberately: the player is an
external process, and being disabled at every lock would kill it and restart the
video from scratch on unlock. The lock is handled as one more pause condition
instead. No input or keyboard signals are connected anywhere in the extension -
only window, workspace, overview, monitor-power and battery state - so nothing
can observe input while the screen is locked. The reasoning is repeated as a
comment above `disable()` in `extension.js`.

**Lifecycle.** Objects are created in `enable()`, never at module scope. Every
main loop source is stored in a field and removed in `disable()`
(`_updateId`, `_slideshowTimerId`, `_positionSaveId`, `_rebuildId`, `_restartId`,
`_adoptIdleId`, plus the per-player sources in `lib/wallpaperSurface.js` and
`lib/mpvPlayer.js`). Signals are tracked in a list and disconnected together.

**Logging.** Everything goes through `lib/logger.js` and is silent unless the
user turns on *Advanced → Log to the journal*. Only genuine failures use
`warn`/`error`.

**Settings schema.** The schema id is
`org.gnome.shell.extensions.smart-video-wallpaper-reborn`, which does not match
the UUID. It is kept deliberately so existing users do not lose their
configuration; it is unique and namespaced correctly.

**Licence and attribution.** GPL-2.0-or-later (`LICENSE`). The feature set,
settings and their numbering follow the KDE Plasma plugin *Smart Video Wallpaper
Reborn* by Luis Bocanegra, credited in the README. No code is shared with it -
Plasma wallpaper plugins are QML loaded by `plasmashell` and have no GNOME
counterpart. The window-handling approach follows what existing GNOME live
wallpaper extensions do (keep the renderer lowered, hide it through prototype
patches) rather than reparenting actors.

## Known gaps

- Workspace previews in the overview show the video with square corners; GNOME
  rounds its previews by clipping the background *content*, which does not
  affect an actor drawn on top of it.
- Only tested on GNOME 50 / Wayland, single monitor plus a two-monitor
  virtual test.
