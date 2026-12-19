export const OFFICIAL_FIXTURE_EVENT_VERSION = 1 as const;
export const MAX_OFFICIAL_FIXTURE_EVENT_BYTES = 16 * 1024;

export type FixtureCompletionPayload = Readonly<{
  slug: string;
  inputPath: string;
  inputSha256: string;
  svgSha256: string;
  pngSha256: string;
}>;

export type OfficialFixtureCompletionEvent = Readonly<{
  version: typeof OFFICIAL_FIXTURE_EVENT_VERSION;
  type: "fixture-ready";
  runToken: string;
  sequence: number;
  slug: string;
  input: { path: string; sha256: string };
  files: [{ path: string; sha256: string }, { path: string; sha256: string }];
}>;

export type EventLineSink = (line: string) => void | Promise<void>;

export function isSafeRelativePath(value: string): boolean {
  if (
    value.length === 0 ||
    value.includes("\u0000") ||
    value.startsWith("/") ||
    value.startsWith("\\") ||
    /^[A-Za-z]:/u.test(value)
  ) {
    return false;
  }
  return !value.split(/[\\/]/u).some((part) => part.length === 0 || part === "." || part === "..");
}

export function isSafeSlug(value: string): boolean {
  return value.length > 0 && value !== "." && value !== ".." && !/[\\/\u0000]/u.test(value);
}

export function isSha256(value: string): boolean {
  return /^[0-9a-f]{64}$/u.test(value);
}

export function isSafeRunToken(value: string): boolean {
  return /^[A-Za-z0-9._:-]{1,128}$/u.test(value);
}

export function validateEventLineSize(line: string): void {
  if (Buffer.byteLength(line, "utf8") > MAX_OFFICIAL_FIXTURE_EVENT_BYTES) {
    throw new Error("official fixture event exceeds size limit");
  }
}

function validateToken(value: string): void {
  if (!isSafeRunToken(value)) throw new Error("invalid official fixture run token");
}

function validatePayload(payload: FixtureCompletionPayload): void {
  if (!isSafeSlug(payload.slug)) throw new Error("invalid official fixture slug");
  if (!isSafeRelativePath(payload.inputPath)) throw new Error("invalid official fixture input path");
  if (!isSha256(payload.inputSha256) || !isSha256(payload.svgSha256) || !isSha256(payload.pngSha256)) {
    throw new Error("official fixture event digest must be SHA-256");
  }
}

export class OfficialFixtureEventWriter {
  private nextSequence = 1;
  private readonly seen = new Set<string>();
  private closed = false;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly runToken: string,
    private readonly sink: EventLineSink,
  ) {
    validateToken(runToken);
  }

  async write(payload: FixtureCompletionPayload): Promise<OfficialFixtureCompletionEvent> {
    if (this.closed) throw new Error("official fixture event writer is closed");
    validatePayload(payload);
    if (this.seen.has(payload.slug)) throw new Error(`duplicate official fixture: ${payload.slug}`);
    const event: OfficialFixtureCompletionEvent = {
      version: OFFICIAL_FIXTURE_EVENT_VERSION,
      type: "fixture-ready",
      runToken: this.runToken,
      sequence: this.nextSequence,
      slug: payload.slug,
      input: { path: payload.inputPath, sha256: payload.inputSha256 },
      files: [
        { path: `${payload.slug}.svg`, sha256: payload.svgSha256 },
        { path: `${payload.slug}.png`, sha256: payload.pngSha256 },
      ],
    };
    const line = `${JSON.stringify(event)}\n`;
    validateEventLineSize(line);
    this.seen.add(payload.slug);
    this.nextSequence += 1;
    const write = this.writeQueue.then(() => this.sink(line));
    this.writeQueue = write.then(
      () => undefined,
      () => undefined,
    );
    await write;
    return event;
  }

  close(): void {
    this.closed = true;
  }
}
