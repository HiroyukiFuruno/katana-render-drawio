#!/usr/bin/env bash
set -euo pipefail

fixtures=${1:?fixtures is required}
min_score=${2:?min_score is required}
output=${3:?output is required}
baseline=${4-}
drawio_bin=${5:?drawio_bin is required}
bun run scripts/drawio/candidate-svg-rasterize.ts --assert-output "$output"
timing="$output/timing"
mkdir -p "$timing"
manifest="$timing/fixture-inputs.sha256"
files=("$fixtures"/*.drawio)
if [ -f "${files[0]}" ]; then
  shasum -a 256 "${files[@]}" > "$manifest"
else
  : > "$manifest"
fi
measure=(python3 -B node_modules/katana-render-validation/scripts/validation-timing/measure.py)
inputs=(--input "$manifest")
set +e
interrupted=0
cleanup_failed=0
managed_pids=()
signal_process() {
  local signal="$1" pid="$2"
  kill -"$signal" "$pid" 2>/dev/null || true
}
stop_managed() {
  local signal="$1" pid
  for pid in "${managed_pids[@]}"; do signal_process "$signal" "$pid"; done
}
on_signal() {
  if [ "$interrupted" -eq 0 ]; then interrupted="$1"; fi
  stop_managed "$2"
}
trap 'on_signal 130 INT' INT
trap 'on_signal 143 TERM' TERM
trap 'on_signal 129 HUP' HUP
run_measure() {
  exec python3 -c 'import os,signal,subprocess,sys,time
child=subprocess.Popen(sys.argv[1:],start_new_session=True)
def relay(signum,_):
    if os.name == "nt": subprocess.run(["taskkill","/PID",str(child.pid),"/T","/F"],check=False)
    else:
        try: os.killpg(child.pid,signum)
        except ProcessLookupError: pass
for name in ("SIGINT","SIGTERM","SIGHUP"): signal.signal(getattr(signal,name),relay)
status=child.wait()
if os.name != "nt":
    forced=False; deadline=time.monotonic()+10; force_at=time.monotonic()+2
    while True:
        try: os.killpg(child.pid,0)
        except ProcessLookupError: break
        except PermissionError: pass
        if not forced and time.monotonic() >= force_at:
            try: os.killpg(child.pid,signal.SIGKILL)
            except ProcessLookupError: break
            forced=True
        if time.monotonic() >= deadline: raise SystemExit(70)
        time.sleep(0.05)
raise SystemExit(status)' "${measure[@]}" "$@"
}
wait_managed() {
  local pid="$1" status
  while true; do
    wait "$pid"
    status=$?
    if ! kill -0 "$pid" 2>/dev/null; then return "$status"; fi
  done
}
run_managed_measure() {
  run_measure "$@" &
  local pid=$!
  managed_pids=("$pid")
  wait_managed "$pid"
  local status=$?
  managed_pids=()
  return "$status"
}
active_groups=${DRAWIO_ACTIVE_GROUPS:-1}
case "$active_groups" in
  ''|*[!0-9]*) echo "DRAWIO_ACTIVE_GROUPS must be a positive integer" >&2; exit 2 ;;
esac
if [ "$active_groups" -lt 1 ]; then
  echo "DRAWIO_ACTIVE_GROUPS must be a positive integer" >&2
  exit 2
fi
# Official and candidate SVG generation share the one-third process budget.
candidate_active_groups=$((active_groups * 2))
DRAWIO_ACTIVE_GROUPS="$candidate_active_groups" run_measure --output "$timing/01-render.json" --check-id drawio-render-prebuilt "${inputs[@]}" -- just drawio-render-prebuilt "$fixtures" "$output/rendered" &
render_pid=$!
managed_pids+=("$render_pid")
run_measure --output "$timing/02-reference.json" --check-id drawio-reference-output "${inputs[@]}" -- just drawio-reference-output "$fixtures" "$output/official" &
reference_pid=$!
managed_pids+=("$reference_pid")
wait_managed "$render_pid"; render_status=$?
wait_managed "$reference_pid"; reference_status=$?
managed_pids=()
if [ "$render_status" -eq 70 ] || [ "$reference_status" -eq 70 ]; then cleanup_failed=1; fi
if [ "$cleanup_failed" -ne 0 ]; then exit 70; fi
if [ "$interrupted" -ne 0 ]; then exit "$interrupted"; fi
if [ "$render_status" -ne 0 ]; then exit "$render_status"; fi
if [ "$reference_status" -ne 0 ]; then exit "$reference_status"; fi
run_managed_measure --output "$timing/03-rasterize.json" --check-id drawio-candidate-rasterize "${inputs[@]}" -- bun run scripts/drawio/candidate-svg-rasterize.ts --binary "$drawio_bin" --fixtures "$fixtures" --candidate-svg "$output/rendered" --official "$output/official" --output "$output/rendered-native"
stage_status=$?
if [ "$stage_status" -eq 70 ]; then cleanup_failed=1; fi
if [ "$cleanup_failed" -ne 0 ]; then exit 70; fi
if [ "$interrupted" -ne 0 ]; then exit "$interrupted"; fi
if [ "$stage_status" -ne 0 ]; then exit "$stage_status"; fi
if [ -n "$baseline" ]; then
  run_managed_measure --output "$timing/04-score.json" --check-id drawio-reference-compare "${inputs[@]}" -- bun run scripts/drawio/reference-compare.ts --official "$output/official" --katana "$output/rendered-native" --output "$output/comparison" --min-score "$min_score" --baseline "$baseline"
else
  run_managed_measure --output "$timing/04-score.json" --check-id drawio-reference-compare "${inputs[@]}" -- bun run scripts/drawio/reference-compare.ts --official "$output/official" --katana "$output/rendered-native" --output "$output/comparison" --min-score "$min_score"
fi
stage_status=$?
if [ "$stage_status" -eq 70 ]; then cleanup_failed=1; fi
if [ "$cleanup_failed" -ne 0 ]; then exit 70; fi
if [ "$interrupted" -ne 0 ]; then exit "$interrupted"; fi
exit "$stage_status"
