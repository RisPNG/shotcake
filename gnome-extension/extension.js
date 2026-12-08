import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import {showScreenshotUI} from 'resource:///org/gnome/shell/ui/screenshot.js';

import {Capture} from './capture.js';
import {Selector} from './overlay.js';

const screenshotBinding = 'show-screenshot-ui';
const screenshotModes = Shell.ActionMode.ALL & ~Shell.ActionMode.LOGIN_SCREEN;
const shortcutModifiers = Clutter.ModifierType.SHIFT_MASK | Clutter.ModifierType.CONTROL_MASK | Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.MOD4_MASK | Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.META_MASK | Clutter.ModifierType.HYPER_MASK;

export default class Shotcake extends Extension {
    enable() {
        this.enabled = true;
        this.indicator = new PanelMenu.Button(0.5, 'Shotcake recording');
        this.indicator.add_child(new St.Icon({
            icon_name: 'media-record-symbolic',
            style_class: 'system-status-icon',
        }));
        this.indicator.menu.addAction('Stop recording', () => this.capture?.stop());
        this.indicator.menu.addAction('Shotcake settings', () => {
            try {
                Gio.Subprocess.new(['shotcake', 'settings'], Gio.SubprocessFlags.NONE);
            } catch (error) {
                Main.notifyError('Shotcake could not open settings', error.message);
            }
        });
        Main.panel.addToStatusArea(this.uuid, this.indicator);
        this.indicator.hide();

        Main.wm.setCustomKeybindingHandler(screenshotBinding, screenshotModes, (_display, _window, event) => {
            if (!Main.sessionMode.isLocked && event?.get_key_symbol() === Clutter.KEY_Print && !(event.get_state() & shortcutModifiers))
                this.show();
            else
                showScreenshotUI();
        });

        this.bus = Gio.DBusExportedObject.wrapJSObject(
            '<node><interface name="com.rispeng.Shotcake"><method name="Show"/></interface></node>',
            {Show: () => this.show()});
        this.bus.export(Gio.DBus.session, '/com/rispeng/Shotcake');
    }

    disable() {
        this.enabled = false;
        Main.wm.setCustomKeybindingHandler(screenshotBinding, screenshotModes, showScreenshotUI);
        this.bus.unexport();
        this.bus = null;
        this.selector?.close();
        this.selector = null;
        this.capture?.stop();
        this.indicator.destroy();
        this.indicator = null;
    }

    show() {
        if (!this.enabled || Main.sessionMode.isLocked || Main.sessionMode.isGreeter)
            return;
        if (this.capture) {
            this.capture.stop();
            return;
        }
        if (this.selector)
            return;

        this.selector = new Selector(result => {
            this.selector = null;
            if (result && this.enabled)
                this.save(result);
        });
    }

    async save(result) {
        const capture = new Capture();
        this.capture = capture;
        try {
            const saved = await capture.run(result, () => this.indicator?.show());
            if (saved && this.enabled) {
                const title = result.record ? 'Recording saved' : 'Screenshot saved';
                Main.notify(title, saved.copied ? saved.path : saved.path + '\nCould not copy to the clipboard.');
            }
        } catch (error) {
            if (this.enabled)
                Main.notifyError('Shotcake could not finish the capture', error.message);
        } finally {
            this.capture = null;
            this.indicator?.hide();
        }
    }
}
