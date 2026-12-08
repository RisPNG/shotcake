use std::fmt::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail, ensure};
use gstreamer as gst;
use gstreamer::prelude::*;
use gstreamer_app as gst_app;
use gstreamer_video as gst_video;

const FPS: u64 = 30;
const FRAME_TIME: Duration = Duration::from_nanos(1_000_000_000 / FPS);
const START_TIMEOUT: Duration = Duration::from_secs(12);
const STOP_TIMEOUT: Duration = Duration::from_secs(8);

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
    fn open(description: &str, output: &Path) -> Result<Self> {
        gst::init().context("Start GStreamer")?;
        let pipeline = gst::parse::launch(description)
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
    recording: bool,
) -> Result<(CapturePipeline, Arc<AtomicBool>)> {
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
        "videoconvert ! video/x-raw,format=I420 ! vp8enc deadline=1 cpu-used=6 threads=2 keyframe-max-dist=60 ! webmmux ! filesink name=destination sync=false"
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
        write!(
            description,
            "compositor name=desktop background=black latency=100000000 start-time-selection=first max-threads=2 force-live={recording}"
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

    let pipeline = CapturePipeline::open(&description, output)?;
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
    let (pipeline, _) = compose_pipewire(streams, width, height, output, false)?;
    let bus = pipeline.start()?;
    wait_for_file(&bus, START_TIMEOUT)
}

pub(crate) fn record_pipewire(
    streams: &[PipeWireStream],
    width: u32,
    height: u32,
    output: &Path,
    stop: &AtomicBool,
) -> Result<()> {
    let (pipeline, captured) = compose_pipewire(streams, width, height, output, true)?;
    let bus = pipeline.start()?;
    let started = Instant::now();
    let events = [gst::MessageType::Eos, gst::MessageType::Error];
    while !stop.load(Ordering::Relaxed) {
        if let Some(message) = bus.timed_pop_filtered(gst::ClockTime::from_mseconds(100), &events) {
            match message.view() {
                gst::MessageView::Error(error) => bail!("Recording failed: {}", error.error()),
                gst::MessageView::Eos(_) => {
                    ensure!(
                        captured.load(Ordering::Acquire),
                        "The recording ended before any frames arrived"
                    );
                    return Ok(());
                }
                _ => (),
            }
        }
        if started.elapsed() >= START_TIMEOUT && !captured.load(Ordering::Acquire) {
            bail!("No frames arrived from the capture sources");
        }
    }
    ensure!(
        captured.load(Ordering::Acquire),
        "The recording stopped before any frames arrived"
    );
    ensure!(
        pipeline.0.send_event(gst::event::Eos::new()),
        "Stop the recording"
    );
    wait_for_file(&bus, STOP_TIMEOUT)
}

pub(crate) fn record_rgba<F>(
    width: u32,
    height: u32,
    output: &Path,
    stop: &AtomicBool,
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
        "appsrc name=frames is-live=true format=time max-buffers=2 leaky-type=downstream caps=video/x-raw,format=RGBA,width={width},height={height},framerate={FPS}/1 ! videoconvert ! video/x-raw,format=I420 ! vp8enc deadline=1 cpu-used=6 threads=2 keyframe-max-dist=60 ! webmmux ! filesink name=destination sync=false"
    );
    let pipeline = CapturePipeline::open(&description, output)?;
    let source = pipeline
        .0
        .by_name("frames")
        .and_then(|source| source.downcast::<gst_app::AppSrc>().ok())
        .context("The recording pipeline has no input")?;
    let bus = pipeline.start()?;
    let started = Instant::now();
    let mut next_frame_at = started;
    let mut first = true;
    let mut grab_error = None;
    while first || !stop.load(Ordering::Relaxed) {
        let captured_at = Instant::now();
        let pixels = match grab() {
            Ok(pixels) => pixels,
            Err(error) if !first => {
                grab_error = Some(error);
                break;
            }
            Err(error) => return Err(error),
        };
        ensure!(
            pixels.len() == width as usize * height as usize * 4,
            "The recording source changed size during capture"
        );
        let mut buffer = gst::Buffer::from_mut_slice(pixels);
        let data = buffer.get_mut().context("Access the recording buffer")?;
        data.set_pts(gst::ClockTime::from_nseconds(
            captured_at.duration_since(started).as_nanos() as u64,
        ));
        data.set_duration(gst::ClockTime::from_nseconds(FRAME_TIME.as_nanos() as u64));
        if source.push_buffer(buffer).is_err() {
            if let Some(message) = bus.pop_filtered(&[gst::MessageType::Error])
                && let gst::MessageView::Error(error) = message.view()
            {
                bail!("Recording failed: {}", error.error());
            }
            bail!("The recording pipeline stopped accepting frames");
        }
        first = false;
        next_frame_at = (next_frame_at + FRAME_TIME).max(Instant::now());
        thread::sleep(next_frame_at.saturating_duration_since(Instant::now()));
    }
    source
        .end_of_stream()
        .context("Stop feeding recording frames")?;
    wait_for_file(&bus, STOP_TIMEOUT)?;
    if let Some(error) = grab_error {
        eprintln!("Recording stopped because the capture source closed: {error:#}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_raw_frames_and_decodes_a_complete_webm() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("capture.webm");
        let (width, height) = (65, 33);
        let stop = AtomicBool::new(false);
        let mut frame_count = 0;
        record_rgba(width, height, &path, &stop, || {
            frame_count += 1;
            if frame_count == 6 {
                stop.store(true, Ordering::Relaxed);
            }
            Ok([220, 40, 25, 255].repeat((width * height) as usize))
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
        Ok(())
    }
}
