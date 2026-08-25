import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const WINDOW_CONDITIONS = [
    'A maximized or fullscreen window exists',
    'A visible window is active',
    'Any window is visible',
    'Never',
];

const BLUR_CONDITIONS = [
    'A maximized or fullscreen window exists',
    'A visible window is active',
    'Any window is visible',
    'The video is paused',
    'Always',
    'Never',
];

const MUTE_CONDITIONS = [
    'A maximized or fullscreen window exists',
    'A visible window is active',
    'Any window is visible',
    'Never',
    'Always',
];

/* mute-mode uses the Plasma numbering, where 3 is unused. */
const MUTE_VALUES = [0, 1, 2, 4, 5];

const FILL_MODES = ['Stretch', 'Fit', 'Crop'];
const CHANGE_MODES = ['Never (loop one video)', 'When the video ends', 'On a timer'];

function comboRow(title, subtitle, options) {
    const row = new Adw.ComboRow({
        title,
        subtitle: subtitle ?? null,
        model: Gtk.StringList.new(options),
    });
    return row;
}

function bindCombo(settings, key, row, values) {
    const indexOf = value => (values ? values.indexOf(value) : value);
    row.selected = Math.max(0, indexOf(settings.get_int(key)));
    row.connect('notify::selected', () => {
        const selected = row.selected;
        settings.set_int(key, values ? values[selected] : selected);
    });
    settings.connect(`changed::${key}`, () => {
        const target = Math.max(0, indexOf(settings.get_int(key)));
        if (row.selected !== target)
            row.selected = target;
    });
}

function spinRow(title, subtitle, {lower, upper, step, digits = 0}) {
    return new Adw.SpinRow({
        title,
        subtitle: subtitle ?? null,
        digits,
        adjustment: new Gtk.Adjustment({
            lower,
            upper,
            step_increment: step,
            page_increment: step * 10,
        }),
    });
}

