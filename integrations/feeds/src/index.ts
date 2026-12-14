import type { Logger } from '@maushub/observability';

export interface AutomationJobSpec {
  id: string;
  name: string;
  intervalMs: number;
  enabled: boolean;
  run: () => Promise<string>;
}

export interface AutomationJobState {
  id: string;
  name: string;
  intervalMs: number;
  enabled: boolean;
  running: boolean;
  lastRunAt: string | null;
  lastStatus: 'idle' | 'ok' | 'error';
  lastSummary: string | null;
}

export class AutomationScheduler {
  private readonly jobs = new Map<
    string,
    {
      spec: AutomationJobSpec;
      state: AutomationJobState;
      timer: NodeJS.Timeout | null;
    }
  >();

  constructor(private readonly logger: Logger) {}

  register(spec: AutomationJobSpec): void {
    this.jobs.set(spec.id, {
      spec,
      state: {
        id: spec.id,
        name: spec.name,
        intervalMs: spec.intervalMs,
        enabled: spec.enabled,
        running: false,
        lastRunAt: null,
        lastStatus: 'idle',
        lastSummary: null,
      },
      timer: null,
    });
  }

  start(): void {
    for (const [id, entry] of this.jobs) {
      if (!entry.spec.enabled || entry.timer) continue;
      entry.timer = setInterval(() => {
        void this.runJob(id);
      }, entry.spec.intervalMs);
    }
  }

  stop(): void {
    for (const entry of this.jobs.values()) {
      if (entry.timer) {
        clearInterval(entry.timer);
        entry.timer = null;
      }
    }
  }

  listJobs(): AutomationJobState[] {
    return [...this.jobs.values()].map((e) => ({ ...e.state }));
  }

  async runJob(id: string): Promise<AutomationJobState> {
    const entry = this.jobs.get(id);
    if (!entry) {
      throw new Error(`Automation job not found: ${id}`);
    }
    if (entry.state.running) {
      return { ...entry.state };
    }
    entry.state.running = true;
    try {
      const summary = await entry.spec.run();
      entry.state.lastRunAt = new Date().toISOString();
      entry.state.lastStatus = 'ok';
      entry.state.lastSummary = summary;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      entry.state.lastRunAt = new Date().toISOString();
      entry.state.lastStatus = 'error';
      entry.state.lastSummary = msg;
      this.logger.warn({ jobId: id, err: msg }, 'Automation job failed');
    } finally {
      entry.state.running = false;
    }
    return { ...entry.state };
  }
}
