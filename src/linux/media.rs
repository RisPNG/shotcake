use std::fmt::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail, ensure};
use gstreamer as gst;
use gstreamer::prelude::*;
use gstreamer_app as gst_app;
use gstreamer_video as gst_video;
use serde::Serialize;

const FPS: u64 = 30;
const FRAME_TIME: Duration = Duration::from_nanos(1_000_000_000 / FPS);
const START_TIMEOUT: Duration = Duration::from_secs(12);
const STOP_TIMEOUT: Duration = Duration::from_secs(8);
const VIDEO_ENCODER: &str = "videoconvert ! video/x-raw,format=I420 ! vp8enc deadline=1 cpu-used=6 threads=2 keyframe-max-dist=60 ! queue max-size-buffers=0 max-size-bytes=0 max-size-time=200000000 ! mux.video_0";
const RECORDING_EVENTS: &[gst::MessageType] = &[gst::MessageType::Eos, gst::MessageType::Error];

#[derive(Default)]
pub(crate) struct RecordingOptions {
    pub mic: Option<(String, bool)>,
    pub system: Option<bool>,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum RecordingPhase {
    #[default]
    Running,
    Paused,
    Stopping,
    Discarded,
}

#[derive(Clone, Copy, Default)]
struct RecordingState {
    phase: RecordingPhase,
    mic: Option<bool>,
    system: Option<bool>,
}

#[derive(Default)]
pub(crate) struct RecordingControl(Mutex<RecordingState>);

impl RecordingControl {
    pub(crate) fn command(&self, command: &str) -> bool {
        let mut state = self.0.lock().expect("Recording control lock");
        if matches!(
            state.phase,
            RecordingPhase::Stopping | RecordingPhase::Discarded
        ) {
            return false;
        }
        match command {
            "pause" => state.phase = RecordingPhase::Paused,
            "resume" => state.phase = RecordingPhase::Running,
            "" | "stop" => state.phase = RecordingPhase::Stopping,
            "discard" => state.phase = RecordingPhase::Discarded,
            "mic on" => state.mic = Some(true),
            "mic off" => state.mic = Some(false),
            "system on" => state.system = Some(true),
            "system off" => state.system = Some(false),
            _ => (),
        }
        !matches!(
            state.phase,
            RecordingPhase::Stopping | RecordingPhase::Discarded
        )
    }

