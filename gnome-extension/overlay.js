import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Layout from 'resource:///org/gnome/shell/ui/layout.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export class Selector {
    constructor(done) {
        this.done = done;
        this.record = false;
        this.target = 'region';
        this.sourcePicked = false;
        this.window = global.display.focus_window;
        this.monitors = Main.layoutManager.monitors;
        const [x, y] = global.get_pointer();
        this.monitor = this.monitors.find(rect => x >= rect.x && y >= rect.y &&
            x < rect.x + rect.width && y < rect.y + rect.height) ?? Main.layoutManager.primaryMonitor;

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

        this.root = new St.Widget({layout_manager: new Clutter.FixedLayout(), reactive: true, can_focus: true});
        this.root.add_constraint(new Clutter.BindConstraint({
            source: global.stage,
            coordinate: Clutter.BindCoordinate.SIZE,
        }));
        Main.uiGroup.add_child(this.root);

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
            reactive: true,
        });
        anchor.add_child(panel);

        const modeRow = new St.BoxLayout({style_class: 'shotcake-row', x_align: Clutter.ActorAlign.CENTER});
        this.modeButtons = new Map();
        for (const [label, record] of [['Screenshot', false], ['Record', true]]) {
            const button = new St.Button({label, style_class: 'button', can_focus: true});
            button.connect('clicked', () => {
                this.record = record;
                this.update();
            });
            modeRow.add_child(button);
            this.modeButtons.set(record, button);
        }
        panel.add_child(modeRow);

        const targetRow = new St.BoxLayout({style_class: 'shotcake-row', x_align: Clutter.ActorAlign.CENTER});
        this.targetButtons = new Map();
        for (const [name, label] of [['window', 'Window'], ['region', 'Region'], ['monitor', 'Monitor'], ['all', 'All Displays']]) {
            const button = new St.Button({label, style_class: 'button', can_focus: true});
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

        const actions = new St.BoxLayout({style_class: 'shotcake-row', x_align: Clutter.ActorAlign.CENTER});
        const cancel = new St.Button({label: 'Cancel', style_class: 'button', can_focus: true});
        cancel.connect('clicked', () => this.close());
        this.confirm = new St.Button({style_class: 'button suggested-action', can_focus: true});
        this.confirm.connect('clicked', () => this.submit());
        actions.add_child(cancel);
        actions.add_child(this.confirm);
        panel.add_child(actions);

        this.root.connect('key-press-event', (_actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        backdrop.connect('button-press-event', (_actor, event) => this.press(event));
        backdrop.connect('motion-event', (_actor, event) => this.motion(event));
        backdrop.connect('button-release-event', (_actor, event) => {
            if (event.get_button() !== 1)
                return Clutter.EVENT_PROPAGATE;
            if (this.drag)
                this.motion(event);
            this.drag = null;
            return Clutter.EVENT_STOP;
        });

        this.monitorsSignal = Main.layoutManager.connect('monitors-changed', () => this.close());
        this.update();
        this.grab = Main.pushModal(this.root);
        this.confirm.grab_key_focus();
    }

    close(result = null) {
        if (!this.root)
            return;
        Main.layoutManager.disconnect(this.monitorsSignal);
        if (this.grab)
            Main.popModal(this.grab);
        this.root.destroy();
        this.root = null;
        this.done(result);
    }

    submit() {
        const rect = this.selection();
        if (!rect)
            return;
        const {x, y, width, height} = rect;
        if (width < 2 || height < 2)
            return;
        const window = this.target === 'window' ? this.window : null;
        const affected = this.monitors.filter(monitor =>
            x < monitor.x + monitor.width && x + width > monitor.x &&
            y < monitor.y + monitor.height && y + height > monitor.y);
        if (affected.length === 0)
            return;
        const scale = window ? global.display.get_monitor_scale(window.get_monitor()) :
            Math.max(...affected.map(monitor => monitor.geometry_scale));
        this.close({record: this.record, rect: {x, y, width, height}, window, scale: scale || 1});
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
        this.confirm.label = this.record ? 'Start Recording' : 'Take Screenshot';
        this.confirm.reactive = !!rect;
        this.confirm.can_focus = !!rect;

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
