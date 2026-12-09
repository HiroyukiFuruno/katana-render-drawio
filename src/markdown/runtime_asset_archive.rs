use std::io::Read;
use std::sync::OnceLock;

const BROTLI_BUFFER_SIZE: usize = 4096;
pub(super) static DRAWIO_RUNTIME_ASSET_BYTES: OnceLock<Result<Vec<u8>, String>> = OnceLock::new();

#[derive(Clone, Copy)]
pub(crate) enum RuntimeAssetSource {
    Brotli {
        bytes: &'static [u8],
        cache: &'static OnceLock<Result<Vec<u8>, String>>,
    },
}

impl RuntimeAssetSource {
    pub(crate) fn bytes(&self) -> Result<&'static [u8], String> {
        match *self {
            Self::Brotli { bytes, cache } => cache
                .get_or_init(|| RuntimeAssetArchive::brotli(bytes))
                .as_ref()
                .map(Vec::as_slice)
                .map_err(Clone::clone),
        }
    }
}

pub(crate) struct RuntimeAssetArchive;

impl RuntimeAssetArchive {
    pub(crate) fn brotli(compressed: &[u8]) -> Result<Vec<u8>, String> {
        let mut decompressor =
            brotli_decompressor::Decompressor::new(compressed, BROTLI_BUFFER_SIZE);
        let mut bytes = Vec::new();
        decompressor
            .read_to_end(&mut bytes)
            .map_err(|error| error.to_string())?;
        Ok(bytes)
    }
}
