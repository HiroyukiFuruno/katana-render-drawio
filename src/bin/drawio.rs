use anyhow::Context;
use clap::{Parser, Subcommand};
use katana_render_drawio::{
    RenderConfig, RenderContext, RenderInput, RenderKind, RenderPolicy, RuntimePathResolver,
};
use std::path::{Path, PathBuf};

#[path = "drawio/rasterize.rs"]
mod rasterize;

#[derive(Parser)]
#[command(name = "drawio", version)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    Render {
        #[arg(long)]
        input: PathBuf,
        #[arg(long)]
        output: Option<PathBuf>,
        #[arg(long)]
        runtime: Option<PathBuf>,
    },
    #[command(hide = true)]
    Rasterize {
        #[arg(long)]
        input: PathBuf,
        #[arg(long)]
        output: PathBuf,
    },
}

fn main() -> anyhow::Result<()> {
    match Cli::parse().command {
        Command::Render {
            input,
            output,
            runtime,
        } => render(&input, output.as_deref(), runtime),
        Command::Rasterize { input, output } => rasterize::rasterize(&input, &output),
    }
}

fn render(input: &Path, output: Option<&Path>, runtime: Option<PathBuf>) -> anyhow::Result<()> {
    let (_runtime_path, renderer) =
        RuntimePathResolver::resolve_renderer(RenderKind::Drawio, runtime, None)?;
    let source = std::fs::read_to_string(input)
        .with_context(|| format!("failed to read {}", input.display()))?;
    let rendered = renderer.render(&RenderInput {
        kind: RenderKind::Drawio,
        source,
        config: RenderConfig::default(),
        policy: RenderPolicy::default(),
        context: RenderContext::default(),
    })?;
    match output {
        Some(path) => std::fs::write(path, rendered.svg.as_bytes())
            .with_context(|| format!("failed to write {}", path.display())),
        None => {
            print!("{}", rendered.svg);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Cli, render};
    use clap::Parser;

    const SIMPLE_DRAWIO: &str = "<mxGraphModel><root><mxCell id=\"0\"/><mxCell id=\"1\" parent=\"0\"/></root></mxGraphModel>";

    #[test]
    fn cli_parses_render_arguments() {
        let cli = Cli::try_parse_from([
            "drawio",
            "render",
            "--input",
            "input.drawio",
            "--output",
            "output.svg",
            "--runtime",
            "drawio.js",
        ])
        .expect("render arguments");
        assert!(matches!(cli.command, super::Command::Render { .. }));
    }

    #[test]
    fn render_reports_missing_input_before_runtime_use() {
        let fixture = tempfile::tempdir().expect("fixture");
        let missing = fixture.path().join("missing.drawio");
        let error = render(&missing, None, Some(fixture.path().join("runtime.js")))
            .expect_err("missing input");
        assert!(error.to_string().contains("failed to read"));
    }

    #[test]
    fn render_reports_runtime_read_failure_without_writing_output() -> anyhow::Result<()> {
        let fixture = tempfile::tempdir()?;
        let input = fixture.path().join("input.drawio");
        let output = fixture.path().join("output.svg");
        std::fs::write(&input, SIMPLE_DRAWIO)?;

        let error = render(
            &input,
            Some(&output),
            Some(fixture.path().join("missing-drawio.js")),
        )
        .expect_err("missing runtime");
        assert!(error.to_string().contains("Draw.io"), "{error:#}");
        assert!(!output.exists());
        Ok(())
    }

    #[test]
    fn render_writes_real_drawio_svg() -> anyhow::Result<()> {
        let fixture = tempfile::tempdir()?;
        let input = fixture.path().join("input.drawio");
        let output = fixture.path().join("output.svg");
        std::fs::write(&input, SIMPLE_DRAWIO)?;

        render(&input, Some(&output), None)?;

        let svg = std::fs::read_to_string(output)?;
        assert!(svg.contains("<svg"));
        Ok(())
    }

    #[test]
    fn render_prints_real_drawio_svg_without_output_path() -> anyhow::Result<()> {
        let fixture = tempfile::tempdir()?;
        let input = fixture.path().join("input.drawio");
        std::fs::write(&input, SIMPLE_DRAWIO)?;

        render(&input, None, None)
    }
}
