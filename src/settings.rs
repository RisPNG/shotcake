use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::Serialize;

use crate::capture::{Mode, Rect};

#[derive(Serialize)]
pub(crate) struct Locations {
    pub pictures: PathBuf,
    pub videos: PathBuf,
}

fn preference(mode: Mode) -> Result<PathBuf> {
    let key = match mode {
        Mode::Screenshot => "pictures",
        Mode::Recording => "videos",
    };
    let config = dirs::config_dir().context("Could not locate the user config folder.")?;
    Ok(config.join("shotcake").join(key))
}

fn region_state(platform: &str) -> Result<PathBuf> {
    let state = dirs::state_dir().context("Could not locate the user state folder.")?;
    Ok(state
        .join("shotcake")
        .join(format!("region-{platform}.json")))
}

fn persist_preference(path: PathBuf, value: &[u8]) -> Result<()> {
    let parent = path
        .parent()
        .context("Could not locate the settings folder.")?;
    std::fs::create_dir_all(parent)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    temporary.write_all(value)?;
    temporary.as_file().sync_all()?;
    temporary.persist(path)?;
    Ok(())
}

fn default_folder(mode: Mode) -> Result<PathBuf> {
    let (configured, fallback) = match mode {
        Mode::Screenshot => (dirs::picture_dir(), "Pictures"),
        Mode::Recording => (dirs::video_dir(), "Videos"),
    };
    configured
        .or_else(|| dirs::home_dir().map(|home| home.join(fallback)))
        .context("Could not locate the default capture folder.")
}

pub(crate) fn folder(mode: Mode) -> Result<PathBuf> {
    let path = preference(mode)?;
    match std::fs::read_to_string(&path) {
        Ok(value) => match PathBuf::from(value) {
            value if value.is_absolute() => Ok(value),
            _ => bail!(
                "The capture folder in {} must be an absolute path.",
                path.display()
            ),
        },
        Err(error) if error.kind() == ErrorKind::NotFound => default_folder(mode),
        Err(error) => Err(error).with_context(|| format!("Could not read {}", path.display())),
    }
}

pub(crate) fn locations() -> Result<Locations> {
    Ok(Locations {
        pictures: folder(Mode::Screenshot)?,
        videos: folder(Mode::Recording)?,
    })
}

pub(crate) fn set_folder(mode: Mode, folder: &Path) -> Result<()> {
    if !folder.is_absolute() {
        bail!("Choose an absolute folder path.");
    }
    if folder.exists() && !folder.is_dir() {
        bail!("The selected path is not a folder.");
    }

    persist_preference(preference(mode)?, folder.display().to_string().as_bytes())
}

pub(crate) fn reset_folder(mode: Mode) -> Result<()> {
    match std::fs::remove_file(preference(mode)?) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).context("Could not reset the capture folder."),
    }
}

pub(crate) fn region(platform: &str) -> Result<Option<Rect>> {
    let path = region_state(platform)?;
    match std::fs::read(&path) {
        Ok(value) => serde_json::from_slice(&value)
            .with_context(|| format!("Invalid selection in {}", path.display())),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).with_context(|| format!("Could not read {}", path.display())),
    }
}

pub(crate) fn set_region(platform: &str, rect: Rect) -> Result<()> {
    persist_preference(region_state(platform)?, &serde_json::to_vec(&rect)?)
}
