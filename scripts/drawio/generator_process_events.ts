import { spawn } from "node:child_process";
import path from "node:path";
import { ChildProcessOwner, installSignalHandlers } from "./child_process_owner";
import {
  consumeOfficialFixtureEvents,
  OfficialFixtureChildExitError,
  type OfficialOwnerReapedHandler,
  type OfficialFixtureEventHandler,
} from "./official-fixture-event-process";
import type { FixtureEventExpectation } from "./official-fixture-event-reader";
import { isSafeRunToken } from "./official-fixture-event-writer";

export const OFFICIAL_FIXTURE_EVENT_RUN_TOKEN_ENV = "KATANA_OFFICIAL_FIXTURE_EVENT_RUN_TOKEN";
export const OFFICIAL_FIXTURE_EVENT_FD_ENV = "KATANA_OFFICIAL_FIXTURE_EVENT_FD";
export const OFFICIAL_FIXTURE_EVENT_EXPECTATIONS_ENV = "KATANA_OFFICIAL_FIXTURE_EVENT_EXPECTATIONS";

export type RunOwnedProcessWithEventsOptions = Readonly<{
  runToken: string;
  expectations: readonly FixtureEventExpectation[];
  onEvent: OfficialFixtureEventHandler;
  onOwnerReaped?: OfficialOwnerReapedHandler;
  env?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  expectationsFile?: string;
}>;

function interruptedCode(signal: NodeJS.Signals | undefined): number | undefined {
  if (signal === "SIGINT") return 130;
  if (signal === "SIGTERM") return 143;
  if (signal === "SIGHUP") return 129;
  return undefined;
}

export async function runOwnedProcessWithEvents(
  command: string[],
  cwd: string,
  options: RunOwnedProcessWithEventsOptions,
): Promise<number> {
  if (command.length === 0 || command[0] === undefined) throw new Error("event process command is empty");
  if (!isSafeRunToken(options.runToken)) throw new Error("invalid official fixture run token");
  if (options.expectationsFile !== undefined && !path.isAbsolute(options.expectationsFile)) {
    throw new Error("official fixture expectation registry must be absolute");
  }
  const owner = new ChildProcessOwner();
  let cleanup: Promise<{ error?: unknown }> | undefined;
  const beginCleanup = () => {
    cleanup ??= owner.waitForAll().then(() => ({}), (error: unknown) => ({ error }));
  };
  const abort = () => { owner.terminate("SIGTERM"); beginCleanup(); };
  options.signal?.addEventListener("abort", abort, { once: true });
  let interrupted: NodeJS.Signals | undefined;
  const removeSignalHandlers = installSignalHandlers(owner, (signal) => {
    interrupted = signal;
    owner.terminate(signal);
    beginCleanup();
  });
  let result = 1;
  let failure: unknown;
  try {
    const child = spawn(command[0], command.slice(1), {
      cwd,
      env: {
        ...process.env,
        ...options.env,
        [OFFICIAL_FIXTURE_EVENT_RUN_TOKEN_ENV]: options.runToken,
        [OFFICIAL_FIXTURE_EVENT_FD_ENV]: "3",
        ...(options.expectationsFile === undefined
          ? {}
          : { [OFFICIAL_FIXTURE_EVENT_EXPECTATIONS_ENV]: options.expectationsFile }),
      },
      stdio: ["inherit", "inherit", "inherit", "pipe"],
      detached: process.platform !== "win32",
    });
    owner.add(child);
    if (options.signal?.aborted) abort();
    try {
      await consumeOfficialFixtureEvents(
        child,
        owner,
        options.runToken,
        options.expectations,
        options.onEvent,
        options.onOwnerReaped,
      );
      result = 0;
    } catch (error) {
      failure = error;
    }
  } finally {
    options.signal?.removeEventListener("abort", abort);
    removeSignalHandlers();
  }
  if (cleanup !== undefined) {
    const result = await cleanup;
    if ("error" in result) {
      throw new AggregateError(failure === undefined ? [result.error] : [failure, result.error], "official generator cleanup failed");
    }
  }
  if (failure !== undefined) {
    const signalCode = interruptedCode(interrupted);
    if (
      signalCode !== undefined &&
      failure instanceof OfficialFixtureChildExitError &&
      (failure.signal === interrupted || failure.code === signalCode)
    ) {
      return signalCode;
    }
    throw failure;
  }
  return interruptedCode(interrupted) ?? result;
}
