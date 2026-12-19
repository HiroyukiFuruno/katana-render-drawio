export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
  started: string;
  state: string;
}

export type ProcessTable = Map<number, ProcessRow>;

export function parseProcessTable(output: string): ProcessTable {
  const table: ProcessTable = new Map();
  for (const line of output.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 9) continue;
    const pid = Number(fields[0]);
    const ppid = Number(fields[1]);
    const pgid = Number(fields[2]);
    if (![pid, ppid, pgid].every(Number.isInteger)) continue;
    table.set(pid, { pid, ppid, pgid, state: fields[3] as string, started: fields.slice(4).join(" ") });
  }
  return table;
}

export function groupMembers(table: ProcessTable, pgid: number): ProcessRow[] {
  return [...table.values()].filter((row) => row.pgid === pgid);
}

export function sameProcess(row: ProcessRow | undefined, started: string, pgid?: number): boolean {
  return row !== undefined && row.started === started && (pgid === undefined || row.pgid === pgid);
}
