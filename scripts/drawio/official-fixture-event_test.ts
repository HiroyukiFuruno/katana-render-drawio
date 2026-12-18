import { expect, test } from "bun:test";
import {
  MAX_OFFICIAL_FIXTURE_EVENT_BYTES,
  OfficialFixtureEventWriter,
} from "./official-fixture-event-writer";
import { OfficialFixtureEventDecoder } from "./official-fixture-event-reader";

const digest = (char: string) => char.repeat(64);
const expectation = (slug: string) => ({ slug, inputPath: `tests/fixtures/${slug}.drawio`, inputSha256: digest("a") });

async function encodedEvents(): Promise<{ lines: string[]; decoder: OfficialFixtureEventDecoder }> {
  const lines: string[] = [];
  const writer = new OfficialFixtureEventWriter("run-1", (line) => lines.push(line));
  await writer.write({ ...expectation("late"), svgSha256: digest("b"), pngSha256: digest("c") });
  await writer.write({ ...expectation("fast"), svgSha256: digest("d"), pngSha256: digest("e") });
  return { lines, decoder: new OfficialFixtureEventDecoder("run-1", [expectation("late"), expectation("fast")]) };
}

test("decodes chunked completion events in writer order", async () => {
  const { lines, decoder } = await encodedEvents();
  const events = decoder.push(`${lines[0]?.slice(0, 13) ?? ""}`);
  expect(events).toHaveLength(0);
  expect(decoder.push(`${lines[0]?.slice(13) ?? ""}${lines[1] ?? ""}`)).toHaveLength(2);
  decoder.finish();
});

test("rejects wrong token, duplicate, fixed-name, and input mismatches", async () => {
  const { lines } = await encodedEvents();
  for (const mutate of [
    (line: string) => line.replace('"runToken":"run-1"', '"runToken":"other"'),
    (line: string) => `${line}${line}`,
    (line: string) => line.replace("late.svg", "../late.svg"),
    (line: string) => line.replace("tests/fixtures/late.drawio", "C:/late.drawio"),
    (line: string) => line.replace("tests/fixtures/late.drawio", "tests/fixtures/late\u0000.drawio"),
    (line: string) => line.replace(expectation("late").inputSha256, digest("f")),
  ]) {
    const decoder = new OfficialFixtureEventDecoder("run-1", [expectation("late"), expectation("fast")]);
    expect(() => decoder.push(mutate(lines[0] as string))).toThrow();
  }
});

test("rejects partial JSON, oversized lines, and incomplete inventory", async () => {
  const { lines } = await encodedEvents();
  const malformed = new OfficialFixtureEventDecoder("run-1", [expectation("late")]);
  expect(() => malformed.push("not-json\n")).toThrow("invalid official fixture event JSON");
  const invalidUtf8 = new OfficialFixtureEventDecoder("run-1", [expectation("late")]);
  expect(() => invalidUtf8.push(new Uint8Array([0xc3, 0x28, 0x0a]))).toThrow();
  const decoder = new OfficialFixtureEventDecoder("run-1", [expectation("late"), expectation("fast")]);
  expect(() => decoder.push((lines[0] as string).trimEnd())).not.toThrow();
  expect(() => decoder.finish()).toThrow("partial");
  const oversized = new OfficialFixtureEventDecoder("run-1", [expectation("late")]);
  expect(() => oversized.push(`${"x".repeat(MAX_OFFICIAL_FIXTURE_EVENT_BYTES + 1)}\n`)).toThrow("size limit");
  const incomplete = new OfficialFixtureEventDecoder("run-1", [expectation("late"), expectation("fast")]);
  incomplete.push(lines[0] as string);
  expect(() => incomplete.finish()).toThrow("incomplete");
});

test("writer rejects duplicate and writes no second record", async () => {
  const lines: string[] = [];
  const writer = new OfficialFixtureEventWriter("run-1", (line) => lines.push(line));
  const payload = { ...expectation("late"), svgSha256: digest("b"), pngSha256: digest("c") };
  await writer.write(payload);
  await expect(writer.write(payload)).rejects.toThrow("duplicate");
  expect(lines).toHaveLength(1);
});
