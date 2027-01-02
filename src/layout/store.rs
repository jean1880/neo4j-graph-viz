use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, BufWriter, ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};

use super::{spacing, Kept, LayoutOptions};

const FILE_VERSION: u32 = 1;
const MAX_FILE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_REACH: f32 = 1e6;
const MIN_REST: Duration = Duration::from_secs(10);
const REST_FACTOR: u32 = 5;

/// What the layout file holds, either borrowed for writing or owned after reading.
#[derive(Serialize, Deserialize)]
struct Stored<O, L> {
    version: u32,
    options: O,
    layouts: L,
}

/// The part of the layout file that every version has.
#[derive(Deserialize)]
struct Versioned {
    version: u32,
}

/// Returns how long the rest is after a requested layout that took this long.
pub fn rest_after(took: Duration) -> Duration {
    (took * REST_FACTOR).max(MIN_REST)
}

/// The last layout for each number of dimensions, and when the next new one may be asked for.
pub struct Layouts {
    file: Option<PathBuf>,
    options: LayoutOptions,
    kept: HashMap<u8, Kept>,
    renewed: HashMap<u8, Instant>,
    rested: Option<Instant>,
    failed: Option<Instant>,
}

impl Layouts {
    /// Starts with the layouts in `file`, or with none when there is no usable file.
    pub fn open(file: Option<PathBuf>, options: LayoutOptions) -> Self {
        let kept = match file.as_deref().map(|path| read(path, &options)) {
            None | Some(Ok(None)) => HashMap::new(),
            Some(Ok(Some(kept))) => kept,
            Some(Err(e)) => {
                tracing::warn!(error = ?e, "layout file not usable; the graph is laid out from scratch");
                HashMap::new()
            }
        };
        Self {
            file,
            options,
            kept,
            renewed: HashMap::new(),
            rested: None,
            failed: None,
        }
    }

    /// Returns the last layout in this number of dimensions.
    pub fn get(&self, dimensions: u8) -> Option<&Kept> {
        self.kept.get(&dimensions)
    }

    /// Replaces the last layout, and writes the file when there is one and something changed.
    pub fn keep(&mut self, dimensions: u8, kept: Kept) {
        if self.kept.get(&dimensions) == Some(&kept) {
            return;
        }
        self.kept.insert(dimensions, kept);
        let Some(path) = &self.file else { return };
        if let Err(e) = write(path, &self.options, &self.kept) {
            tracing::warn!(error = ?e, "layout file not written; positions last until a restart");
        }
    }

    /// Returns how long requests for a new layout still have to wait.
    pub fn rest(&self) -> Option<Duration> {
        self.rested?
            .checked_duration_since(Instant::now())
            .filter(|left| !left.is_zero())
    }

    /// Starts the rest that follows a requested layout which took this long.
    pub fn start_rest(&mut self, dimensions: u8, took: Duration) {
        let now = Instant::now();
        self.renewed.insert(dimensions, now);
        self.rested = now.checked_add(rest_after(took));
    }

    /// Tells whether a requested layout was finished after `asked`.
    pub fn renewed_since(&self, dimensions: u8, asked: Instant) -> bool {
        self.renewed.get(&dimensions).is_some_and(|at| *at > asked)
    }

    /// Notes that a requested layout got no graph to lay out.
    pub fn note_failure(&mut self) {
        self.failed = Some(Instant::now());
    }

    /// Tells whether a requested layout got no graph, in any number of dimensions, after `asked`.
    pub fn failed_since(&self, asked: Instant) -> bool {
        self.failed.is_some_and(|at| at > asked)
    }
}

/// Reads the layouts made with the same options, or nothing when there is no file or the options changed.
fn read(path: &Path, options: &LayoutOptions) -> Result<Option<HashMap<u8, Kept>>> {
    let found = match fs::metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        found => found.context("cannot look at the file")?,
    };
    ensure!(found.is_file(), "not a regular file");
    ensure!(found.len() <= MAX_FILE_BYTES, "the file is too large");
    let mut text = Vec::with_capacity(found.len() as usize);
    BufReader::new(File::open(path).context("cannot open the file")?)
        .take(MAX_FILE_BYTES)
        .read_to_end(&mut text)
        .context("cannot read the file")?;

    let Versioned { version } = serde_json::from_slice(&text).context("the file is damaged")?;
    ensure!(version == FILE_VERSION, "version {version} is not known");
    let stored: Stored<LayoutOptions, HashMap<u8, Kept>> =
        serde_json::from_slice(&text).context("the file is damaged")?;
    if stored.options != *options {
        tracing::info!("the layout options changed; the graph is laid out from scratch");
        return Ok(None);
    }
    for (&dimensions, kept) in &stored.layouts {
        check(dimensions, kept, options)
            .with_context(|| format!("the {dimensions}D layout is wrong"))?;
    }
    Ok(Some(stored.layouts))
}

/// Checks that a stored layout could have been written by this server.
fn check(dimensions: u8, kept: &Kept, options: &LayoutOptions) -> Result<()> {
    ensure!(matches!(dimensions, 2 | 3), "unknown number of dimensions");
    let expected = spacing(kept.whole, options.scale, dimensions);
    ensure!(
        kept.whole > 0 && (kept.spacing - expected).abs() <= expected * 1e-3,
        "the spacing does not fit the number of nodes"
    );
    ensure!(
        kept.pull.is_finite() && kept.pull >= 0.0,
        "the link length is not usable"
    );
    let reach = kept.spacing * MAX_REACH;
    for spot in kept.spots.values() {
        ensure!(
            spot.at.iter().all(|c| c.is_finite() && c.abs() <= reach),
            "a position is out of range"
        );
        ensure!(
            dimensions == 3 || spot.at[2] == 0.0,
            "a flat position has a depth"
        );
    }
    Ok(())
}

/// Replaces the layout file in one step, so that a reader never sees half of it.
fn write(path: &Path, options: &LayoutOptions, layouts: &HashMap<u8, Kept>) -> Result<()> {
    let mut name = path.as_os_str().to_owned();
    name.push(".tmp");
    let temporary = PathBuf::from(name);
    match fs::remove_file(&temporary) {
        Err(e) if e.kind() != ErrorKind::NotFound => {
            return Err(e).context("cannot remove an old temporary file")
        }
        _ => {}
    }
    let written = fill(&temporary, options, layouts)
        .and_then(|()| fs::rename(&temporary, path).context("cannot replace the file"));
    if written.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    written
}

/// Writes the layouts to a new file and waits until they are on the disk.
fn fill(path: &Path, options: &LayoutOptions, layouts: &HashMap<u8, Kept>) -> Result<()> {
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .context("cannot create the temporary file")?;
    let mut out = BufWriter::new(file);
    let stored = Stored {
        version: FILE_VERSION,
        options,
        layouts,
    };
    serde_json::to_writer(&mut out, &stored).context("cannot write the file")?;
    let file = out.into_inner().context("cannot write the file")?;
    file.sync_all().context("cannot store the file")
}
