import Gdk from 'gi://Gdk?version=4.0';
import 'gi://GdkX11?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango';
import System from 'system';

import {showSettings} from './settings.js';

Gdk.set_allowed_backends('x11');

const executable = GLib.getenv('SHOTCAKE_BIN') ?? 'shotcake';
const wantsSettings = ARGV[0] === 'settings';
const application = new Gtk.Application({
    application_id: 'com.rispeng.Shotcake',
});
const encoder = new TextEncoder();
const overlaySettlingTime = 70;
Gio._promisify(Gdk.Clipboard.prototype, 'store_async', 'store_finish');
Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async', 'read_line_finish_utf8');
Gio._promisify(Gio.Subprocess.prototype, 'wait_async', 'wait_finish');

let selector;
let toolbar;
let layout;
let region;
let outline;
let job;
let picking = false;
let clipboardHold;
let openSettingsOnActivation = false;

const captureTargets = [
    {label: 'Selection', icon: 'edit-select-all-symbolic', argument: 'region'},
    {label: 'Screen', icon: 'video-display-symbolic', argument: 'monitor'},
    {label: 'Window', icon: 'focus-windows-symbolic', argument: 'window'},
    {label: 'All Displays', icon: 'view-grid-symbolic', argument: 'all'},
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

async function copyResult(path, recording) {
    const clipboard = Gdk.Display.get_default().get_clipboard();
    const file = Gio.File.new_for_path(path);
    let provider;
    if (recording) {
        const uri = file.get_uri();
        const filePath = file.get_path();
        const files = new GObject.Value();
        files.init(Gdk.FileList.$gtype);
        files.set_boxed(Gdk.FileList.new_from_array([file]));
        provider = Gdk.ContentProvider.new_union([
            Gdk.ContentProvider.new_for_value(files),
            ...[
                ['text/uri-list', uri + '\r\n'],
                ['text/plain;charset=utf-8', filePath],
                ['text/plain', filePath],
                ['x-special/gnome-copied-files', 'copy\n' + uri],
                ['application/x-kde-cutselection', '0'],
                ['application/x-tde-urilist', uri + '\r\n\0'],
                ['application/x-tde-cutselection', '0\0'],
            ].map(([format, data]) => Gdk.ContentProvider.new_for_bytes(
                format, GLib.Bytes.new(encoder.encode(data)),
            )),
        ]);
    } else {
        const image = new GObject.Value();
        image.init(Gdk.Texture.$gtype);
        image.set_object(Gdk.Texture.new_from_file(file));
        provider = Gdk.ContentProvider.new_for_value(image);
    }
    if (!clipboard.set_content(provider))
        throw new Error('The X11 clipboard rejected the capture.');

    const cancellable = new Gio.Cancellable();
    const deadline = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000, () => {
        cancellable.cancel();
        return GLib.SOURCE_REMOVE;
    });
    try {
        await clipboard.store_async(GLib.PRIORITY_DEFAULT, cancellable);
        if (clipboardHold) {
            clipboard.disconnect(clipboardHold);
            clipboardHold = null;
            application.release();
        }
    } catch {
        if (!clipboardHold && clipboard.is_local()) {
            application.hold();
            clipboardHold = clipboard.connect('changed', () => {
                if (!clipboard.is_local()) {
                    clipboard.disconnect(clipboardHold);
                    clipboardHold = null;
                    application.release();
                }
            });
        }
    } finally {
        if (!cancellable.is_cancelled())
            GLib.source_remove(deadline);
    }
}

async function captureOutput(stream) {
    const input = new Gio.DataInputStream({base_stream: stream});
    let output = '';
    while (true) {
        const [line] = await input.read_line_async(GLib.PRIORITY_DEFAULT, null);
        if (line === null)
            return output.trim();
        if (output.length < 8192)
            output += (line + '\n').slice(0, 8192 - output.length);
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

function placeOverlay(window, edge, monitor) {
    let reposition;
    window.connect('realize', () => {
        const surface = window.get_surface();
        let placementPending = false;
        const schedulePlacement = () => {
            if (placementPending)
                return;
            placementPending = true;
            GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                placementPending = false;
                if (window.get_mapped()) {
                    try {
                        surface.get_display().sync();
                        runCommand(['x11-place', String(surface.get_xid()), edge, monitor]);
                    } catch (error) {
                        showError(error);
                    }
                }
                return GLib.SOURCE_REMOVE;
            });
        };
        reposition = schedulePlacement;
        window.connect('map', schedulePlacement);
        surface.connect('layout', schedulePlacement);
    });
    return target => {
        monitor = target;
        reposition?.();
    };
}

