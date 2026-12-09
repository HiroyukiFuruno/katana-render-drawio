use super::{DRAWIO_JS_CHECKSUM, DRAWIO_JS_VERSION, RuntimeAsset};
use sha2::{Digest, Sha256};

const PARALLEL_MATERIALIZE_THREADS: usize = 8;

#[test]
fn materialized_paths_are_versioned() {
    let drawio = RuntimeAsset::drawio().materialized_path();
    assert!(drawio.ends_with(format!("vendor/drawio/{DRAWIO_JS_VERSION}/drawio.min.js")));
}

#[test]
fn pinned_checksum_is_sha256_hex() {
    assert_eq!(DRAWIO_JS_CHECKSUM.len(), 64);
    assert!(DRAWIO_JS_CHECKSUM.chars().all(|it| it.is_ascii_hexdigit()));
}

#[test]
fn materialize_writes_missing_asset_file() {
    let path = test_path("missing-drawio.min.js");
    remove_parent(&path);

    let result = RuntimeAsset::drawio().materialize_at(path.clone());

    assert!(matches!(result, Ok(written) if written == path));
    assert!(path.exists());
    remove_parent(&path);
}

#[test]
fn materialize_reports_empty_path_and_read_errors() {
    let empty_path = RuntimeAsset::drawio().materialize_at(std::path::PathBuf::new());
    assert!(matches!(empty_path, Err(error) if error.contains("parent")));

    let path = test_path("runtime-directory");
    let _ = std::fs::remove_dir_all(&path);
    assert!(std::fs::create_dir_all(&path).is_ok());

    let read_error = RuntimeAsset::drawio().materialize_at(path.clone());
    assert!(read_error.is_err());
    let _ = std::fs::remove_dir_all(&path);
    remove_parent(&path);
}

#[test]
fn materialize_replaces_different_existing_asset_file() {
    let path = test_path("stale-drawio.min.js");
    remove_parent(&path);
    let parent = path.parent();
    assert!(matches!(parent, Some(it) if std::fs::create_dir_all(it).is_ok()));
    assert!(std::fs::write(&path, b"stale").is_ok());

    let result = RuntimeAsset::drawio().materialize_at(path.clone());

    assert!(result.is_ok());
    let stored = std::fs::read(path.clone());
    assert!(matches!(stored, Ok(bytes) if bytes != b"stale"));
    remove_parent(&path);
}

#[test]
fn materialize_keeps_same_existing_asset_file() {
    let path = test_path("current-drawio.min.js");
    remove_parent(&path);
    let first = RuntimeAsset::drawio().materialize_at(path.clone());
    assert!(matches!(first, Ok(written) if written == path));

    let second = RuntimeAsset::drawio().materialize_at(path.clone());

    assert!(matches!(second, Ok(written) if written == path));
    remove_parent(&path);
}

#[test]
fn materialize_is_safe_for_parallel_callers() {
    let path = test_path("parallel-drawio.min.js");
    remove_parent(&path);
    let handles = (0..PARALLEL_MATERIALIZE_THREADS)
        .map(|_| {
            let thread_path = path.clone();
            std::thread::spawn(move || RuntimeAsset::drawio().materialize_at(thread_path))
        })
        .collect::<Vec<_>>();

    for handle in handles {
        let joined = handle.join();
        assert!(matches!(joined, Ok(Ok(written)) if written == path));
    }
    let stored = std::fs::read(path.clone());
    let asset = RuntimeAsset::drawio();
    let expected = asset.bytes();
    assert!(matches!((stored, expected), (Ok(bytes), Ok(expected)) if bytes == expected));
    remove_parent(&path);
}

#[test]
fn compressed_asset_restores_pinned_vendor_bytes() {
    let bytes = RuntimeAsset::drawio().bytes();
    assert!(matches!(bytes, Ok(bytes) if sha256_hex(bytes) == DRAWIO_JS_CHECKSUM));
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<Vec<_>>()
        .join("")
}

#[test]
fn invalid_compressed_asset_is_reported() {
    let result =
        crate::markdown::runtime_asset_archive::RuntimeAssetArchive::brotli(b"not a brotli stream");
    assert!(result.is_err());
}

#[test]
fn runtime_asset_error_keeps_io_error_message() {
    let error = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied");
    assert_eq!(super::runtime_asset_error(error), "denied");
}

#[test]
fn cleanup_and_read_error_paths_are_explicit() {
    let temporary = test_path("cleanup.tmp");
    let parent = temporary.parent();
    assert!(matches!(parent, Some(it) if std::fs::create_dir_all(it).is_ok()));
    assert!(std::fs::write(&temporary, b"temporary").is_ok());
    let error = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "rename denied");

    let cleanup = RuntimeAsset::cleanup_temp_and_report(temporary.clone(), error);

    assert!(matches!(cleanup, Err(error) if error == "rename denied"));
    assert!(!temporary.exists());

    let directory = test_path("read-error");
    assert!(std::fs::create_dir_all(&directory).is_ok());
    assert!(
        RuntimeAsset::drawio()
            .exists_with_same_bytes(&directory)
            .is_err()
    );
    remove_parent(&directory);
}

#[test]
fn runtime_asset_reports_rename_failure_after_temporary_write() {
    let destination = test_path("rename-destination");
    let parent = destination
        .parent()
        .unwrap_or_else(|| std::path::Path::new(""));
    assert!(std::fs::create_dir_all(parent).is_ok());
    assert!(std::fs::create_dir_all(&destination).is_ok());

    let result = RuntimeAsset::drawio().write_atomically(&destination, parent);

    assert!(result.is_err());
    remove_parent(&destination);
}

#[test]
fn remove_parent_accepts_path_without_parent() {
    remove_parent(std::path::Path::new(""));
}

fn test_path(name: &str) -> std::path::PathBuf {
    let slug = name.replace(['.', '/'], "-");
    std::env::temp_dir()
        .join(format!(
            "kdr-runtime-assets-test-{}-{slug}",
            std::process::id()
        ))
        .join(name)
}

fn remove_parent(path: &std::path::Path) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::remove_dir_all(parent);
    }
}
