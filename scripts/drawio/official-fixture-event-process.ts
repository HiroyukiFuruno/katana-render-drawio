import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { ChildProcessOwner } from "./child_process_owner";
import {
  OfficialFixtureEventDecoder,
  type FixtureEventExpectation,
} from "./official-fixture-event-reader";
import type { OfficialFixtureCompletionEvent } from "./official-fixture-event-writer";

export type OfficialFixtureEventHandler = (
  event: OfficialFixtureCompletionEvent,
) => void | Promise<void>;
export type OfficialOwnerReapedHandler = () => void | Promise<void>;

type ChildExit = { code: number | null; signal: NodeJS.Signals | null };

export type OfficialFixtureEventFailureReason = "pipe" | "protocol" | "callback" | "child";

export class OfficialFixtureEventFailure extends Error {
  constructor(
    readonly reason: OfficialFixtureEventFailureReason,
    message: string,
    cause: unknown,
  ) {
    super(message);
    this.name = "OfficialFixtureEventFailure";
    this.cause = cause;
  }
}

export class OfficialFixtureChildExitError extends OfficialFixtureEventFailure {
  constructor(readonly code: number | null, readonly signal: NodeJS.Signals | null) {
    super("child", `official fixture generator failed: code=${code} signal=${signal}`, undefined);
    this.name = "OfficialFixtureChildExitError";
  }
}

export class OfficialFixtureEventCleanupError extends AggregateError {
  constructor(cause: unknown, cleanupError: unknown) {
    super([cause, cleanupError], "official fixture event processing and cleanup failed", { cause });
    this.name = "OfficialFixtureEventCleanupError";
  }
}

export function isOfficialFixtureCleanupFailure(error: unknown): boolean {
  return error instanceof OfficialFixtureEventCleanupError;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function eventPipe(child: ChildProcess): Readable {
  const pipe = child.stdio[3] as Readable | null | undefined;
  if (pipe === null || pipe === undefined || typeof pipe[Symbol.asyncIterator] !== "function") {
    throw new Error("official fixture child has no event pipe");
  }
  return pipe;
}

function waitForChild(child: ChildProcess): Promise<ChildExit> {
  return new Promise((resolve, reject) => {
    child.once("error", (error) => {
      reject(new OfficialFixtureEventFailure("child", "official fixture child process failed", error));
    });
    child.once("close", (code, signal) => {
      resolve({ code, signal });
    });
  });
}

async function drainEvents(
  pipe: Readable,
  decoder: OfficialFixtureEventDecoder,
  onEvent: OfficialFixtureEventHandler,
): Promise<void> {
  try {
    for await (const chunk of pipe) {
      let events: OfficialFixtureCompletionEvent[];
      try {
        events = decoder.push(chunk as Uint8Array);
      } catch (error) {
        throw new OfficialFixtureEventFailure(
          "protocol",
          `official fixture event decoding failed: ${errorMessage(error)}`,
          error,
        );
      }
      for (const event of events) {
        try {
          await onEvent(event);
        } catch (error) {
          throw new OfficialFixtureEventFailure(
            "callback",
            `official fixture event callback failed: ${errorMessage(error)}`,
            error,
          );
        }
      }
    }
  } catch (error) {
    if (error instanceof OfficialFixtureEventFailure) throw error;
    throw new OfficialFixtureEventFailure(
      "pipe",
      `official fixture event pipe failed: ${errorMessage(error)}`,
      error,
    );
  }
}

async function stopOwned(owner: ChildProcessOwner): Promise<void> {
  owner.terminate("SIGTERM");
  await owner.waitForAll();
}

export async function consumeOfficialFixtureEvents(
  child: ChildProcess,
  owner: ChildProcessOwner,
  runToken: string,
  expectations: readonly FixtureEventExpectation[],
  onEvent: OfficialFixtureEventHandler,
  onOwnerReaped?: OfficialOwnerReapedHandler,
): Promise<void> {
  try {
    const decoder = new OfficialFixtureEventDecoder(runToken, expectations);
    let pipe: Readable;
    try {
      pipe = eventPipe(child);
    } catch (error) {
      throw new OfficialFixtureEventFailure(
        "pipe",
        `official fixture event pipe is unavailable: ${errorMessage(error)}`,
        error,
      );
    }
    const draining = drainEvents(pipe, decoder, onEvent).catch((error) => {
      owner.terminate("SIGTERM");
      throw error;
    });
    const [, exit] = await Promise.all([draining, waitForChild(child)]);
    if (exit.code !== 0 || exit.signal !== null) {
      throw new OfficialFixtureChildExitError(exit.code, exit.signal);
    }
    try {
      decoder.finish();
    } catch (error) {
      throw new OfficialFixtureEventFailure(
        "protocol",
        `official fixture event inventory failed: ${errorMessage(error)}`,
        error,
      );
    }
    await owner.waitForAll();
    await onOwnerReaped?.();
  } catch (error) {
    try {
      await stopOwned(owner);
      await onOwnerReaped?.();
    } catch (cleanupError) {
      throw new OfficialFixtureEventCleanupError(error, cleanupError);
    }
    throw error;
  }
}