function settleOverlays() {
    Gdk.Display.get_default().sync();
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, overlaySettlingTime, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

function captureOverlaps(area, window) {
    return area.x < window.x + window.width && window.x < area.x + area.width
        && area.y < window.y + window.height && window.y < area.y + area.height;
}

function showRegionOutline(window, recording = false) {
    const selected = window && selector.target === 'region' ? region : null;
    if (outline && outline.region === selected && outline.recording === recording)
        return;
    if (outline) {
        outline.process.get_stdin_pipe().close(null);
        outline = null;
    }
    if (!selected)
        return;

    const style = window.get_style_context();
    const [found, color] = style.lookup_color(recording ? 'error_color' : 'accent_color');
    const {red, green, blue} = found ? color : style.get_color();
    const channels = [red, green, blue].map(value => Math.round(value * 65535));
    const {x, y, width, height} = selected;
    const process = Gio.Subprocess.new(
        [executable, 'x11-outline', ...[x, y, width, height, ...channels].map(String)],
        Gio.SubprocessFlags.STDIN_PIPE,
    );
    outline = {process, region: selected, recording};
}

function startCapture() {
    if (job || picking || !selector.confirm.sensitive)
        return;

    const recording = selector.record.active;
    const args = ['capture-x11', recording ? 'record' : 'shot', selector.target];
    let captureMonitor;
    switch (selector.target) {
    case 'window':
        args.push(String(layout.windows[selector.windows.selected].id));
        break;
    case 'region':
        args.push(...[region.x, region.y, region.width, region.height].map(String));
        break;
    case 'monitor':
        captureMonitor = layout.monitors[selector.monitors.selected].id;
        args.push(captureMonitor);
        break;
    }
    if (selector.cursor.active)
        args.push('--cursor');
    if (recording && toolbar.inputDevice)
        args.push(`--mic${toolbar.mic.active ? '' : '-muted'}=${toolbar.inputDevice}`);
    if (recording && toolbar.system.sensitive)
        args.push(toolbar.system.active ? '--system-audio' : '--system-muted');

    application.hold();
    job = {process: null, recording, elapsed: 0, started: null, finishing: false};
    selector.window.hide();
    if (recording)
        toolbar.refresh();
    showRegionOutline();
    void capture(args, recording, captureMonitor);
}

async function capture(args, recording, captureMonitor) {
    let path;
    try {
        await settleOverlays();
        if (recording && (captureMonitor || selector.target === 'region')) {
            try {
                const {monitors} = JSON.parse(runCommand(['x11-layout']));
                const captured = captureMonitor
                    ? monitors.find(monitor => monitor.id === captureMonitor)?.rect
                    : region;
                const alternate = captured && monitors.find(
                    monitor => monitor.id !== layout.active_monitor && !captureOverlaps(captured, monitor.rect),
                );
                if (alternate) {
                    const surface = toolbar.window.get_surface();
                    const occupied = JSON.parse(runCommand(['x11-window-rect', String(surface.get_xid())]));
                    if (captureOverlaps(captured, occupied)) {
                        toolbar.placeOn(alternate.id);
                        await settleOverlays();
                    }
                }
            } catch (error) {
                console.warn(error.message);
            }
        }
        let flags = Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE;
        if (recording)
            flags |= Gio.SubprocessFlags.STDIN_PIPE;
        const process = Gio.Subprocess.new([executable, ...args], flags);
        job.process = process;
        if (recording) {
            job.started = GLib.get_monotonic_time();
            toolbar.refresh();
            showRegionOutline(toolbar.window, true);
        }

        const [, output, stderr] = await Promise.all([
            process.wait_async(null),
            captureOutput(process.get_stdout_pipe()),
            captureOutput(process.get_stderr_pipe()),
        ]);
        if (!process.get_successful()) {
            const detail = stderr.split('\n').filter(line => line !== 'shotcake:paused').join('\n');
            throw new Error(detail || 'The capture failed.');
        }
        path = output;
        showRegionOutline();
        if (path) {
            await copyResult(path, recording);
            notifySaved(path, recording);
        }
    } catch (error) {
        if (!path)
            selector.window.present();
        showError(path ? new Error(`Saved to ${path}\nCould not copy to the clipboard. ${error.message}`) : error);
    } finally {
        job = null;
        if (selector.window.visible) {
            toolbar?.placeOn(layout.active_monitor);
            updateSelector();
        } else {
            toolbar?.window.destroy();
            toolbar = null;
            selector.window.destroy();
            selector = null;
        }
        application.release();
    }
}

function recordingCommand(command) {
    if (!job?.process || job.finishing)
        return false;
    try {
        job.process.get_stdin_pipe().write_all(encoder.encode(command + '\n'), null);
        return true;
    } catch (error) {
        showError(error);
        return false;
    }
}

function pickRegion() {
    selector.window.hide();
    toolbar?.window.hide();
    showRegionOutline();
    Gdk.Display.get_default().sync();
    picking = true;
    application.hold();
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
                region = JSON.parse(stdout) ?? region;
                if (stderr.trim())
                    showError(new Error(stderr.trim()));
            } catch (error) {
                showError(error);
            } finally {
                updateSelector();
                application.release();
            }
        });
    } catch (error) {
        picking = false;
        selector.window.present();
        updateSelector();
        application.release();
        showError(error);
    }
}

