# Shotcake

![Shotcake logo](assets/shotcake.png)

Shotcake takes screenshots and records your screen. Choose what to capture, then Shotcake saves the result, copies it to the clipboard, and closes the capture controls.

## Install

Download the `.deb` from the [releases page](https://github.com/RisPNG/shotcake/releases), then open it in your package installer. On GNOME 48 Wayland, enable Shotcake in the Extensions app or run `gnome-extensions enable shotcake@rispeng.com`. If the extension is missing after installation, sign out and back in.

The Linux release also includes a tar archive with `bin` and `share` directories. Install both into the same prefix and put that prefix's `bin` directory on your `PATH`. The binary is built on Debian 13. It needs GJS, GTK 4.10 or newer, and the GStreamer Base and Good plugins. GNOME Wayland also needs GStreamer's PipeWire plugin. To install the extension separately, run `gnome-extensions install /path/to/shotcake@rispeng.com.shell-extension.zip`.

## Open Shotcake

Run `shotcake show` or open Shotcake from your application menu. To assign a shortcut, add `shotcake show` as a custom command in your desktop's keyboard settings and choose your key. The desktop owns the binding. If you are upgrading from 0.1.0, sign out and back in to unload the previous session's shortcut code.

## Capture

The selector opens at the bottom of the monitor under your pointer. Choose **Screenshot** or **Record**, then pick a source.

- **Window** captures the chosen window. If an isolated window is unavailable, choose Selection to capture the visible area.
- **Selection** captures a rectangle you draw. It can span displays. Shotcake remembers the last rectangle you drew.
- **Screen** captures one display.
- **All Displays** captures the entire desktop as one image or video.

Use the cursor button to include the pointer and the cog to change the save folders. Press Escape to close the selector.

In Record mode, use the top bar to choose your microphone, control system audio, and start recording. During recording, the bar shows elapsed time and lets you pause, resume, mute audio, stop and save, or discard the recording. Audio controls depend on the devices available in your session.

On X11, Shotcake hides the toolbar when it would overlap the recording. Run `shotcake show` or use the shortcut you assigned to pause and bring the controls back. Resuming hides the toolbar again.

PNG screenshots go to your system's Pictures folder and WebM recordings go to Videos. You can also run `shotcake settings` to change either folder. Shotcake copies screenshots as images and recordings as files. To paste a recording in Trinity, open the destination folder in the file manager and press Ctrl+V. On X11, you can also paste the recording's path into a text field. On X11 desktops without a clipboard manager, Shotcake holds the clipboard in the background until you copy something else.

The GNOME selector follows the active Shell theme. The X11 selector and settings use the active GTK theme, which can differ from the Trinity theme.

## Licence

Shotcake is available under the [Zero-Clause BSD licence](LICENSE).
