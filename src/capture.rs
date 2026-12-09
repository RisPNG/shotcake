use std::path::{Path, PathBuf};
use std::time::SystemTime;

use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
pub(crate) struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl std::str::FromStr for Rect {
    type Err = anyhow::Error;

    fn from_str(value: &str) -> Result<Self> {
        let coordinates: Vec<_> = value.split_ascii_whitespace().collect();
        let [x, y, width, height] = coordinates.as_slice() else {
            bail!("Region needs an origin, width, and height.");
        };
        let rect = Self {
            x: x.parse()?,
            y: y.parse()?,
            width: width.parse()?,
            height: height.parse()?,
        };
        if rect.width == 0 || rect.height == 0 {
            bail!("Select a region with a nonzero width and height.");
        }
        Ok(rect)
    }
}

#[derive(Debug)]
pub(crate) enum Target {
    Window(u32),
    Monitor(String),
    Region(Rect),
    All,
}

#[derive(Debug)]
pub(crate) struct Frame {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    Screenshot,
    Recording,
}

impl std::str::FromStr for Mode {
    type Err = anyhow::Error;

    fn from_str(value: &str) -> Result<Self> {
        match value {
            "shot" => Ok(Self::Screenshot),
            "record" => Ok(Self::Recording),
            _ => bail!("Choose shot or record."),
        }
    }
}

impl Mode {
    fn extension(self) -> &'static str {
        match self {
            Self::Screenshot => "png",
            Self::Recording => "webm",
        }
    }
}

impl std::str::FromStr for Target {
    type Err = anyhow::Error;

    fn from_str(value: &str) -> Result<Self> {
        let (kind, value) = value.split_once(' ').unwrap_or((value, ""));
        match kind {
            "all" if value.is_empty() => Ok(Self::All),
            "window" => Ok(Self::Window(value.parse()?)),
            "monitor" if !value.is_empty() => Ok(Self::Monitor(value.to_owned())),
            "region" => Ok(Self::Region(value.parse()?)),
            _ => bail!("Choose window, region, monitor, or all."),
        }
    }
}

pub(crate) enum CaptureOutcome {
    Save,
    Discard,
}

pub(crate) fn save(
    mode: Mode,
    write_capture: impl FnOnce(&Path) -> Result<CaptureOutcome>,
) -> Result<Option<PathBuf>> {
    let folder = crate::settings::folder(mode)?;
    std::fs::create_dir_all(&folder)
        .with_context(|| format!("Could not create {}", folder.display()))?;
    let partial = tempfile::Builder::new()
        .prefix(".shotcake-")
        .suffix(".part")
        .tempfile_in(&folder)
        .with_context(|| format!("Could not create a capture in {}", folder.display()))?;

    if matches!(write_capture(partial.path())?, CaptureOutcome::Discard) {
        return Ok(None);
    }
    if partial.as_file().metadata()?.len() == 0 {
        bail!("The capture produced an empty file.");
    }
    partial.as_file().sync_all()?;

    let time = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH)?;
    let filename = format!(
        "Shotcake-{}-{:09}.{}",
        time.as_secs(),
        time.subsec_nanos(),
        mode.extension()
    );
    let destination = folder.join(filename);
    partial
        .persist_noclobber(&destination)
        .map_err(|error| anyhow!(error.error))
        .with_context(|| format!("Could not save {}", destination.display()))?;
    Ok(Some(destination))
}