function updateSelector() {
    const {target, record, windows, monitors, regionButton, confirm, hint} = selector;
    windows.visible = target === 'window' && layout.windows.length > 0;
    monitors.visible = target === 'monitor' && layout.monitors.length > 1;
    regionButton.visible = target === 'region';
    regionButton.label = `Select Region (${region.width} × ${region.height})`;
    confirm.icon_name = record.active ? 'media-record-symbolic' : 'camera-photo-symbolic';
    confirm.tooltip_text = record.active ? 'Start Recording' : 'Take Screenshot';
    confirm.update_property([Gtk.AccessibleProperty.LABEL], [confirm.tooltip_text]);
    confirm.sensitive = target !== 'window' || layout.windows.length > 0;
    hint.visible = target === 'window' && !layout.windows.length;
    showRegionOutline(selector.window);

    if (record.active) {
        toolbar ??= makeRecordingToolbar();
        toolbar.refresh();
        if (!toolbar.window.visible)
            toolbar.window.present();
    } else {
        toolbar?.window.hide();
    }
}

function makeSelector() {
    const window = new Gtk.ApplicationWindow({
        application,
        title: 'Shotcake',
        icon_name: 'com.rispeng.Shotcake',
        decorated: false,
        resizable: false,
    });
    placeOverlay(window, 'bottom', layout.active_monitor);

    const panel = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 12,
        margin_top: 12,
        margin_bottom: 12,
        margin_start: 14,
        margin_end: 14,
    });
    const header = new Gtk.CenterBox();
    const title = new Gtk.Label({label: 'Shotcake'});
    title.add_css_class('heading');
    header.set_center_widget(title);
    const cancel = new Gtk.Button({icon_name: 'window-close-symbolic', tooltip_text: 'Close'});
    cancel.add_css_class('flat');
    cancel.connect('clicked', () => window.close());
    header.set_end_widget(cancel);
    panel.append(header);

    const targets = new Gtk.Box({orientation: Gtk.Orientation.HORIZONTAL, homogeneous: true});
    targets.add_css_class('linked');
    let first;
    for (const {label, icon, argument} of captureTargets) {
        const button = new Gtk.ToggleButton({active: argument === 'region'});
        if (first)
            button.set_group(first);
        else
            first = button;
        const content = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 4,
            margin_top: 6,
            margin_bottom: 6,
        });
        const image = new Gtk.Image({icon_name: icon, pixel_size: 24});
        content.append(image);
        content.append(new Gtk.Label({label}));
        button.set_child(content);
        button.update_property([Gtk.AccessibleProperty.LABEL], [label]);
        button.connect('toggled', () => {
            if (button.active) {
                selector.target = argument;
                updateSelector();
            }
        });
        targets.append(button);
    }
    panel.append(targets);

    const windows = new Gtk.DropDown({
        enable_search: true,
        model: Gtk.StringList.new(layout.windows.map(item => item.title)),
    });
    const windowLabel = new Gtk.SignalListItemFactory();
    windowLabel.connect('setup', (_, item) => item.set_child(new Gtk.Label({
        xalign: 0,
        ellipsize: Pango.EllipsizeMode.END,
        max_width_chars: 46,
    })));
    windowLabel.connect('bind', (_, item) => item.get_child().label = item.get_item().get_string());
    windows.set_factory(windowLabel);
    windows.update_property([Gtk.AccessibleProperty.LABEL], ['Window']);
    const monitors = Gtk.DropDown.new_from_strings(layout.monitors.map(
        monitor => `${monitor.id} (${monitor.rect.width} × ${monitor.rect.height})`,
    ));
    monitors.selected = layout.monitors.findIndex(monitor => monitor.id === layout.active_monitor);
    monitors.update_property([Gtk.AccessibleProperty.LABEL], ['Screen']);
    const regionButton = new Gtk.Button({label: 'Select Region'});
    regionButton.connect('clicked', pickRegion);
    const hint = new Gtk.Label({label: 'No capturable windows.'});
    hint.add_css_class('dim-label');
    panel.append(windows);
    panel.append(monitors);
    panel.append(regionButton);
    panel.append(hint);

    const actions = new Gtk.CenterBox();
    const modes = new Gtk.Box({orientation: Gtk.Orientation.HORIZONTAL});
    modes.add_css_class('linked');
    const screenshot = new Gtk.ToggleButton({
        icon_name: 'camera-photo-symbolic',
        tooltip_text: 'Screenshot mode',
        active: true,
    });
    const record = new Gtk.ToggleButton({
        icon_name: 'camera-video-symbolic',
        tooltip_text: 'Recording mode',
    });
    record.set_group(screenshot);
    record.connect('toggled', updateSelector);
    modes.append(screenshot);
    modes.append(record);
    actions.set_start_widget(modes);

    const confirm = new Gtk.Button({width_request: 48, height_request: 48});
    confirm.add_css_class('circular');
    confirm.add_css_class('suggested-action');
    confirm.connect('clicked', startCapture);
    actions.set_center_widget(confirm);

    const tools = new Gtk.Box({orientation: Gtk.Orientation.HORIZONTAL, spacing: 4});
    const cursor = new Gtk.ToggleButton({icon_name: 'input-mouse-symbolic', tooltip_text: 'Include pointer'});
    const settings = new Gtk.Button({icon_name: 'emblem-system-symbolic', tooltip_text: 'Settings'});
    settings.set_action_name('app.settings');
    tools.append(cursor);
    tools.append(settings);
    actions.set_end_widget(tools);
    panel.append(actions);

    window.set_child(panel);
    window.set_default_widget(confirm);
    window.connect('close-request', () => {
        showRegionOutline();
        toolbar?.window.destroy();
        toolbar = null;
        selector = null;
        return false;
    });
    const keys = new Gtk.EventControllerKey();
    keys.connect('key-pressed', (_controller, key) => {
        if (key !== Gdk.KEY_Escape)
            return false;
        window.close();
        return true;
    });
    window.add_controller(keys);
    return {window, screenshot, record, target: 'region', windows, monitors, regionButton, hint, confirm, cursor};
}

