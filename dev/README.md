# Development

## Build

Install [mise](https://mise.jdx.dev/) and the dependencies for your distribution. On Debian 13 or Q4OS 6, install `build-essential`, `pkg-config`, `libgstreamer1.0-dev`, and `libgstreamer-plugins-base1.0-dev`. To run the app, install `gjs`, `gir1.2-gtk-4.0`, `libglib2.0-bin`, `gstreamer1.0-plugins-base`, `gstreamer1.0-plugins-good`, and `gstreamer1.0-pipewire`.

```sh
mise install
mise exec -- cargo build --locked
mise exec -- cargo test --locked
```

From a checkout, `target/debug/shotcake settings` opens the settings window. `target/debug/shotcake` opens the X11 selector from an X11 session. For GNOME, install `gnome-extension/` as `shotcake@rispeng.com` in your GNOME Shell extensions directory and put the built `shotcake` binary on the Shell session's `PATH`. Change session shortcuts only on a desktop where doing so is intended.

## Code layout

The Rust executable owns target geometry, capture destinations, and file finalisation. The X11 backend reads screen or isolated window pixels. The GNOME Shell extension owns the Wayland overlay, shortcut, and Mutter stream session. The Linux media module handles PipeWire input and encoding with GStreamer. GTK and Shell own clipboard content after the file is ready. Keep native handles and frame formats inside their platform modules so a future Windows backend can use its own capture and encoding APIs.

## Verify

Exercise Screenshot and Record with Window, Region, Monitor, and All Displays on GNOME 48 Wayland and Trinity X11. Check that the output folder defaults follow XDG user directories. Change both folders in settings, record, and paste the video into a file manager after the selector closes. Cover a selected window with another app while recording and inspect the saved video. Test an offset monitor, mixed resolutions, and theme updates with a selection open. On Trinity, repeat isolated window capture with desktop effects disabled. Build and unit tests cover the inspected pipeline and geometry cases. Session tests cover the behaviour that depends on the compositor and clipboard.

## Package

The packaging script needs `dpkg-deb`, `file`, `readelf`, and `zip`.

```sh
mise exec -- cargo build --locked --release
mise exec -- ./dev/package.sh
```

Packages, the Shell extension ZIP, and a checksum file are written to `dist/`.