export default class SmartVideoWallpaperPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(720, 800);

        window.add(this._videosPage(settings, window));
        window.add(this._playbackPage(settings));
        window.add(this._pausePage(settings));
        window.add(this._blurPage(settings));
        window.add(this._advancedPage(settings));
    }

    /* ---------------------------------------------------------------- */

    _videosPage(settings, window) {
        const page = new Adw.PreferencesPage({
            title: 'Videos',
            icon_name: 'video-x-generic-symbolic',
        });

        const listGroup = new Adw.PreferencesGroup({
            title: 'Video files',
            description: 'Videos are played in the order listed, unless random order is enabled.',
        });
        page.add(listGroup);

        const addFiles = new Gtk.Button({
            icon_name: 'list-add-symbolic',
            tooltip_text: 'Add video files',
            valign: Gtk.Align.CENTER,
        });
        const addFolder = new Gtk.Button({
            icon_name: 'folder-open-symbolic',
            tooltip_text: 'Add a folder of videos',
            valign: Gtk.Align.CENTER,
        });
        const buttonBox = new Gtk.Box({spacing: 6});
        buttonBox.append(addFolder);
        buttonBox.append(addFiles);
        listGroup.set_header_suffix(buttonBox);

        const rows = [];
        const rebuildList = () => {
            for (const row of rows)
                listGroup.remove(row);
            rows.length = 0;

            const entries = settings.get_strv('video-urls');
            if (entries.length === 0) {
                const empty = new Adw.ActionRow({
                    title: 'No videos yet',
                    subtitle: 'Add a video file or a folder to get started',
                });
                listGroup.add(empty);
                rows.push(empty);
                return;
            }

            entries.forEach((entry, index) => {
                const row = new Adw.ActionRow({
                    title: GLibBasename(entry),
                    subtitle: entry,
                });
                const remove = new Gtk.Button({
                    icon_name: 'user-trash-symbolic',
                    valign: Gtk.Align.CENTER,
                    css_classes: ['flat'],
                });
                remove.connect('clicked', () => {
                    const current = settings.get_strv('video-urls');
                    current.splice(index, 1);
                    settings.set_strv('video-urls', current);
                });
                row.add_suffix(remove);
                listGroup.add(row);
                rows.push(row);
            });
        };

        const appendEntries = newEntries => {
            const current = settings.get_strv('video-urls');
            for (const entry of newEntries) {
                if (!current.includes(entry))
                    current.push(entry);
            }
            settings.set_strv('video-urls', current);
        };

        addFiles.connect('clicked', () => {
            const filter = new Gtk.FileFilter({name: 'Videos'});
            filter.add_mime_type('video/*');
            const dialog = new Gtk.FileDialog({
                title: 'Select videos',
                default_filter: filter,
            });
            dialog.open_multiple(window, null, (source, result) => {
                let files;
                try {
                    files = source.open_multiple_finish(result);
                } catch {
                    return;   // dismissed
                }
                const paths = [];
                for (let i = 0; i < files.get_n_items(); i++)
                    paths.push(files.get_item(i).get_path());
                appendEntries(paths);
            });
        });

        addFolder.connect('clicked', () => {
            const dialog = new Gtk.FileDialog({title: 'Select a folder of videos'});
            dialog.select_folder(window, null, (source, result) => {
                let folder;
                try {
                    folder = source.select_folder_finish(result);
                } catch {
                    return;
                }
                appendEntries([folder.get_path()]);
            });
        });

        settings.connect('changed::video-urls', () => rebuildList());
        rebuildList();

        const slideshowGroup = new Adw.PreferencesGroup({title: 'Slideshow'});
        page.add(slideshowGroup);

        const changeMode = comboRow('Change video', null, CHANGE_MODES);
        bindCombo(settings, 'change-wallpaper-mode', changeMode);
        slideshowGroup.add(changeMode);

        const random = new Adw.SwitchRow({title: 'Random order'});
        settings.bind('random-mode', random, 'active', Gio.SettingsBindFlags.DEFAULT);
        slideshowGroup.add(random);

        const hours = spinRow('Timer hours', null, {lower: 0, upper: 99, step: 1});
        const minutes = spinRow('Timer minutes', null, {lower: 0, upper: 59, step: 1});
        const seconds = spinRow('Timer seconds', null, {lower: 0, upper: 59, step: 1});
        settings.bind('change-wallpaper-timer-hours', hours, 'value', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('change-wallpaper-timer-minutes', minutes, 'value', Gio.SettingsBindFlags.DEFAULT);
        settings.bind('change-wallpaper-timer-seconds', seconds, 'value', Gio.SettingsBindFlags.DEFAULT);
        slideshowGroup.add(hours);
        slideshowGroup.add(minutes);
        slideshowGroup.add(seconds);

        const syncTimerRows = () => {
            const onTimer = settings.get_int('change-wallpaper-mode') === 2;
            for (const row of [hours, minutes, seconds])
                row.sensitive = onTimer;
        };
        settings.connect('changed::change-wallpaper-mode', syncTimerRows);
        syncTimerRows();

        const resume = new Adw.SwitchRow({
            title: 'Resume last video on startup',
            subtitle: 'Restores the file and position that was playing when the session ended',
        });
        settings.bind('resume-last-video', resume, 'active', Gio.SettingsBindFlags.DEFAULT);
        slideshowGroup.add(resume);

        return page;
    }

    /* ---------------------------------------------------------------- */

    _playbackPage(settings) {
        const page = new Adw.PreferencesPage({
            title: 'Playback',
            icon_name: 'media-playback-start-symbolic',
        });

        const videoGroup = new Adw.PreferencesGroup({title: 'Video'});
        page.add(videoGroup);

        const fillMode = comboRow('Fill mode', null, FILL_MODES);
        bindCombo(settings, 'fill-mode', fillMode);
        videoGroup.add(fillMode);

        const color = new Adw.EntryRow({title: 'Background color'});
        settings.bind('background-color', color, 'text', Gio.SettingsBindFlags.DEFAULT);
        videoGroup.add(color);

        const primaryOnly = new Adw.SwitchRow({
            title: 'Primary monitor only',
            subtitle: 'Leave the other monitors with the normal GNOME wallpaper',
        });
        settings.bind('primary-monitor-only', primaryOnly, 'active', Gio.SettingsBindFlags.DEFAULT);
        videoGroup.add(primaryOnly);

        const speedGroup = new Adw.PreferencesGroup({title: 'Speed'});
        page.add(speedGroup);

        const rate = spinRow('Playback speed', null, {lower: 0.1, upper: 4, step: 0.05, digits: 2});
        settings.bind('playback-rate', rate, 'value', Gio.SettingsBindFlags.DEFAULT);
        speedGroup.add(rate);

        const altRate = spinRow('Alternative speed', null, {lower: 0.1, upper: 4, step: 0.05, digits: 2});
        settings.bind('alternative-playback-rate', altRate, 'value', Gio.SettingsBindFlags.DEFAULT);
        speedGroup.add(altRate);

        const altMode = comboRow('Use alternative speed when', null, WINDOW_CONDITIONS);
        bindCombo(settings, 'alternative-playback-rate-mode', altMode);
        speedGroup.add(altMode);

        const audioGroup = new Adw.PreferencesGroup({title: 'Audio'});
        page.add(audioGroup);

        const volume = spinRow('Volume', '0.0 is silent, 1.0 is full volume',
            {lower: 0, upper: 1, step: 0.05, digits: 2});
        settings.bind('volume', volume, 'value', Gio.SettingsBindFlags.DEFAULT);
        audioGroup.add(volume);

        const muteMode = comboRow('Mute when', null, MUTE_CONDITIONS);
        bindCombo(settings, 'mute-mode', muteMode, MUTE_VALUES);
        audioGroup.add(muteMode);

        const device = new Adw.EntryRow({title: 'mpv audio device'});
        settings.bind('audio-output-device', device, 'text', Gio.SettingsBindFlags.DEFAULT);
        audioGroup.add(device);

        return page;
    }

    /* ---------------------------------------------------------------- */

    _pausePage(settings) {
        const page = new Adw.PreferencesPage({
            title: 'Pause',
            icon_name: 'media-playback-pause-symbolic',
        });

        const windowGroup = new Adw.PreferencesGroup({title: 'Windows'});
        page.add(windowGroup);

        const pauseMode = comboRow('Pause video when', null, WINDOW_CONDITIONS);
        bindCombo(settings, 'pause-mode', pauseMode);
        windowGroup.add(pauseMode);

        const delay = spinRow('Wait before pausing', 'Milliseconds a pause condition must hold, so brief window changes do not stop the video',
            {lower: 0, upper: 30000, step: 250});
        settings.bind('pause-delay', delay, 'value', Gio.SettingsBindFlags.DEFAULT);
        windowGroup.add(delay);

        const perMonitor = new Adw.SwitchRow({
            title: 'Check windows per monitor',
            subtitle: 'Each monitor reacts only to the windows on it',
        });
        settings.bind('check-windows-active-screen', perMonitor, 'active', Gio.SettingsBindFlags.DEFAULT);
        windowGroup.add(perMonitor);

        const shellGroup = new Adw.PreferencesGroup({title: 'Shell'});
        page.add(shellGroup);

        const overviewPause = new Adw.SwitchRow({title: 'Pause in the Activities overview'});
        settings.bind('overview-pauses-video', overviewPause, 'active', Gio.SettingsBindFlags.DEFAULT);
        shellGroup.add(overviewPause);

        const lockPause = new Adw.SwitchRow({title: 'Pause while the session is locked'});
        settings.bind('lock-pauses-video', lockPause, 'active', Gio.SettingsBindFlags.DEFAULT);
        shellGroup.add(lockPause);

        const screenOff = new Adw.SwitchRow({title: 'Pause while the screen is off'});
        settings.bind('screen-off-pauses-video', screenOff, 'active', Gio.SettingsBindFlags.DEFAULT);
        shellGroup.add(screenOff);

        const powerGroup = new Adw.PreferencesGroup({title: 'Battery'});
        page.add(powerGroup);

        const batteryPause = new Adw.SwitchRow({title: 'Pause on low battery'});
        settings.bind('battery-pauses-video', batteryPause, 'active', Gio.SettingsBindFlags.DEFAULT);
        powerGroup.add(batteryPause);

        const batteryBlur = new Adw.SwitchRow({title: 'Disable blur on low battery'});
        settings.bind('battery-disables-blur', batteryBlur, 'active', Gio.SettingsBindFlags.DEFAULT);
        powerGroup.add(batteryBlur);

        const level = spinRow('Low battery level', 'Percentage considered low',
            {lower: 0, upper: 100, step: 1});
        settings.bind('pause-battery-level', level, 'value', Gio.SettingsBindFlags.DEFAULT);
        powerGroup.add(level);

        return page;
    }

    /* ---------------------------------------------------------------- */

    _blurPage(settings) {
        const page = new Adw.PreferencesPage({
            title: 'Blur',
            icon_name: 'view-reveal-symbolic',
        });

        const group = new Adw.PreferencesGroup({title: 'Blur'});
        page.add(group);

        const blurMode = comboRow('Blur wallpaper when', null, BLUR_CONDITIONS);
        bindCombo(settings, 'blur-mode', blurMode);
        group.add(blurMode);

        const radius = spinRow('Blur radius', null, {lower: 0, upper: 200, step: 1});
        settings.bind('blur-radius', radius, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(radius);

        const duration = spinRow('Transition duration', 'Milliseconds',
            {lower: 0, upper: 5000, step: 50});
        settings.bind('blur-animation-duration', duration, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(duration);

        const overviewBlur = new Adw.SwitchRow({title: 'Blur in the Activities overview'});
        settings.bind('overview-shows-blur', overviewBlur, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(overviewBlur);

        return page;
    }

    /* ---------------------------------------------------------------- */

    _advancedPage(settings) {
        const page = new Adw.PreferencesPage({
            title: 'Advanced',
            icon_name: 'applications-engineering-symbolic',
        });

        const group = new Adw.PreferencesGroup({
            title: 'mpv',
            description: 'The video is rendered by mpv. Restart the extension after changing these.',
        });
        page.add(group);

        const hwdec = new Adw.EntryRow({title: 'Hardware decoding (--hwdec)'});
        settings.bind('hardware-decoding', hwdec, 'text', Gio.SettingsBindFlags.DEFAULT);
        group.add(hwdec);

        const extra = new Adw.EntryRow({title: 'Extra mpv arguments'});
        settings.bind('mpv-extra-args', extra, 'text', Gio.SettingsBindFlags.DEFAULT);
        group.add(extra);

        const debugGroup = new Adw.PreferencesGroup({title: 'Debugging'});
        page.add(debugGroup);

        const debug = new Adw.SwitchRow({
            title: 'Log to the journal',
            subtitle: 'journalctl -f -o cat /usr/bin/gnome-shell',
        });
        settings.bind('debug-enabled', debug, 'active', Gio.SettingsBindFlags.DEFAULT);
        debugGroup.add(debug);

        return page;
    }
}

/* Small helper so the rows show a readable name instead of a long path. */
function GLibBasename(path) {
    const parts = path.replace(/\/+$/, '').split('/');
    return parts[parts.length - 1] || path;
}
