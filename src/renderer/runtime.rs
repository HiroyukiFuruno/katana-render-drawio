use crate::markdown::drawio_renderer::{DRAWIO_JS_CHECKSUM, DRAWIO_JS_VERSION};
use katana_render_support::runtime::RuntimeDescriptor;

pub(super) fn drawio() -> RuntimeDescriptor {
    RuntimeDescriptor {
        name: "Draw.io",
        version: DRAWIO_JS_VERSION,
        checksum: DRAWIO_JS_CHECKSUM,
        profile_id: "katana-drawio",
    }
}
