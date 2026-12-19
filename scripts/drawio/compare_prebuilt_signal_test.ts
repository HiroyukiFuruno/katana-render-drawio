import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const repositoryRoot = path.resolve(".");
// PID取得10秒・本体の終了待機10秒・終了確認2秒を標準の5秒で打ち切らない。
const cleanupTestTimeoutMs = 25_000;

function executable(file: string, source: string): void {
  fs.writeFileSync(file, `#!/bin/sh\nset -eu\n${source}\n`, { mode: 0o755 });
}

async function waitForPid(file: string): Promise<number> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      const contents = fs.readFileSync(file, "utf8");
      const pid = Number(contents);
      if (/^\d+\n$/.test(contents) && Number.isSafeInteger(pid) && pid > 0) return pid;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`PID was not written to ${file}`);
}

async function waitForGone(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`process ${pid} is still alive`);
}

test("waits for a complete positive PID instead of reading an empty or partial file", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-pid-unit-"));
  const pidFile = path.join(root, "child.pid");
  try {
    fs.writeFileSync(pidFile, "");
    const pending = waitForPid(pidFile);
    await Bun.sleep(20);
    fs.writeFileSync(pidFile, "12");
    await Bun.sleep(20);
    fs.writeFileSync(pidFile, "123\n");
    expect(await pending).toBe(123);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an external TERM waits for both managed children before returning", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-signal-unit-"));
  const log = path.join(root, "stages.log");
  const grandchildPid = path.join(root, "grandchild.pid");
  try {
    fs.mkdirSync(path.join(root, "bin"));
    fs.mkdirSync(path.join(root, "scripts/drawio"), { recursive: true });
    fs.copyFileSync(
      path.join(repositoryRoot, "scripts/drawio/compare_prebuilt.sh"),
      path.join(root, "scripts/drawio/compare_prebuilt.sh"),
    );
    fs.mkdirSync(path.join(root, "fixtures"));
    fs.writeFileSync(path.join(root, "fixtures/example.drawio"), "fixture\n");
    const measure = path.join(
      root,
      "node_modules/katana-render-validation/scripts/validation-timing/measure.py",
    );
    fs.mkdirSync(path.dirname(measure), { recursive: true });
    fs.copyFileSync(
      path.join(
        repositoryRoot,
        "node_modules/katana-render-validation/scripts/validation-timing/measure.py",
      ),
      measure,
    );
    executable(
      path.join(root, "bin/just"),
      `printf '%s\n' "$*" >> "$DRAWIO_STAGE_LOG"
        stage="$1"
        [ "\${stage}" = "\${DRAWIO_FAIL_STAGE:-}" ] && exit 7
        (sleep 30) & grandchild="$!"
        printf '%s\n' "$grandchild" > "$DRAWIO_GRANDCHILD_PID_FILE"
        [ "\${DRAWIO_SLEEP_STAGE:-}" = both ] && sleep 0.25
        wait "$grandchild"
        mkdir -p "$3"`,
    );
    executable(
      path.join(root, "bin/bun"),
      `last=""; for value in "$@"; do last="$value"; done; [ "$last" = "$last" ]`,
    );
    const child = Bun.spawn({
      cmd: [
        "bash",
        path.join(root, "scripts/drawio/compare_prebuilt.sh"),
        path.join(root, "fixtures"),
        "99",
        path.join(root, "output"),
        "",
        "stub",
      ],
      cwd: root,
      env: {
        ...process.env,
        PATH: `${path.join(root, "bin")}:${process.env.PATH ?? ""}`,
        DRAWIO_STAGE_LOG: log,
        DRAWIO_GRANDCHILD_PID_FILE: grandchildPid,
        DRAWIO_SLEEP_STAGE: "both",
      },
      stdout: "ignore",
      stderr: "ignore",
    });
    const pid = await waitForPid(grandchildPid);
    child.kill("SIGTERM");
    expect(await child.exited).toBe(143);
    expect(fs.existsSync(path.join(root, "output/timing/03-rasterize.json"))).toBe(false);
    await waitForGone(pid);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, cleanupTestTimeoutMs);

test("a signal during rasterization also reaps an ignoring grandchild", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-late-signal-unit-"));
  const grandchildPid = path.join(root, "grandchild.pid");
  try {
    fs.mkdirSync(path.join(root, "bin"));
    fs.mkdirSync(path.join(root, "node_modules/katana-render-validation/scripts/validation-timing"), {
      recursive: true,
    });
    fs.copyFileSync(
      path.join(repositoryRoot, "scripts/drawio/compare_prebuilt.sh"),
      path.join(root, "compare_prebuilt.sh"),
    );
    fs.copyFileSync(
      path.join(repositoryRoot, "node_modules/katana-render-validation/scripts/validation-timing/measure.py"),
      path.join(root, "node_modules/katana-render-validation/scripts/validation-timing/measure.py"),
    );
    fs.mkdirSync(path.join(root, "fixtures"));
    fs.writeFileSync(path.join(root, "fixtures/example.drawio"), "fixture\n");
    executable(path.join(root, "bin/just"), `mkdir -p "$3"`);
    executable(
      path.join(root, "bin/bun"),
      `has_binary=0
        for value in "$@"; do [ "$value" = "--binary" ] && has_binary=1; done
        if [ "$has_binary" -eq 1 ]; then
          trap '' INT TERM HUP
          (trap '' INT TERM HUP; sleep 30) & grandchild="$!"
          printf '%s\n' "$grandchild" > "$DRAWIO_GRANDCHILD_PID_FILE"
          wait "$grandchild"
        fi`,
    );
    const child = Bun.spawn({
      cmd: ["bash", path.join(root, "compare_prebuilt.sh"), path.join(root, "fixtures"), "99", path.join(root, "output"), "", "stub"],
      cwd: root,
      env: {
        ...process.env,
        PATH: `${path.join(root, "bin")}:${process.env.PATH ?? ""}`,
        DRAWIO_GRANDCHILD_PID_FILE: grandchildPid,
      },
      stdout: "ignore",
      stderr: "ignore",
    });
    const pid = await waitForPid(grandchildPid);
    child.kill("SIGTERM");
    expect(await child.exited).toBe(143);
    expect(fs.existsSync(path.join(root, "output/timing/04-score.json"))).toBe(false);
    await waitForGone(pid);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, cleanupTestTimeoutMs);
