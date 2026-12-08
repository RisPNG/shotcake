import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Layout from 'resource:///org/gnome/shell/ui/layout.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const DisplayOnly = GObject.registerClass(class ShotcakeDisplayOnly extends St.Widget {
    vfunc_paint(context) {
        // Mutter paints area streams to a separate framebuffer.
        const framebuffer = context.get_framebuffer();
        if (!this.excludeFromCapture || global.stage.peek_stage_views().some(view => view.get_framebuffer() === framebuffer))
            super.vfunc_paint(context);
    }
});

function button(action, label, icon) {
    const control = new St.Button({
        style_class: 'button',
        accessible_name: label,
        child: icon ? new St.Icon({icon_name: icon, icon_size: 16}) : new St.Label({text: label}),
        can_focus: true,
    });
    control.connect('clicked', action);
    return control;
}

export class RecordingToolbar {
    constructor(monitor, start, close, onAudioReady) {
        this.mic = null;
        this.micMuted = true;
        this.system = false;
        this.systemMuted = true;
        this.audioReady = false;
        this.elapsed = 0;
        this.startedAt = 0;
        this.tick = 0;

        this.actor = new DisplayOnly({layout_manager: new Clutter.BinLayout()});
        this.actor.add_constraint(new Layout.MonitorConstraint({index: monitor.index, work_area: true}));
        const column = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
            y_expand: true,
        });
        this.actor.add_child(column);

        this.controls = new St.BoxLayout({style_class: 'osd-window shotcake-recording-controls', reactive: true});
        column.add_child(this.controls);
        this.start = button(start, 'Start Recording');
        this.start.add_style_class_name('suggested-action');
        this.pause = button(() => this.togglePause(), 'Pause Recording', 'media-playback-pause-symbolic');
        this.stop = button(() => this.finish(false), 'Stop and Save', 'media-playback-stop-symbolic');
        this.stop.add_style_class_name('destructive-action');
        this.timer = new St.Label({text: '00:00:00', y_align: Clutter.ActorAlign.CENTER, style_class: 'shotcake-recording-timer'});
        this.micButton = button(() => {
            this.micMuted = !this.micMuted;
            this.capture?.send(this.micMuted ? 'mic off' : 'mic on');
            this.updateAudio();
        }, 'Mute Microphone', 'microphone-sensitivity-muted-symbolic');
        this.chooseMic = button(() => this.sources.visible = !this.sources.visible, 'Choose Microphone', 'pan-down-symbolic');
        this.systemButton = button(() => {
            this.systemMuted = !this.systemMuted;
            this.capture?.send(this.systemMuted ? 'system off' : 'system on');
            this.updateAudio();
        }, 'Mute System Audio', 'audio-volume-muted-symbolic');
        this.closeButton = button(close, 'Close Recording Controls', 'window-close-symbolic');
        this.discard = button(() => this.finish(true), 'Discard Recording', 'user-trash-symbolic');

        for (const control of [this.start, this.pause, this.stop, this.timer, this.micButton, this.chooseMic,
            this.systemButton, this.closeButton, this.discard])
            this.controls.add_child(control);
        for (const control of [this.pause, this.stop, this.discard])
            control.hide();

        this.sources = new St.ScrollView({
            style_class: 'osd-window shotcake-audio-sources',
            hscrollbar_policy: St.PolicyType.NEVER,
            overlay_scrollbars: true,
            reactive: true,
        });
        this.sourceList = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
        this.sources.set_child(this.sourceList);
        column.add_child(this.sources);
        this.sources.hide();
        this.updateAudio();

        try {
            const query = Gio.Subprocess.new(['shotcake', 'audio-sources'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            query.communicate_utf8_async(null, null, (process, result) => {
                if (!this.actor)
                    return;
                try {
                    const [, output] = process.communicate_utf8_finish(result);
                    if (!process.get_successful())
                        return;
                    const {inputs, system} = JSON.parse(output);
                    this.mic = inputs[0]?.id ?? null;
                    this.system = system;
                    const mute = button(() => {
                        this.micMuted = true;
                        this.sources.hide();
                        this.updateAudio();
                    }, 'Mute');
                    this.sourceList.add_child(mute);
                    for (const {id, label} of inputs) {
                        const source = button(() => {
                            this.mic = id;
                            this.micMuted = false;
                            this.sources.hide();
                            this.updateAudio();
                        }, label);
                        source.child.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                        this.sourceList.add_child(source);
                    }
                    this.updateAudio();
                } catch (error) {
                    console.warn(error);
                } finally {
                    this.audioReady = true;
                    onAudioReady();
                }
            });
        } catch (error) {
            console.warn(error);
            this.audioReady = true;
        }
    }

    updateAudio() {
        this.micButton.reactive = Boolean(this.mic);
        this.micButton.can_focus = Boolean(this.mic);
        this.chooseMic.reactive = Boolean(this.mic);
        this.chooseMic.can_focus = Boolean(this.mic);
        this.systemButton.reactive = this.system;
        this.systemButton.can_focus = this.system;
        this.micButton.child.icon_name = this.micMuted ? 'microphone-sensitivity-muted-symbolic' :
            'microphone-sensitivity-high-symbolic';
        this.micButton.accessible_name = this.micMuted ? 'Unmute Microphone' : 'Mute Microphone';
        this.systemButton.child.icon_name = this.systemMuted ? 'audio-volume-muted-symbolic' : 'audio-volume-high-symbolic';
        this.systemButton.accessible_name = this.systemMuted ? 'Unmute System Audio' : 'Mute System Audio';
    }

    begin(capture, outline) {
        this.capture = capture;
        this.actor.excludeFromCapture = true;
        this.start.hide();
        this.chooseMic.hide();
        this.sources.hide();
        this.closeButton.hide();
        this.discard.show();
        if (outline) {
            this.border = new DisplayOnly({style_class: 'shotcake-recording-border'});
            this.border.excludeFromCapture = true;
            this.border.set_position(outline.x, outline.y);
            this.border.set_size(outline.width, outline.height);
            Main.layoutManager.addTopChrome(this.border);
        }
    }

    running() {
        if (!this.actor || this.finishing)
            return;
        this.pause.show();
        this.stop.show();
        this.startedAt = GLib.get_monotonic_time();
        this.tick = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this.updateTimer();
            return GLib.SOURCE_CONTINUE;
        });
    }

    updateTimer() {
        const elapsed = this.elapsed + (this.startedAt ? GLib.get_monotonic_time() - this.startedAt : 0);
        const seconds = Math.floor(elapsed / 1_000_000);
        this.timer.text = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
            .map(value => String(value).padStart(2, '0')).join(':');
    }

    togglePause() {
        if (this.startedAt) {
            this.elapsed += GLib.get_monotonic_time() - this.startedAt;
            this.startedAt = 0;
            this.pause.child.icon_name = 'media-playback-start-symbolic';
            this.pause.accessible_name = 'Resume Recording';
            this.capture.send('pause');
        } else {
            this.startedAt = GLib.get_monotonic_time();
            this.pause.child.icon_name = 'media-playback-pause-symbolic';
            this.pause.accessible_name = 'Pause Recording';
            this.capture.send('resume');
        }
        this.updateTimer();
    }

    finish(discard) {
        this.finishing = true;
        if (discard) {
            this.actor.hide();
        } else {
            if (this.startedAt) {
                this.elapsed += GLib.get_monotonic_time() - this.startedAt;
                this.startedAt = 0;
                this.updateTimer();
            }
            for (const control of [this.pause, this.stop, this.micButton, this.systemButton, this.discard]) {
                control.reactive = false;
                control.can_focus = false;
            }
        }
        this.border?.hide();
        this.capture.stop(discard);
    }

    destroy() {
        if (this.tick)
            GLib.Source.remove(this.tick);
        this.border?.destroy();
        this.actor?.destroy();
        this.actor = null;
    }
}
