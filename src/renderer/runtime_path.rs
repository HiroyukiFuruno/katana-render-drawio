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