function makeRecordingToolbar() {
    let audio;
    try {
        audio = JSON.parse(runCommand(['audio-sources']));
    } catch (error) {
        showError(error);
        audio = {inputs: [], system: false};
    }

    const window = new Gtk.ApplicationWindow({
        application,
        title: 'Shotcake Recording',
        icon_name: 'com.rispeng.Shotcake',
        decorated: false,
        resizable: false,
    });
    const placeOn = placeOverlay(window, 'top', layout.active_monitor);
    const controls = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        spacing: 6,
        margin_top: 5,
        margin_bottom: 5,
        margin_start: 7,
        margin_end: 7,
    });
    const start = new Gtk.Button({label: 'Start', tooltip_text: 'Start Recording'});
    start.add_css_class('suggested-action');
    start.connect('clicked', startCapture);

    const pause = new Gtk.Button({tooltip_text: 'Pause Recording'});
    pause.connect('clicked', () => {
        const pausing = job.started !== null;
        if (!recordingCommand(pausing ? 'pause' : 'resume'))
            return;
        const now = GLib.get_monotonic_time();
        if (pausing)
            job.elapsed += now - job.started;
        job.started = pausing ? null : now;
        refresh();
    });

    const stop = new Gtk.Button({icon_name: 'media-playback-stop-symbolic', tooltip_text: 'Stop and Save'});
    stop.add_css_class('destructive-action');
    stop.connect('clicked', () => {
        if (recordingCommand('stop')) {
            job.finishing = true;
            if (job.started !== null)
                job.elapsed += GLib.get_monotonic_time() - job.started;
            job.started = null;
            refresh();
        }
    });
    const elapsed = new Gtk.Label({label: '00:00:00', width_chars: 8});
    elapsed.add_css_class('monospace');

    const micControls = new Gtk.Box({orientation: Gtk.Orientation.HORIZONTAL});
    micControls.add_css_class('linked');
    const mic = new Gtk.ToggleButton({sensitive: audio.inputs.length > 0});
    const sources = new Gio.Menu();
    sources.append('Mute', "win.input('')");
    for (const input of audio.inputs) {
        const item = Gio.MenuItem.new(input.label, null);
        item.set_action_and_target_value('win.input', new GLib.Variant('s', input.id));
        sources.append_item(item);
    }
    const selection = Gio.SimpleAction.new_stateful('input', new GLib.VariantType('s'), new GLib.Variant('s', ''));
    const state = {window, mic, placeOn, inputDevice: audio.inputs[0]?.id};
    selection.connect('activate', (_, value) => {
        const device = value.get_string()[0];
        if (device)
            state.inputDevice = device;
        mic.active = Boolean(device);
        selection.set_state(value);
    });
    window.add_action(selection);
    const microphoneMenu = new Gtk.MenuButton({menu_model: sources, tooltip_text: 'Microphone Input'});
    microphoneMenu.sensitive = mic.sensitive;
    mic.connect('toggled', () => {
        selection.set_state(new GLib.Variant('s', mic.active ? state.inputDevice : ''));
        recordingCommand(mic.active ? 'mic on' : 'mic off');
        refresh();
    });
    micControls.append(mic);
    micControls.append(microphoneMenu);

    const system = new Gtk.ToggleButton({sensitive: audio.system});
    system.connect('toggled', () => {
        recordingCommand(system.active ? 'system on' : 'system off');
        refresh();
    });
    state.system = system;

    const cancel = new Gtk.Button();
    cancel.connect('clicked', () => {
        if (!job) {
            selector.screenshot.active = true;
        } else if (recordingCommand('discard')) {
            job.finishing = true;
            showRegionOutline();
            window.hide();
        }
    });

    let timer;
    window.connect('map', () => {
        timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            refresh();
            return GLib.SOURCE_CONTINUE;
        });
    });
    window.connect('unmap', () => {
        GLib.source_remove(timer);
        timer = null;
    });
    window.connect('close-request', () => {
        if (job)
            stop.emit('clicked');
        else
            selector.screenshot.active = true;
        return true;
    });

    controls.append(start);
    controls.append(pause);
    controls.append(stop);
    controls.append(elapsed);
    controls.append(micControls);
    controls.append(system);
    controls.append(new Gtk.Separator({orientation: Gtk.Orientation.VERTICAL}));
    controls.append(cancel);
    window.set_child(controls);

    function refresh() {
        const active = Boolean(job?.recording);
        const finishing = active && (!job.process || job.finishing);
        const running = active && job.started !== null;
        const microseconds = active ? job.elapsed + (running ? GLib.get_monotonic_time() - job.started : 0) : 0;
        const seconds = Math.floor(microseconds / 1000000);
        elapsed.label = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
            .map(value => String(value).padStart(2, '0')).join(':');
        start.visible = !active;
        start.sensitive = selector.confirm.sensitive;
        pause.visible = active;
        pause.sensitive = !finishing;
        pause.icon_name = running ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
        pause.tooltip_text = running ? 'Pause Recording' : 'Resume Recording';
        stop.visible = active;
        stop.sensitive = !finishing;
        microphoneMenu.visible = !active;
        mic.sensitive = audio.inputs.length > 0 && !finishing;
        mic.icon_name = mic.active ? 'audio-input-microphone-symbolic' : 'microphone-disabled-symbolic';
        mic.tooltip_text = mic.active ? 'Mute Microphone' : 'Unmute Microphone';
        system.icon_name = system.active ? 'audio-volume-high-symbolic' : 'audio-volume-muted-symbolic';
        system.sensitive = audio.system && !finishing;
        system.tooltip_text = system.active ? 'Mute System Audio' : 'Unmute System Audio';
        cancel.icon_name = active ? 'user-trash-symbolic' : 'window-close-symbolic';
        cancel.sensitive = !finishing;
        cancel.tooltip_text = active ? 'Discard Recording' : 'Cancel Recording';
    }
    state.refresh = refresh;
    return state;
}

