use anyhow::{Context, Result};
use katana_svg_engine::markdown::svg_rasterize::{RasterizedSvg, SvgRasterizeOps};
use katana_svg_engine::tiny_skia::{IntSize, Pixmap};
use std::path::{Path, PathBuf};

pub(crate) fn rasterize(input: &Path, output: &Path) -> Result<()> {
    if input.is_dir() {
        return rasterize_directory(input, output);
    }
    rasterize_file(input, output)
}

fn rasterize_directory(input: &Path, output: &Path) -> Result<()> {
    let inputs = svg_files(input)?;
    anyhow::ensure!(
        !inputs.is_empty(),
        "no regular SVG files in {}",
        input.display()
    );
    std::fs::create_dir_all(output)
        .with_context(|| format!("failed to create PNG directory {}", output.display()))?;
    ensure_empty_png_directory(output)?;
    for input_path in inputs {
        let file_name = input_path
            .file_name()
            .context("SVG input has no file name")?;
        let output_path = output.join(file_name).with_extension("png");
        rasterize_file(&input_path, &output_path)?;
    }
    Ok(())
}

fn svg_files(input: &Path) -> Result<Vec<PathBuf>> {
    let mut paths = Vec::new();
    for entry in std::fs::read_dir(input)
        .with_context(|| format!("failed to read SVG directory {}", input.display()))?
    {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_file() && path.extension().is_some_and(|ext| ext == "svg") {
            paths.push(path);
        }
    }
    paths.sort();
    Ok(paths)
}

fn ensure_empty_png_directory(output: &Path) -> Result<()> {
    let existing = std::fs::read_dir(output)?.next().transpose()?;
    anyhow::ensure!(
        existing.is_none(),
        "PNG output directory is not empty: {}",
        output.display()
    );
    Ok(())
}

fn rasterize_file(input: &Path, output: &Path) -> Result<()> {
    let svg = std::fs::read_to_string(input)
        .with_context(|| format!("failed to read SVG {}", input.display()))?;
    let raster = SvgRasterizeOps::rasterize_svg(&svg, 1.0)
        .map_err(|error| anyhow::anyhow!("failed to rasterize SVG {}: {error}", input.display()))?;
    let png = encode_raster_png(raster)?;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(output)
        .with_context(|| format!("failed to create PNG {}", output.display()))?;
    write_png_bytes(&mut file, output, &png)
}

pub(crate) fn encode_raster_png(raster: RasterizedSvg) -> Result<Vec<u8>> {
    let size =
        IntSize::from_wh(raster.width, raster.height).context("invalid raster dimensions")?;
    /* WHY: SVG rasterization returns premultiplied RGBA while PNG stores straight alpha. */
    let pixmap = Pixmap::from_vec(raster.rgba, size).context("invalid raster pixel buffer")?;
    Ok(pixmap.encode_png()?)
}

pub(crate) fn write_png_bytes(file: &mut std::fs::File, output: &Path, png: &[u8]) -> Result<()> {
    std::io::Write::write_all(file, png)
        .with_context(|| format!("failed to write PNG {}", output.display()))
}

#[cfg(test)]
mod tests {
    use super::{encode_raster_png, rasterize, svg_files, write_png_bytes};
    use katana_svg_engine::markdown::svg_rasterize::RasterizedSvg;
    use std::io::Write;

    #[test]
    fn png_encoder_rejects_invalid_raster_dimensions_and_pixel_buffer()
    -> Result<(), Box<dyn std::error::Error>> {
        for (width, expected) in [
            (0, "invalid raster dimensions"),
            (1, "invalid raster pixel buffer"),
        ] {
            let raster = RasterizedSvg {
                width,
                height: 1,
                display_width: width as f32,
                display_height: 1.0,
                rgba: Vec::new(),
            };
            let error = encode_raster_png(raster)
                .err()
                .ok_or("invalid raster was accepted")?;
            assert_eq!(error.to_string(), expected);
        }
        Ok(())
    }

    #[test]
    fn rasterize_writes_exact_rgba_png() -> Result<(), Box<dyn std::error::Error>> {
        let fixture = tempfile::tempdir()?;
        let input = fixture.path().join("input.svg");
        let output = fixture.path().join("output.png");
        std::fs::write(
            &input,
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="#123456"/></svg>"##,
        )?;
        rasterize(&input, &output)?;
        let image = image::load_from_memory(&std::fs::read(output)?)?.to_rgba8();
        assert_eq!(image.dimensions(), (1, 1));
        assert_eq!(image.get_pixel(0, 0).0, [18, 52, 86, 255]);
        Ok(())
    }

