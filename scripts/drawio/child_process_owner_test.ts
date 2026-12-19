import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "bun:test";
import { ChildProcessOwner } from "./child_process_owner";

async function waitForFile(file: string): Promise<void> {
  for (let attempt = 0; attempt < 100 && !fs.existsSync(file); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(fs.existsSync(file)).toBe(true);
}

async function waitForGone(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
    if (state.status !== 0 || state.stdout.trim().startsWith("Z")) return;
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`process ${pid} is still alive`);
}

test("terminates and reaps an owned process group including its child", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-process-owner-"));
  const pidFile = path.join(root, "pids");
  const helper = path.join(root, "helper.ts");
  fs.writeFileSync(
    helper,
    `import fs from "node:fs";
const child = Bun.spawn({ cmd: ["sh", "-c", "trap '' INT TERM HUP; sleep 30"], stdout: "ignore", stderr: "ignore" });
fs.writeFileSync(process.argv[2], JSON.stringify({ child: process.pid, grandchild: child.pid }));
setInterval(() => {}, 1000);
`,
  );
  const owner = new ChildProcessOwner();
  const processHandle = spawn(process.execPath, [helper, pidFile], {
    detached: process.platform !== "win32",
    stdio: "ignore",
  });
  owner.add(processHandle);
  try {
    await waitForFile(pidFile);
    const pids = JSON.parse(fs.readFileSync(pidFile, "utf8")) as {
      child: number;
      grandchild: number;
    };
    owner.terminate("SIGTERM");
    await owner.waitForAll();
    await waitForGone(pids.child);
    await waitForGone(pids.grandchild);
  } finally {
    owner.terminate("SIGKILL");
    await owner.waitForAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tracks a descendant that creates its own session", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-process-owner-session-"));
  const pidFile = path.join(root, "pids");
  const childPidFile = path.join(root, "detached.pid");
  const helper = path.join(root, "helper.ts");
  fs.writeFileSync(
    helper,
    `import fs from "node:fs";
const child = Bun.spawn({ cmd: ["python3", "-c", "import os,signal,time; os.setsid(); signal.signal(signal.SIGTERM, signal.SIG_IGN); open(os.environ['PID_FILE'], 'w').write(str(os.getpid())); time.sleep(30)"], env: { ...process.env, PID_FILE: process.argv[3] }, stdout: "ignore", stderr: "ignore" });
fs.writeFileSync(process.argv[2], JSON.stringify({ child: process.pid, grandchild: child.pid }));
setInterval(() => {}, 1000);
`,
  );
  const owner = new ChildProcessOwner();
  const processHandle = spawn(process.execPath, [helper, pidFile, childPidFile], {
    detached: process.platform !== "win32",
    stdio: "ignore",
  });
  owner.add(processHandle);
  try {
    await waitForFile(pidFile);
    await waitForFile(childPidFile);
    const pids = JSON.parse(fs.readFileSync(pidFile, "utf8")) as {
      child: number;
      grandchild: number;
    };
    owner.terminate("SIGTERM");
    await owner.waitForAll();
    await waitForGone(pids.child);
    await waitForGone(pids.grandchild);
  } finally {
    owner.terminate("SIGKILL");
    await owner.waitForAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("keeps observation failure active instead of treating it as reaped", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-process-owner-no-ps-"));
  const owner = new ChildProcessOwner(path.join(root, "no-ps"));
  try {
    (owner as unknown as { captureDescendants: () => void }).captureDescendants();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  expect((owner as unknown as { liveDescendants: () => boolean }).liveDescendants()).toBe(true);
});

test("parses full start time and does not signal a reused PID", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-process-owner-identity-"));
  const tableScript = path.join(root, "ps");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  fs.writeFileSync(tableScript, `#!/bin/sh\nprintf '%s\\n' '${child.pid} 1 ${child.pid} S Mon Jan 2 03:04:05 2026'\n`);
  fs.chmodSync(tableScript, 0o700);
  const owner = new ChildProcessOwner(tableScript);
  const internal = owner as unknown as { processTable: () => Map<number, { started: string }>; descendants: Map<number, string>; groups: Map<number, { started?: string; pgid?: number }> };
  try {
    expect(internal.processTable().get(child.pid!)?.started).toBe("Mon Jan 2 03:04:05 2026");
    internal.descendants.set(child.pid!, "Mon Jan 1 03:04:05 2026");
    internal.groups.set(child.pid!, { started: "Mon Jan 1 03:04:05 2026", pgid: child.pid });
    owner.terminate("SIGTERM");
    await owner.waitForAll();
    expect(child.exitCode).toBeNull();
  } finally {
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("keeps a same-group child after its leader exits", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-process-owner-group-"));
  const pidFile = path.join(root, "pids");
  const helper = path.join(root, "helper.ts");
  fs.writeFileSync(helper, `import fs from "node:fs";const child=Bun.spawn({cmd:["sh","-c","trap '' TERM INT HUP; sleep 30"],stdout:"ignore",stderr:"ignore"});child.unref();fs.writeFileSync(process.argv[2],String(child.pid));`);
  const owner = new ChildProcessOwner();
  const processHandle = spawn(process.execPath, [helper, pidFile], { detached: process.platform !== "win32", stdio: "ignore" });
  owner.add(processHandle);
  const leaderClosed = new Promise<void>((resolve) => processHandle.once("close", () => resolve()));
  try {
    await waitForFile(pidFile);
    const descendant = Number(fs.readFileSync(pidFile, "utf8"));
    await leaderClosed;
    owner.terminate("SIGTERM"); await owner.waitForAll(); await waitForGone(descendant);
  } finally { owner.terminate("SIGKILL"); await owner.waitForAll(); fs.rmSync(root, { recursive: true, force: true }); }
});