application.connect('activate', () => {
    if (openSettingsOnActivation) {
        openSettingsOnActivation = false;
        application.activate_action('settings', null);
        return;
    }
    if (job) {
        if (job.recording && !job.finishing)
            toolbar.window.present();
        return;
    }
    if (picking)
        return;
    if (selector) {
        selector.window.present();
        return;
    }
    try {
        layout = JSON.parse(runCommand(['x11-layout']));
        const {rect} = layout.monitors.find(monitor => monitor.id === layout.active_monitor);
        region = {
            x: rect.x + Math.floor(rect.width / 4),
            y: rect.y + Math.floor(rect.height / 4),
            width: Math.floor(rect.width / 2),
            height: Math.floor(rect.height / 2),
        };
        try {
            const saved = JSON.parse(runCommand(['region', 'x11']));
            if (saved) {
                const bounds = layout.bounds;
                const x = Math.max(bounds.x, saved.x);
                const y = Math.max(bounds.y, saved.y);
                const clipped = {
                    x,
                    y,
                    width: Math.min(bounds.x + bounds.width, saved.x + saved.width) - x,
                    height: Math.min(bounds.y + bounds.height, saved.y + saved.height) - y,
                };
                if (clipped.width > 0 && clipped.height > 0 &&
                    layout.monitors.some(({rect}) => captureOverlaps(clipped, rect)))
                    region = clipped;
            }
        } catch (error) {
            console.warn(error.message);
        }
        selector = makeSelector();
        updateSelector();
        selector.window.present();
    } catch (error) {
        showError(error);
    }
});

