import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runOwnedProcessWithEvents } from "./generator_process_events";

// WindowsはPOSIXのSIGTERMではなくtaskkillで終了する。
test.skipIf(process.platform === "win32")("aborting an official generator that ignores TERM reaps it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-event-abort-"));
  const pidFile = path.join(root, "pid");
  const controller = new AbortController();
  const source = `process.on("SIGTERM", () => {});require("node:fs").writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000);`;
  const running = runOwnedProcessWithEvents([process.execPath, "-e", source], process.cwd(), {
    runToken: "run-1", expectations: [], onEvent: () => {}, signal: controller.signal,
  }).then(() => "resolved", () => "rejected");
  try {
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fs.existsSync(pidFile)).toBe(true);
    controller.abort();
    const result = await Promise.race([running, new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 4_500))]);
    expect(result).toBe("rejected");
  } finally {
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      try { process.kill(-pid, "SIGKILL"); } catch {}
    }
    await running;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 12_000);
