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
    for warning in &rendered.diagnostics.warnings {
        eprintln!("{warning}");
    }
    match output {
        Some(path) => std::fs::write(path, rendered.svg.as_bytes())
            .with_context(|| format!("failed to write {}", path.display())),
        None => {
            print!("{}", rendered.svg);
            Ok(())
        }
    }
}
