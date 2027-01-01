<p align="center"><img src="assets/shotcake.png" width="96" alt=""></p>
<h1 align="center">Shotcake</h1>
<p align="center">Take a screenshot or record your screen, then save the result or copy it to the clipboard.</p>

## Install

Download the `.deb` from the [releases page](https://github.com/RisPNG/shotcake/releases), then open it in your package installer. On GNOME 48 Wayland, enable Shotcake in the Extensions app or run `gnome-extensions enable shotcake@rispeng.com`. If the extension is missing after installation, sign out and back in.

The Linux release also includes a tar archive with `bin` and `share` directories. Install both into the same prefix and put that prefix's `bin` directory on your `PATH`. The binary is built on Debian 13. It needs GJS, GTK 4.10 or newer, and the GStreamer Base and Good plugins. GNOME Wayland also needs GStreamer's PipeWire plugin. To install the extension separately, run `gnome-extensions install /path/to/shotcake@rispeng.com.shell-extension.zip`.

## Open Shotcake

Run `shotcake show` or open Shotcake from your application menu. To assign a shortcut, add `shotcake show` as a custom command in your desktop's keyboard settings and choose your key. The desktop owns the binding. After upgrading, if an earlier Shotcake is still running, close its windows and copy something else to release the clipboard. Signing out and back in also reloads Shotcake, including the GNOME extension and the shortcut code from 0.1.0.

To check which version is running, open **Settings** and choose **About Shotcake**, or run `shotcake about`. The **System** tab shows details you can copy when reporting a problem. To check the installed version in a terminal, run `shotcake --version`.

## Capture

The selector opens at the bottom of the monitor under your pointer. Choose **Screenshot** or **Record**, then pick a source.

- **Window** captures the chosen window. If an isolated window is unavailable, choose Selection to capture the visible area.
- **Selection** captures a rectangle you draw. It can span displays. Shotcake remembers the last rectangle you drew.
- **Screen** captures one display.
- **All Displays** captures the entire desktop as one image or video.

Use the cursor button to include the pointer and the cog to change the save folders. Press Escape to close the selector.

In Record mode, use the top bar to choose your microphone, control system audio, and start recording. During recording, the bar shows elapsed time and lets you pause, resume, mute audio, stop and save, or discard the recording. Audio controls depend on the devices available in your session.

On X11, the recording toolbar stays visible. If it would overlap the capture, Shotcake moves it to a display outside the capture when one is available. Any overlap can appear in the video. Running `shotcake show` again brings the X11 controls forward while the recording continues.

PNG screenshots go to your system's Pictures folder and WebM recordings go to Videos. You can also run `shotcake settings` to change either folder. Shotcake copies screenshots as images and recordings as files. To paste a recording in Trinity, open the destination folder in the file manager and press Ctrl+V. On X11, you can also paste the recording's path into a text field. On X11 desktops without a clipboard manager, the same Shotcake instance holds the clipboard in the background. `shotcake show` reopens its controls while keeping the clipboard available.

The GNOME selector follows the active Shell theme. The X11 selector and settings use the active GTK theme, which can differ from the Trinity theme.

## Development

See the [development guide](docs/development.md) for build instructions and checks.

## License

Shotcake uses the [BSD Zero Clause License](LICENSE).
