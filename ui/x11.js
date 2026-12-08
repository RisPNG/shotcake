import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk?version=4.0';

Gdk.set_allowed_backends('x11');

const executable = GLib.getenv('SHOTCAKE_BIN') ?? 'shotcake';
const application = new Gtk.Application({application_id: 'com.rispeng.Shotcake.X11'});
const decoder = new TextDecoder();
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async', 'read_bytes_finish');
Gio._promisify(Gio.Subprocess.prototype, 'wait_async', 'wait_finish');

let selector;
let layout;
let region;
let job;
let picking = false;

const captureModes = [
    {label: 'Screenshot', argument: 'shot'},
    {label: 'Record', argument: 'record'},
];

const captureTargets = [
    {label: 'Window', argument: 'window'},
    {label: 'Region', argument: 'region'},
    {label: 'Monitor', argument: 'monitor'},
    {label: 'All Displays', argument: 'all'},
];

function runCommand(args) {
    const process = Gio.Subprocess.new(
        [executable, ...args],
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
    );
    const [, stdout, stderr] = process.communicate_utf8(null, null);
    if (!process.get_successful())
        throw new Error(stderr.trim());
    return stdout;
}

function showError(error) {
    console.error(error.message || String(error));
    new Gtk.AlertDialog({message: 'Shotcake', detail: error.message || String(error)}).show(
        selector?.window.visible ? selector.window : null,
    );
}

function copyResult(path, recording) {
    const clipboard = Gdk.Display.get_default().get_clipboard();
    const file = Gio.File.new_for_path(path);
    if (!recording) {
        const image = new GObject.Value();
        image.init(Gdk.Texture.$gtype);
        image.set_object(Gdk.Texture.new_from_file(file));
        if (!clipboard.set_content(Gdk.ContentProvider.new_for_value(image)))
            throw new Error('The X11 clipboard rejected the image.');
        return;
    }

    const files = new GObject.Value();
    files.init(Gdk.FileList.$gtype);
    files.set_boxed(Gdk.FileList.new_from_array([file]));
    const encoding = new TextEncoder();
    const provider = Gdk.ContentProvider.new_union([
        Gdk.ContentProvider.new_for_value(files),
        Gdk.ContentProvider.new_for_bytes(
            'text/uri-list',
            GLib.Bytes.new(encoding.encode(file.get_uri() + '\r\n')),
        ),
        Gdk.ContentProvider.new_for_bytes(
            'x-special/gnome-copied-files',
            GLib.Bytes.new(encoding.encode('copy\n' + file.get_uri())),
        ),
        Gdk.ContentProvider.new_for_bytes(
            'application/x-kde-cutselection',
            GLib.Bytes.new(encoding.encode('0')),
        ),
    ]);
    if (!clipboard.set_content(provider))
        throw new Error('The X11 clipboard rejected the file.');
}

async function captureOutput(stream) {
    const buffer = new Uint8Array(8192);
    let used = 0;
    while (true) {
        const bytes = await stream.read_bytes_async(buffer.length, GLib.PRIORITY_DEFAULT, null);
        if (!bytes.get_size())
            return decoder.decode(buffer.subarray(0, used)).trim();
        const data = bytes.get_data();
        const retained = data.subarray(0, buffer.length - used);
        buffer.set(retained, used);
        used += retained.length;
    }
}

function notifySaved(path, recording) {
    const title = recording ? 'Recording saved and copied' : 'Screenshot saved and copied';
    Gio.DBus.session.call(
        'org.freedesktop.Notifications',
        '/org/freedesktop/Notifications',
        'org.freedesktop.Notifications',
        'Notify',
        new GLib.Variant('(susssasa{sv}i)', [
            'Shotcake', 0, 'com.rispeng.Shotcake', title, GLib.markup_escape_text(path, -1), [], {}, 4500,
        ]),
        null,
        Gio.DBusCallFlags.NO_AUTO_START,
        -1,
        null,
        null,
    );
}

function startCapture() {
    const mode = captureModes[selector.mode.selected];
    const target = captureTargets[selector.target.selected];
    const args = ['capture-x11', mode.argument, target.argument];
    switch (target.argument) {
    case 'window':
        args.push(String(layout.windows[selector.windows.selected].id));
        break;
    case 'region':
        args.push(...[region.x, region.y, region.width, region.height].map(String));
        break;
    case 'monitor':
        args.push(layout.monitors[selector.monitors.selected].id);
        break;
    }

    const recording = mode.argument === 'record';
    job = {process: null, recording, stopping: false};
    selector.window.hide();
    Gdk.Display.get_default().sync();
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 70, () => {
        try {
            let flags = Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE;
            if (recording)
                flags |= Gio.SubprocessFlags.STDIN_PIPE;
            const process = Gio.Subprocess.new([executable, ...args], flags);
            job.process = process;
            Promise.all([
                process.wait_async(null),
                captureOutput(process.get_stdout_pipe()),
                captureOutput(process.get_stderr_pipe()),
            ]).then(([, path, stderr]) => {
                if (!process.get_successful())
                    throw new Error(stderr || 'The capture failed.');
                try {
                    copyResult(path, recording);
                } catch (error) {
                    throw new Error(`Saved to ${path}\nCould not copy to the clipboard. ${error.message}`);
                }
                notifySaved(path, recording);
            }).catch(showError).finally(() => job = null);
        } catch (error) {
            job = null;
            showError(error);
        }
        return GLib.SOURCE_REMOVE;
    });
}

