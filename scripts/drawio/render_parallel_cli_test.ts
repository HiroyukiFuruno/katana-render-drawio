import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("CLI logs the selected worker count and mode", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-parallel-log-"));
  try {
    const input = path.join(root, "one.drawio");
    fs.writeFileSync(input, "<mxfile />");
    const binary = path.join(root, "fake.mjs");
    fs.writeFileSync(
      binary,
      '#!/usr/bin/env bun\nconst a=process.argv; await Bun.write(a[a.indexOf("--output") + 1], a[a.indexOf("--input") + 1]);\n',
    );
    fs.chmodSync(binary, 0o755);
    const child = spawn(
      process.execPath,
      [
        path.resolve("scripts/drawio/render_parallel.ts"),
        "--binary",
        binary,
        "--fixtures",
        root,
        "--output",
        path.join(root, "output"),
        "--parallel",
        "1",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const exitCode = await new Promise<number | null>((resolve) =>
      child.once("close", (code) => resolve(code)),
    );
    expect(exitCode).toBe(0);
    expect(stderr).toContain("Draw.io render: fixtures=1 parallel=1 mode=explicit");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
