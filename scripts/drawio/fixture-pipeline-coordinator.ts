import { PipelineBudget, type StageTicket } from "./fixture-pipeline-budget";
export type GenerationRole = "candidate" | "official";
export type PipelineStage = GenerationRole | "raster" | "score";
export type StageStatus = "pending" | "running" | "done";
export type BudgetReleaseListener = () => void;
export interface FixtureRef {
  slug: string;
  inputSha256: string;
}
export { PipelineBudget } from "./fixture-pipeline-budget";
export type { PipelineCapacity, StageCosts, StageTicket } from "./fixture-pipeline-budget";

export interface PipelineInventory {
  candidate: string[];
  official: string[];
  raster: string[];
  score: string[];
}
const compareSlug = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

interface FixtureState {
  candidate: StageStatus;
  official: StageStatus;
  raster: StageStatus;
  score: StageStatus;
}
export class FixturePipelineCoordinator {
  private readonly states = new Map<string, FixtureState>();
  private readonly expected: FixtureRef[];
  private readonly readyRaster: string[] = [];
  private readonly readyScore: string[] = [];
  private rasterIndex = 0;
  private scoreIndex = 0;
  private readonly active = new Map<number, StageTicket>();
  private readonly budgetReleaseListeners = new Set<BudgetReleaseListener>();
  private nextLogicalId = -1;
  private failure: string | undefined;
  constructor(
    fixtures: readonly FixtureRef[],
    private readonly budget: PipelineBudget,
    private readonly logicalGeneration: "official" | false = false,
  ) {
    budget.onReleased(() => {
      for (const listener of this.budgetReleaseListeners) listener();
    });
    this.expected = [...fixtures].sort((left, right) => compareSlug(left.slug, right.slug));
    if (this.expected.length === 0) throw new Error("pipeline requires at least one fixture");
    for (const fixture of this.expected) {
      if (!fixture.slug || this.states.has(fixture.slug)) throw new Error("fixture slugs must be unique");
      this.states.set(fixture.slug, { candidate: "pending", official: "pending", raster: "pending", score: "pending" });
    }
  }
  startGeneration(role: GenerationRole): StageTicket | null {
    this.ensureHealthy();
    const fixture = this.expected.find((item) => this.states.get(item.slug)?.[role] === "pending");
    return fixture === undefined ? null : this.start(role, fixture.slug);
  }
  hasPending(stage: PipelineStage): boolean {
    this.ensureHealthy();
    return this.expected.some((fixture) => this.state(fixture.slug)[stage] === "pending");
  }
  get generationIsLogical(): boolean {
    return this.logicalGeneration === "official";
  }
  get budgetIdentity(): PipelineBudget { return this.budget; }
  get failureReason(): string | undefined { return this.failure; }

