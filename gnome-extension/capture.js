import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

for (const [prototype, method, finish] of [
    [Gio.DBusConnection.prototype, 'call', 'call_finish'],
    [Gio.File.prototype, 'load_bytes_async', 'load_bytes_finish'],
    [Gio.OutputStream.prototype, 'splice_async', 'splice_finish'],
    [Gio.OutputStream.prototype, 'write_all_async', 'write_all_finish'],
    [Gio.Subprocess.prototype, 'wait_async', 'wait_finish'],
])
    Gio._promisify(prototype, method, finish);

const screenCast = 'org.gnome.Mutter.ScreenCast';
const sessionInterface = screenCast + '.Session';
const streamInterface = screenCast + '.Stream';

export class Capture {
    child = null;
    stopping = false;

    commands = Promise.resolve();
    discarded = false;

    send(command) {
        const child = this.child;
        if (!child)
            return;
        const bytes = new TextEncoder().encode(`${command}\n`);
        this.commands = this.commands.then(() =>
            child.get_stdin_pipe().write_all_async(bytes, GLib.PRIORITY_DEFAULT, null)
        ).catch(error => {
            if (!error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.BROKEN_PIPE))
                console.warn(error);
        });
    }

    stop(discard = false) {
        if (this.stopping)
            return;
        this.stopping = true;
        this.discarded = discard;
        this.send(discard ? 'discard' : 'stop');
    }

    async run(target, onRecording) {
        const bus = Gio.DBus.session;
        const [session] = (await bus.call(
            screenCast, '/org/gnome/Mutter/ScreenCast', screenCast, 'CreateSession',
            new GLib.Variant('(a{sv})', [{}]), null, Gio.DBusCallFlags.NONE, 10000, null)).deepUnpack();
        let nodeSignal = 0;
        let nodeTimeout = 0;
        let closedSignal = 0;
        let initialPaint = 0;
        let sessionClosed = false;

        try {
            const {record, rect, window, scale, cursor, toolbar} = target;
            const properties = {
                'is-recording': new GLib.Variant('b', record),
                'cursor-mode': new GLib.Variant('u', cursor ? 1 : 0),
            };
            if (window)
                properties['window-id'] = new GLib.Variant('t', window.get_id());

            const [stream] = (await bus.call(screenCast, session, sessionInterface,
                window ? 'RecordWindow' : 'RecordArea',
                window ? new GLib.Variant('(a{sv})', [properties]) :
                    new GLib.Variant('(iiiia{sv})', [rect.x, rect.y, rect.width, rect.height, properties]),
                null, Gio.DBusCallFlags.NONE, 10000, null)).deepUnpack();

            closedSignal = bus.signal_subscribe(screenCast, sessionInterface, 'Closed', session,
                null, Gio.DBusSignalFlags.NONE, () => {
                    sessionClosed = true;
                    this.stop();
                });

            const node = await new Promise((resolve, reject) => {
                nodeSignal = bus.signal_subscribe(screenCast, streamInterface, 'PipeWireStreamAdded', stream,
                    null, Gio.DBusSignalFlags.NONE, (_connection, _sender, _path, _interface, _name, parameters) => {
                        resolve(parameters.deepUnpack()[0]);
                    });
                nodeTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10000, () => {
                    nodeTimeout = 0;
                    reject(new Error('Mutter did not provide a PipeWire stream.'));
                    return GLib.SOURCE_REMOVE;
                });
                bus.call(screenCast, session, sessionInterface, 'Start', null, null,
                    Gio.DBusCallFlags.NONE, 10000, null).catch(reject);
            });

            if (this.stopping)
                return null;

            const width = Math.round(rect.width * scale);
            const height = Math.round(rect.height * scale);
            const flags = Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE |
                (record ? Gio.SubprocessFlags.STDIN_PIPE : Gio.SubprocessFlags.NONE);
            const args = ['shotcake', 'capture-pipewire', record ? 'record' : 'shot',
                String(width), String(height), `${node}:0:0:${width}:${height}`];
            if (toolbar?.mic)
                args.push(`${toolbar.micMuted ? '--mic-muted=' : '--mic='}${toolbar.mic}`);
            if (toolbar?.system)
                args.push(toolbar.systemMuted ? '--system-muted' : '--system-audio');
            const child = Gio.Subprocess.new(args, flags);
            if (record) {
                this.child = child;
                onRecording();
            }

            // A static stage may have no frame scheduled when PipeWire connects.
            let initialPaints = 0;
            initialPaint = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 140, () => {
                global.stage.queue_redraw();
                if (++initialPaints < 8)
                    return GLib.SOURCE_CONTINUE;
                initialPaint = 0;
                return GLib.SOURCE_REMOVE;
            });

            const stdout = Gio.MemoryOutputStream.new_resizable();
            const stderr = Gio.MemoryOutputStream.new_resizable();
            const spliceFlags = Gio.OutputStreamSpliceFlags.CLOSE_SOURCE | Gio.OutputStreamSpliceFlags.CLOSE_TARGET;
            await Promise.all([
                stdout.splice_async(child.get_stdout_pipe(), spliceFlags, GLib.PRIORITY_DEFAULT, null),
                stderr.splice_async(child.get_stderr_pipe(), spliceFlags, GLib.PRIORITY_DEFAULT, null),
                child.wait_async(null),
            ]);
            this.child = null;

            const decoder = new TextDecoder();
            if (!child.get_successful())
                throw new Error(decoder.decode(stderr.steal_as_bytes().toArray()).trim() || 'The recorder exited before saving a file.');

            if (this.discarded)
                return null;

            const path = decoder.decode(stdout.steal_as_bytes().toArray()).trim();
            if (!GLib.path_is_absolute(path))
                throw new Error('Shotcake returned no saved file.');

            const file = Gio.File.new_for_path(path);
            try {
                const bytes = record ? new GLib.Bytes(new TextEncoder().encode(file.get_uri() + '\r\n')) :
                    (await file.load_bytes_async(null))[0];
                St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, record ? 'text/uri-list' : 'image/png', bytes);
                return {path, copied: true};
            } catch (error) {
                console.warn(error);
                return {path, copied: false};
            }
        } finally {
            this.child = null;
            if (initialPaint)
                GLib.Source.remove(initialPaint);
            if (nodeTimeout)
                GLib.Source.remove(nodeTimeout);
            if (nodeSignal)
                bus.signal_unsubscribe(nodeSignal);
            if (closedSignal)
                bus.signal_unsubscribe(closedSignal);
            if (!sessionClosed) {
                try {
                    await bus.call(screenCast, session, sessionInterface, 'Stop', null, null,
                        Gio.DBusCallFlags.NONE, 10000, null);
                } catch (error) {
                    console.warn(error);
                }
            }
        }
    }
}
