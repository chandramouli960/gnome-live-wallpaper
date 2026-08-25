#!/bin/sh
# Builds the archive to upload to extensions.gnome.org.
# The site expects metadata.json at the top level of the zip.

set -e

UUID="gnome-live-wallpaper@chandramouli960.github.io"
DIR="$(cd "$(dirname "$0")" && pwd)"
OUT="$DIR/$UUID.shell-extension.zip"

command -v zip >/dev/null 2>&1 || { echo "zip is not installed"; exit 1; }

rm -f "$OUT"
cd "$DIR/$UUID"
zip -q -r "$OUT" . -x 'schemas/gschemas.compiled'

echo "Wrote $OUT"
echo
echo "Upload it at https://extensions.gnome.org/upload/ (you need an account)."
unzip -l "$OUT"
