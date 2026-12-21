# Draw.io candidate validation recipes. The fixture inventory is intentionally
# kept in sync with the source KRR comparison boundary.

JOBS := env_var_or_default("JOBS", "2")
FIXTURE_JOBS := env_var_or_default("FIXTURE_JOBS", JOBS)
DRAWIO_FULL_FIXTURE_JOBS := env_var_or_default("FIXTURE_JOBS", "1")
DRAWIO_RENDER_JOBS := env_var_or_default("DRAWIO_RENDER_JOBS", "auto")
DRAWIO_BIN := env_var_or_default("DRAWIO_BIN", env_var_or_default("CARGO_TARGET_DIR", "target") + "/debug/drawio")
DRAWIO_JS := env_var_or_default("DRAWIO_JS", "vendor/drawio/32.8.0/drawio.min.js")
DRAWIO_RESOURCE_DIR := "src/markdown/drawio_renderer/js_runtime/resources"
DRAWIO_RESOURCE_MANIFEST := DRAWIO_RESOURCE_DIR + "/drawio-resource-manifest.json"
DRAWIO_OUTPUT_BASE := env_var_or_default("DRAWIO_OUTPUT_BASE", "tmp")
RUNTIME_UPDATE_LOG_DIR := env_var_or_default("RUNTIME_UPDATE_LOG_DIR", "tmp/runtime-update-logs")

source-lines base:
    python3 -B node_modules/katana-render-validation/scripts/source-quality/file_length.py --root . --mode changed --base '{{base}}'

source-lines-test:
    python3 -B node_modules/katana-render-validation/scripts/source-quality/file_length_test.py

drawio-build:
    cargo build --locked --bin drawio

# 所有する依存を更新し、静的HTMLを含む公開済み描画クレートとの版契約を維持する。
update:
    #!/usr/bin/env bash
    set -euo pipefail
    rustup update stable
    node_version="$(curl --fail --silent --show-error --location --max-time 60 https://nodejs.org/dist/index.json |
      python3 -c '
    import json, re, sys
    releases = (entry["version"][1:] for entry in json.load(sys.stdin))
    stable = (version for version in releases if re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version))
    print(max(stable, key=lambda version: tuple(map(int, version.split(".")))))
    ')"
    if [[ "$(node --version)" != "v$node_version" ]]; then
      [[ "$(npm exec --yes --package="node@$node_version" -- node --version)" == "v$node_version" ]]
    fi
    # 互換範囲を一律に狭めず、公開済みの依存グラフで解決できる最新版をlockに反映する。
    cargo +stable upgrade --incompatible allow --compatible ignore
    cargo +stable update
    just update-runtime-scripts
    printf '%s\n' "$node_version" > .node-version

# GitHub配布の共通処理は更新のたびに公開済みmainを解決し、検証で使うバンドルも更新する。
update-runtime-scripts:
    #!/usr/bin/env bash
    set -euo pipefail
    resolve_main() {
      local repo="HiroyukiFuruno/$1" tip
      tip="$(git ls-remote --exit-code "https://github.com/$repo.git" refs/heads/main | cut -f1)"
      [[ "$tip" =~ ^[0-9a-f]{40}$ ]] || return 1
      printf 'github:%s#%s' "$repo" "$tip"
    }
    bridge="$(resolve_main katana-svg-engine)"
    validation="$(resolve_main katana-render-validation)"
    bun add --dev "katana-diagram-bridge-scripts@$bridge" "katana-render-validation@$validation"
    bun update --latest
    bun install --frozen-lockfile
    bun run scripts/runtime-bundles/bundle-runtime.ts --write

# Update official Draw.io reference SVG / PNG fixtures in the owner checkout.
drawio-reference fixtures:
    bun run scripts/drawio/diagram-update.ts --fixtures "{{fixtures}}" --output "{{fixtures}}/official" --drawio-js "{{DRAWIO_JS}}" --resources "{{DRAWIO_RESOURCE_DIR}}" --resource-manifest "{{DRAWIO_RESOURCE_MANIFEST}}"

# Write official references to a fresh caller-owned directory.
drawio-reference-output fixtures output:
    bun run scripts/drawio/candidate-svg-rasterize.ts --assert-output "{{output}}"
    bun run scripts/drawio/official-reference-materialize.ts --fixtures "{{fixtures}}" --output "{{output}}" --drawio-js "{{DRAWIO_JS}}" --resources "{{DRAWIO_RESOURCE_DIR}}" --resource-manifest "{{DRAWIO_RESOURCE_MANIFEST}}"

# Update all committed Draw.io reference SVG / PNG fixtures.
drawio-reference-all:
    @set -euo pipefail; \
    mkdir -p "{{RUNTIME_UPDATE_LOG_DIR}}"; \
    root="tests/fixtures/drawio"; \
    printf '%s\n' \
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
      "$root/representative" \
      | xargs -P "{{FIXTURE_JOBS}}" -I {} bash -c 'slug=${1#tests/fixtures/drawio/}; log="{{RUNTIME_UPDATE_LOG_DIR}}/drawio-reference-${slug//\//-}.log"; if just drawio-reference "$1" >"$log" 2>&1; then echo "drawio reference passed: $slug (log: $log)"; else echo "drawio reference failed: $slug (log: $log)" >&2; tail -n 80 "$log" >&2; exit 1; fi' _ {}

