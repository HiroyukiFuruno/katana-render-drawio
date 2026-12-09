use super::api::{DiagramKind, RenderError, Renderer};
use super::backends::DrawioRenderer;
use crate::markdown::drawio_renderer::DrawioRendererOps;
use std::path::PathBuf;

type RendererWithPath = (PathBuf, Box<dyn Renderer>);

pub struct RuntimePathResolver;

impl RuntimePathResolver {
    pub fn resolve_renderer(
        kind: DiagramKind,
        runtime_path: Option<PathBuf>,
        _plantuml_cache_dir: Option<PathBuf>,
    ) -> Result<RendererWithPath, RenderError> {
        if kind != DiagramKind::Drawio {
            return Err(RenderError::UnsupportedKind);
        }
        let env_value = if runtime_path.is_none() {
            std::env::var_os("DRAWIO_JS")
        } else {
            None
        };
        let bundled = runtime_path.is_none() && env_value.is_none();
        let path = match runtime_path {
            Some(path) => path,
            None => DrawioRendererOps::resolve_drawio_js_with_env(
                env_value,
                DrawioRendererOps::default_install_path(),
            )
            .map_err(RenderError::RuntimeResolution)?,
        };
        let renderer = if bundled {
            DrawioRenderer::with_bundled_runtime_path(path.clone())
        } else {
            DrawioRenderer::with_runtime_path(path.clone())
        };
        Ok((path, Box::new(renderer)))
    }

    pub fn resolve(
        kind: DiagramKind,
        runtime_path: Option<PathBuf>,
    ) -> Result<PathBuf, RenderError> {
        if let Some(path) = runtime_path {
            return Ok(path);
        }
        if kind != DiagramKind::Drawio {
            return Err(RenderError::UnsupportedKind);
        }
        DrawioRendererOps::resolve_drawio_js().map_err(RenderError::RuntimeResolution)
    }
}

#[cfg(test)]
mod tests {
    use super::RuntimePathResolver;
    use crate::renderer::api::{DiagramKind, RenderError};
    use std::path::PathBuf;

    #[test]
    fn explicit_drawio_runtime_path_wins_at_public_boundary() {
        let path = PathBuf::from("/tmp/drawio-runtime.js");
        assert!(matches!(
            RuntimePathResolver::resolve(DiagramKind::Drawio, Some(path.clone())),
            Ok(resolved) if resolved == path
        ));
        let resolved =
            RuntimePathResolver::resolve_renderer(DiagramKind::Drawio, Some(path.clone()), None)
                .expect("explicit Draw.io runtime path must resolve");
        assert_eq!(resolved.0, path);
    }

    #[test]
    fn unsupported_runtime_kind_is_rejected_without_drawio_path_lookup() {
        let result = RuntimePathResolver::resolve(DiagramKind::Mermaid, None);
        assert!(matches!(result, Err(RenderError::UnsupportedKind)));
        let result = RuntimePathResolver::resolve_renderer(DiagramKind::Mermaid, None, None);
        assert!(matches!(result, Err(RenderError::UnsupportedKind)));
    }

    #[test]
    fn drawio_without_explicit_path_uses_the_versioned_owner_asset() {
        use crate::markdown::drawio_renderer::DRAWIO_JS_VERSION;

        let resolved = RuntimePathResolver::resolve(DiagramKind::Drawio, None)
            .expect("Draw.io should resolve its packaged owner asset");
        assert!(resolved.ends_with(format!("vendor/drawio/{DRAWIO_JS_VERSION}/drawio.min.js")));

        let (renderer_path, _) =
            RuntimePathResolver::resolve_renderer(DiagramKind::Drawio, None, None)
                .expect("Draw.io renderer should use its packaged owner asset");
        assert_eq!(renderer_path, resolved);
    }
}
