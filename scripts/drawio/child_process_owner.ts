import type { ChildProcess } from "node:child_process";
import { spawnSync } from "node:child_process";
import { groupMembers, parseProcessTable, sameProcess, type ProcessTable } from "./process_identity";
export { INTERRUPTION_SIGNALS, installSignalHandlers } from "./process_signals";
const TERMINATION_GRACE_MS = 2_000;
const CLEANUP_DEADLINE_MS = 10_000;
type GroupIdentity = { started?: string; pgid?: number };
export class ChildProcessOwner {
  private readonly active = new Set<ChildProcess>();
  private readonly groups = new Map<number, GroupIdentity>();
  private readonly descendants = new Map<number, string>();
  private terminationStartedAt: number | undefined;
  private trackingUnverified = false;
  private escalationError: unknown;
  private escalationTimer: ReturnType<typeof setTimeout> | undefined;
  constructor(private readonly processTableCommand = "ps") {}
  add(child: ChildProcess): void {
    this.active.add(child);
    if (process.platform !== "win32" && child.pid !== undefined) this.groups.set(child.pid, { pgid: child.pid });
    child.once("close", () => {
      this.captureDescendants(false);
      this.active.delete(child);
    });
  }
  terminate(signal: NodeJS.Signals): void {
    if (this.terminationStartedAt === undefined) {
      this.terminationStartedAt = Date.now();
      this.escalationTimer = setTimeout(() => {
        try { this.send("SIGKILL", true); }
        catch (error) { this.escalationError = error ?? new Error("process escalation failed"); }
      }, TERMINATION_GRACE_MS);
      this.escalationTimer.unref();
    }
    this.captureDescendants();
    this.send(signal);
  }
  private send(signal: NodeJS.Signals, requireVerified = false): void {
    if (process.platform !== "win32") {
      const table = this.processTable();
      for (const child of this.active) if (!requireVerified || (child.pid !== undefined && this.groups.get(child.pid)?.started !== undefined)) this.sendToProcess(child.pid, signal, child, table);
      if (table === undefined) return;
      for (const [pid, identity] of this.groups) {
        const row = table.get(pid);
        if (row !== undefined && (!requireVerified || identity.started !== undefined) && (identity.started === undefined || sameProcess(row, identity.started, identity.pgid))) {
          identity.started = row.started; identity.pgid = row.pgid;
          this.sendToGroup(pid, signal, identity, table);
        } else if (row === undefined && identity.pgid !== undefined && (!requireVerified || identity.started !== undefined)) {
          for (const member of groupMembers(table, identity.pgid)) this.descendants.set(member.pid, member.started);
        }
      }
      for (const [pid, started] of this.descendants) {
        const row = table.get(pid);
        if (row === undefined || row.started !== started) this.descendants.delete(pid);
        else this.sendToProcessId(pid, signal, started, table);
      }
    } else {
      for (const child of this.active) this.sendToProcess(child.pid, signal, child);
    }
  }
  private sendToProcessId(
    pid: number,
    signal: NodeJS.Signals,
    expectedStarted: string,
    table: ProcessTable,
  ): void {
    if (!sameProcess(table.get(pid), expectedStarted)) {
      this.descendants.delete(pid);
      return;
    }
    try {
      process.kill(pid, signal);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
    }
  }
  private sendToProcess(pid: number | undefined, signal: NodeJS.Signals, child: ChildProcess, table?: ProcessTable): void {
    if (pid === undefined) {
      child.kill(signal);
      return;
    }
    if (process.platform === "win32") {
      const result = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        shell: false,
      });
      if (result.error !== undefined || result.status !== 0) child.kill(signal);
      return;
    }
    if (table === undefined) return;
    const identity = this.groups.get(pid);
    const row = table?.get(pid);
    if (row === undefined || (identity?.started !== undefined && !sameProcess(row, identity.started, identity.pgid))) return;
    if (identity === undefined) return;
    identity.started = row.started; identity.pgid = row.pgid;
    if (!this.sendToGroup(pid, signal, identity, table)) child.kill(signal);
  }
  private sendToGroup(pid: number, signal: NodeJS.Signals, identity: GroupIdentity, table: ProcessTable): boolean {
    if (identity.started === undefined || !sameProcess(table.get(pid), identity.started, identity.pgid)) return false;
    try {
      process.kill(-pid, signal);
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
      if (error instanceof Error && "code" in error && error.code === "EPERM") return false;
      throw error;
    }
  }
  async waitForAll(): Promise<void> {
    while (this.active.size > 0 || this.liveGroups() || this.liveDescendants()) {
      if (this.escalationError !== undefined) throw this.escalationError;
      const startedAt = this.terminationStartedAt;
      if (startedAt !== undefined) {
        const elapsed = Date.now() - startedAt;
        if (elapsed >= TERMINATION_GRACE_MS) this.send("SIGKILL", true);
        if (elapsed >= CLEANUP_DEADLINE_MS) {
          throw new Error("owned process group did not close before cleanup deadline");
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (this.escalationError !== undefined) throw this.escalationError;
    if (this.escalationTimer !== undefined) clearTimeout(this.escalationTimer);
  }
  private liveGroups(): boolean {
    if (process.platform === "win32") return false;
    const table = this.processTable();
    if (table === undefined) return true;
    for (const [pid, identity] of this.groups) {
      const row = table.get(pid);
      if (row !== undefined && (identity.started === undefined || sameProcess(row, identity.started, identity.pgid))) {
        identity.started = row.started; identity.pgid = row.pgid;
        try { process.kill(-pid, 0); return true; } catch (error) {
          if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
        }
      } else if (row === undefined && identity.pgid !== undefined) {
        const members = groupMembers(table, identity.pgid).filter((member) => member.pid !== pid && !member.state.startsWith("Z"));
        for (const member of members) this.descendants.set(member.pid, member.started);
        if (members.length > 0) return true;
      }
      this.groups.delete(pid);
    }
    return false;
  }
  private captureDescendants(markUnverified = true): void {
    if (process.platform === "win32") return;
    const table = this.processTable();
    if (table === undefined) {
      if (markUnverified) this.trackingUnverified = true;
      return;
    }
    const roots = [...this.active].flatMap((child) => (child.pid === undefined ? [] : [child.pid]));
    const queue = [...roots];
    while (queue.length > 0) {
      const parent = queue.pop();
      if (parent === undefined) continue;
      for (const row of table.values()) {
        if (row.ppid !== parent || this.descendants.has(row.pid)) continue;
        this.descendants.set(row.pid, row.started);
        queue.push(row.pid);
      }
    }
    for (const [pid, identity] of this.groups) {
      if (identity.pgid === undefined) continue;
      for (const member of groupMembers(table, identity.pgid)) if (member.pid !== pid) this.descendants.set(member.pid, member.started);
    }
  }
  private liveDescendants(): boolean {
    if (process.platform === "win32") return false;
    if (this.trackingUnverified) return true;
    if (this.descendants.size === 0) return false;
    const table = this.processTable();
    if (table === undefined) return true;
    let live = false;
    for (const [pid, started] of this.descendants) {
      const row = table.get(pid);
      if (row === undefined || row.started !== started || row.state.startsWith("Z")) {
        this.descendants.delete(pid);
      } else {
        live = true;
      }
    }
    this.captureDescendants();
    return live || this.descendants.size > 0;
  }
  private processTable(): ProcessTable | undefined {
    const result = spawnSync(this.processTableCommand, ["-A", "-o", "pid=,ppid=,pgid=,stat=,lstart="], {
      env: { ...process.env, LC_ALL: "C" },
      encoding: "utf8",
      shell: false,
    });
    if (result.error !== undefined || result.status !== 0 || typeof result.stdout !== "string") {
      return undefined;
    }
    return parseProcessTable(result.stdout);
  }
}
