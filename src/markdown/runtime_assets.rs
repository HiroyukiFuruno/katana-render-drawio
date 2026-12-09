use crate::markdown::runtime_asset_archive::{self, RuntimeAssetSource};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static RUNTIME_ASSET_WRITE_SEQUENCE: AtomicU64 = AtomicU64::new(1);

pub const DRAWIO_JS_VERSION: &str = "32.8.0";
pub const DRAWIO_JS_CHECKSUM: &str =
    "c765b97e8ecb6474892cc0bb924b5482424160caf09a62fd98a1f6be72b3157a";
pub const DRAWIO_DOWNLOAD_URL: &str = "https://github.com/jgraph/drawio/releases/tag/v32.8.0";

pub(crate) struct RuntimeAsset {
    kind: &'static str,
    version: &'static str,
    filename: &'static str,
    source: RuntimeAssetSource,
}

impl RuntimeAsset {
    pub(crate) fn drawio() -> Self {
        Self {
            kind: "drawio",
            version: DRAWIO_JS_VERSION,
            filename: "drawio.min.js",
            source: RuntimeAssetSource::Brotli {
                bytes: katana_render_drawio_assets::DRAWIO_RUNTIME_BROTLI,
                cache: &runtime_asset_archive::DRAWIO_RUNTIME_ASSET_BYTES,
            },
        }
    }

    pub(crate) fn materialized_path(&self) -> PathBuf {
        std::env::temp_dir()
            .join("katana-render-runtime")
            .join("vendor")
            .join(self.kind)
            .join(self.version)
            .join(self.filename)
    }

    pub(crate) fn materialize_at(&self, path: PathBuf) -> Result<PathBuf, String> {
        if self.exists_with_same_bytes(&path)? {
            return Ok(path);
        }
        let Some(parent) = path.parent() else {
            return Err(format!("{} runtime asset path has no parent", self.kind));
        };
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        let temp_path = parent.join(format!(
            ".{}.{}.tmp",
            self.filename,
            RUNTIME_ASSET_WRITE_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::write(&temp_path, self.bytes()?).map_err(|error| error.to_string())?;
        std::fs::rename(&temp_path, &path).map_err(|error| error.to_string())?;
        Ok(path)
    }

    pub(crate) fn bytes(&self) -> Result<&'static [u8], String> {
        self.source.bytes()
    }

    fn exists_with_same_bytes(&self, path: &Path) -> Result<bool, String> {
        match std::fs::read(path) {
            Ok(existing) => Ok(existing == self.bytes()?),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error.to_string()),
        }
    }
}
