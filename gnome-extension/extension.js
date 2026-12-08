import Gio from 'gi://Gio';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Capture} from './capture.js';
import {Selector} from './overlay.js';

export default class Shotcake extends Extension {
    enable() {
        this.bus = Gio.DBusExportedObject.wrapJSObject(
            '<node><interface name="com.rispeng.Shotcake"><method name="Show"/></interface></node>',
            {Show: () => this.show()});
        this.bus.export(Gio.DBus.session, '/com/rispeng/Shotcake');
    }

    disable() {
        this.bus.unexport();
        this.bus = null;
        this.selector?.close();
        this.toolbar?.destroy();
        this.toolbar = null;
        this.capture?.stop();
    }

    show() {
        if (!this.bus || Main.sessionMode.isLocked || Main.sessionMode.isGreeter)
            return;
        if (this.capture || this.selector)
            return;

        this.selector = new Selector(result => {
            this.selector = null;
            if (result && this.bus)
                this.save(result);
        });
    }

    async save(result) {
        const capture = new Capture();
        this.capture = capture;
        this.toolbar = result.toolbar;
        try {
            this.toolbar?.begin(capture, result.outline);
            const saved = await capture.run(result, () => this.toolbar?.running());
            if (saved && this.bus && !saved.copied)
                Main.notifyError('Could not copy to the clipboard', saved.path);
        } catch (error) {
            if (this.bus)
                Main.notifyError('Shotcake could not finish the capture', error.message);
        } finally {
            this.capture = null;
            this.toolbar?.destroy();
            this.toolbar = null;
        }
    }
}
