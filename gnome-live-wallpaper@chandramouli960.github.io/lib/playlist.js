import Gio from 'gi://Gio';

const VIDEO_EXTENSIONS = [
    'mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v', 'wmv', 'flv', 'mpg', 'mpeg',
    'ts', 'm2ts', 'ogv', '3gp',
];

function isVideo(name) {
    const dot = name.lastIndexOf('.');
    if (dot < 0)
        return false;
    return VIDEO_EXTENSIONS.includes(name.slice(dot + 1).toLowerCase());
}

function pathFromEntry(entry) {
    if (entry.startsWith('file://'))
        return Gio.File.new_for_uri(entry).get_path();
    return entry;
}

function listDirectory(path, out) {
    let dir;
    try {
        dir = Gio.File.new_for_path(path).enumerate_children(
            'standard::name,standard::type',
            Gio.FileQueryInfoFlags.NONE, null);
    } catch {
        return;
    }

    const names = [];
    let info;
    while ((info = dir.next_file(null)) !== null) {
        if (info.get_file_type() === Gio.FileType.DIRECTORY)
            continue;
        if (isVideo(info.get_name()))
            names.push(info.get_name());
    }
    dir.close(null);

    names.sort();
    for (const name of names)
        out.push(`${path}/${name}`);
}

/* Turns the configured entries (files, folders or file:// URIs) into a flat
 * list of playable paths. */
export function expandEntries(entries) {
    const out = [];
    for (const entry of entries) {
        const path = pathFromEntry(entry);
        if (!path)
            continue;

        const file = Gio.File.new_for_path(path);
        let info;
        try {
            info = file.query_info('standard::type', Gio.FileQueryInfoFlags.NONE, null);
        } catch {
            continue;   // gone since it was configured
        }

        if (info.get_file_type() === Gio.FileType.DIRECTORY)
            listDirectory(path, out);
        else
            out.push(path);
    }
    return out;
}

/* Fisher-Yates, seeded by GLib's PRNG through Math.random(). */
export function shuffle(list) {
    const copy = list.slice();
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}
