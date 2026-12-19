import { writeJsonExclusive } from "./azure-pipeline-compare-source";

type ProcessRow = { parent: number; rss: number };
type ProcessSample = { at: string; count: number; rss: number };

function rows(text: string): Map<number, ProcessRow> {
  const result = new Map<number, ProcessRow>();
  for (const line of text.trim().split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)(?:\s+.*)?$/);
    if (match) result.set(Number(match[1]), { parent: Number(match[2]), rss: Number(match[3]) * 1024 });
  }
  return result;
}

function descendants(table: Map<number, ProcessRow>, root: number): { count: number; rss: number } {
  const seen = new Set([root]);
  let count = 0;
  let rss = table.get(root)?.rss ?? 0;
  for (;;) {
    let changed = false;
    for (const [pid, row] of table) {
      if (!seen.has(pid) && seen.has(row.parent)) {
        seen.add(pid);
        count += 1;
        rss += row.rss;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return { count: count + (table.has(root) ? 1 : 0), rss };
}

export async function monitorProcess(pid: number, file: string, done: Promise<void>): Promise<void> {
  const samples: ProcessSample[] = [];
  let observable = true;
  let error = "";
  let maximum = { count: 0, rss: 0 };
  for (;;) {
    let sample = { count: 0, rss: 0 };
    try {
      const result = Bun.spawnSync(["/bin/ps", "-A", "-o", "pid=,ppid=,rss="]);
      if (result.exitCode !== 0) observable = false;
      else sample = descendants(rows(result.stdout.toString()), pid);
    } catch (cause) {
      observable = false;
      error = cause instanceof Error ? cause.message : String(cause);
    }
    maximum = { count: Math.max(maximum.count, sample.count), rss: Math.max(maximum.rss, sample.rss) };
    samples.push({ at: new Date().toISOString(), ...sample });
    if (await Promise.race([done.then(() => true), Bun.sleep(200).then(() => false)])) break;
  }
  writeJsonExclusive(file, {
    sampleMs: 200,
    scope: "root-pid descendants visible in ps snapshots",
    detachedOrReparented: "not observable; maximum is not a proof of all descendants",
    observable,
    ...(error === "" ? {} : { error }),
    maximum,
    samples,
  });
}
