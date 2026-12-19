import {
  isSafeRelativePath,
  isSafeRunToken,
  isSafeSlug,
  isSha256,
  MAX_OFFICIAL_FIXTURE_EVENT_BYTES,
  OFFICIAL_FIXTURE_EVENT_VERSION,
  validateEventLineSize,
  type OfficialFixtureCompletionEvent,
} from "./official-fixture-event-writer";

export type FixtureEventExpectation = Readonly<{
  slug: string;
  inputPath: string;
  inputSha256: string;
}>;

type EventRecord = Record<string, unknown>;

function exactKeys(value: EventRecord, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}

function objectValue(value: unknown, name: string): EventRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`invalid event ${name}`);
  }
  return value as EventRecord;
}

function stringValue(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`invalid event ${name}`);
  return value;
}

function validateEvent(
  value: unknown,
  runToken: string,
  sequence: number,
  expected: Map<string, FixtureEventExpectation>,
  seen: Set<string>,
): OfficialFixtureCompletionEvent {
  const record = objectValue(value, "record");
  if (!exactKeys(record, ["files", "input", "runToken", "sequence", "slug", "type", "version"])) {
    throw new Error("invalid official fixture event fields");
  }
  if (record.version !== OFFICIAL_FIXTURE_EVENT_VERSION || record.type !== "fixture-ready") {
    throw new Error("unsupported official fixture event");
  }
  if (record.runToken !== runToken || record.sequence !== sequence) {
    throw new Error("official fixture event order or token mismatch");
  }
  const slug = stringValue(record.slug, "slug");
  if (!isSafeSlug(slug) || !expected.has(slug) || seen.has(slug)) {
    throw new Error(`unexpected or duplicate official fixture: ${slug}`);
  }
  const input = objectValue(record.input, "input");
  if (!exactKeys(input, ["path", "sha256"])) {
    throw new Error("invalid official fixture input fields");
  }
  const inputPath = stringValue(input.path, "input path");
  const inputSha256 = stringValue(input.sha256, "input digest");
  const wanted = expected.get(slug) as FixtureEventExpectation;
  if (
    !isSafeRelativePath(inputPath) ||
    inputPath !== wanted.inputPath ||
    inputSha256 !== wanted.inputSha256
  ) {
    throw new Error(`official fixture input mismatch: ${slug}`);
  }
  const files = record.files;
  if (!Array.isArray(files) || files.length !== 2) {
    throw new Error(`official fixture files mismatch: ${slug}`);
  }
  const normalized = files.map((file, index) => {
    const item = objectValue(file, `file ${index + 1}`);
    if (!exactKeys(item, ["path", "sha256"])) {
      throw new Error("invalid official fixture file fields");
    }
    const path = stringValue(item.path, "file path");
    const sha256 = stringValue(item.sha256, "file digest");
    if (!isSha256(sha256)) throw new Error("invalid official fixture file digest");
    return { path, sha256 };
  });
  const svg = normalized[0];
  const png = normalized[1];
  if (svg?.path !== `${slug}.svg` || png?.path !== `${slug}.png`) {
    throw new Error(`official fixture output names mismatch: ${slug}`);
  }
  return {
    version: OFFICIAL_FIXTURE_EVENT_VERSION,
    type: "fixture-ready",
    runToken,
    sequence,
    slug,
    input: { path: inputPath, sha256: inputSha256 },
    files: [svg, png],
  };
}

export class OfficialFixtureEventDecoder {
  private buffer = "";
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private readonly expected: Map<string, FixtureEventExpectation>;
  private readonly seen = new Set<string>();
  private nextSequence = 1;
  private finished = false;

  constructor(private readonly runToken: string, expectations: readonly FixtureEventExpectation[]) {
    if (!isSafeRunToken(runToken)) throw new Error("invalid official fixture run token");
    this.expected = new Map(
      expectations.map((item): [string, FixtureEventExpectation] => [item.slug, item]),
    );
    if (
      this.expected.size !== expectations.length ||
      expectations.some(
        (item) =>
          !isSafeSlug(item.slug) ||
          !isSafeRelativePath(item.inputPath) ||
          !isSha256(item.inputSha256),
      )
    ) {
      throw new Error("invalid official fixture expectations");
    }
  }

  push(chunk: string | Uint8Array): OfficialFixtureCompletionEvent[] {
    if (this.finished) throw new Error("official fixture event decoder is finished");
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    const events: OfficialFixtureCompletionEvent[] = [];
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      validateEventLineSize(line);
      if (line.length === 0) throw new Error("empty official fixture event");
      let value: unknown;
      try {
        value = JSON.parse(line) as unknown;
      } catch {
        throw new Error("invalid official fixture event JSON");
      }
      const event = validateEvent(value, this.runToken, this.nextSequence, this.expected, this.seen);
      this.seen.add(event.slug);
      this.nextSequence += 1;
      events.push(event);
      newline = this.buffer.indexOf("\n");
    }
    if (Buffer.byteLength(this.buffer, "utf8") > MAX_OFFICIAL_FIXTURE_EVENT_BYTES) {
      throw new Error("official fixture event exceeds size limit");
    }
    return events;
  }

  finish(): void {
    if (this.finished) throw new Error("official fixture event decoder is finished");
    this.buffer += this.decoder.decode();
    this.finished = true;
    if (this.buffer.length > 0) throw new Error("partial official fixture event");
    if (this.seen.size !== this.expected.size) throw new Error("official fixture event inventory is incomplete");
  }
}
