import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { ChildProcessOwner } from "./child_process_owner";

// WindowsはPOSIXのSIGTERMではなくtaskkillで終了する。
test.skipIf(process.platform === "win32")("terminate escalates even before a caller waits for the owner", async () => {
  const owner = new ChildProcessOwner();
  const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM",()=>{});console.log("ready");setInterval(()=>{},1000)'], {
    detached: true, stdio: ["ignore", "pipe", "ignore"],
  });
  owner.add(child);
  const closed = new Promise<string>((resolve) => child.once("close", () => resolve("closed")));
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once("data", () => resolve());
      child.once("error", reject);
    });
    owner.terminate("SIGTERM");
    const result = await Promise.race([closed, new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 4_500))]);
    expect(result).toBe("closed");
    await owner.waitForAll();
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid!, "SIGKILL"); } catch {}
    }
    await closed;
  }
}, 12_000);

test.skipIf(process.platform === "win32")("delayed escalation ignores a group whose original identity was never verified", async () => {
  const owner = new ChildProcessOwner();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    const internal = owner as unknown as { groups: Map<number, { pgid: number }>; send: (signal: NodeJS.Signals, verified: boolean) => void };
    internal.groups.set(child.pid!, { pgid: child.pid! });
    internal.send("SIGKILL", true);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    process.kill(child.pid!, 0);
  } finally {
    try { process.kill(-child.pid!, "SIGKILL"); } catch {}
    await closed;
  }
});
