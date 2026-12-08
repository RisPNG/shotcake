#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
binary=${1:-target/release/shotcake}
test -x "$binary"
version=$("$binary" --version | cut -d ' ' -f 2)
case "$(file -b "$binary")" in
    *x86-64*) architecture=amd64 ;;
    *aarch64*) architecture=arm64 ;;
    *) printf '%s\n' 'Unsupported build architecture.' >&2; exit 1 ;;
esac
glibc=$(readelf --version-info "$binary" | sed -n 's/.*Name: GLIBC_\([0-9.]*\) .*/\1/p' | sort -V | tail -1)
test -n "$glibc"

uuid=shotcake@rispeng.com
stage=$(mktemp -d)
trap 'find "$stage" -depth -delete' EXIT
mkdir -p dist

prefix="$stage/root/usr"
install -Dm755 "$binary" "$prefix/bin/shotcake"
install -Dm644 LICENSE "$prefix/share/doc/shotcake/copyright"
install -Dm644 packaging/com.rispeng.Shotcake.desktop "$prefix/share/applications/com.rispeng.Shotcake.desktop"
install -Dm644 assets/shotcake.png "$prefix/share/icons/hicolor/512x512/apps/com.rispeng.Shotcake.png"
for file in ui/*.js; do
    install -Dm644 "$file" "$prefix/share/shotcake/$file"
done
for file in gnome-extension/*.js gnome-extension/*.css gnome-extension/metadata.json; do
    install -Dm644 "$file" "$prefix/share/gnome-shell/extensions/$uuid/${file##*/}"
done

tar -czf "dist/shotcake-${version}-linux-${architecture}.tar.gz" -C "$prefix" bin share
(
    cd "$prefix/share/gnome-shell/extensions/$uuid"
    zip -q "$stage/$uuid.shell-extension.zip" ./*
)
install -m644 "$stage/$uuid.shell-extension.zip" "dist/$uuid.shell-extension.zip"

install -Dm644 packaging/com.rispeng.Shotcake.Hotkey.desktop "$stage/root/etc/xdg/autostart/com.rispeng.Shotcake.Hotkey.desktop"
mkdir -p "$stage/root/DEBIAN"
cat > "$stage/root/DEBIAN/control" <<CONTROL
Package: shotcake
Version: $version
Architecture: $architecture
Maintainer: Ris Peng <hello@rispeng.com>
Section: utils
Priority: optional
Depends: libc6 (>= $glibc), gjs, gir1.2-gtk-4.0 (>= 4.10), libglib2.0-bin, libgstreamer1.0-0, libgstreamer-plugins-base1.0-0, gstreamer1.0-plugins-base, gstreamer1.0-plugins-good
Recommends: gstreamer1.0-pipewire
Description: Native screenshots and screen recording
 Capture a window, region, monitor, or desktop through a live selector.
CONTROL
dpkg-deb --root-owner-group --build "$stage/root" "dist/shotcake_${version}_${architecture}.deb"
(
    cd dist
    sha256sum "shotcake-${version}-linux-${architecture}.tar.gz" "shotcake_${version}_${architecture}.deb" "$uuid.shell-extension.zip" > SHA256SUMS
)
