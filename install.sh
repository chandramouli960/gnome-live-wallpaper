#!/bin/sh

set -e

UUID="smart-video-wallpaper-reborn@luisbocanegra.github.io"
SRC_DIR="$(cd "$(dirname "$0")" && pwd)/$UUID"
DEST_DIR="$HOME/.local/share/gnome-shell/extensions/$UUID"

if [ "$(whoami)" = root ]; then
    echo "Please do not run this script as root or using sudo"
    exit 1
fi

if ! command -v mpv >/dev/null 2>&1; then
    echo "mpv is required but was not found."
    echo "  Debian/Ubuntu: sudo apt install mpv"
    echo "  Fedora:        sudo dnf install mpv"
    echo "  Arch:          sudo pacman -S mpv"
    exit 1
fi

echo "Installing $UUID"
rm -rf "$DEST_DIR"
mkdir -p "$DEST_DIR"
cp -r "$SRC_DIR/." "$DEST_DIR/"

glib-compile-schemas "$DEST_DIR/schemas"

echo "Installed to $DEST_DIR"
echo
echo "Next steps:"
echo "  1. On Wayland, log out and back in (X11: Alt+F2, type 'r', Enter)"
echo "  2. gnome-extensions enable $UUID"
echo "  3. gnome-extensions prefs $UUID   # add your videos"
