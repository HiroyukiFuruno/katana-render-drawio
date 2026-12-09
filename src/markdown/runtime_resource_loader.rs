use crate::markdown::runtime_assets::RuntimeAsset;
use crate::markdown::{DiagramBlock, DiagramResult};
#[cfg(test)]
use std::borrow::Cow;
use std::path::Path;

pub(crate) use katana_render_support::runtime_resource_loader::LoadedResource;

#[derive(Clone, Copy)]
pub(crate) enum BundledResource {
    Drawio,
}

pub(crate) struct RuntimeResourceLoader;

impl RuntimeResourceLoader {
    pub(crate) fn diagram_error(
        block: &DiagramBlock,
        path: &Path,
        error: std::io::Error,
        kind: &str,
        download_url: &str,
        read_message: &str,
    ) -> DiagramResult {
        if error.kind() == std::io::ErrorKind::NotFound {
            return DiagramResult::NotInstalled {
                kind: kind.to_string(),
                download_url: download_url.to_string(),
                install_path: path.to_path_buf(),
            };
        }
        DiagramResult::Err {
            source: block.source.clone(),
            error: format!("{read_message}: {error}"),
        }
    }

    pub(crate) fn load(
        path: &Path,
        bundled: Option<BundledResource>,
    ) -> std::io::Result<LoadedResource> {
        katana_render_support::runtime_resource_loader::RuntimeResourceLoader::load(
            path,
            bundled.map(|BundledResource::Drawio| {
                drawio_script as katana_render_support::runtime_resource_loader::BundledScript
            }),
        )
    }

    #[cfg(test)]
    pub(crate) fn read(
        path: &Path,
        bundled: Option<BundledResource>,
    ) -> std::io::Result<Cow<'static, str>> {
        katana_render_support::runtime_resource_loader::RuntimeResourceLoader::read(
            path,
            bundled.map(|BundledResource::Drawio| {
                drawio_script as katana_render_support::runtime_resource_loader::BundledScript
            }),
        )
    }

    #[cfg(test)]
    pub(crate) fn read_file(path: &Path) -> std::io::Result<String> {
        katana_render_support::runtime_resource_loader::RuntimeResourceLoader::read_file(path)
    }
}

fn drawio_script() -> std::io::Result<&'static str> {
    let bytes = RuntimeAsset::drawio()
        .bytes()
        .map_err(std::io::Error::other)?;
    katana_render_support::runtime_resource_loader::RuntimeResourceLoader::bundled_script_text(
        bytes,
    )
}

#[cfg(test)]
mod tests {
    use super::{BundledResource, RuntimeResourceLoader, drawio_script};
    use crate::markdown::runtime_assets::RuntimeAsset;
    use crate::markdown::{DiagramBlock, DiagramKind, DiagramResult};
    use katana_render_support::runtime_resource_loader::test_support::assert_bundled_resource_shares_the_same_immutable_source;

    #[test]
    fn bundled_resources_share_the_same_immutable_source() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("missing");
        assert_bundled_resource_shares_the_same_immutable_source(&path, drawio_script)
    }

    #[test]
    fn external_bundle_file_is_read_without_using_the_bundled_route() -> std::io::Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("drawio.min.js");
        let bytes = RuntimeAsset::drawio()
            .bytes()
            .map_err(std::io::Error::other)?;
        let expected = drawio_script()?.to_owned();
        std::fs::write(&path, bytes)?;

        assert_eq!(RuntimeResourceLoader::read_file(&path)?, expected);
        assert_eq!(RuntimeResourceLoader::read(&path, None)?.as_ref(), expected);
        Ok(())
    }

    #[test]
    fn bundled_route_reads_the_packaged_drawio_script() -> std::io::Result<()> {
        let path = std::path::Path::new("missing-drawio.min.js");
        let text = RuntimeResourceLoader::read(path, Some(BundledResource::Drawio))?;
        assert!(!text.is_empty());
        Ok(())
    }

    #[test]
    fn invalid_external_bundle_is_rejected_as_non_utf8() -> std::io::Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("drawio.min.js");
        std::fs::write(&path, [0xff, 0xfe])?;

        let error = RuntimeResourceLoader::read_file(&path).expect_err("invalid UTF-8 must fail");
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
        Ok(())
    }

    #[test]
    fn diagram_error_preserves_not_installed_and_read_failure_contracts() {
        let block = DiagramBlock {
            kind: DiagramKind::DrawIo,
            source: "<mxGraphModel/>".to_owned(),
        };
        let missing = RuntimeResourceLoader::diagram_error(
            &block,
            std::path::Path::new("missing-drawio.min.js"),
            std::io::Error::from(std::io::ErrorKind::NotFound),
            "Draw.io",
            "https://example.invalid/drawio",
            "failed",
        );
        assert!(matches!(missing, DiagramResult::NotInstalled { .. }));

        let denied = RuntimeResourceLoader::diagram_error(
            &block,
            std::path::Path::new("drawio.min.js"),
            std::io::Error::from(std::io::ErrorKind::InvalidData),
            "Draw.io",
            "https://example.invalid/drawio",
            "failed",
        );
        assert!(matches!(denied, DiagramResult::Err { error, .. } if error.starts_with("failed:")));
    }
}
