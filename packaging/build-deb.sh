#!/bin/bash
# Build hamvcr_<version>_all.deb (one package for Raspberry Pi and x86: it is all JavaScript).
# Usage: packaging/build-deb.sh [version]   -> dist/hamvcr_<version>_all.deb
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION=${1:-$(cat VERSION)}
OUT=dist
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

install -d "$STAGE/DEBIAN" "$STAGE/opt/hamvcr/recorder/public" "$STAGE/usr/sbin" "$STAGE/lib/systemd/system" "$STAGE/usr/share/doc/hamvcr"
for f in recorder/*.mjs; do [[ $f == *.test.mjs ]] || install -m 0644 "$f" "$STAGE/opt/hamvcr/recorder/"; done
install -m 0644 recorder/public/* "$STAGE/opt/hamvcr/recorder/public/"
install -m 0644 recorder/README.md "$STAGE/usr/share/doc/hamvcr/README.md"
install -m 0755 packaging/hamvcr-apply "$STAGE/usr/sbin/hamvcr-apply"
install -m 0755 packaging/hamvcr-setup "$STAGE/usr/sbin/hamvcr-setup"
install -m 0644 packaging/systemd/* "$STAGE/lib/systemd/system/"
sed "s/@VERSION@/$VERSION/" packaging/debian/control.in > "$STAGE/DEBIAN/control"
echo "Installed-Size: $(du -sk "$STAGE" | cut -f1)" >> "$STAGE/DEBIAN/control"
install -m 0755 packaging/debian/postinst packaging/debian/prerm packaging/debian/postrm "$STAGE/DEBIAN/"
{
  echo "Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/"
  echo "Upstream-Name: hamVCR"
  echo "Source: https://github.com/deann85/hamVCR"
  echo
  echo "Files: *"
  echo "Copyright: 2026 Jason Wills KO4DDG"
  echo "License: GPL-3.0-or-later"
  echo " See /usr/share/common-licenses/GPL-3."
} > "$STAGE/usr/share/doc/hamvcr/copyright"
mkdir -p "$OUT"
dpkg-deb --root-owner-group -Zxz --build "$STAGE" "$OUT/hamvcr_${VERSION}_all.deb" >/dev/null
echo "$OUT/hamvcr_${VERSION}_all.deb"
