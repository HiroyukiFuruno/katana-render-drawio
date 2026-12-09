# Draw.io candidate validation recipes. The fixture inventory is intentionally
# kept in sync with the source KRR comparison boundary.

JOBS := env_var_or_default("JOBS", "2")
FIXTURE_JOBS := env_var_or_default("FIXTURE_JOBS", JOBS)
DRAWIO_BIN := env_var_or_default("DRAWIO_BIN", env_var_or_default("CARGO_TARGET_DIR", "target") + "/debug/drawio")
DRAWIO_JS := env_var_or_default("DRAWIO_JS", "vendor/drawio/32.8.0/drawio.min.js")
DRAWIO_RESOURCE_DIR := "src/markdown/drawio_renderer/js_runtime/resources"
DRAWIO_RESOURCE_MANIFEST := DRAWIO_RESOURCE_DIR + "/drawio-resource-manifest.json"
DRAWIO_OUTPUT_BASE := env_var_or_default("DRAWIO_OUTPUT_BASE", "tmp")

drawio-build:
    cargo build --locked --bin drawio

drawio-reference-output fixtures output:
    bun run scripts/drawio/candidate-svg-rasterize.ts --assert-output "{{output}}"
    bun run scripts/drawio/diagram-update.ts --fixtures "{{fixtures}}" --output "{{output}}" --drawio-js "{{DRAWIO_JS}}" --resources "{{DRAWIO_RESOURCE_DIR}}" --resource-manifest "{{DRAWIO_RESOURCE_MANIFEST}}"

drawio-compare-prebuilt fixtures min_score='99' output='tmp/krr-drawio' baseline='':
    bun run scripts/drawio/candidate-svg-rasterize.ts --assert-output "{{output}}"
    just drawio-render-prebuilt "{{fixtures}}" "{{output}}/rendered"
    just drawio-reference-output "{{fixtures}}" "{{output}}/official"
    bun run scripts/drawio/candidate-svg-rasterize.ts --binary "{{DRAWIO_BIN}}" --fixtures "{{fixtures}}" --candidate-svg "{{output}}/rendered" --official "{{output}}/official" --output "{{output}}/rendered-native"
    @if [ -n "{{baseline}}" ]; then \
      bun run scripts/drawio/reference-compare.ts --official "{{output}}/official" --katana "{{output}}/rendered-native" --output "{{output}}/comparison" --min-score "{{min_score}}" --baseline "{{baseline}}"; \
    else \
      bun run scripts/drawio/reference-compare.ts --official "{{output}}/official" --katana "{{output}}/rendered-native" --output "{{output}}/comparison" --min-score "{{min_score}}"; \
    fi

# Compare representative Draw.io patterns for CI/CD.
drawio-compare-ci min_score='99': drawio-build
    @set -euo pipefail; mkdir -p tmp; run_root="$(mktemp -d tmp/krr-drawio-ci.XXXXXX)"; output="$run_root/representative"; echo "Draw.io comparison output: $output"; just drawio-compare-prebuilt tests/fixtures/drawio/representative "{{min_score}}" "$output" tests/fixtures/drawio/representative/score-baseline.json

# Compare basic Draw.io

# Compare full Draw.io fixture sets for local release validation.
drawio-compare-full min_score='99': drawio-build
    just drawio-compare-full-prebuilt "{{min_score}}"

[private]
drawio-compare-full-prebuilt min_score:
    @set -euo pipefail; mkdir -p "{{DRAWIO_OUTPUT_BASE}}"; output="$(mktemp -d "{{DRAWIO_OUTPUT_BASE}}/krr-drawio-full.XXXXXX")"; echo "Draw.io comparison output: $output"; mkdir -p "$output/logs"; root="tests/fixtures/drawio"; printf '%s\n' \
      "$root/basic" \
      "$root/official/diagrams" \
      "$root/official/examples" \
      "$root/official/blog" \
      "$root/official/templates/aws" \
      "$root/official/templates/azure" \
      "$root/official/templates/basic" \
      "$root/official/templates/business" \
      "$root/official/templates/charts" \
      "$root/official/templates/education" \
      "$root/official/templates/engineering" \
      "$root/official/templates/flowcharts" \
      "$root/official/templates/gcp" \
      "$root/official/templates/ibm-cloud" \
      "$root/official/templates/infographic" \
      "$root/official/templates/layout" \
      "$root/official/templates/maps" \
      "$root/official/templates/network" \
      "$root/official/templates/other" \
      "$root/official/templates/plans" \
      "$root/official/templates/software" \
      "$root/official/templates/tables" \
      "$root/official/templates/uml" \
      "$root/official/templates/venn" \
      "$root/official/templates/world" \
      | xargs -P "{{FIXTURE_JOBS}}" -I {} bash -c 'slug=${1#tests/fixtures/drawio/}; output_slug=${slug//\//-}; log="$3/logs/drawio-compare-$output_slug.log"; if just drawio-compare-prebuilt "$1" "$2" "$3/$output_slug" >"$log" 2>&1; then echo "drawio compare passed: $slug (log: $log)"; else echo "drawio compare failed: $slug" >&2; tail -n 80 "$log" >&2; exit 1; fi' _ {} "{{min_score}}" "$output"

# Render Draw.io fixtures
drawio-render fixtures output='tmp/krr-drawio-rendered': drawio-build
    just drawio-render-prebuilt "{{fixtures}}" "{{output}}"

drawio-render-prebuilt fixtures output='tmp/krr-drawio-rendered':
    bun run scripts/drawio/candidate-svg-rasterize.ts --assert-output "{{output}}"
    @mkdir -p "$(dirname "{{output}}")"
    @mkdir "{{output}}"
    @set -e; for file in "{{fixtures}}"/*.drawio; do \
      slug=$(basename "$file" .drawio); \
      "{{DRAWIO_BIN}}" render --input "$file" --output "{{output}}/$slug.svg"; \
    done
