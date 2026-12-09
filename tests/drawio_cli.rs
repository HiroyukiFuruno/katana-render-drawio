use std::path::PathBuf;
use std::process::Command;

fn cli() -> Command {
    Command::new(env!("CARGO_BIN_EXE_drawio"))
}

fn fixture(path: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(path)
}

#[test]
fn render_subcommand_writes_svg_from_a_published_fixture() -> Result<(), Box<dyn std::error::Error>>
{
    let directory = tempfile::tempdir()?;
    let output = directory.path().join("drawio.svg");
    let result = cli()
        .args(["render", "--input"])
        .arg(fixture("tests/fixtures/drawio/basic/03-basic-flow.drawio"))
        .args(["--output"])
        .arg(&output)
        .output()?;

    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let svg = std::fs::read_to_string(output)?;
    assert!(svg.starts_with("<svg"));
    Ok(())
}

#[test]
fn render_subcommand_reports_a_real_svg_output_error() -> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let result = cli()
        .args(["render", "--input"])
        .arg(fixture("tests/fixtures/drawio/basic/03-basic-flow.drawio"))
        .args(["--output"])
        .arg(directory.path())
        .output()?;

    assert!(!result.status.success());
    assert!(String::from_utf8(result.stderr)?.contains("failed to write"));
    assert_eq!(std::fs::read_dir(directory.path())?.count(), 0);
    Ok(())
}

#[test]
fn hidden_rasterize_subcommand_writes_png_with_expected_dimensions()
-> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let output = directory.path().join("03-basic-flow.png");
    let result = cli()
        .args(["rasterize", "--input"])
        .arg(fixture(
            "tests/fixtures/drawio/basic/official/03-basic-flow.svg",
        ))
        .args(["--output"])
        .arg(&output)
        .output()?;

    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let png = std::fs::read(output)?;
    assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
    let image = image::load_from_memory(&png)?;
    assert_eq!((image.width(), image.height()), (122, 422));
    Ok(())
}

#[test]
fn hidden_rasterize_subcommand_reports_a_real_output_directory_error()
-> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let output = directory.path().join("existing-output");
    std::fs::write(&output, b"keep")?;
    let result = cli()
        .args(["rasterize", "--input"])
        .arg(fixture("tests/fixtures/drawio/basic/official"))
        .args(["--output"])
        .arg(&output)
        .output()?;

    assert!(!result.status.success());
    assert!(String::from_utf8(result.stderr)?.contains("failed to create PNG directory"));
    assert_eq!(std::fs::read(output)?, b"keep");
    Ok(())
}
