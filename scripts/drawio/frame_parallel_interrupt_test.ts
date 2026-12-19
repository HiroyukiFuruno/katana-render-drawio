import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// WindowsはPOSIXのプロセスグループやSIGTERMではなくtaskkillで終了する。
test.skipIf(process.platform === "win32")("frame interruption reaps a TERM-ignoring worker", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-frame-interrupt-"));
  const ready = path.join(root, "pid");
  const executable = path.join(root, "magick");
  fs.writeFileSync(executable, `#!/bin/sh\ntrap '' TERM\nprintf '%s' "$$" > "$FRAME_PID"\nwhile :; do sleep 1; done\n`, { mode: 0o755 });
  const module = path.resolve("scripts/drawio/frame_parallel.ts");
  const runner = `import {frameNativePngs} from ${JSON.stringify(module)}; await frameNativePngs([{rawPng:"in.png",output:"out.png"}],1);`;
  const parent = spawn(process.execPath, ["-e", runner], {
    env: { ...process.env, PATH: `${root}:${process.env.PATH ?? ""}`, FRAME_PID: ready }, stdio: "ignore",
  });
  const closed = new Promise<string>((resolve) => parent.once("close", () => resolve("closed")));
  try {
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(ready) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fs.existsSync(ready)).toBe(true);
    parent.kill("SIGTERM");
    const result = await Promise.race([closed, new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 4_500))]);
    expect(result).toBe("closed");
    expect(parent.exitCode).not.toBe(0);
  } finally {
    if (fs.existsSync(ready)) {
      try { process.kill(-Number(fs.readFileSync(ready, "utf8")), "SIGKILL"); } catch {}
    }
    parent.kill("SIGKILL");
    await closed;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 12_000);