    pub(crate) fn discarded(&self) -> bool {
        self.0.lock().expect("Recording control lock").phase == RecordingPhase::Discarded
    }
}

#[derive(Serialize)]
struct AudioInput {
    id: String,
    label: String,
}

#[derive(Default, Serialize)]
pub(crate) struct AudioSources {
    inputs: Vec<AudioInput>,
    system: bool,
    #[serde(skip)]
    monitor: Option<String>,
}

pub(crate) fn audio_sources() -> Result<AudioSources> {
    gst::init().context("Start GStreamer")?;
    let Some(provider) =
        gst::DeviceProviderFactory::find("pulsedeviceprovider").and_then(|factory| factory.get())
    else {
        return Ok(AudioSources::default());
    };
    if provider.start().is_err() {
        return Ok(AudioSources::default());
    }
    let devices = provider.devices();
    provider.stop();
    let default_monitor = devices
        .iter()
        .find(|device| {
            device.has_classes("Audio/Sink")
                && device
                    .properties()
                    .is_some_and(|properties| properties.get::<bool>("is-default").unwrap_or(false))
        })
        .map(|device| format!("{}.monitor", device.property::<String>("internal-name")));
    let mut sources = AudioSources::default();
    for device in devices
        .iter()
        .filter(|device| device.has_classes("Audio/Source"))
    {
        let id = device.property::<String>("internal-name");
        if id.ends_with(".monitor")
            || device.properties().is_some_and(|properties| {
                properties.get::<&str>("device.class").ok() == Some("monitor")
            })
        {
            if default_monitor.as_ref() == Some(&id) {
                sources.system = true;
                sources.monitor = Some(id);
            }
        } else {
            sources.inputs.push(AudioInput {
                id,
                label: device.display_name().to_string(),
            });
        }
    }
    sources
        .inputs
        .sort_by(|left, right| left.label.cmp(&right.label));
    Ok(sources)
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct PipeWireStream {
    pub node_id: u32,
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

struct CapturePipeline(gst::Pipeline);

impl CapturePipeline {
    fn open(
        mut description: String,
        output: &Path,
        options: Option<&RecordingOptions>,
    ) -> Result<Self> {
        gst::init().context("Start GStreamer")?;
        let monitor = if options.is_some_and(|options| options.system.is_some()) {
            Some(
                audio_sources()?
                    .monitor
                    .context("System audio is unavailable")?,
            )
        } else {
            None
        };
        if let Some(options) = options {
            description
                .push_str(" webmmux name=mux ! filesink name=destination sync=false async=false");
            if options.mic.is_some() || monitor.is_some() {
                description.push_str(" audiomixer name=mix force-live=true ignore-inactive-pads=true ! audioconvert ! audioresample ! opusenc ! queue ! mux.audio_0");
            }
            for (name, present) in [
                ("mic", options.mic.is_some()),
                ("system", monitor.is_some()),
            ] {
                if present {
                    write!(
                        description,
                        " pulsesrc name={name}_source client-name=Shotcake provide-clock=false ! queue ! audioconvert ! audioresample ! volume name={name}_volume ! mix."
                    )?;
                }
            }
        }
        let pipeline = gst::parse::launch(&description)
            .context("Create the capture pipeline. Check that the GStreamer capture plugins are installed")?
            .downcast::<gst::Pipeline>()
            .map_err(|_| anyhow!("GStreamer did not build a capture pipeline"))?;
        let output = output
            .to_str()
            .context("The capture path must be valid UTF-8")?;
        pipeline
            .by_name("destination")
            .context("The capture pipeline has no destination")?
            .set_property("location", output);
        if let Some(options) = options {
            for (name, config) in [
                (
                    "mic",
                    options
                        .mic
                        .as_ref()
                        .map(|(device, enabled)| (device.as_str(), *enabled)),
                ),
                ("system", monitor.as_deref().zip(options.system)),
            ] {
                if let Some((device, enabled)) = config {
                    pipeline
                        .by_name(&format!("{name}_source"))
                        .expect("Audio source")
                        .set_property("device", device);
                    pipeline
                        .by_name(&format!("{name}_volume"))
                        .expect("Audio volume")
                        .set_property("mute", !enabled);
                }
            }
        }
        Ok(Self(pipeline))
    }

    fn start(&self) -> Result<gst::Bus> {
        let bus = self.0.bus().context("GStreamer has no message bus")?;
        self.0
            .set_state(gst::State::Playing)
            .context("Start the capture pipeline")?;
        Ok(bus)
    }
}

impl Drop for CapturePipeline {
    fn drop(&mut self) {
        let _ = self.0.set_state(gst::State::Null);
    }
}

fn wait_for_file(bus: &gst::Bus, timeout: Duration) -> Result<()> {
    let events = [gst::MessageType::Eos, gst::MessageType::Error];
    let message = bus
        .timed_pop_filtered(
            gst::ClockTime::from_nseconds(timeout.as_nanos() as u64),
            &events,
        )
        .context("The capture did not finish in time")?;
    if let gst::MessageView::Error(error) = message.view() {
        bail!("Capture failed: {}", error.error());
    }
    Ok(())
}

fn compose_pipewire(
    streams: &[PipeWireStream],
    width: u32,
    height: u32,
    output: &Path,
    options: Option<&RecordingOptions>,
) -> Result<(CapturePipeline, Arc<AtomicBool>)> {
    let recording = options.is_some();
    ensure!(
        !streams.is_empty(),
        "No PipeWire capture stream was supplied"
    );
    ensure!(width > 0 && height > 0, "The capture has no area");
    ensure!(
        width <= 16_383 && height <= 16_383,
        "The capture canvas is too large"
    );
    for stream in streams {
        ensure!(
            stream.width > 0
                && stream.height > 0
                && stream
                    .x
                    .checked_add(stream.width)
                    .is_some_and(|right| right <= width)
                && stream
                    .y
                    .checked_add(stream.height)
                    .is_some_and(|bottom| bottom <= height),
            "A capture stream falls outside the canvas"
        );
    }

    let direct_screenshot = !recording
        && streams.len() == 1
        && streams[0].x == 0
        && streams[0].y == 0
        && streams[0].width == width
        && streams[0].height == height;
    let tail = if recording {
        VIDEO_ENCODER
    } else {
        "videoconvert ! video/x-raw,format=RGBA ! pngenc snapshot=true ! filesink name=destination sync=false"
    };
    let mut description = String::new();
    if direct_screenshot {
        let node_id = streams[0].node_id;
        write!(
            description,
            "pipewiresrc name=source0 path={node_id} client-name=Shotcake provide-clock=false ! video/x-raw ! queue max-size-buffers=2 max-size-bytes=0 max-size-time=0 leaky=downstream ! videocrop name=crop0 ! identity name=composed ! {tail}"
        )?;
    } else {
        // Live aggregation can sample the monotonic clock before the pipeline enters PLAYING.
        let start_time = if recording { "zero" } else { "first" };
        write!(
            description,
            "compositor name=desktop background=black latency=100000000 start-time-selection={start_time} max-threads=2 force-live={recording}"
        )?;
        for (index, stream) in streams.iter().enumerate() {
            write!(
                description,
                " sink_{index}::xpos={} sink_{index}::ypos={} sink_{index}::width={} sink_{index}::height={} sink_{index}::sizing-policy=keep-aspect-ratio",
                stream.x, stream.y, stream.width, stream.height,
            )?;
        }
        let format = if recording { "I420" } else { "RGBA" };
        let framerate = if recording { ",framerate=30/1" } else { "" };
        write!(
            description,
            " ! video/x-raw,format={format},width={width},height={height},pixel-aspect-ratio=1/1{framerate} ! identity name=composed ! {tail}"
        )?;
        for (index, stream) in streams.iter().enumerate() {
            write!(
                description,
                " pipewiresrc name=source{index} path={} client-name=Shotcake provide-clock=false ! video/x-raw ! queue max-size-buffers=2 max-size-bytes=0 max-size-time=0 leaky=downstream ! videocrop name=crop{index} ! videoconvert ! video/x-raw,format={format},pixel-aspect-ratio=1/1 ! desktop.sink_{index}",
                stream.node_id,
            )?;
        }
    }

    let pipeline = CapturePipeline::open(description, output, options)?;
    for index in 0..streams.len() {
        if let Some(source) = pipeline.0.by_name(&format!("source{index}"))
            && source.has_property("on-disconnect")
        {
            source.set_property_from_str("on-disconnect", "eos");
        }
        let crop = pipeline
            .0
            .by_name(&format!("crop{index}"))
            .context("The capture pipeline has no crop filter")?;
        let sink = crop
            .static_pad("sink")
            .context("The crop filter has no input pad")?;
        let previous = Mutex::new([0; 4]);
        let crop = crop.downgrade();
        sink.add_probe(gst::PadProbeType::BUFFER, move |pad, probe| {
            let Some(buffer) = probe.buffer_mut() else {
                return gst::PadProbeReturn::Ok;
            };
            let edges = if let Some((x, y, cropped_width, cropped_height)) = buffer
                .meta::<gst_video::VideoCropMeta>()
                .map(|meta| meta.rect())
                .filter(|(_, _, width, height)| *width > 0 && *height > 0)
            {
                let Some(info) = pad
                    .current_caps()
                    .and_then(|caps| gst_video::VideoInfo::from_caps(&caps).ok())
                else {
                    return gst::PadProbeReturn::Drop;
                };
                let Some(right) = x
                    .checked_add(cropped_width)
                    .and_then(|end| info.width().checked_sub(end))
                else {
                    return gst::PadProbeReturn::Drop;
                };
                let Some(bottom) = y
                    .checked_add(cropped_height)
                    .and_then(|end| info.height().checked_sub(end))
                else {
                    return gst::PadProbeReturn::Drop;
                };
                let writable = buffer.make_mut();
                if let Some(meta) = writable.meta_mut::<gst_video::VideoCropMeta>() {
                    let _ = meta.remove();
                }
                [x as i32, y as i32, right as i32, bottom as i32]
            } else {
                [0; 4]
            };
            let Ok(mut previous) = previous.lock() else {
                return gst::PadProbeReturn::Drop;
            };
            if edges != *previous
                && let Some(crop) = crop.upgrade()
            {
                for (property, value) in ["left", "top", "right", "bottom"].into_iter().zip(edges) {
                    crop.set_property(property, value);
                }
                *previous = edges;
            }
            gst::PadProbeReturn::Ok
        });
    }
    let pending = Arc::new(AtomicUsize::new(if direct_screenshot {
        0
    } else {
        streams.len()
    }));
    let desktop = pipeline.0.by_name("desktop");
    if let Some(desktop) = desktop {
        for index in 0..streams.len() {
            let input = desktop
                .static_pad(&format!("sink_{index}"))
                .context("The compositor has no display input")?;
            let pending = Arc::clone(&pending);
            input.add_probe(gst::PadProbeType::BUFFER, move |_, _| {
                pending.fetch_sub(1, Ordering::Release);
                gst::PadProbeReturn::Remove
            });
        }
    }
    let output = pipeline
        .0
        .by_name("composed")
        .and_then(|element| element.static_pad("sink"))
        .context("The capture pipeline has no composited output pad")?;
    let captured = Arc::new(AtomicBool::new(false));
    let started = Arc::clone(&captured);
    let waiting = AtomicBool::new(!direct_screenshot);
    output.add_probe(gst::PadProbeType::BUFFER, move |_, _| {
        if pending.load(Ordering::Acquire) != 0 || waiting.swap(false, Ordering::Relaxed) {
            return gst::PadProbeReturn::Drop;
        }
        started.store(true, Ordering::Release);
        gst::PadProbeReturn::Remove
    });
    Ok((pipeline, captured))
}

pub(crate) fn screenshot_pipewire(
    streams: &[PipeWireStream],
    width: u32,
    height: u32,
    output: &Path,
) -> Result<()> {
    let (pipeline, _) = compose_pipewire(streams, width, height, output, None)?;
    let bus = pipeline.start()?;
    wait_for_file(&bus, START_TIMEOUT)
}

enum RecordingFrames<'a> {
    PipeWire(Arc<AtomicBool>),
    Rgba {
        source: gst_app::AppSrc,
        frame_size: usize,
        grab: &'a mut dyn FnMut() -> Result<Vec<u8>>,
    },
}

impl CapturePipeline {
    fn record(&self, mut frames: RecordingFrames<'_>, control: &RecordingControl) -> Result<()> {
        if control.discarded() {
            return Ok(());
        }
        let bus = self.start()?;
        let started = Instant::now();
        let mut next_frame = started;
        let mut received_frame = false;
        let mut paused = false;
        let mic_volume = self.0.by_name("mic_volume");
        let system_volume = self.0.by_name("system_volume");
        let mut levels = [None, None];
        loop {
            let state = *control.0.lock().expect("Recording control lock");
            match state.phase {
                RecordingPhase::Discarded => return Ok(()),
                RecordingPhase::Stopping if received_frame => break,
                _ => (),
            }
            for ((volume, enabled), current) in
                [(&mic_volume, state.mic), (&system_volume, state.system)]
                    .into_iter()
                    .zip(&mut levels)
            {
                if let (Some(volume), Some(enabled)) = (volume, enabled)
                    && Some(enabled) != *current
                {
                    volume.set_property("mute", !enabled);
                    *current = Some(enabled);
                }
            }
            let now_paused = state.phase == RecordingPhase::Paused && received_frame;
            if paused != now_paused {
                self.0
                    .set_state(if now_paused {
                        gst::State::Paused
                    } else {
                        gst::State::Playing
                    })
                    .context(if now_paused {
                        "Pause the recording"
                    } else {
                        "Resume the recording"
                    })?;
                paused = now_paused;
                next_frame = Instant::now();
                // Shotcake 0.2.1 can start a new worker after the binary is upgraded.
                if paused && matches!(frames, RecordingFrames::Rgba { .. }) {
                    eprintln!("shotcake:paused");
                }
            }
            if !paused {
                match &mut frames {
                    RecordingFrames::PipeWire(captured) => {
                        received_frame = captured.load(Ordering::Acquire);
                    }
                    RecordingFrames::Rgba {
                        source,
                        frame_size,
                        grab,
                    } if Instant::now() >= next_frame => {
                        let pixels = match grab() {
                            Ok(pixels) => pixels,
                            Err(error) if received_frame => {
                                eprintln!(
                                    "Recording stopped because the capture source closed: {error:#}"
                                );
                                break;
                            }
                            Err(error) => return Err(error),
                        };
                        ensure!(
                            pixels.len() == *frame_size,
                            "The recording source changed size during capture"
                        );
                        let mut buffer = gst::Buffer::from_mut_slice(pixels);
                        buffer
                            .get_mut()
                            .context("Access the recording buffer")?
                            .set_duration(gst::ClockTime::from_nseconds(
                                FRAME_TIME.as_nanos() as u64
                            ));
                        match source.push_buffer(buffer) {
                            Ok(_) => received_frame = true,
                            Err(gst::FlowError::Flushing) => (),
                            Err(flow) => {
                                if let Some(message) = bus.pop_filtered(&[gst::MessageType::Error])
                                    && let gst::MessageView::Error(error) = message.view()
                                {
                                    bail!("Recording failed: {}", error.error());
                                }
                                bail!("The recording pipeline stopped accepting frames: {flow}");
                            }
                        }
                        next_frame = (next_frame + FRAME_TIME).max(Instant::now());
                    }
                    RecordingFrames::Rgba { .. } => (),
                }
            }
            let wait = match frames {
                RecordingFrames::Rgba { .. } if !paused => {
                    next_frame.saturating_duration_since(Instant::now())
                }
                _ => FRAME_TIME,
            };
            if let Some(message) = bus.timed_pop_filtered(
                gst::ClockTime::from_nseconds(wait.as_nanos() as u64),
                RECORDING_EVENTS,
            ) {
                match message.view() {
                    gst::MessageView::Error(error) => bail!("Recording failed: {}", error.error()),
                    gst::MessageView::Eos(_) => {
                        let captured = match frames {
                            RecordingFrames::PipeWire(captured) => captured.load(Ordering::Acquire),
                            RecordingFrames::Rgba { .. } => received_frame,
                        };
                        ensure!(captured, "The recording ended before any frames arrived");
                        return Ok(());
                    }
                    _ => (),
                }
            }
            if !received_frame && started.elapsed() >= START_TIMEOUT {
                bail!("No frames arrived from the capture sources");
            }
        }
        if paused {
            self.0
                .set_state(gst::State::Playing)
                .context("Resume the recording to finish it")?;
        }
        ensure!(
            self.0.send_event(gst::event::Eos::new()),
            "Stop the recording"
        );
        wait_for_file(&bus, STOP_TIMEOUT)
    }
}

pub(crate) fn record_pipewire(
    streams: &[PipeWireStream],
    width: u32,
    height: u32,
    output: &Path,
    control: &RecordingControl,
    options: &RecordingOptions,
) -> Result<()> {
    let (pipeline, captured) = compose_pipewire(streams, width, height, output, Some(options))?;
    pipeline.record(RecordingFrames::PipeWire(captured), control)
}

pub(crate) fn record_rgba<F>(
    width: u32,
    height: u32,
    output: &Path,
    control: &RecordingControl,
    options: &RecordingOptions,
    mut grab: F,
) -> Result<()>
where
    F: FnMut() -> Result<Vec<u8>>,
{
    ensure!(width > 0 && height > 0, "The recording has no area");
    ensure!(
        width <= 16_383 && height <= 16_383,
        "The recording canvas is too large"
    );
    let description = format!(
        "appsrc name=frames is-live=true do-timestamp=true format=time max-buffers=2 max-bytes=0 leaky-type=downstream caps=video/x-raw,format=RGBA,width={width},height={height},framerate={FPS}/1 ! {VIDEO_ENCODER}"
    );
    let pipeline = CapturePipeline::open(description, output, Some(options))?;
    let source = pipeline
        .0
        .by_name("frames")
        .and_then(|source| source.downcast::<gst_app::AppSrc>().ok())
        .context("The recording pipeline has no input")?;
    pipeline.record(
        RecordingFrames::Rgba {
            source,
            frame_size: width as usize * height as usize * 4,
            grab: &mut grab,
        },
        control,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recording_omits_paused_time_and_decodes_a_complete_webm() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("capture.webm");
        let (width, height) = (65, 33);
        let control = RecordingControl::default();
        let (pause, paused) = std::sync::mpsc::sync_channel(1);
        std::thread::scope(|scope| {
            let resume = &control;
            scope.spawn(move || {
                if paused.recv_timeout(Duration::from_secs(3)).is_ok() {
                    std::thread::sleep(Duration::from_secs(1));
                    resume.command("resume");
                }
            });
            let mut frame_count = 0;
            record_rgba(
                width,
                height,
                &path,
                &control,
                &RecordingOptions::default(),
                || {
                    frame_count += 1;
                    if frame_count == 3 {
                        control.command("pause");
                        pause.send(())?;
                    } else if frame_count == 8 {
                        control.command("stop");
                    }
                    Ok([220, 40, 25, 255].repeat((width * height) as usize))
                },
            )
        })?;

        let playback = gst::parse::launch(
            "filesrc name=input ! matroskademux ! vp8dec ! videoconvert ! video/x-raw,format=RGBA ! appsink name=frames max-buffers=2 sync=false",
        )?
        .downcast::<gst::Pipeline>()
        .map_err(|_| anyhow!("Expected a playback pipeline"))?;
        playback
            .by_name("input")
            .unwrap()
            .set_property("location", path.to_str().unwrap());
        let playback = CapturePipeline(playback);
        let frames = playback
            .0
            .by_name("frames")
            .unwrap()
            .downcast::<gst_app::AppSink>()
            .unwrap();
        playback.start()?;
        let sample = frames
            .try_pull_sample(gst::ClockTime::from_seconds(5))
            .context("Decode the first recorded frame")?;
        let info = gst_video::VideoInfo::from_caps(sample.caps().unwrap())?;
        assert_eq!((info.width(), info.height()), (width, height));
        let pixels = sample.buffer().unwrap().map_readable()?;
        assert!((190..=240).contains(&pixels[0]));
        assert!((20..=65).contains(&pixels[1]));
        assert!(pixels[2] < 50);
        assert_eq!(pixels[3], 255);
        let mut decoded_frames = 1;
        while let Some(sample) = frames.try_pull_sample(gst::ClockTime::from_seconds(5)) {
            let pts = sample
                .buffer()
                .and_then(|buffer| buffer.pts())
                .context("Recorded frame has no timestamp")?;
            assert!(
                pts < gst::ClockTime::from_mseconds(750),
                "Paused time reached the output: {pts}"
            );
            decoded_frames += 1;
        }
        assert!(frames.is_eos());
        assert!(decoded_frames >= 6);
        Ok(())
    }
}