# 計時記録はfixtureの同一性を観測するもので、品質や再利用可否の証明には使わない。
drawio-compare-prebuilt fixtures min_score='99' output='tmp/krr-drawio' baseline='':
    #!/usr/bin/env bash
    set -euo pipefail
    if [[ "${DRAWIO_FIXTURE_PIPELINE:-1}" == 1 && -z {{quote(baseline)}} ]]; then
      bun scripts/drawio/compare_fixture_pipeline.ts {{quote(fixtures)}} {{quote(min_score)}} {{quote(output)}} {{quote(DRAWIO_BIN)}} {{quote(DRAWIO_JS)}} {{quote(DRAWIO_RESOURCE_DIR)}}
    else
      bash scripts/drawio/compare_prebuilt.sh {{quote(fixtures)}} {{quote(min_score)}} {{quote(output)}} {{quote(baseline)}} {{quote(DRAWIO_BIN)}}
    fi

# Compare representative Draw.io patterns for CI/CD.
drawio-compare-ci min_score='99':
    just drawio-managed-compare drawio-ci krr-drawio-ci drawio-compare-ci-owned {{quote(min_score)}}

# Compare basic Draw.io
drawio-compare-basic min_score='99':
    just drawio-build
    just drawio-compare-prebuilt tests/fixtures/drawio/basic "{{min_score}}" tmp/krr-drawio-basic

# Compare full Draw.io fixture sets for local release validation.
drawio-compare-full min_score='99':
    just drawio-managed-compare drawio-full krr-drawio-full drawio-compare-full-owned {{quote(min_score)}}

# Compare a Draw.io domain using a built owner binary.
drawio-compare fixtures min_score='99' output='tmp/krr-drawio' baseline='':
    bun run scripts/drawio/candidate-svg-rasterize.ts --assert-output "{{output}}"
    just drawio-build
    just drawio-compare-prebuilt "{{fixtures}}" "{{min_score}}" "{{output}}" "{{baseline}}"

[private]
drawio-managed-compare family prefix owner_recipe min_score:
    @set -euo pipefail; output={{quote("tmp/" + prefix + ".")}}"$(bun -e 'process.stdout.write(crypto.randomUUID())')"; python3 -B -c 'import sys; from pathlib import Path; sys.path.insert(0, "node_modules/katana-render-validation/scripts/hooks"); import managed_validation_output as m; raise SystemExit(m.main(sys.argv[1:], root=Path.cwd()))' --family {{quote(family)}} --output "$output" -- just {{quote(owner_recipe)}} {{quote(min_score)}} "$output"

[private]
drawio-compare-ci-owned min_score run_root:
    just drawio-build
    @set -euo pipefail; output={{quote(run_root + "/representative")}}; echo "Draw.io comparison output: $output"; just drawio-compare-prebuilt tests/fixtures/drawio/representative {{quote(min_score)}} "$output" tests/fixtures/drawio/representative/score-baseline.json

drawio-compare-full-prebuilt min_score:
    @set -euo pipefail; mkdir -p "{{DRAWIO_OUTPUT_BASE}}"; output="$(mktemp -d "{{DRAWIO_OUTPUT_BASE}}/krr-drawio-full.XXXXXX")"; just drawio-compare-full-loop "{{min_score}}" "$output"

[private]
drawio-compare-full-loop min_score output:
    bun test --path-ignore-patterns 'tmp/**' ./scripts/drawio/full_compare_inventory_test.ts
    bun scripts/drawio/full-comparison-plan.ts {{quote(output)}} {{quote(DRAWIO_JS)}} {{quote(DRAWIO_RESOURCE_DIR)}} {{quote(DRAWIO_BIN)}}
    @set -euo pipefail; output={{quote(output)}}; echo "Draw.io comparison output: $output"; mkdir -p "$output/logs"; root="tests/fixtures/drawio"; printf '%s\n' \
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
      | xargs -P "{{DRAWIO_FULL_FIXTURE_JOBS}}" -I {} bash -c 'slug=${1#tests/fixtures/drawio/}; output_slug=${slug//\//-}; log="$3/logs/drawio-compare-$output_slug.log"; if DRAWIO_ACTIVE_GROUPS="$4" just drawio-compare-prebuilt "$1" "$2" "$3/$output_slug" >"$log" 2>&1; then echo "drawio compare passed: $slug (log: $log)"; else echo "drawio compare failed: $slug" >&2; tail -n 80 "$log" >&2; exit 1; fi' _ {} {{quote(min_score)}} "$output" {{quote(DRAWIO_FULL_FIXTURE_JOBS)}}

[private]
drawio-compare-full-owned min_score output:
    just drawio-build
    just drawio-compare-full-loop {{quote(min_score)}} {{quote(output)}}

# Render Draw.io fixtures
drawio-render fixtures output='tmp/krr-drawio-rendered': drawio-build
    just drawio-render-prebuilt "{{fixtures}}" "{{output}}"

drawio-render-prebuilt fixtures output='tmp/krr-drawio-rendered':
    bun run scripts/drawio/candidate-svg-rasterize.ts --assert-output "{{output}}"
    bun run scripts/drawio/render_parallel.ts --binary {{quote(DRAWIO_BIN)}} --fixtures {{quote(fixtures)}} --output {{quote(output)}} --parallel {{quote(DRAWIO_RENDER_JOBS)}}

# Render Draw.io fixtures for a timing smoke check.
drawio-bench fixtures:
    @start=$(date +%s); just drawio-render "{{fixtures}}" tmp/krr-drawio-bench; end=$(date +%s); elapsed=$((end - start)); echo "drawio fixtures rendered in ${elapsed}s"
