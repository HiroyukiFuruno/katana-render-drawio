import { spawn } from "node:child_process";
import { ChildProcessOwner, installSignalHandlers } from "./child_process_owner";

export async function runOwnedProcess(command: string[], cwd: string): Promise<number> {
  const owner = new ChildProcessOwner();
  let interrupted: NodeJS.Signals | undefined;
  const removeSignalHandlers = installSignalHandlers(owner, (signal) => {
    interrupted = signal;
  });
  let result = 1;
  try {
    const child = spawn(command[0] as string, command.slice(1), {
      cwd,
      stdio: "inherit",
      detached: process.platform !== "win32",
    });
    owner.add(child);
    result = await new Promise<number>((resolve) => {
      let settled = false;
      const finish = (code: number): void => {
        if (!settled) {
          settled = true;
          resolve(code);
        }
      };
      child.once("error", () => finish(1));
      child.once("close", (code, signal) => finish(code ?? (signal === null ? 1 : 128)));
    });
    await owner.waitForAll();
  } finally {
    removeSignalHandlers();
  }
  if (interrupted === "SIGINT") return 130;
  if (interrupted === "SIGTERM") return 143;
  if (interrupted === "SIGHUP") return 129;
  return result;
}
