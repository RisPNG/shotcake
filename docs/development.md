# Development

## Build

Use the Rust version in [mise.toml](../mise.toml). Run Cargo directly with mise active. If your shell selects the system installation, prefix the Cargo command with `mise exec --`.
Install [mise](https://mise.jdx.dev/) and the dependencies for your distribution. On Debian 13 or Q4OS 6, install `build-essential`, `pkg-config`, `libgstreamer1.0-dev`, and `libgstreamer-plugins-base1.0-dev`. To run the app, install `gjs`, `gir1.2-gtk-4.0`, `libglib2.0-bin`, `gstreamer1.0-plugins-base`, `gstreamer1.0-plugins-good`, and `gstreamer1.0-pipewire`.

```sh
mise install
cargo build --locked
cargo test --locked
```

From a checkout, `target/debug/shotcake settings` opens the settings window. `target/debug/shotcake show` opens the selector from an X11 session. For GNOME, install `gnome-extension/` as `shotcake@rispeng.com` in your GNOME Shell extensions directory and put the built `shotcake` binary on the Shell session's `PATH`.

## Code layout

The Rust executable owns target geometry, capture destinations, and file finalisation. The X11 backend reads screen or isolated window pixels. The GNOME Shell extension owns the Wayland overlay and Mutter stream session. The desktop owns keyboard shortcuts and calls `shotcake show`. The Linux media module handles PipeWire input, optional audio, recording controls, and encoding with GStreamer. GTK and Shell own clipboard content after the file is ready. Keep native handles and frame formats inside their platform modules so a future Windows backend can use its own capture and encoding APIs.

## Verify

Open **About Shotcake** from Settings, then run `shotcake about` and check that the same window comes forward. On a fresh launch, check the version against `shotcake --version`. Verify the logo, licence, and system details in both a checkout and an installed package.

Run `shotcake show` from each display and check the bottom selector and top recording bar. Exercise both capture modes with every target on GNOME 48 Wayland and Trinity X11. Draw a selection, close Shotcake, and confirm it restores the rectangle on the next launch. Check the XDG defaults, change both folders in settings, and paste a recording into a file manager after the bar closes. Pause and resume with audio enabled, verify that paused time is absent from the file, and discard a second recording. On X11, run `shotcake show` repeatedly during a recording and check that the same toolbar stays visible and the timer keeps running. Repeat after a capture without a clipboard manager, confirm the same application reopens, and paste the previous capture. Cover a selected window with another app while recording and inspect the video. Check offset displays, mixed resolutions, and theme changes.

## Package

The packaging script needs `dpkg-deb`, `file`, `readelf`, and `zip`.

```sh
cargo build --locked --release
./dev/package.sh
```

Packages, the Shell extension ZIP, and a checksum file are written to `dist/`.
