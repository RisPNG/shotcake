import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';

const app = new Gtk.Application({application_id: 'com.rispeng.Shotcake.Settings'});
const binary = GLib.getenv('SHOTCAKE_BIN') ?? 'shotcake';

function preferences(...args) {
    const child = Gio.Subprocess.new(
        [binary, ...args],
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
    );
    const [, stdout, stderr] = child.communicate_utf8(null, null);
    if (!child.get_successful())
        throw new Error(stderr.trim() || 'Could not save the settings.');
    return stdout;
}

app.connect('activate', () => {
    if (app.active_window) {
        app.active_window.present();
        return;
    }

    const window = new Gtk.ApplicationWindow({
        application: app,
        title: 'Shotcake Settings',
        default_width: 540,
        icon_name: 'com.rispeng.Shotcake',
    });
    const layout = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 12,
        margin_top: 18,
        margin_bottom: 18,
        margin_start: 18,
        margin_end: 18,
    });
    const grid = new Gtk.Grid({column_spacing: 8, row_spacing: 12});
    const message = new Gtk.Label({xalign: 0, wrap: true, selectable: true});

    for (const [row, title, key, mode] of [
        [0, 'Screenshots', 'pictures', 'shot'],
        [1, 'Recordings', 'videos', 'record'],
    ]) {
        const label = new Gtk.Label({label: title, xalign: 0});
        const path = new Gtk.Entry({hexpand: true, editable: false});
        const choose = new Gtk.Button({label: 'Choose Folder'});
        const reset = new Gtk.Button({label: 'Use Default'});
        grid.attach(label, 0, row, 1, 1);
        grid.attach(path, 1, row, 1, 1);
        grid.attach(choose, 2, row, 1, 1);
        grid.attach(reset, 3, row, 1, 1);

        try {
            path.text = JSON.parse(preferences('locations'))[key];
        } catch (error) {
            message.label = error.message;
        }

        choose.connect('clicked', () => {
            const dialog = new Gtk.FileDialog({title: `Save ${title.toLowerCase()} to`});
            if (path.text && GLib.file_test(path.text, GLib.FileTest.IS_DIR))
                dialog.initial_folder = Gio.File.new_for_path(path.text);
            dialog.select_folder(window, null, (request, result) => {
                try {
                    const folder = request.select_folder_finish(result).get_path();
                    if (!folder)
                        throw new Error('Choose a local folder.');
                    preferences('set-folder', mode, folder);
                    path.text = folder;
                    message.label = '';
                } catch (error) {
                    if (!error.matches?.(Gtk.dialog_error_quark(), Gtk.DialogError.DISMISSED))
                        message.label = error.message;
                }
            });
        });

        reset.connect('clicked', () => {
            try {
                preferences('reset-folder', mode);
                path.text = JSON.parse(preferences('locations'))[key];
                message.label = '';
            } catch (error) {
                message.label = error.message;
            }
        });
    }

    layout.append(grid);
    layout.append(message);
    window.set_child(layout);
    window.present();
});

app.run([]);
