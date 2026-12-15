import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';

const binary = GLib.getenv('SHOTCAKE_BIN') ?? 'shotcake';
let window;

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

export function showSettings(application) {
    if (window) {
        window.present();
        return;
    }

    const settings = new Gtk.ApplicationWindow({
        application,
        title: 'Shotcake Settings',
        default_width: 540,
        icon_name: 'com.rispeng.Shotcake',
    });
    window = settings;
    settings.connect('close-request', () => {
        window = null;
        return false;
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
    const message = new Gtk.Label({xalign: 0, wrap: true, selectable: true, hexpand: true});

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
            dialog.select_folder(settings, null, (request, result) => {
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
    const footer = new Gtk.Box({spacing: 12});
    footer.append(message);
    footer.append(new Gtk.Button({
        label: 'About Shotcake',
        action_name: 'app.about',
        valign: Gtk.Align.CENTER,
    }));
    layout.append(footer);
    settings.set_child(layout);
    settings.present();
}

export function showAbout(application) {
    const existing = application.get_windows().find(view => view instanceof Gtk.AboutDialog);
    if (existing) {
        existing.present();
        return;
    }

    const info = JSON.parse(GLib.getenv('SHOTCAKE_ABOUT'));
    const desktop = GLib.getenv('XDG_CURRENT_DESKTOP');
    const session = GLib.getenv('XDG_SESSION_TYPE');
    const display = {x11: 'X11', wayland: 'Wayland'}[session] ?? session;
    const system = [
        `Shotcake ${info.version} (${info.architecture})`,
        GLib.get_os_info('PRETTY_NAME'),
        [desktop, display].filter(Boolean).join(' on '),
        `GTK ${Gtk.get_major_version()}.${Gtk.get_minor_version()}.${Gtk.get_micro_version()}`,
        info.gstreamer,
    ].filter(Boolean).join('\n');
    const about = new Gtk.AboutDialog({
        application,
        transient_for: window ?? null,
        program_name: 'Shotcake',
        version: info.version,
        comments: info.description,
        website: info.repository,
        website_label: 'Shotcake on GitHub',
        license: info.license,
        wrap_license: true,
        system_information: system,
        icon_name: 'com.rispeng.Shotcake',
        logo_icon_name: 'com.rispeng.Shotcake',
    });
    if (info.logo)
        about.logo = Gdk.Texture.new_from_filename(info.logo);
    about.present();
}
