mod capture;
mod linux;
mod settings;

use std::io::BufRead;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;

use anyhow::{Context, Result, bail};

use crate::capture::{CaptureOutcome, Frame, Mode, Rect, Target};
use crate::linux::{media, x11};

const HELP: &str = "Shotcake\n\nUsage:\n  shotcake show        Open the capture selector\n  shotcake settings    Choose where captures are saved\n  shotcake about       Open About Shotcake\n  shotcake --version   Show the installed version";

fn main() {
    if let Err(error) = run() {
        eprintln!("Shotcake: {error:#}");
        std::process::exit(1);
    }
}

fn run() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();

    match args.as_slice() {
        [] | ["show"] => {
            if is_x11() {
                open_gtk("x11.js", &[])
            } else {
                let status = Command::new("gdbus")
                    .args([
                        "call",
                        "--session",
                        "--dest",
                        "org.gnome.Shell",
                        "--object-path",
                        "/com/rispeng/Shotcake",
                        "--method",
                        "com.rispeng.Shotcake.Show",
                    ])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()?;
                if !status.success() {
                    bail!("Enable the Shotcake GNOME Shell extension to open the selector.");
                }
                Ok(())
            }
        }
        ["help" | "-h" | "--help"] => {
            println!("{HELP}");
            Ok(())
        }
        ["-V" | "--version"] => {
            println!("Shotcake {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        ["settings" | "about"] if is_x11() => open_gtk("x11.js", &args),
        ["settings" | "about"] => open_gtk("settings-app.js", &args),
        ["x11"] if is_x11() => open_gtk("x11.js", &[]),
        ["x11-layout"] => {
            println!(
                "{}",
                serde_json::to_string(&x11::Desktop::connect()?.layout()?)?
            );
            Ok(())
        }
        ["x11-pick-region"] => {
            let selection = x11::pick_region()?;
            if let Some(rect) = selection
                && let Err(error) = settings::set_region("x11", rect)
            {
                eprintln!("Could not remember the selection: {error:#}");
            }
            println!("{}", serde_json::to_string(&selection)?);
            Ok(())
        }
        ["x11-window-rect", window] => {
            let rect = x11::Desktop::connect()?.window_rect(window.parse()?)?;
            println!("{}", serde_json::to_string(&rect)?);
            Ok(())
        }
        ["x11-outline", x, y, width, height, red, green, blue] => x11::Desktop::connect()?
            .outline_region(
                Rect {
                    x: x.parse()?,
                    y: y.parse()?,
                    width: width.parse()?,
                    height: height.parse()?,
                },
                [red.parse()?, green.parse()?, blue.parse()?],
            ),
        [
            "x11-place",
            window,
            position @ ("bottom" | "top"),
            monitor @ ..,
        ] if monitor.len() <= 1 => x11::Desktop::connect()?.place_window(
            window.parse()?,
            monitor.first().copied(),
            *position == "top",
        ),
        ["audio-sources"] => {
            println!("{}", serde_json::to_string(&media::audio_sources()?)?);
            Ok(())
        }
        ["locations"] => {
            println!("{}", serde_json::to_string(&settings::locations()?)?);
            Ok(())
        }
        ["set-folder", mode, folder] => settings::set_folder(mode.parse()?, Path::new(folder)),
        ["reset-folder", mode] => settings::reset_folder(mode.parse()?),
        ["region", platform @ ("x11" | "gnome")] => {
            println!("{}", serde_json::to_string(&settings::region(platform)?)?);
            Ok(())
        }
        ["set-region", platform @ ("x11" | "gnome"), coordinates @ ..] => {
            settings::set_region(platform, coordinates.join(" ").parse()?)
        }
        ["capture-x11", mode, target @ ..] if !target.is_empty() => {
            let mode = mode.parse()?;
            let (target, cursor, options) = capture_options(target)?;
            if let Some(path) = capture_x11(mode, target.join(" ").parse()?, cursor, &options)? {
                println!("{}", path.display());
            }
            Ok(())
        }
        ["capture-pipewire", mode, width, height, sources @ ..] if !sources.is_empty() => {
            let mode = mode.parse()?;
            let (sources, _, options) = capture_options(sources)?;
            if let Some(path) =
                capture_pipewire(mode, width.parse()?, height.parse()?, sources, &options)?
            {
                println!("{}", path.display());
            }
            Ok(())
        }
        _ => bail!("Unknown command. Run shotcake --help."),
    }
}

fn is_x11() -> bool {
    match std::env::var("XDG_SESSION_TYPE").as_deref() {
        Ok("x11") => true,
        Ok("wayland") => false,
        _ => std::env::var_os("DISPLAY").is_some() && std::env::var_os("WAYLAND_DISPLAY").is_none(),
    }
}

fn open_gtk(script: &str, arguments: &[&str]) -> Result<()> {
    let exe = std::env::current_exe()?;
    let share = exe
        .ancestors()
        .nth(2)
        .context("Could not locate the installation prefix.")?
        .join("share");
    let installed_script = share.join("shotcake/ui").join(script);
    let source = Path::new(env!("CARGO_MANIFEST_DIR"));
    let (path, logo) = if installed_script.is_file() {
        (
            installed_script,
            share.join("icons/hicolor/512x512/apps/com.rispeng.Shotcake.png"),
        )
    } else {
        (
            source.join("ui").join(script),
            source.join("assets/shotcake.png"),
        )
    };
    let path = std::env::var_os("SHOTCAKE_UI_DIR")
        .map(|dir| PathBuf::from(dir).join(script))
        .unwrap_or(path);
    let about = serde_json::json!({
        "version": env!("CARGO_PKG_VERSION"),
        "description": env!("CARGO_PKG_DESCRIPTION"),
        "repository": env!("CARGO_PKG_REPOSITORY"),
        "license": include_str!("../LICENSE"),
        "architecture": std::env::consts::ARCH,
        "gstreamer": gstreamer::version_string().as_str(),
        "logo": logo.is_file().then_some(logo),
    });
    let error = Command::new("gjs")
        .arg("-m")
        .arg(&path)
        .args(arguments)
        .env("SHOTCAKE_BIN", exe)
        .env("SHOTCAKE_ABOUT", about.to_string())
        .exec();
    Err(error).with_context(|| format!("Could not start {}", path.display()))
}

fn recording_control() -> Result<Arc<media::RecordingControl>> {
    let control = Arc::new(media::RecordingControl::default());
    let mut signals = signal_hook::iterator::Signals::new([
        signal_hook::consts::SIGINT,
        signal_hook::consts::SIGTERM,
    ])?;
    let on_signal = Arc::clone(&control);
    std::thread::spawn(move || {
        if signals.forever().next().is_some() {
            on_signal.command("stop");
        }
    });
    let on_input = Arc::clone(&control);
    std::thread::spawn(move || {
        for line in std::io::stdin()
            .lock()
            .lines()
            .map_while(std::io::Result::ok)
        {
            if !on_input.command(line.trim()) {
                return;
            }
        }
        on_input.command("stop");
    });
    Ok(control)
}

fn capture_options<'a>(
    arguments: &'a [&'a str],
) -> Result<(&'a [&'a str], bool, media::RecordingOptions)> {
    let option_index = arguments.iter().position(|arg| arg.starts_with("--"));
    let (target, flags) = arguments.split_at(option_index.unwrap_or(arguments.len()));
    let mut cursor = false;
    let mut options = media::RecordingOptions::default();
    for flag in flags {
        match *flag {
            "--cursor" => cursor = true,
            "--system-audio" => options.system = Some(true),
            "--system-muted" => options.system = Some(false),
            flag => {
                if let Some(device) = flag.strip_prefix("--mic=") {
                    options.mic = Some((device.to_owned(), true));
                } else if let Some(device) = flag.strip_prefix("--mic-muted=") {
                    options.mic = Some((device.to_owned(), false));
                } else {
                    bail!("Unknown capture option: {flag}");
                }
            }
        }
    }
    Ok((target, cursor, options))
}

