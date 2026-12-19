import crypto from "node:crypto";
import path from "node:path";
import type { FixtureRecord, Manifest } from "./official-reference-cache";
import { runOwnedProcessWithEvents } from "./generator_process_events";
import {
  createGeneratedEventVerifier,
  type FixtureReadyCallback,
} from "./official-reference-materialize-events";

export type OfficialGeneratorControl = Readonly<{
  workerCount?: number;
  runToken?: string;
  onOwnerReaped?: () => void | Promise<void>;
  onCode?: (code: number) => void | Promise<void>;
  signal?: AbortSignal;
}>;

export type OfficialGeneratorResult = Readonly<{ code: number; verify: () => Promise<void> }>;

export async function runOfficialGenerator(
  fixtures: string,
  output: string,
  drawioJs: string,
  resources: string,
  resourceManifest: string,
  expected: Manifest,
  missing: readonly FixtureRecord[],
  eventRegistry: string,
  onReady?: FixtureReadyCallback,
  control?: OfficialGeneratorControl,
): Promise<OfficialGeneratorResult> {
  const verifier = createGeneratedEventVerifier(expected, missing, output, onReady);
  const expectations = missing.map((fixture) => ({
    slug: path.basename(fixture.input, ".drawio"),
    inputPath: fixture.input,
    inputSha256: fixture.inputSha256,
  }));
  const code = await runOwnedProcessWithEvents(
    [
      process.execPath,
      "run",
      path.join(process.cwd(), "scripts/drawio/diagram-update.ts"),
      "--fixtures",
      fixtures,
      "--output",
      output,
      "--drawio-js",
      drawioJs,
      "--resources",
      resources,
      "--resource-manifest",
      resourceManifest,
    ],
    process.cwd(),
    {
      runToken: control?.runToken ?? crypto.randomUUID(),
      expectations,
      expectationsFile: eventRegistry,
      onEvent: verifier.onEvent,
      ...(control?.onOwnerReaped === undefined ? {} : { onOwnerReaped: control.onOwnerReaped }),
      ...(control?.workerCount === undefined ? {} : { env: { DRAWIO_REFERENCE_JOBS: String(control.workerCount) } }),
      ...(control?.signal === undefined ? {} : { signal: control.signal }),
    },
  );
  await control?.onCode?.(code);
  if (code !== 0) return { code, verify: async () => {} };
  await verifier.finish();
  return { code: 0, verify: verifier.finish };
}