const settingsAction = Gio.SimpleAction.new('settings', null);
settingsAction.connect('activate', () => {
    showSettings(application);
    if (!job && !picking)
        selector?.window.close();
});
application.add_action(settingsAction);

const session = Gio.DBus.session;
application.add_main_option('settings', 0, GLib.OptionFlags.NONE, GLib.OptionArg.NONE, 'Open Settings', null);
application.connect('handle-local-options', (_application, options) => {
    if (!options.contains('settings'))
        return -1;
    application.register(null);
    if (application.get_is_remote()) {
        session.call_sync(application.application_id, application.get_dbus_object_path(), 'org.freedesktop.Application',
            'ActivateAction', new GLib.Variant('(sava{sv})', ['settings', [], {}]), null,
            Gio.DBusCallFlags.NO_AUTO_START, -1, null);
        return 0;
    }
    openSettingsOnActivation = true;
    return -1;
});

const [names] = session.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
    'ListNames', null, null, Gio.DBusCallFlags.NONE, -1, null).deepUnpack();
let delegated = false;
if (!names.includes(application.application_id)) {
    // Keep older recordings and clipboard owners alive until they finish.
    const legacySettings = 'com.rispeng.Shotcake.Settings';
    const previousApps = ['com.rispeng.Shotcake.X11.v0_2_1', 'com.rispeng.Shotcake.X11'];
    for (const previous of wantsSettings ? [legacySettings, ...previousApps] : [...previousApps, legacySettings]) {
        if (!names.includes(previous))
            continue;
        if (wantsSettings && previous !== legacySettings) {
            console.error('An earlier Shotcake is still running. Close its windows and copy something else before opening the new Settings.');
            System.exit(1);
        }
        if (!wantsSettings && previous === legacySettings) {
            console.error('Close the earlier Shotcake Settings window before opening the capture selector.');
            System.exit(1);
        }
        try {
            session.call_sync(previous, '/' + previous.replaceAll('.', '/'), 'org.freedesktop.Application',
                'Activate', new GLib.Variant('(a{sv})', [{}]), null, Gio.DBusCallFlags.NO_AUTO_START, -1, null);
            delegated = true;
            break;
        } catch (error) {
            if (!error.matches(Gio.DBusError, Gio.DBusError.NAME_HAS_NO_OWNER) &&
                !error.matches(Gio.DBusError, Gio.DBusError.SERVICE_UNKNOWN))
                throw error;
        }
    }
}
if (!delegated)
    System.exit(application.run(wantsSettings ? ['shotcake', '--settings'] : ['shotcake']));
