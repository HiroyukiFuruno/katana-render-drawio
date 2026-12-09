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
    use super::drawio_script;
    use katana_render_support::runtime_resource_loader::test_support::assert_bundled_resource_shares_the_same_immutable_source;

    #[test]
    fn bundled_resources_share_the_same_immutable_source() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("missing");
        assert_bundled_resource_shares_the_same_immutable_source(&path, drawio_script)
    }
}
