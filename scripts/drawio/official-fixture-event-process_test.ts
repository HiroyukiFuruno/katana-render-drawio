import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ChildProcessOwner } from "./child_process_owner";
import { OfficialFixtureEventDecoder } from "./official-fixture-event-reader";
import { consumeOfficialFixtureEvents } from "./official-fixture-event-process";
import { OfficialFixtureEventWriter } from "./official-fixture-event-writer";

const digest = (value: string) => value.repeat(64);
const expectations = [
  { slug: "first", inputPath: "fixtures/first.drawio", inputSha256: digest("a") },
  { slug: "second", inputPath: "fixtures/second.drawio", inputSha256: digest("b") },
];

async function eventLines(): Promise<string[]> {
  const lines: string[] = [];
  const writer = new OfficialFixtureEventWriter("run-1", (line) => lines.push(line));
  await writer.write({ ...expectations[0]!, svgSha256: digest("c"), pngSha256: digest("d") });
  await writer.write({ ...expectations[1]!, svgSha256: digest("e"), pngSha256: digest("f") });
  return lines;
}

function start(script: string): { child: ChildProcess; owner: ChildProcessOwner } {
  const child = spawn(process.execPath, ["-e", script], {
    stdio: ["ignore", "ignore", "ignore", "pipe"],
    detached: process.platform !== "win32",
  });
  const owner = new ChildProcessOwner();
  owner.add(child);
  return { child, owner };
}

function scriptFor(lines: string[], suffix = ""): string {
  return `const fs=require("node:fs");const lines=${JSON.stringify(lines)};fs.writeSync(3,lines[0].slice(0,11));setImmediate(()=>{fs.writeSync(3,lines[0].slice(11));${suffix}fs.writeSync(3,lines[1]);});`;
}

async function waitForFile(file: string): Promise<void> {
  for (let attempt = 0; attempt < 100 && !fs.existsSync(file); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(fs.existsSync(file)).toBe(true);
}

async function waitForGone(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    try { process.kill(pid, 0); } catch { return; }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`process ${pid} is still alive`);
}

test("drains chunked IPC and awaits handlers in event order", async () => {
  const { child, owner } = start(scriptFor(await eventLines()));
  const received: string[] = [];
  let active = 0;
  let maximum = 0;
  await consumeOfficialFixtureEvents(child, owner, "run-1", expectations, async (event) => {
    active += 1;
    maximum = Math.max(maximum, active);
    received.push(event.slug);
    await Promise.resolve();
    active -= 1;
  });
  expect(received).toEqual(["first", "second"]);
  expect(maximum).toBe(1);
});

test("rejects nonzero child and reaps it through the owner", async () => {
  const lines = await eventLines();
  const { child, owner } = start(scriptFor(lines, "process.exitCode=7;return;"));
  await expect(consumeOfficialFixtureEvents(child, owner, "run-1", expectations, () => {})).rejects.toThrow(
    "generator failed",
  );
  expect(child.exitCode).toBe(7);
});

test("stops an active child when event handling fails", async () => {
  const lines = await eventLines();
  const { child, owner } = start(scriptFor(lines, "setInterval(()=>{},1000);return;"));
  await expect(
    consumeOfficialFixtureEvents(child, owner, "run-1", expectations, () => {
      throw new Error("handler failed");
    }),
  ).rejects.toThrow("handler failed");
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
});

test("rejects missing inventory after a normal child exit", async () => {
  const lines = await eventLines();
  const { child, owner } = start(
    `const fs=require("node:fs");fs.writeSync(3,${JSON.stringify(lines[0])});`,
  );
  await expect(consumeOfficialFixtureEvents(child, owner, "run-1", expectations, () => {})).rejects.toThrow(
    "incomplete",
  );
  expect(child.exitCode).toBe(0);
});

test("reaps a TERM-ignoring setsid descendant after the generator closes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-event-owner-") );
  const pidFile = path.join(root, "descendant.pid");
  const script = `const fs=require("node:fs");const child=Bun.spawn({cmd:["python3","-c",${JSON.stringify("import os,signal,time; os.setsid(); signal.signal(signal.SIGTERM, signal.SIG_IGN); open(os.environ['PID_FILE'],'w').write(str(os.getpid())); time.sleep(30)")}],env:{...process.env,PID_FILE:process.argv[1]},stdout:"ignore",stderr:"ignore"});while(!fs.existsSync(process.argv[1])){}fs.writeSync(3,"{invalid-event}\\n");setTimeout(()=>process.exit(9),100);`;
  const child = spawn(process.execPath, ["-e", script, pidFile], { stdio: ["ignore", "ignore", "ignore", "pipe"], detached: process.platform !== "win32" });
  const owner = new ChildProcessOwner(); owner.add(child);
  try {
    await waitForFile(pidFile);
    const descendant = Number(fs.readFileSync(pidFile, "utf8"));
    await expect(consumeOfficialFixtureEvents(child, owner, "run-1", expectations, () => {})).rejects.toThrow("official fixture event");
    await waitForGone(descendant);
  } finally { owner.terminate("SIGKILL"); await owner.waitForAll(); fs.rmSync(root, { recursive: true, force: true }); }
});
