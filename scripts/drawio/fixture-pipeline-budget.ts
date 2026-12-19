import type { PipelineStage } from "./fixture-pipeline-coordinator";

export interface StageCost {
  cpu: number;
  memoryBytes: number;
}

export type StageCosts = Record<PipelineStage, StageCost>;

export interface PipelineCapacity {
  cpu: number;
  memoryBytes: number;
}

export interface StageTicket {
  readonly id: number;
  readonly stage: PipelineStage;
  readonly slug: string;
}

interface ActiveTicket extends StageTicket {
  cost: StageCost;
}

const pipelineStages = ["candidate", "official", "raster", "score"] as const;
const isPositiveInteger = (value: number): boolean => Number.isSafeInteger(value) && value > 0;

export class PipelineBudget {
  private readonly active = new Map<number, ActiveTicket>();
  private readonly releaseListeners = new Set<() => void>();
  private nextId = 1;
  private used: PipelineCapacity = { cpu: 0, memoryBytes: 0 };

  constructor(
    private readonly capacity: PipelineCapacity,
    private readonly costs: StageCosts,
  ) {
    if (!isPositiveInteger(capacity.cpu) || !isPositiveInteger(capacity.memoryBytes)) {
      throw new Error("pipeline capacity is invalid");
    }
    for (const stage of pipelineStages) {
      const cost = costs[stage];
      if (cost === undefined || !isPositiveInteger(cost.cpu) || !isPositiveInteger(cost.memoryBytes)) {
        throw new Error("pipeline stage cost is invalid");
      }
      if (cost.cpu > capacity.cpu || cost.memoryBytes > capacity.memoryBytes) {
        throw new Error(`pipeline stage cost exceeds capacity: ${stage}`);
      }
    }
  }

  tryAcquire(stage: PipelineStage, slug: string): StageTicket | null {
    const cost = this.costs[stage];
    if (
      this.used.cpu + cost.cpu > this.capacity.cpu ||
      this.used.memoryBytes + cost.memoryBytes > this.capacity.memoryBytes
    ) return null;
    const ticket: ActiveTicket = { id: this.nextId++, stage, slug, cost };
    this.active.set(ticket.id, ticket);
    this.used.cpu += cost.cpu;
    this.used.memoryBytes += cost.memoryBytes;
    return ticket;
  }

  release(ticket: StageTicket): void {
    const active = this.active.get(ticket.id);
    if (active === undefined || active.stage !== ticket.stage || active.slug !== ticket.slug) {
      throw new Error(`unknown pipeline ticket: ${ticket.id}`);
    }
    this.active.delete(ticket.id);
    this.used.cpu -= active.cost.cpu;
    this.used.memoryBytes -= active.cost.memoryBytes;
    for (const listener of this.releaseListeners) listener();
  }

  onReleased(listener: () => void): () => void {
    this.releaseListeners.add(listener);
    return () => this.releaseListeners.delete(listener);
  }

  snapshot(): PipelineCapacity {
    return { ...this.used };
  }

  capacityLimit(): PipelineCapacity {
    return { ...this.capacity };
  }

  stageCost(stage: PipelineStage): StageCost {
    return { ...this.costs[stage] };
  }
}
