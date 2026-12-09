//! 公開済みDraw.io SVGの実font選択とglyph paintだけを確認する診断入口。

#[cfg(all(target_os = "macos", feature = "test-support"))]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use katana_svg_engine::markdown::svg_rasterize::{GlyphPaintDiagnostic, SvgRasterizeOps};
    use serde_json::{Map, Value, json};
    use std::{env, fs, path::Path};

    let input = env::args()
        .nth(1)
        .ok_or("usage: writing_direction_font_probe <svg>")?;
    let svg = fs::read_to_string(Path::new(&input))?;
    let paint = GlyphPaintDiagnostic::capture_all();
    let (rendered, audit) = SvgRasterizeOps::with_actual_font_source_audit(|| {
        SvgRasterizeOps::rasterize_svg(&svg, 1.0)
    })?;
    rendered.map_err(|error| error.to_string())?;

    let mut family_counts = Map::new();
    if let Some(faces) = audit.get("faces").and_then(Value::as_array) {
        for face in faces {
            if let Some(families) = face.get("families").and_then(Value::as_array) {
                for family in families.iter().filter_map(Value::as_str) {
                    let count = family_counts
                        .entry(family.to_owned())
                        .or_insert_with(|| Value::from(0_u64));
                    *count = Value::from(count.as_u64().unwrap_or_default() + 1);
                }
            }
        }
    }
    println!(
        "{}",
        serde_json::to_string(&json!({
            "routeProjection": paint.route_projection(),
            "faceAggregate": {
                "count": audit.get("faces").and_then(Value::as_array).map_or(0, Vec::len),
                "families": family_counts,
                "errors": audit.get("errors").and_then(Value::as_array).map_or(0, Vec::len),
                "finalGlyphPaintCalls": audit.get("finalGlyphPaintCalls").and_then(Value::as_u64),
            },
        }))?
    );
    Ok(())
}

#[cfg(not(all(target_os = "macos", feature = "test-support")))]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    Err("writing_direction_font_probe requires macOS and katana-svg-engine test-support".into())
}
