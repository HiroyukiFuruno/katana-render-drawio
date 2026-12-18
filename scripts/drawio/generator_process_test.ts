import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const repositoryRoot = path.resolve(".");

async function waitForFile(file: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!fs.existsSync(file) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(fs.existsSync(file)).toBe(true);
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

test("generator interruption reaps an ignoring descendant", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-generator-process-"));
  const pidFile = path.join(root, "grandchild.pid");
  const helper = path.join(root, "helper.ts");
  const runner = path.join(root, "runner.ts");
  fs.writeFileSync(
    helper,
    `import fs from "node:fs";
const child = Bun.spawn({ cmd: ["sh", "-c", "trap '' INT TERM HUP; sleep 30"], stdout: "ignore", stderr: "ignore" });
fs.writeFileSync(process.argv[2], String(child.pid));
setInterval(() => {}, 1000);
`,
  );
  fs.writeFileSync(
    runner,
    `import { runOwnedProcess } from ${JSON.stringify(path.join(repositoryRoot, "scripts/drawio/generator_process.ts"))};
process.exitCode = await runOwnedProcess([process.execPath, ${JSON.stringify(helper)}, process.argv[2]], process.cwd());
`,
  );
  const processHandle = Bun.spawn([process.execPath, runner, pidFile], {
    cwd: root,
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    await waitForFile(pidFile);
    const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
    processHandle.kill("SIGTERM");
    expect(await processHandle.exited).toBe(143);
    await waitForGone(grandchild);
  } finally {
    processHandle.kill("SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  }
});
