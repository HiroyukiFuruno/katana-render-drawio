//! Draw.io独立renderer候補。
//!
//! Draw.io runtime、rich label、resource archiveと既存fixture/testを保持し、
//! V8 bridge、SVG engine、resource snapshot、HTML fragmentを候補間境界へ接続する。

extern crate self as markup5ever_rcdom;
/* WHY: 既存の内部SVG参照を維持し、別crateの公開を配布条件にしない。 */
extern crate self as resvg;

pub use katana_svg_engine::{render, render_node, tiny_skia, usvg};

pub mod markdown;
pub mod renderer;

pub use markdown::{DiagramBlock, DiagramKind, DiagramResult};
pub use renderer::{
    DrawioRenderer, RenderConfig, RenderContext, RenderDiagnostics, RenderError, RenderInput,
    RenderKind, RenderOutput, RenderPolicy, RenderThemeMode, RenderThemeSnapshot, Renderer,
    RendererProfile, RuntimePathResolver, RuntimeVersion,
};
