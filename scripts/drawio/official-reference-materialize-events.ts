import fs from "node:fs";
import path from "node:path";
import type { FixtureRecord, Manifest } from "./official-reference-cache";
import { fileSha256 } from "./official-reference-cache";
import type { OfficialFixtureCompletionEvent } from "./official-fixture-event-writer";

export type FixtureReadySource = "cache" | "generated";
export type FixtureReadyLease = { readonly done: Promise<void> };
export type FixtureReadyCallback = (
  fixture: FixtureRecord,
  source: FixtureReadySource,
  outputDir: string,
) => void | FixtureReadyLease | Promise<void | FixtureReadyLease>;

export class FixtureReadyLeaseFailure extends AggregateError {
  constructor(errors: readonly unknown[]) {
    const detail = errors.map((error) => (error instanceof Error ? error.message : String(error))).join("; ");
    super(errors, `official fixture consumer did not complete safely${detail ? `: ${detail}` : ""}`);
    this.name = "FixtureReadyLeaseFailure";
  }
}

export function createFixtureReadyCollector(onReady?: FixtureReadyCallback, signal?: AbortSignal): {
  callback: FixtureReadyCallback;
  wait: () => Promise<void>;
} {
  const leases: FixtureReadyLease[] = [];
  const callback: FixtureReadyCallback = async (fixture, source, outputDir) => {
    const lease = await onReady?.(fixture, source, outputDir);
    if (lease !== undefined) leases.push(lease);
  };
  const wait = async (): Promise<void> => {
    const pending = leases.splice(0).map((lease) => lease.done);
    if (pending.length === 0) return;
    const settled = Promise.allSettled(pending);
    let results: PromiseSettledResult<void>[];
    if (signal === undefined) results = await settled;
    else {
      if (signal.aborted) throw new FixtureReadyLeaseFailure([new Error("official fixture consumer lease aborted")]);
      const aborted = new Promise<never>((_, reject) => {
        const onAbort = () => reject(new FixtureReadyLeaseFailure([new Error("official fixture consumer lease aborted")]));
        signal.addEventListener("abort", onAbort, { once: true });
        void settled.finally(() => signal.removeEventListener("abort", onAbort));
      });
      results = await Promise.race([settled, aborted]);
    }
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    if (errors.length > 0) throw new FixtureReadyLeaseFailure(errors);
  };
  return { callback, wait };
}

const REGISTRY_SCHEMA = "katana-drawio-official-fixture-events-v1";

function regularFile(file: string, label: string): void {
  const status = fs.lstatSync(file);
  if (!status.isFile() || status.isSymbolicLink()) throw new Error(`${label} is not a regular file`);
}

function slugOf(fixture: FixtureRecord): string {
  return path.basename(fixture.input, ".drawio");
}

export function createEventRegistry(stage: string, fixtures: readonly FixtureRecord[]): string {
  const file = path.join(stage, "official-fixture-events.json");
  const registry = {
    schema: REGISTRY_SCHEMA,
    fixtures: fixtures.map((fixture) => ({
      slug: slugOf(fixture),
      inputPath: fixture.input,
      inputSha256: fixture.inputSha256,
      inputFile: path.resolve(process.cwd(), fixture.input),
    })),
  };
  fs.writeFileSync(file, `${JSON.stringify(registry)}\n`, { flag: "wx" });
  return file;
}

function verifyEvent(
  event: OfficialFixtureCompletionEvent,
  fixture: FixtureRecord,
  stagedOutput: string,
): void {
  if (
    event.slug !== slugOf(fixture) ||
    event.input.path !== fixture.input ||
    event.input.sha256 !== fixture.inputSha256
  ) {
    throw new Error(`official fixture event expectation mismatch: ${event.slug}`);
  }
  const inputFile = path.resolve(process.cwd(), fixture.input);
  regularFile(inputFile, "official fixture input");
  if (fileSha256(inputFile) !== fixture.inputSha256) {
    throw new Error(`official fixture input changed: ${event.slug}`);
  }
  for (const file of event.files) {
    const output = path.join(stagedOutput, file.path);
    regularFile(output, `official fixture ${file.path}`);
    if (fileSha256(output) !== file.sha256) {
      throw new Error(`official fixture output changed: ${event.slug}`);
    }
  }
}

export function createGeneratedEventVerifier(
  expected: Manifest,
  missing: readonly FixtureRecord[],
  stagedOutput: string,
  onReady?: FixtureReadyCallback,
): { onEvent: (event: OfficialFixtureCompletionEvent) => Promise<void>; finish: () => Promise<void> } {
  const fixtures = new Map(
    missing.map((fixture): [string, FixtureRecord] => [slugOf(fixture), fixture]),
  );
  const expectedInputs = new Set(expected.fixtures.map((fixture) => fixture.input));
  if (missing.some((fixture) => !expectedInputs.has(fixture.input))) {
    throw new Error("official fixture event expectation is outside the manifest");
  }
  const events = new Map<string, OfficialFixtureCompletionEvent>();
  const onEvent = async (event: OfficialFixtureCompletionEvent): Promise<void> => {
    const fixture = fixtures.get(event.slug);
    if (fixture === undefined || events.has(event.slug)) {
      throw new Error(`unexpected official fixture event: ${event.slug}`);
    }
    verifyEvent(event, fixture, stagedOutput);
    events.set(event.slug, event);
    await onReady?.(fixture, "generated", stagedOutput);
  };
  const finish = async (): Promise<void> => {
    if (events.size !== missing.length) {
      throw new Error("official fixture event inventory is incomplete");
    }
    for (const [slug, event] of events) {
      verifyEvent(event, fixtures.get(slug) as FixtureRecord, stagedOutput);
    }
  };
  return { onEvent, finish };
}

export async function notifyCacheFixtureReady(
  callback: FixtureReadyCallback | undefined,
  fixture: FixtureRecord,
  outputDir: string,
): Promise<FixtureReadyLease | undefined> {
  const lease = await callback?.(fixture, "cache", outputDir);
  return lease === undefined ? undefined : lease;
}
