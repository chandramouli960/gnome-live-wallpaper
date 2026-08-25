# GNOME Live Wallpaper

A GNOME Shell extension that plays videos as your desktop wallpaper, with the
"smart" behaviour of the KDE Plasma plugin it is modelled on: pause, blur, mute
and slow down the video depending on windows, the overview, the session lock,
monitor power state and the battery.

It is a reimplementation, not a port of any code: GNOME Shell has no
wallpaper-plugin API, no QML runtime in the compositor and no KWin window or
effect models, so none of the Plasma plugin could be reused. The settings keep
the same names and numbering as
[Smart Video Wallpaper Reborn](https://github.com/luisbocanegra/plasma-smart-video-wallpaper-reborn)
by Luis Bocanegra, which the feature set is taken from.

## How it works

GNOME Shell cannot decode video inside the compositor process, so the extension
uses **mpv** as the renderer:

1. One `mpv` process per monitor is started with a marker window title and its
   JSON IPC socket enabled.
2. The player is left as an ordinary window and simply kept at the bottom of the
   stack (`stick()`, `unmake_above()`, and `lower()` again whenever something
   raises it). That is already where a wallpaper belongs: above the shell's
   background, below every other window. Its actor is scaled slightly so the
   video also covers the strip behind the top bar, which mutter's work-area
   constraint would otherwise leave to the static wallpaper.
3. The shell is told to ignore that window, so it does not appear in the
   overview, the window switcher, the dash or the workspace switch animation.
   `lib/shellOverride.js` patches `Shell.Global.get_window_actors`,
   `Meta.Display.get_tab_list`, `Workspace._isOverviewWindow`,
   `WorkspaceThumbnail._isOverviewWindow`, `Shell.WindowTracker.get_window_app`,
   `Shell.App.get_windows` / `get_n_windows` and `Shell.AppSystem.get_running`.
   All of them are restored when the extension is disabled.
4. The overview, the workspace thumbnails and the switch animation build their
   own background actors and draw the still wallpaper in them, so the same
   module mirrors the video into those with a `Clutter.Clone`. The clone goes
   inside an `St.Widget` with an explicit size, and the background actor is
   given a `Clutter.BinLayout` - without that the clone contributes the player
   window's own size to the shell's layout, which visibly broke the overview and
   the app grid. Backgrounds built before a player exists are remembered and
   mirrored as soon as one appears, so previews of workspaces visited later are
   not left showing the still wallpaper.
5. The extension sets mpv's `wayland-internal-vsync` over IPC once the player
   is up. The shell unmaps the desktop while the overview is open, so mpv stopped
   receiving frame callbacks and froze there - looking exactly like the extension
   had paused it. Driving vsync from mpv's own timer keeps playback running;
   measured at 0 dropped frames. It is set over IPC rather than on the command
   line so that an mpv too old to know the option just fails that one command
   instead of refusing to start.
6. The extension watches windows, the overview, the session lock, monitor power
   state and the battery, then drives mpv over IPC (`pause`, `mute`, `volume`,
   `speed`, playlist commands) and animates a `Shell.BlurEffect` on the player.

```
gnome-shell (extension.js)  ──IPC──▶  mpv  ──▶  bottom-most window = the wallpaper
        │                                            │
        └── shellOverride.js: hide it from the shell's window lists
```

### Prior art

The window handling follows what the established GNOME live-wallpaper
extensions do — [Hanabi](https://github.com/jeffshee/gnome-ext-hanabi) and
[gnome-wallpaper-engine](https://github.com/achu94/gnome-wallpaper-engine) both
keep the renderer as a lowered normal window and hide it through prototype
patches rather than reparenting its actor. An earlier version of this extension
did reparent the `MetaWindowActor` into the background group, which fought the
shell on every restack, overview and workspace switch.

## Requirements

- GNOME Shell 50 (Wayland or X11) - only 50 has been tested
- `mpv`  (`sudo apt install mpv` / `dnf install mpv` / `pacman -S mpv`)

## Install

```sh
sudo apt install mpv git          # or dnf / pacman - mpv is required
git clone https://github.com/chandramouli960/gnome-live-wallpaper.git
cd gnome-live-wallpaper
./install.sh
```

No git? Download the ZIP from the green **Code** button on GitHub, unpack it,
`cd` into the folder and run `bash install.sh`.

The script copies the extension into
`~/.local/share/gnome-shell/extensions/`, compiles its settings schema, and
touches nothing else - it refuses to run as root and never needs sudo itself.

Then **log out and back in** (Wayland cannot load a new extension into a running
shell; on X11 `Alt+F2`, `r`, `Enter` is enough), and:

```sh
gnome-extensions enable gnome-live-wallpaper@chandramouli960.github.io
gnome-extensions prefs  gnome-live-wallpaper@chandramouli960.github.io
```

Add at least one video (or a folder of videos) in the preferences window;
without one the wallpaper is just the background colour.

## Features

| Feature | Status |
| --- | --- |
| Single video or slideshow | yes |
| Random order | yes |
| Change video on a timer / at end / never | yes |
| Resume last video and position on startup | yes |
| Volume, mute conditions | yes |
| Playback speed + alternative speed condition | yes |
| Pause conditions (maximized/fullscreen, active window, any window, never) | yes |
| Per-monitor or all-monitor window checks | yes |
| Blur conditions, radius, transition duration | yes |
| Fill modes (stretch / fit / crop) | yes |
| Background colour | yes |
| Battery pauses video / disables blur | yes (UPower) |
| Pause when the screen is off | yes (mutter `PowerSaveMode`) |
| Pause/blur on desktop effects (overview, show desktop) | overview only |
| Video keeps playing in the overview and workspace switcher | yes (mirrored into their backgrounds) |
| Grace period before pausing | yes, *Pause → Wait before pausing* (2 s by default) |
| Screen locked | pauses playback |
| Multi-monitor | yes, plus a primary-monitor-only switch |
| Audio output device, hardware decoding | yes (passed to mpv) |
| Cross-fade transition between videos | **not ported** |
| Blurred background filling for "fit" mode | **not ported** |
| Lock screen wallpaper | **not possible** — GNOME's lock screen takes no custom wallpaper |
| KDE-specific screen-state command | replaced by the mutter D-Bus property |

Settings keep the Plasma numbering (for example `pause-mode` 0–3, `blur-mode`
0–5), so the two configurations map onto each other one to one.

## Settings

Everything in the preferences window applies to the running wallpaper
immediately, except the two entries marked *restart* - those change how mpv is
launched, so the player is restarted 0.8 s after you stop typing.

| Page | Setting | Applies |
| --- | --- | --- |
| Videos | Video files, Change video, Random order, Timer h/m/s, Resume last video | instantly |
| Playback | Fill mode, Background colour, Playback speed, Alternative speed (+ condition), Volume, Mute when, Audio device | instantly |
| Playback | Primary monitor only | *restart* |
| Pause | Pause when, Wait before pausing, Check windows per monitor, Pause in overview / while locked / while screen off, Battery options | instantly |
| Blur | Blur when, Blur radius, Transition duration, Blur in overview | instantly |
| Advanced | Hardware decoding | instantly |
| Advanced | Extra mpv arguments | *restart* |
| Advanced | Log to the journal | instantly |

Background colours must be `#RRGGBB` or `#AARRGGBB`; anything else is ignored
rather than passed to mpv. If mpv dies within three seconds of starting - almost
always a typo in *Extra mpv arguments* - the extension retries once without
them, so a bad value cannot leave you with no wallpaper.

## Files

```
install.sh
gnome-live-wallpaper@chandramouli960.github.io/
  extension.js            window/battery/lock conditions, state machine
  prefs.js                libadwaita preferences window
  lib/mpvPlayer.js        mpv process + JSON IPC client
  lib/shellOverride.js    hides the player from the shell, mirrors it into backgrounds
  lib/wallpaperSurface.js one monitor: window state, geometry, blur, playlist
  lib/playlist.js         expands files/folders into a playlist
  lib/powerMonitor.js     UPower battery + mutter power-save state
  lib/enums.js            the condition enums, numbered as in the Plasma plugin
  schemas/                GSettings schema
```

## Performance

Measured on a Ryzen laptop with an AMD iGPU + RTX 4060 Max-Q, GNOME 50 Wayland,
one 1080p monitor, playing a 1080p30 H.264 clip at ~15 Mbps. CPU figures are
percent of *one* core; `gnome-shell` idles at 2.5% on this machine.

| State | mpv CPU | gnome-shell CPU | dGPU | mpv RAM |
| --- | --- | --- | --- | --- |
| Playing, `--hwdec=auto-safe` (picks Vulkan on the dGPU here) | 5.7% | 9.0% | 19% util, +2.7–4.4 W | ~400 MB |
| Playing, `--hwdec=vaapi` + `--gpu-api=opengl` (iGPU) | 6.4% | 9.0% | asleep | ~213 MB |
| Playing, `--hwdec=no` (software decode) | 30% | 23% | asleep | ~510 MB |
| Paused (the default whenever a window is maximized) | 0.5% | back to idle | asleep | unchanged |

Notes:

- The extension's own JavaScript is not a factor: state updates are debounced to
  80 ms, an IPC write only happens when something actually changes, the playback
  position is polled once every 15 s, and nothing runs per frame.
- Costs multiply per monitor - one mpv process each. 4K or 60 fps material costs
  roughly proportionally more to decode and to composite.
- Blur adds a full-screen offscreen GPU pass while it is active.
- On a hybrid-GPU laptop, check whether decoding wakes the discrete GPU
  (`nvidia-smi`). If it does, set *Advanced → Hardware decoding* to `vaapi` and
  *Extra mpv arguments* to `--gpu-api=opengl`: same CPU cost, half the memory,
  and the dGPU stays asleep - worth several watts of battery.
- With the default pause rules the video is stopped whenever a maximized or
  fullscreen window is in front, so the cost above only applies while the
  desktop is actually visible. *Pause → Battery* stops it on low battery too.
- Pausing waits out *Pause → Wait before pausing* (2 s by default) so that
  flicking between workspaces or windows never stops the video; resuming is
  always immediate.

## Troubleshooting

- **Nothing appears** — check that `mpv` is installed and that a video is
  configured. Turn on *Advanced → Log to the journal* and watch
  `journalctl -f -o cat /usr/bin/gnome-shell`.
- **Video does not cover the screen** — some mpv output drivers ignore the
  initial geometry; the extension resizes the window to the monitor after it
  maps, so a brief mismatch on startup is normal.
- **Stuttering / high CPU** — set *Advanced → Hardware decoding* to `auto-safe`
  (default), `vaapi` or `nvdec`, or lower the video resolution.
- **The video disappears when you open or close a window** — fixed in the
  current version; if it comes back, the actor is being restacked below the
  wallpaper again. Enable debug logging and look for `bgIndex=0/2` in the log.
- **The workspace previews have square corners in the overview** — known
  limitation. GNOME rounds its previews by clipping the background *content*,
  which does not affect the mirrored video drawn on top of it. Matching it needs
  a fragment shader. A `Shell.GLSLEffect` one does run (verified by making it
  paint solid red) and rounds correctly with a hard-coded radius, but the radius
  taken from the shell never produced rounding at paint time; rather than ship a
  shader that does nothing, it was removed.
- **The video seems paused in the overview even with *Pause in overview* off** —
  fixed. It was not the extension pausing: the shell unmaps the desktop, mpv
  stopped getting frame callbacks and stalled. mpv now uses its own vsync timer.
  With debug logging on, the log states the reason for every pause, e.g.
  `paused=true (windows)` or `paused=true (screen-off)`; if it says `paused=false`
  while the video looks frozen, the extension is not the cause.
- **The video takes a moment to appear after switching workspaces, and the
  switch animation looks wrong or snaps instantly (including the three-finger
  trackpad gesture)** — two causes, both fixed: the player used to live inside
  the window group, which the shell hides during the animation, and it was being
  pulled into the animation's own actor groups where it covered the sliding
  workspaces. If it ever comes back, enable debug logging and look for
  `actor: parent-set` lines - they mean something took the player actor away.
- **A minimized window cannot be restored, and the video stays paused** — the
  extension used to hand the keyboard focus on whenever the player received it,
  and when the last window was minimized that could re-activate the very window
  being minimized, mid-animation: mutter then had it hidden but not minimized,
  so nothing could restore it and the pause conditions still counted it as a
  visible maximized window. The extension now only hands focus over once, when
  the player window first appears, and never touches focus again.
- **Minimizing a window makes it bounce back** — was caused by the extension
  handing focus back to the window that had just been minimized; fixed.
- **mpv appears in the dash or the app switcher** — should not happen any more;
  `Shell.AppSystem.get_running` and friends are patched to hide it. If it comes
  back, a shell update has probably renamed one of the patched methods; the log
  says `cannot patch <name>` when that happens.
- **mpv survived a shell crash** — the extension kills leftover players with
  the matching `--wayland-app-id` the next time it is enabled.

## Uninstall

```sh
gnome-extensions disable gnome-live-wallpaper@chandramouli960.github.io
rm -rf ~/.local/share/gnome-shell/extensions/gnome-live-wallpaper@chandramouli960.github.io
```

Settings live in GSettings and survive a reinstall. To clear them too:

```sh
dconf reset -f /org/gnome/shell/extensions/smart-video-wallpaper-reborn/
```

Packaging for extensions.gnome.org is described in
[PACKAGING.md](PACKAGING.md).
