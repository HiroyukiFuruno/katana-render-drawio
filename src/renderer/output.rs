use super::api::{
    RenderDiagnostics, RenderError, RenderInput, RenderOutput, RendererProfile, RuntimeVersion,
};
use super::fingerprint::CacheFingerprintOps;
use super::metadata::SvgMetadataOps;
use super::runtime::RuntimeDescriptor;
use crate::markdown::DiagramResult;

fn into_support_result(result: DiagramResult) -> katana_render_support::legacy::DiagramResult {
    match result {
        DiagramResult::Ok(svg) => katana_render_support::legacy::DiagramResult::Ok(svg),
        DiagramResult::OkPng(bytes) => katana_render_support::legacy::DiagramResult::OkPng(bytes),
        DiagramResult::RawCode { source, warning } =>
            katana_render_support::legacy::DiagramResult::RawCode { source, warning },
        DiagramResult::Err { source, error } =>
            katana_render_support::legacy::DiagramResult::Err { source, error },
        DiagramResult::CommandNotFound {
            tool_name,
            install_hint,
            source,
        } => katana_render_support::legacy::DiagramResult::CommandNotFound {
            tool_name,
            install_hint,
            source,
        },
        DiagramResult::NotInstalled {
            kind,
            download_url,
            install_path,
        } => katana_render_support::legacy::DiagramResult::NotInstalled {
            kind,
            download_url,
            install_path,
        },
    }
}

pub(super) struct RenderOutputFactory;

impl RenderOutputFactory {
    pub(super) fn bind_resource(output: RenderOutput, digest: Option<&str>) -> RenderOutput {
        katana_render_support::output::RenderOutputFactory::bind_resource(output, digest)
    }

    pub(super) fn from_diagram_result(
        input: &RenderInput,
        result: DiagramResult,
        runtime: RuntimeDescriptor,
    ) -> Result<RenderOutput, RenderError> {
        katana_render_support::output::RenderOutputFactory::from_diagram_result(
            input,
            into_support_result(result),
            katana_render_support::runtime::RuntimeDescriptor {
                name: runtime.name,
                version: runtime.version,
                checksum: runtime.checksum,
                profile_id: runtime.profile_id,
            },
            env!("CARGO_PKG_VERSION"),
            include_str!("runtime-bundles.sha256"),
        )
    }

    pub(super) fn from_raw_string(
        input: &RenderInput,
        source: String,
        error: String,
        runtime: RuntimeDescriptor,
    ) -> RenderOutput {
        tracing::warn!("{}", error);
        Self::from_raw_output(
            input,
            source,
            runtime,
            RenderDiagnostics {
                warnings: Vec::new(),
                errors: vec![error],
            },
        )
    }

    fn from_raw_code(
        input: &RenderInput,
        source: String,
        warning: String,
        runtime: RuntimeDescriptor,
    ) -> RenderOutput {
        tracing::warn!("{}", warning);
        let warning_key = format!("warning:{warning}");
        let output = Self::from_raw_output(
            input,
            Self::raw_code_block(&source),
            runtime,
            RenderDiagnostics {
                warnings: vec![warning],
                errors: Vec::new(),
            },
        );
        Self::bind_resource(output, Some(&warning_key))
    }

    fn from_raw_output(
        input: &RenderInput,
        source: String,
        runtime: RuntimeDescriptor,
        diagnostics: RenderDiagnostics,
    ) -> RenderOutput {
        RenderOutput {
            cache_fingerprint: CacheFingerprintOps::render(
                input,
                runtime.version,
                runtime.checksum,
            ),
            svg: source,
            width: 0.0,
            height: 0.0,
            view_box: String::new(),
            runtime: Self::runtime(runtime),
            profile: Self::profile(runtime),
            diagnostics,
        }
    }

    fn from_svg(
        input: &RenderInput,
        svg: String,
        runtime: RuntimeDescriptor,
    ) -> Result<RenderOutput, RenderError> {
        let metadata = SvgMetadataOps::parse(&svg)?;
        Ok(RenderOutput {
            cache_fingerprint: CacheFingerprintOps::render(
                input,
                runtime.version,
                runtime.checksum,
            ),
            svg,
            width: metadata.width,
            height: metadata.height,
            view_box: metadata.view_box,
            runtime: Self::runtime(runtime),
            profile: Self::profile(runtime),
            diagnostics: Self::diagnostics(),
        })
    }

    fn runtime(runtime: RuntimeDescriptor) -> RuntimeVersion {
        RuntimeVersion {
            name: runtime.name.to_string(),
            version: runtime.version.to_string(),
            checksum: Some(runtime.checksum.to_string()),
        }
    }

    fn profile(runtime: RuntimeDescriptor) -> RendererProfile {
        RendererProfile {
            id: runtime.profile_id.to_string(),
            description: None,
        }
    }

    fn diagnostics() -> RenderDiagnostics {
        RenderDiagnostics {
            warnings: Vec::new(),
            errors: Vec::new(),
        }
    }

    fn raw_code_block(source: &str) -> String {
        format!("```plantuml\n{}\n```", source.trim_end())
    }
}

#[cfg(test)]
#[path = "output_tests.rs"]
mod tests;