  matchesFixtures(fixtures: readonly FixtureRef[]): boolean {
    if (fixtures.length !== this.expected.length) return false;
    const pending = new Map(this.expected.map(({ slug, inputSha256 }) => [slug, inputSha256]));
    return fixtures.every(({ slug, inputSha256 }) =>
      pending.get(slug) === inputSha256 && pending.delete(slug),
    );
  }
  onBudgetReleased(listener: BudgetReleaseListener): () => void {
    this.budgetReleaseListeners.add(listener);
    return () => this.budgetReleaseListeners.delete(listener);
  }
  completeGeneration(ticket: StageTicket, inputSha256: string, success = true): void {
    if (ticket.stage !== "candidate" && ticket.stage !== "official") {
      return this.fail(`invalid generation ticket: ${ticket.id}`);
    }
    const role = ticket.stage;
    this.finish(ticket, role);
    if (!success) return this.fail(`generation failed: ${ticket.slug}`);
    const fixture = this.expected.find((item) => item.slug === ticket.slug);
    if (fixture?.inputSha256 !== inputSha256) return this.fail(`input digest mismatch: ${ticket.slug}`);
    const state = this.state(ticket.slug);
    state[role] = "done";
    if (state.candidate === "done" && state.official === "done" && state.raster === "pending") {
      state.raster = "pending";
      this.readyRaster.push(ticket.slug);
    }
    for (const listener of this.budgetReleaseListeners) listener();
  }
  abort(ticket: StageTicket, reason: string): void {
    if (reason.length === 0) throw new Error("pipeline abort reason is required");
    this.failure ??= reason;
    this.finish(ticket, ticket.stage);
    for (const listener of this.budgetReleaseListeners) listener();
  }
  failPipeline(reason: string): void {
    if (reason.length === 0) throw new Error("pipeline failure reason is required");
    this.failure ??= reason;
  }
  startRaster(): StageTicket | null {
    this.ensureHealthy();
    const slug = this.readyRaster[this.rasterIndex];
    if (slug === undefined) return null;
    const ticket = this.start("raster", slug);
    if (ticket === null) return null;
    this.rasterIndex += 1;
    this.state(slug).raster = "running";
    return ticket;
}
  completeRaster(ticket: StageTicket, success = true): void {
    this.finish(ticket, "raster");
    if (!success) return this.fail(`raster failed: ${ticket.slug}`);
    const state = this.state(ticket.slug);
    state.raster = "done";
    state.score = "pending";
    this.readyScore.push(ticket.slug);
  }

  startScore(): StageTicket | null {
    this.ensureHealthy();
    const slug = this.readyScore[this.scoreIndex];
    if (slug === undefined) return null;
    const ticket = this.start("score", slug);
    if (ticket === null) return null;
    this.scoreIndex += 1;
    this.state(slug).score = "running";
    return ticket;
  }

  completeScore(ticket: StageTicket, success = true): void {
    this.finish(ticket, "score");
    if (!success) return this.fail(`score failed: ${ticket.slug}`);
    this.state(ticket.slug).score = "done";
  }

  validateInventory(inventory: PipelineInventory): void {
    for (const stage of ["candidate", "official", "raster", "score"] as const) {
      const actual = [...inventory[stage]].sort(compareSlug);
      const expected = this.expected.map((fixture) => fixture.slug);
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        this.fail(`${stage} inventory mismatch`);
      }
    }
    this.ensureHealthy();
  }

  finalize(): string[] {
    this.ensureHealthy();
    if (this.active.size > 0 || this.expected.some((fixture) => this.state(fixture.slug).score !== "done")) {
      throw new Error("pipeline is incomplete");
    }
    return this.expected.map((fixture) => fixture.slug);
  }

  inventory(): PipelineInventory {
    const slugs = (stage: PipelineStage) =>
      this.expected.filter((fixture) => this.state(fixture.slug)[stage] === "done").map((fixture) => fixture.slug);
    return { candidate: slugs("candidate"), official: slugs("official"), raster: slugs("raster"), score: slugs("score") };
  }

  private start(stage: PipelineStage, slug: string): StageTicket | null {
    const ticket = this.logicalGeneration === stage
      ? { id: this.nextLogicalId--, stage, slug }
      : this.budget.tryAcquire(stage, slug);
    if (ticket === null) return null;
    this.active.set(ticket.id, ticket);
    this.state(slug)[stage] = "running";
    return ticket;
  }

  private finish(ticket: StageTicket, expectedStage: PipelineStage | null): void {
    if (expectedStage === null || ticket.stage !== expectedStage || !this.active.has(ticket.id)) {
      this.fail(`invalid pipeline ticket: ${ticket.id}`);
    }
    this.active.delete(ticket.id);
    if (ticket.id >= 0) this.budget.release(ticket);
  }

  private state(slug: string): FixtureState {
    const state = this.states.get(slug);
    if (state === undefined) throw new Error(`unknown fixture: ${slug}`);
    return state;
  }

  private fail(message: string): never {
    this.failure ??= message;
    for (const listener of this.budgetReleaseListeners) listener();
    throw new Error(message);
  }

  private ensureHealthy(): void {
    if (this.failure !== undefined) throw new Error(this.failure);
  }
}
