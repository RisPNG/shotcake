# Shotcake

![Shotcake logo](assets/shotcake.png)

Shotcake takes screenshots and records your screen. Press Print Screen to open the selector, choose what to capture, and confirm. Shotcake saves the result and copies it to the clipboard.

## Install

Download the `.deb` for your computer from the [releases page](https://github.com/RisPNG/shotcake/releases), then open it in your package installer. You can also run `sudo apt install ./shotcake_0.1.0_amd64.deb` in the folder where you downloaded it.

- **GNOME Wayland.** Enable the Shotcake extension from the Extensions app. If it does not appear immediately after installation, sign out and back in. You can also run `gnome-extensions enable shotcake@rispeng.com`. While enabled, Shotcake handles Print Screen.
- **Trinity and other X11 sessions.** Sign out and back in to start Shotcake's shortcut listener. If Print Screen already launches another screenshot tool, free that binding in your desktop's shortcut settings. You can open Shotcake from the application menu while testing the shortcut.

The Linux release also includes a tar archive with `bin` and `share` directories. Install both into the same prefix and put that prefix's `bin` directory on your `PATH`. The binary is built on Debian 13. It needs GJS, GTK 4.10 or newer, and the GStreamer Base and Good plugins. Install GStreamer's PipeWire plugin for GNOME Wayland. On X11, run `shotcake x11-hotkey` at login. On GNOME, you can install the separate Shell extension ZIP with `gnome-extensions install /path/to/shotcake@rispeng.com.shell-extension.zip`.

## Capture

Press Print Screen and choose **Screenshot** or **Record**.

- **Window** captures the chosen window. If an isolated window is unavailable, choose Region to capture the visible area.
- **Region** captures a rectangle you draw. The rectangle can span displays.
- **Monitor** captures one display.
- **All Displays** captures the entire desktop as one image or video.

Press Escape to close the selector. Press Print Screen again to stop recording. On GNOME, you can also use **Stop recording** in Shotcake's panel menu. Screenshots are saved as PNG images and recordings as WebM videos.

Screenshots go to your system's Pictures folder and recordings go to Videos. Open **Settings** from Shotcake's application menu entry or run `shotcake settings` to change either folder. Shotcake copies screenshots as images and recordings as files when they are ready. Paste into an app that accepts images or files.

The GNOME selector follows the active Shell theme. The X11 selector and settings use the active GTK theme, which can differ from the Trinity theme.

## Licence

Shotcake is available under the [Zero-Clause BSD licence](LICENSE).