function pickRegion() {
    selector.window.hide();
    Gdk.Display.get_default().sync();
    picking = true;
    try {
        const process = Gio.Subprocess.new(
            [executable, 'x11-pick-region'],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
        );
        process.communicate_utf8_async(null, null, (child, result) => {
            picking = false;
            selector.window.present();
            try {
                const [, stdout, stderr] = child.communicate_utf8_finish(result);
                if (!child.get_successful())
                    throw new Error(stderr.trim());
                region = JSON.parse(stdout);
                updateSelector();
            } catch (error) {
                showError(error);
            }
        });
    } catch (error) {
        picking = false;
        selector.window.present();
        showError(error);
    }
}

function updateSelector() {
    const target = captureTargets[selector.target.selected].argument;
    const recording = captureModes[selector.mode.selected].argument === 'record';
    selector.windows.visible = target === 'window' && layout.windows.length > 0;
    selector.monitors.visible = target === 'monitor';
    selector.regionButton.visible = target === 'region';
    selector.regionButton.label = region
        ? `Select Again (${region.width} x ${region.height})`
        : 'Select Region';
    selector.confirm.label = recording ? 'Start Recording' : 'Take Screenshot';
    selector.confirm.sensitive = (target !== 'region' || region !== null)
        && (target !== 'window' || layout.windows.length > 0);
    selector.hint.label = target === 'window' && !layout.windows.length
        ? 'No capturable windows.'
        : recording ? 'Press Print Screen again to stop.' : '';
    selector.hint.visible = selector.hint.label !== '';
}

function makeSelector() {
    const window = new Gtk.ApplicationWindow({
        application,
        title: 'Shotcake',
        icon_name: 'com.rispeng.Shotcake',
        resizable: false,
        hide_on_close: true,
        default_width: 360,
    });
    const panel = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 12,
        margin_top: 16,
        margin_bottom: 16,
        margin_start: 16,
        margin_end: 16,
    });
    const mode = Gtk.DropDown.new_from_strings(captureModes.map(item => item.label));
    const target = Gtk.DropDown.new_from_strings(captureTargets.map(item => item.label));
    target.selected = 1;
    mode.update_property([Gtk.AccessibleProperty.LABEL], ['Capture type']);
    target.update_property([Gtk.AccessibleProperty.LABEL], ['Capture target']);
    const windows = new Gtk.DropDown({enable_search: true});
    windows.update_property([Gtk.AccessibleProperty.LABEL], ['Window']);
    const monitors = new Gtk.DropDown();
    monitors.update_property([Gtk.AccessibleProperty.LABEL], ['Monitor']);
    const regionButton = new Gtk.Button({label: 'Select Region'});
    const hint = new Gtk.Label({wrap: true, xalign: 0});
    hint.add_css_class('dim-label');

    const controls = new Gtk.Box({orientation: Gtk.Orientation.HORIZONTAL, spacing: 8});
    mode.hexpand = true;
    target.hexpand = true;
    controls.append(mode);
    controls.append(target);
    panel.append(controls);
    panel.append(windows);
    panel.append(monitors);
    panel.append(regionButton);
    panel.append(hint);

    const actions = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        spacing: 8,
        halign: Gtk.Align.END,
    });
    const settings = new Gtk.Button({icon_name: 'emblem-system-symbolic', tooltip_text: 'Settings'});
    settings.connect('clicked', () => {
        try {
            Gio.Subprocess.new([executable, 'settings'], Gio.SubprocessFlags.NONE);
        } catch (error) {
            showError(error);
        }
    });
    const cancel = new Gtk.Button({label: 'Cancel'});
    const confirm = new Gtk.Button({label: 'Take Screenshot'});
    confirm.add_css_class('suggested-action');
    actions.append(settings);
    actions.append(cancel);
    actions.append(confirm);
    panel.append(actions);
    window.set_child(panel);
    window.set_default_widget(confirm);

    mode.connect('notify::selected', updateSelector);
    target.connect('notify::selected', updateSelector);
    regionButton.connect('clicked', pickRegion);
    cancel.connect('clicked', () => window.hide());
    confirm.connect('clicked', startCapture);
    const keys = new Gtk.EventControllerKey();
    keys.connect('key-pressed', (_controller, key) => {
        if (key !== Gdk.KEY_Escape)
            return false;
        window.hide();
        return true;
    });
    window.add_controller(keys);
    return {window, mode, target, windows, monitors, regionButton, hint, confirm};
}

application.connect('startup', () => application.hold());
application.connect('activate', () => {
    if (job) {
        if (job.recording && job.process && !job.stopping) {
            job.stopping = true;
            const control = job.process.get_stdin_pipe();
            try {
                control.write_all(new Uint8Array([10]), null);
                control.close(null);
            } catch (error) {
                showError(error);
            }
        }
        return;
    }
    if (picking)
        return;
    if (selector?.window.visible) {
        selector.window.present();
        return;
    }

    try {
        layout = JSON.parse(runCommand(['x11-layout']));
        region = null;
        selector ??= makeSelector();
        selector.windows.model = Gtk.StringList.new(layout.windows.map(window => window.title));
        selector.monitors.model = Gtk.StringList.new(layout.monitors.map(
            monitor => `${monitor.id} (${monitor.rect.width} x ${monitor.rect.height})`,
        ));
        updateSelector();
        selector.window.present();
    } catch (error) {
        showError(error);
    }
});

application.run([]);
