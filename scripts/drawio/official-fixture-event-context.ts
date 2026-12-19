import fs from "node:fs";
import path from "node:path";
import { OfficialFixtureEventAdapter, type OfficialFixtureEventExpectation } from "./official-fixture-event-adapter";
import type { DrawioRenderFixture } from "./official-renderer";
import { isSafeRunToken } from "./official-fixture-event-writer";
import {
  OfficialFixtureEventWriter,
  type OfficialFixtureCompletionEvent,
} from "./official-fixture-event-writer";

export const EVENT_RUN_TOKEN_ENV = "KATANA_OFFICIAL_FIXTURE_EVENT_RUN_TOKEN";
export const EVENT_FD_ENV = "KATANA_OFFICIAL_FIXTURE_EVENT_FD";
export const EVENT_EXPECTATIONS_ENV = "KATANA_OFFICIAL_FIXTURE_EVENT_EXPECTATIONS";
const REGISTRY_SCHEMA = "katana-drawio-official-fixture-events-v1";

type EventRegistry = { schema: typeof REGISTRY_SCHEMA; fixtures: OfficialFixtureEventExpectation[] };

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}

function readRegistry(file: string): OfficialFixtureEventExpectation[] {
  const status = fs.lstatSync(file);
  if (!status.isFile() || status.isSymbolicLink()) throw new Error("official event registry is not a regular file");
  const value = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid official event registry");
  const registry = value as Record<string, unknown>;
  if (!exactKeys(registry, ["fixtures", "schema"]) || registry.schema !== REGISTRY_SCHEMA || !Array.isArray(registry.fixtures)) {
    throw new Error("invalid official event registry");
  }
  return registry.fixtures.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("invalid official event expectation");
    const record = item as Record<string, unknown>;
    if (!exactKeys(record, ["inputFile", "inputPath", "inputSha256", "slug"])) throw new Error("invalid official event expectation");
    if (typeof record.slug !== "string" || typeof record.inputPath !== "string" || typeof record.inputSha256 !== "string" || typeof record.inputFile !== "string") {
      throw new Error("invalid official event expectation");
    }
    if (!path.isAbsolute(record.inputFile)) throw new Error("official event inputFile must be absolute");
    return { slug: record.slug, inputPath: record.inputPath, inputSha256: record.inputSha256, inputFile: record.inputFile };
  });
}

export type OfficialFixtureEventContext = Readonly<{
  notify: (fixture: DrawioRenderFixture) => Promise<OfficialFixtureCompletionEvent>;
  finish: () => void;
}>;

async function writeWithBackpressure(stream: fs.WriteStream, line: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let callbackDone = false;
    let drainDone = true;
    let settled = false;
    const cleanup = () => {
      stream.removeListener("drain", onDrain);
      stream.removeListener("error", onError);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const complete = () => {
      if (settled || !callbackDone || !drainDone) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      stream.removeListener("drain", onDrain);
      fail(error);
    };
    const onDrain = () => {
      drainDone = true;
      complete();
    };
    stream.once("error", onError);
    try {
      drainDone = stream.write(line, (error?: Error | null) => {
        if (error !== undefined && error !== null) {
          fail(error);
          return;
        }
        callbackDone = true;
        complete();
      });
      if (!drainDone) stream.once("drain", onDrain);
    } catch (error) {
      fail(error);
    }
  });
}

export function createOfficialFixtureEventContext(
  stageOutputDir: string,
  runToken: string,
  eventFd: number,
  expectations: readonly OfficialFixtureEventExpectation[],
): OfficialFixtureEventContext {
  const stream = fs.createWriteStream(null, { fd: eventFd, autoClose: false });
  const writer = new OfficialFixtureEventWriter(runToken, (line) => {
    return writeWithBackpressure(stream, line);
  });
  const adapter = new OfficialFixtureEventAdapter(writer, stageOutputDir, expectations);
  return { notify: adapter.notify, finish: () => adapter.finish() };
}

export function loadOfficialFixtureEventContext(
  stageOutputDir: string,
  environment: NodeJS.ProcessEnv = process.env,
): OfficialFixtureEventContext | undefined {
  const runToken = environment[EVENT_RUN_TOKEN_ENV];
  const fd = environment[EVENT_FD_ENV];
  const registryFile = environment[EVENT_EXPECTATIONS_ENV];
  if (runToken === undefined && fd === undefined && registryFile === undefined) return undefined;
  if (runToken === undefined || fd === undefined || registryFile === undefined) {
    throw new Error("official fixture event mode requires run token, fd, and expectation registry");
  }
  if (!isSafeRunToken(runToken) || fd !== "3" || !path.isAbsolute(registryFile)) {
    throw new Error("invalid official fixture event mode configuration");
  }
  return createOfficialFixtureEventContext(stageOutputDir, runToken, 3, readRegistry(registryFile));
}
