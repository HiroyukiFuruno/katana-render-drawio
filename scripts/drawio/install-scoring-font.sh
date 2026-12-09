#!/usr/bin/env bash
set -euo pipefail

fonts_directory=${1:?font installation directory is required}
source_revision=523d033d6cb47f4a80c58a35753646f5c3608a78
font_name=NotoSansCJKjp-Regular.otf
font_sha256=68a3fc98800b2a27b371f2fb79991daf3633bd89309d4ffaa6946fd587f375b5
source_url="https://raw.githubusercontent.com/notofonts/noto-cjk/${source_revision}/Sans/OTF/Japanese/${font_name}"

temporary=$(mktemp -d)
trap 'rm -f -- "$temporary/$font_name"; rmdir -- "$temporary"' EXIT
curl --proto '=https' --tlsv1.2 --fail --silent --show-error --output "$temporary/$font_name" "$source_url"
printf '%s  %s\n' "$font_sha256" "$temporary/$font_name" | shasum -a 256 --check
mkdir -p -- "$fonts_directory"
install -m 0644 -- "$temporary/$font_name" "$fonts_directory/$font_name"
