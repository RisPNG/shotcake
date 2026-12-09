import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Graphene from 'gi://Graphene';
import St from 'gi://St';

import * as Layout from 'resource:///org/gnome/shell/ui/layout.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RecordingToolbar} from './recording.js';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async', 'communicate_utf8_finish');
Gio._promisify(Gio.Subprocess.prototype, 'wait_check_async', 'wait_check_finish');

let regionWrite = Promise.resolve();

export class Selector {
    constructor(done) {
        this.done = done;
        this.record = false;
        this.cursor = false;
        this.target = 'region';
        this.sourcePicked = false;
        this.window = global.display.focus_window;
        this.monitors = Main.layoutManager.monitors;
        const [x, y] = global.get_pointer();
        this.monitor = this.monitors.find(rect => x >= rect.x && y >= rect.y &&
            x < rect.x + rect.width && y < rect.y + rect.height) ?? Main.layoutManager.primaryMonitor;
        this.originMonitor = this.monitor;

        this.bounds = {
            x: Math.min(...this.monitors.map(rect => rect.x)),
            y: Math.min(...this.monitors.map(rect => rect.y)),
            right: Math.max(...this.monitors.map(rect => rect.x + rect.width)),
            bottom: Math.max(...this.monitors.map(rect => rect.y + rect.height)),
        };
        this.region = {
            x: this.monitor.x + Math.round(this.monitor.width / 4),
            y: this.monitor.y + Math.round(this.monitor.height / 4),
            width: Math.round(this.monitor.width / 2),
            height: Math.round(this.monitor.height / 2),
        };

        this.root = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            reactive: true,
            can_focus: true,
            visible: false,
            width: global.stage.width,
            height: global.stage.height,
        });
        Main.layoutManager.screenshotUIGroup.add_child(this.root);

        const backdrop = new St.Widget({reactive: true});
        backdrop.add_constraint(new Clutter.BindConstraint({
            source: this.root,
            coordinate: Clutter.BindCoordinate.SIZE,
        }));
        this.root.add_child(backdrop);
        this.scrims = Array.from({length: 4}, () => new St.Widget({style_class: 'shotcake-scrim'}));
        this.outline = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'shotcake-outline',
        });
        this.outline.add_child(new St.Widget({
            style_class: 'shotcake-outline-inner',
            x_expand: true,
            y_expand: true,
        }));
        this.handles = Array.from({length: 4}, () => new St.Widget({
            style_class: 'shotcake-handle', width: 12, height: 12,
        }));
        for (const actor of [...this.scrims, this.outline, ...this.handles])
            this.root.add_child(actor);

        const anchor = new St.Widget({layout_manager: new Clutter.BinLayout()});
        anchor.add_constraint(new Layout.MonitorConstraint({index: this.monitor.index, work_area: true}));
        this.root.add_child(anchor);

        const panel = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'screenshot-ui-panel shotcake-panel',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
            y_expand: true,
            reactive: true,
        });
        anchor.add_child(panel);

        const targetRow = new St.Widget({
            layout_manager: new Clutter.BoxLayout({spacing: 8, homogeneous: true}),
        });
        this.targetButtons = new Map();
        for (const [name, label, icon] of [
            ['region', 'Selection', 'screenshot-ui-area-symbolic'],
            ['monitor', 'Screen', 'screenshot-ui-display-symbolic'],
            ['window', 'Window', 'screenshot-ui-window-symbolic'],
            ['all', 'All Displays', 'view-grid-symbolic'],
        ]) {
            const content = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'icon-label-button-container'});
            content.add_child(new St.Icon({icon_name: icon, x_align: Clutter.ActorAlign.CENTER}));
            content.add_child(new St.Label({text: label, x_align: Clutter.ActorAlign.CENTER}));
            const button = new St.Button({child: content, style_class: 'screenshot-ui-type-button', can_focus: true, accessible_name: label});
            button.connect('clicked', () => {
                this.target = name;
                this.sourcePicked = false;
                if (name === 'window')
                    this.window = this.eligibleWindows()[0];
                this.update();
            });
            targetRow.add_child(button);
            this.targetButtons.set(name, button);
        }
        panel.add_child(targetRow);

        const actions = new St.Widget({layout_manager: new Clutter.BinLayout()});
        panel.add_child(actions);
        const modes = new St.BoxLayout({
            style_class: 'screenshot-ui-shot-cast-container',
            x_align: Clutter.ActorAlign.START,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        actions.add_child(modes);
        this.modeButtons = new Map();
        for (const [label, icon, record] of [
            ['Screenshot', 'camera-photo-symbolic', false],
            ['Screen Recording', 'camera-web-symbolic', true],
        ]) {
            const button = new St.Button({
                accessible_name: label,
                child: new St.Icon({icon_name: icon}),
                style_class: 'screenshot-ui-shot-cast-button',
                can_focus: true,
            });
            button.connect('clicked', () => {
                this.record = record;
                if (record && !this.toolbar) {
                    this.toolbar = new RecordingToolbar(this.originMonitor, () => this.submit(), () => {
                        this.record = false;
                        this.update();
                        this.modeButtons.get(false).grab_key_focus();
                    }, () => this.update());
                    this.root.add_child(this.toolbar.actor);
                }
                this.update();
            });
            modes.add_child(button);
            this.modeButtons.set(record, button);
        }

        this.confirm = new St.Button({
            accessible_name: 'Take Screenshot',
            child: new St.Widget({style_class: 'screenshot-ui-capture-button-circle', x_expand: true, y_expand: true}),
            style_class: 'screenshot-ui-capture-button',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            can_focus: true,
        });
        this.confirm.connect('clicked', () => this.submit());
        actions.add_child(this.confirm);

        const options = new St.BoxLayout({
            style_class: 'shotcake-row',
            x_align: Clutter.ActorAlign.END,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        actions.add_child(options);
        this.pointer = new St.Button({
            accessible_name: 'Include Pointer',
            child: new St.Icon({icon_name: 'screenshot-ui-show-pointer-symbolic'}),
            style_class: 'screenshot-ui-show-pointer-button',
            toggle_mode: true,
            can_focus: true,
        });
        this.pointer.connect('notify::checked', () => this.cursor = this.pointer.checked);
        options.add_child(this.pointer);

        const settings = new St.Button({
            accessible_name: 'Settings',
            child: new St.Icon({icon_name: 'emblem-system-symbolic'}),
            style_class: 'screenshot-ui-show-pointer-button',
            can_focus: true,
        });
        settings.connect('clicked', () => {
            this.close();
            try {
                Gio.Subprocess.new(['shotcake', 'settings'], Gio.SubprocessFlags.NONE);
            } catch (error) {
                Main.notifyError('Shotcake could not open Settings', error.message);
            }
        });
        options.add_child(settings);

        const cancel = new St.Button({
            accessible_name: 'Close Shotcake',
            icon_name: 'preview-close-symbolic',
            style_class: 'screenshot-ui-close-button right',
            can_focus: true,
        });
        cancel.connect('clicked', () => this.close());
        cancel.add_constraint(new Clutter.BindConstraint({source: panel, coordinate: Clutter.BindCoordinate.POSITION}));
        cancel.add_constraint(new Clutter.AlignConstraint({
            source: panel,
            align_axis: Clutter.AlignAxis.Y_AXIS,
            pivot_point: new Graphene.Point({x: -1, y: 0.5}),
            factor: 0,
        }));
        cancel.add_constraint(new Clutter.AlignConstraint({
            source: panel,
            align_axis: Clutter.AlignAxis.X_AXIS,
            pivot_point: new Graphene.Point({x: 0.5, y: -1}),
            factor: 1,
        }));
        anchor.add_child(cancel);

        this.root.connect('captured-event', (_actor, event) => {
            if (!this.drag)
                return Clutter.EVENT_PROPAGATE;
            if (event.type() === Clutter.EventType.MOTION)
                return this.motion(event);
            if (event.type() === Clutter.EventType.BUTTON_RELEASE && event.get_button() === 1) {
                const previous = this.drag.rect;
                this.motion(event);
                this.drag = null;
                const {x, y, width, height} = this.region;
                if ((x !== previous.x || y !== previous.y || width !== previous.width || height !== previous.height) &&
                    this.displaysInRegion(this.region).length > 0) {
                    regionWrite = regionWrite.then(() => {
                        const command = ['shotcake', 'set-region', 'gnome', String(x), String(y), String(width), String(height)];
                        return Gio.Subprocess.new(command, Gio.SubprocessFlags.NONE).wait_check_async(null);
                    }).catch(error => console.warn(error));
                }
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this.root.connect('key-press-event', (_actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        backdrop.connect('button-press-event', (_actor, event) => this.press(event));
        backdrop.connect('motion-event', (_actor, event) => this.motion(event));
        this.monitorsSignal = Main.layoutManager.connect('monitors-changed', () => this.close());
        this.open();
    }

    async open() {
        try {
            await regionWrite;
            if (!this.root)
                return;
            const query = Gio.Subprocess.new(['shotcake', 'region', 'gnome'], Gio.SubprocessFlags.STDOUT_PIPE);
            const [output] = await query.communicate_utf8_async(null, null);
            const saved = query.get_successful() ? JSON.parse(output) : null;
            if (saved) {
                const {x, y, right, bottom} = this.bounds;
                const left = Math.max(x, saved.x);
                const top = Math.max(y, saved.y);
                const rect = {
                    x: left,
                    y: top,
                    width: Math.min(right, saved.x + saved.width) - left,
                    height: Math.min(bottom, saved.y + saved.height) - top,
                };
                if (rect.width >= 2 && rect.height >= 2 && this.displaysInRegion(rect).length > 0)
                    this.region = rect;
            }
        } catch (error) {
            console.warn(error);
        }

        if (!this.root)
            return;
        this.update();
        this.root.show();
        this.grab = Main.pushModal(this.root);
        this.confirm.grab_key_focus();
    }

    close(result = null) {
        if (!this.root)
            return;
        Main.layoutManager.disconnect(this.monitorsSignal);
        if (result?.toolbar) {
            this.root.remove_child(result.toolbar.actor);
            Main.layoutManager.addTopChrome(result.toolbar.actor);
        } else {
            this.toolbar?.destroy();
        }
        if (this.grab)
            Main.popModal(this.grab);
        this.root.destroy();
        this.root = null;
        this.done(result);
    }

    submit() {
        const rect = this.selection();
        if (!rect || (this.record && !this.toolbar.audioReady))
            return;
        const {x, y, width, height} = rect;
        if (width < 2 || height < 2)
            return;
        const window = this.target === 'window' ? this.window : null;
        const affected = this.displaysInRegion(rect);
        if (affected.length === 0)
            return;
        const scale = window ? global.display.get_monitor_scale(window.get_monitor()) :
            Math.max(...affected.map(monitor => monitor.geometry_scale));
        this.close({
            record: this.record,
            rect: {x, y, width, height},
            window,
            scale: scale || 1,
            cursor: this.cursor,
            toolbar: this.record ? this.toolbar : null,
            outline: this.record && this.target === 'region' ? rect : null,
        });
    }

    displaysInRegion({x, y, width, height}) {
        return this.monitors.filter(monitor =>
            x < monitor.x + monitor.width && x + width > monitor.x &&
            y < monitor.y + monitor.height && y + height > monitor.y);
    }

    eligibleWindows() {
        const workspace = global.workspace_manager.get_active_workspace();
        const windows = global.get_window_actors().map(actor => actor.get_meta_window()).filter(window =>
            window && !window.minimized && !window.is_skip_taskbar() && window.showing_on_its_workspace() &&
            window.located_on_workspace(workspace));
        return global.display.sort_windows_by_stacking(windows).reverse();
    }

    selection() {
        switch (this.target) {
        case 'region':
            return this.region;
        case 'monitor':
            return this.monitor;
        case 'all': {
            const {x, y, right, bottom} = this.bounds;
            return {x, y, width: right - x, height: bottom - y};
        }
        case 'window':
            return this.window?.get_frame_rect() ?? null;
        default:
            return null;
        }
    }

    press(event) {
        if (event.get_button() !== 1)
            return Clutter.EVENT_PROPAGATE;

        const [x, y] = event.get_coords().map(Math.round);
        if (this.target === 'region') {
            const rect = this.region;
            const right = rect.x + rect.width;
            const bottom = rect.y + rect.height;
            const corners = [[rect.x, rect.y], [right, rect.y], [rect.x, bottom], [right, bottom]];
            const corner = corners.findIndex(([cx, cy]) => Math.abs(cx - x) < 12 && Math.abs(cy - y) < 12);

            if (corner !== -1) {
                this.drag = {anchor: corners[3 - corner], rect};
            } else if (x >= rect.x && x <= right && y >= rect.y && y <= bottom) {
                this.drag = {move: [x - rect.x, y - rect.y], rect};
            } else {
                this.drag = {anchor: [x, y], rect};
            }
        } else {
            this.motion(event, true);
        }
        return Clutter.EVENT_STOP;
    }

    motion(event, pick = false) {
        const [x, y] = event.get_coords().map(Math.round);
        if (this.target === 'region' && this.drag) {
            const {anchor, move, rect} = this.drag;
            const bounds = this.bounds;
            if (move) {
                this.region = {
                    ...rect,
                    x: Math.min(bounds.right - rect.width, Math.max(bounds.x, x - move[0])),
                    y: Math.min(bounds.bottom - rect.height, Math.max(bounds.y, y - move[1])),
                };
            } else {
                const endX = Math.min(bounds.right, Math.max(bounds.x, x));
                const endY = Math.min(bounds.bottom, Math.max(bounds.y, y));
                const width = Math.abs(endX - anchor[0]);
                const height = Math.abs(endY - anchor[1]);
                if (width >= 2 && height >= 2)
                    this.region = {x: Math.min(endX, anchor[0]), y: Math.min(endY, anchor[1]), width, height};
            }
        } else if (this.sourcePicked && !pick) {
            return Clutter.EVENT_PROPAGATE;
        } else if (this.target === 'monitor') {
            this.monitor = this.monitors.find(rect => x >= rect.x && y >= rect.y &&
                x < rect.x + rect.width && y < rect.y + rect.height) ?? this.monitor;
            this.sourcePicked = pick;
        } else if (this.target === 'window') {
            this.window = this.eligibleWindows().find(window => {
                const rect = window.get_frame_rect();
                return x >= rect.x && y >= rect.y && x < rect.x + rect.width && y < rect.y + rect.height;
            }) ?? this.window;
            this.sourcePicked = pick;
        } else {
            return Clutter.EVENT_PROPAGATE;
        }
        this.update();
        return Clutter.EVENT_STOP;
    }

    update() {
        const rect = this.selection();
        const canCapture = !!rect && (!this.record || this.toolbar.audioReady);
        this.confirm.accessible_name = this.record ? 'Start Recording' : 'Take Screenshot';
        if (this.record)
            this.confirm.add_style_pseudo_class('cast');
        else
            this.confirm.remove_style_pseudo_class('cast');
        if (this.toolbar) {
            this.toolbar.actor.visible = this.record;
            this.toolbar.start.reactive = canCapture;
            this.toolbar.start.can_focus = canCapture;
        }
        this.confirm.reactive = canCapture;
        this.confirm.can_focus = canCapture;

        for (const [record, button] of this.modeButtons)
            button.checked = record === this.record;
        for (const [name, button] of this.targetButtons)
            button.checked = name === this.target;

        this.outline.visible = !!rect;
        for (const handle of this.handles)
            handle.visible = !!rect && this.target === 'region';

        const bounds = this.bounds;
        const box = rect ?? {x: bounds.right, y: bounds.bottom, width: 0, height: 0};
        const left = Math.max(bounds.x, box.x);
        const top = Math.max(bounds.y, box.y);
        const right = Math.min(bounds.right, box.x + box.width);
        const bottom = Math.min(bounds.bottom, box.y + box.height);
        const outer = [
            [bounds.x, bounds.y, bounds.right - bounds.x, top - bounds.y],
            [bounds.x, bottom, bounds.right - bounds.x, bounds.bottom - bottom],
            [bounds.x, top, left - bounds.x, bottom - top],
            [right, top, bounds.right - right, bottom - top],
        ];
        for (const [index, actor] of this.scrims.entries()) {
            const [x, y, width, height] = outer[index];
            actor.set_position(x, y);
            actor.set_size(Math.max(0, width), Math.max(0, height));
        }

        if (rect) {
            this.outline.set_position(rect.x, rect.y);
            this.outline.set_size(rect.width, rect.height);
            for (const [index, actor] of this.handles.entries()) {
                actor.set_position(rect.x + ((index & 1) ? rect.width : 0) - 6,
                    rect.y + ((index & 2) ? rect.height : 0) - 6);
            }
        }
    }
}
