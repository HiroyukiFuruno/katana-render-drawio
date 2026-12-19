import type { PipelineBudget, PipelineCapacity, StageTicket } from "./fixture-pipeline-budget";

export interface BrowserWorkerToken {
  readonly id: string;
  readonly owner: string;
  cancelBeforeStart(): void;
}

type OwnerReaped = () => void | Promise<void>;
type OwnedProcess<T> = (onOwnerReaped: OwnerReaped) => Promise<T>;

class Token implements BrowserWorkerToken {
  private state: "reserved" | "running" | "released" = "reserved";

  constructor(
    private readonly ticket: StageTicket,
    readonly owner: string,
    private readonly pool: OfficialWorkerBudget,
    private readonly release: (ticket: StageTicket) => void,
  ) {}

  get id(): string {
    return `${this.owner}#${this.ticket.id}`;
  }

  cancelBeforeStart(): void {
    if (this.state !== "reserved") throw new Error(`browser worker token is already running or released: ${this.id}`);
    this.state = "released";
    this.release(this.ticket);
  }

  beginOwned(): void {
    if (this.state !== "reserved") throw new Error(`browser worker token is not reservable: ${this.id}`);
    this.state = "running";
  }

  releaseAfterOwnerReaped(): void {
    if (this.state !== "running") throw new Error(`browser worker token was not running: ${this.id}`);
    this.state = "released";
    this.release(this.ticket);
  }

  isReserved(): boolean { return this.state === "reserved"; }

  belongsTo(pool: OfficialWorkerBudget): boolean {
    return this.pool === pool;
  }
}

export class OfficialWorkerBudget {
  constructor(
    private readonly budget: PipelineBudget,
    private readonly downstreamReserve: PipelineCapacity = { cpu: 0, memoryBytes: 0 },
  ) {
    const capacity = budget.capacityLimit();
    if (!Number.isSafeInteger(downstreamReserve.cpu) || downstreamReserve.cpu < 0 || !Number.isSafeInteger(downstreamReserve.memoryBytes) || downstreamReserve.memoryBytes < 0) {
      throw new Error("downstream reserve is invalid");
    }
    if (downstreamReserve.cpu > capacity.cpu || downstreamReserve.memoryBytes > capacity.memoryBytes) {
      throw new Error("downstream reserve exceeds capacity");
    }
  }

  usesBudget(budget: PipelineBudget): boolean { return this.budget === budget; }

  reserve(count: number, owner: string): BrowserWorkerToken[] | null {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("browser worker count is invalid");
    if (count === 0) return [];
    if (owner.length === 0) throw new Error("browser worker owner is required");
    const cost = this.budget.stageCost("official");
    const used = this.budget.snapshot();
    const capacity = this.budget.capacityLimit();
    if (used.cpu + count * cost.cpu + this.downstreamReserve.cpu > capacity.cpu || used.memoryBytes + count * cost.memoryBytes + this.downstreamReserve.memoryBytes > capacity.memoryBytes) return null;
    const tickets: StageTicket[] = [];
    for (let index = 0; index < count; index += 1) {
      const ticket = this.budget.tryAcquire("official", `${owner}#${index}`);
      if (ticket === null) {
        for (const acquired of tickets) this.budget.release(acquired);
        return null;
      }
      tickets.push(ticket);
    }
    return tickets.map((ticket) => new Token(ticket, owner, this, (released) => this.budget.release(released)));
  }

  reserveAtMost(requested: number, owner: string): BrowserWorkerToken[] | null {
    if (!Number.isSafeInteger(requested) || requested < 0) throw new Error("browser worker count is invalid");
    if (requested === 0) return [];
    const cost = this.budget.stageCost("official");
    const used = this.budget.snapshot();
    const capacity = this.budget.capacityLimit();
    const cpu = Math.floor((capacity.cpu - used.cpu - this.downstreamReserve.cpu) / cost.cpu);
    const memory = Math.floor((capacity.memoryBytes - used.memoryBytes - this.downstreamReserve.memoryBytes) / cost.memoryBytes);
    const count = Math.min(requested, cpu, memory);
    return count > 0 ? this.reserve(count, owner) : null;
  }

  async runOwned<T>(tokens: readonly BrowserWorkerToken[], operation: OwnedProcess<T>): Promise<T> {
    if (tokens.length === 0) throw new Error("owned worker process requires a token");
    const owned = tokens.map((token) => {
      if (!(token instanceof Token) || !token.belongsTo(this)) throw new Error("browser worker token belongs to another budget");
      return token;
    });
    if (new Set(owned).size !== owned.length) throw new Error("duplicate browser worker token");
    const owner = owned[0]?.owner;
    if (owner === undefined || !owned.every((token) => token.owner === owner && token.isReserved())) {
      throw new Error("browser worker tokens must be reserved and share one owner");
    }
    owned.forEach((token) => token.beginOwned());
    let ownerReaped = false;
    const onOwnerReaped = async (): Promise<void> => {
      if (ownerReaped) throw new Error("owner reap was reported twice");
      ownerReaped = true;
      for (const token of owned) token.releaseAfterOwnerReaped();
    };
    const result = await operation(onOwnerReaped);
    if (!ownerReaped) throw new Error("owned process completed without owner reap confirmation");
    return result;
  }
}