    #[test]
    fn rasterize_encodes_straight_alpha_for_translucent_pixels()
    -> Result<(), Box<dyn std::error::Error>> {
        let fixture = tempfile::tempdir()?;
        let input = fixture.path().join("input.svg");
        let output = fixture.path().join("output.png");
        std::fs::write(
            &input,
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="#405080" fill-opacity="0.5"/></svg>"##,
        )?;
        rasterize(&input, &output)?;
        let image = image::load_from_memory(&std::fs::read(output)?)?.to_rgba8();
        assert_eq!(image.get_pixel(0, 0).0, [64, 80, 128, 128]);
        Ok(())
    }

    #[test]
    fn rasterize_directory_writes_sorted_svg_inventory_once()
    -> Result<(), Box<dyn std::error::Error>> {
        let fixture = tempfile::tempdir()?;
        let input = fixture.path().join("svgs");
        let output = fixture.path().join("pngs");
        std::fs::create_dir(&input)?;
        std::fs::write(input.join("b.svg"), "<svg width=\"1\" height=\"1\"/>")?;
        std::fs::write(input.join("a.part.svg"), "<svg width=\"1\" height=\"1\"/>")?;
        std::fs::write(input.join("ignored.txt"), "not svg")?;
        rasterize(&input, &output)?;
        let mut names = Vec::new();
        for entry in std::fs::read_dir(&output)? {
            names.push(entry?.file_name());
        }
        names.sort();
        assert_eq!(
            names,
            vec![
                std::ffi::OsString::from("a.part.png"),
                std::ffi::OsString::from("b.png"),
            ]
        );
        assert!(rasterize(&input, &output).is_err());
        Ok(())
    }

    #[test]
    fn svg_inventory_preserves_the_real_directory_read_error()
    -> Result<(), Box<dyn std::error::Error>> {
        let fixture = tempfile::tempdir()?;
        let file = fixture.path().join("not-a-directory.svg");
        std::fs::write(&file, "<svg width=\"1\" height=\"1\"/>")?;
        let error = svg_files(&file).expect_err("a regular file has no directory inventory");
        assert!(error.to_string().contains("failed to read SVG directory"));
        Ok(())
    }

    #[test]
    fn rasterize_rejects_malformed_svg_and_existing_output()
    -> Result<(), Box<dyn std::error::Error>> {
        let fixture = tempfile::tempdir()?;
        let input = fixture.path().join("input.svg");
        let output = fixture.path().join("output.png");
        std::fs::write(&input, "<svg")?;
        assert!(rasterize(&input, &output).is_err());
        std::fs::write(
            &input,
            "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"1\" height=\"1\"/>",
        )?;
        std::fs::write(&output, b"keep")?;
        let error = rasterize(&input, &output)
            .err()
            .ok_or("existing output must be rejected")?;
        assert!(error.to_string().contains("failed to create PNG"));
        assert_eq!(std::fs::read(output)?, b"keep");
        Ok(())
    }

    #[test]
    fn rasterize_directory_rejects_empty_input_and_file_output()
    -> Result<(), Box<dyn std::error::Error>> {
        let fixture = tempfile::tempdir()?;
        let input = fixture.path().join("empty");
        let output = fixture.path().join("output.png");
        std::fs::create_dir(&input)?;
        let error = rasterize(&input, &output)
            .err()
            .ok_or("empty input must fail")?;
        assert!(error.to_string().contains("no regular SVG files"));
        std::fs::write(input.join("shape.svg"), "<svg width=\"1\" height=\"1\"/>")?;
        std::fs::write(&output, "keep")?;
        let error = rasterize(&input, &output)
            .err()
            .ok_or("output file must fail")?;
        assert!(error.to_string().contains("failed to create PNG directory"));
        assert_eq!(std::fs::read(output)?, b"keep");
        Ok(())
    }

    #[test]
    fn rasterize_rejects_missing_input_without_creating_output()
    -> Result<(), Box<dyn std::error::Error>> {
        let fixture = tempfile::tempdir()?;
        let output = fixture.path().join("output.png");
        let error = rasterize(&fixture.path().join("missing.svg"), &output)
            .err()
            .ok_or("missing input must fail")?;
        assert!(error.to_string().contains("failed to read SVG"));
        assert!(!output.exists());
        Ok(())
    }

    #[test]
    fn png_writer_propagates_real_io_failure_without_replacing_existing_bytes()
    -> Result<(), Box<dyn std::error::Error>> {
        let fixture = tempfile::tempdir()?;
        let output = fixture.path().join("existing.png");
        std::fs::write(&output, b"keep")?;
        let mut file = std::fs::File::open(&output)?;
        let error = write_png_bytes(&mut file, &output, b"png")
            .err()
            .ok_or("read-only file accepted a write")?;
        assert!(error.to_string().contains("failed to write PNG"));
        assert_eq!(std::fs::read(output)?, b"keep");
        let _ = file.flush();
        Ok(())
    }
}
