import { expect, test } from "bun:test";
import fs from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { ChildProcessOwner } from "./child_process_owner";
import { runOwnedProcessWithEvents } from "./generator_process_events";
import { OfficialFixtureEventWriter } from "./official-fixture-event-writer";

const digest = (value: string) => value.repeat(64);
const expected = { slug: "first", inputPath: "fixtures/first.drawio", inputSha256: digest("a") };

async function eventLine(): Promise<string> {
  const lines: string[] = [];
  const writer = new OfficialFixtureEventWriter("run-1", (line) => lines.push(line));
  await writer.write({ ...expected, svgSha256: digest("b"), pngSha256: digest("c") });
  return lines[0] as string;
}

function command(line: string, suffix = ""): string[] {
  return [
    process.execPath,
    "-e",
    `const fs=require("node:fs");fs.writeSync(3,${JSON.stringify(line)});${suffix}`,
  ];
}

test("returns success after receiving and handling a real child event", async () => {
  const received: string[] = [];
  const code = await runOwnedProcessWithEvents(command(await eventLine()), process.cwd(), {
    runToken: "run-1",
    expectations: [expected],
    onEvent: (event) => received.push(event.slug),
  });
  expect(code).toBe(0);
  expect(received).toEqual(["first"]);
});

test("propagates a mid-stream child failure", async () => {
  const received: string[] = [];
  await expect(
    runOwnedProcessWithEvents(
      command(await eventLine(), "process.exitCode=7;"),
      process.cwd(),
      { runToken: "run-1", expectations: [expected], onEvent: (event) => received.push(event.slug) },
    ),
  ).rejects.toThrow("generator failed");
  expect(received).toEqual(["first"]);
});

test("propagates a child failure before notification", async () => {
  await expect(
    runOwnedProcessWithEvents(
      [process.execPath, "-e", "process.exitCode=7;"],
      process.cwd(),
      { runToken: "run-1", expectations: [expected], onEvent: () => {} },
    ),
  ).rejects.toThrow("generator failed");
});

test("forwards interruption and reaps the real child", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "drawio-event-process-runner-"));
  const ready = path.join(root, "ready");
  const runner = path.join(root, "runner.ts");
  const line = await eventLine();
  fs.writeFileSync(
    runner,
    `import fs from "node:fs";
import { runOwnedProcessWithEvents } from ${JSON.stringify(path.resolve("scripts/drawio/generator_process_events.ts"))};
const code = await runOwnedProcessWithEvents([process.execPath, "-e", ${JSON.stringify(`const fs=require("node:fs");fs.writeFileSync(${JSON.stringify(ready)},"ready");fs.writeSync(3,${JSON.stringify(line)});setInterval(()=>{},1000);`)}], process.cwd(), { runToken: "run-1", expectations: [${JSON.stringify(expected)}], onEvent: () => {} });
process.exitCode = code;
`,
  );
  const processHandle = spawn(process.execPath, [runner], { stdio: "ignore" });
  try {
    const deadline = Date.now() + 2_000;
    while (!fs.existsSync(ready) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fs.existsSync(ready)).toBe(true);
    processHandle.kill("SIGTERM");
    await new Promise<void>((resolve) => processHandle.once("close", () => resolve()));
    expect(processHandle.exitCode).toBe(143);
  } finally {
    processHandle.kill("SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("keeps an independent callback failure when SIGTERM arrives during recovery", async () => {
  let thrown: unknown;
  try {
    await runOwnedProcessWithEvents(
      command(await eventLine(), "setInterval(()=>{},1000);"),
      process.cwd(),
      {
        runToken: "run-1",
        expectations: [expected],
        onEvent: () => {
          process.kill(process.pid, "SIGTERM");
          throw new Error("independent callback failure");
        },
      },
    );
  } catch (error) {
    thrown = error;
  }
  expect(String(thrown)).toContain("independent callback failure");
  expect(String(thrown)).not.toContain("143");
});

test("propagates cleanup failure instead of hiding it behind signal status", async () => {
  const originalWaitForAll = ChildProcessOwner.prototype.waitForAll;
  ChildProcessOwner.prototype.waitForAll = async function () {
    await originalWaitForAll.call(this);
    throw new Error("cleanup failure");
  };
  try {
    let thrown: unknown;
    try {
      await runOwnedProcessWithEvents(
      command(await eventLine(), "setInterval(()=>{},1000);"),
        process.cwd(),
        {
          runToken: "run-1",
          expectations: [expected],
          onEvent: () => process.kill(process.pid, "SIGTERM"),
        },
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown instanceof AggregateError).toBe(true);
    if (thrown instanceof AggregateError) {
      expect(thrown.errors.some((item) => String(item).includes("cleanup failure"))).toBe(true);
    }
  } finally {
    ChildProcessOwner.prototype.waitForAll = originalWaitForAll;
  }
});