fn capture_x11(
    mode: Mode,
    target: Target,
    cursor: bool,
    options: &media::RecordingOptions,
) -> Result<Option<PathBuf>> {
    let desktop = x11::Desktop::connect()?;
    capture::save(mode, |output| match mode {
        Mode::Screenshot => {
            let Frame {
                width,
                height,
                pixels,
            } = desktop.grab(target, cursor)?;
            let mut encoder = png::Encoder::new(std::fs::File::create(output)?, width, height);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header()?;
            writer.write_image_data(&pixels)?;
            writer.finish()?;
            Ok(CaptureOutcome::Save)
        }
        Mode::Recording => {
            let control = recording_control()?;
            let mut source = desktop.source(target, cursor)?;
            let first = source.frame()?;
            let (width, height) = (first.width, first.height);
            let mut first = Some(first);
            let captured = media::record_rgba(width, height, output, &control, options, || {
                let frame = match first.take() {
                    Some(frame) => frame,
                    None => source.frame()?,
                };
                if (frame.width, frame.height) != (width, height) {
                    bail!("The recording source changed size.");
                }
                Ok(frame.pixels)
            });
            if control.discarded() {
                Ok(CaptureOutcome::Discard)
            } else {
                captured.map(|()| CaptureOutcome::Save)
            }
        }
    })
}

fn capture_pipewire(
    mode: Mode,
    width: u32,
    height: u32,
    sources: &[&str],
    options: &media::RecordingOptions,
) -> Result<Option<PathBuf>> {
    if width == 0 || height == 0 || width > 32_768 || height > 32_768 {
        bail!("Invalid capture dimensions.");
    }
    let mut streams = Vec::with_capacity(sources.len());
    for source in sources {
        let parts: Vec<_> = source.split(':').collect();
        let [node, x, y, w, h] = parts.as_slice() else {
            bail!("The compositor sent an invalid capture source.");
        };
        let stream = media::PipeWireStream {
            node_id: node.parse()?,
            x: x.parse()?,
            y: y.parse()?,
            width: w.parse()?,
            height: h.parse()?,
        };
        if stream.width == 0
            || stream.height == 0
            || stream.x.saturating_add(stream.width) > width
            || stream.y.saturating_add(stream.height) > height
        {
            bail!("The compositor sent a source outside the capture area.");
        }
        streams.push(stream);
    }

    capture::save(mode, |output| match mode {
        Mode::Screenshot => {
            media::screenshot_pipewire(&streams, width, height, output)?;
            Ok(CaptureOutcome::Save)
        }
        Mode::Recording => {
            let control = recording_control()?;
            let captured =
                media::record_pipewire(&streams, width, height, output, &control, options);
            if control.discarded() {
                Ok(CaptureOutcome::Discard)
            } else {
                captured.map(|()| CaptureOutcome::Save)
            }
        }
    })
}
