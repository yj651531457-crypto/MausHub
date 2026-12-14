import { randomUUID } from 'node:crypto';
import {
  MausHubError,
  PLATFORM_MODEL_CATALOGS,
  type AgentAdapter,
  type AgentCapabilities,
  type AgentTask,
  type CancelResult,
  type CompletionEvidence,
  type ExecutionEvent,
  type ExecutionReceipt,
  type HealthStatus,
  type NativeSession,
  type RecoveryResult,
  type SessionRequest,
} from '@maushub/contracts';

export interface SimulatedTaskBehavior {
  delayMs?: number;
  pauseMs?: number;
  forceIncompleteEvidence?: boolean;
  forceAuthExpired?: boolean;
  forceSessionDrift?: string;
  forceWaitingApproval?: string;
  recoverMode?: 'resume' | 'completed' | 'unrecoverable';
  replyPrefix?: string;
}

export interface SimulatedAgentAdapterOptions {
  platformId?: string;
  models?: string[];
  defaultDelayMs?: number;
  behaviorForTask?: (task: AgentTask) => SimulatedTaskBehavior;
  recoverBehavior?: (receipt: ExecutionReceipt) => SimulatedTaskBehavior;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class SimulatedAgentAdapter implements AgentAdapter {
  public readonly id: string;
  private readonly models: string[];
  private readonly defaultDelayMs: number;
  private readonly behaviorForTask?: (task: AgentTask) => SimulatedTaskBehavior;
  private readonly recoverBehavior?: (receipt: ExecutionReceipt) => SimulatedTaskBehavior;

  private sessionSeq = 0;
  private submitCount = 0;
  private currentConcurrent = 0;
  private maxObservedConcurrency = 0;
  private healthy = true;

  public readonly sessions = new Map<
    string,
    { nativeSession: NativeSession; bindingKey: string; prompts: string[] }
  >();
  private readonly runs = new Map<
    string,
    { task: AgentTask; behavior: SimulatedTaskBehavior; cancelled: boolean }
  >();

  constructor(options: SimulatedAgentAdapterOptions = {}) {
    this.id = options.platformId ?? 'example';
    this.models =
      options.models ??
      [...(PLATFORM_MODEL_CATALOGS[this.id] ?? ['example-echo', 'example-slow'])];
    this.defaultDelayMs = options.defaultDelayMs ?? 15;
    this.behaviorForTask = options.behaviorForTask;
    this.recoverBehavior = options.recoverBehavior;
  }

  setHealthy(ok: boolean): void {
    this.healthy = ok;
  }

  getSubmitCount(): number {
    return this.submitCount;
  }

  getMaxObservedConcurrency(): number {
    return this.maxObservedConcurrency;
  }

  getSessionPromptHistory(nativeSessionId: string): string[] {
    return [...(this.sessions.get(nativeSessionId)?.prompts ?? [])];
  }

  capabilities(): AgentCapabilities {
    return {
      platformId: this.id,
      supportsStreaming: true,
      supportsAttachments: true,
      supportsSessionCreation: true,
      supportsSessionResume: true,
      supportsCancel: true,
      maxConcurrentSessions: 1,
      models: [...this.models],
    };
  }

  async health(): Promise<HealthStatus> {
    return {
      platformId: this.id,
      ok: this.healthy,
      authenticated: this.healthy,
      reason: this.healthy ? undefined : 'Simulated auth expired',
      checkedAt: new Date().toISOString(),
    };
  }

  async createSession(request: SessionRequest): Promise<NativeSession> {
    const seq = ++this.sessionSeq;
    const now = new Date().toISOString();
    const nativeSession: NativeSession = {
      platformId: this.id,
      accountId: request.accountId ?? 'default',
      nativeSessionId: `${this.id}_ns_${seq}`,
      pageOrWindowId: `${this.id}_win_${seq}`,
      createdAt: now,
      lastActiveAt: now,
    };
    this.sessions.set(nativeSession.nativeSessionId, {
      nativeSession,
      bindingKey: request.bindingKey,
      prompts: [],
    });
    return nativeSession;
  }

  async resumeSession(session: NativeSession): Promise<void> {
    if (!this.sessions.has(session.nativeSessionId)) {
      this.sessions.set(session.nativeSessionId, {
        nativeSession: session,
        bindingKey: 'recovered',
        prompts: [],
      });
    }
  }

  async submit(task: AgentTask): Promise<ExecutionReceipt> {
    if (!this.models.includes(task.modelId)) {
      throw new MausHubError({
        category: 'MODEL_UNAVAILABLE',
        component: `SimulatedAgentAdapter(${this.id})`,
        message: `Unsupported model ${task.modelId} on ${this.id}`,
      });
    }

    const behavior = this.behaviorForTask ? this.behaviorForTask(task) : {};
    if (behavior.forceAuthExpired) {
      throw new MausHubError({
        category: 'AUTH_EXPIRED',
        component: `SimulatedAgentAdapter(${this.id})`,
        message: `${this.id} session login expired`,
        requiresHuman: true,
      });
    }

    this.submitCount += 1;
    const sess = this.sessions.get(task.nativeSession.nativeSessionId);
    if (sess) {
      sess.prompts.push(task.promptText);
    }

    const receipt: ExecutionReceipt = {
      taskId: task.taskId,
      platformId: this.id,
      nativeSessionId: task.nativeSession.nativeSessionId,
      externalRunId: `run_${randomUUID()}`,
      submittedAt: new Date().toISOString(),
    };

    this.runs.set(receipt.externalRunId, {
      task,
      behavior,
      cancelled: false,
    });

    return receipt;
  }

  async *observe(receipt: ExecutionReceipt): AsyncIterable<ExecutionEvent> {
    const run = this.runs.get(receipt.externalRunId);
    const behavior = run?.behavior ?? {};
    const delayMs = behavior.delayMs ?? this.defaultDelayMs;

    this.currentConcurrent += 1;
    if (this.currentConcurrent > this.maxObservedConcurrency) {
      this.maxObservedConcurrency = this.currentConcurrent;
    }

    try {
      if (behavior.forceSessionDrift) {
        yield {
          type: 'session_drift',
          expectedSessionId: receipt.nativeSessionId,
          observedSessionId: behavior.forceSessionDrift,
          at: new Date().toISOString(),
        };
        return;
      }

      if (behavior.forceWaitingApproval) {
        yield {
          type: 'waiting_approval',
          reason: behavior.forceWaitingApproval,
          at: new Date().toISOString(),
        };
        return;
      }

      yield {
        type: 'waiting_external',
        reason: `Running on ${this.id}`,
        at: new Date().toISOString(),
      };

      if (behavior.pauseMs && behavior.pauseMs > 0) {
        await sleep(behavior.pauseMs);
      }

      if (delayMs > 0) {
        await sleep(delayMs);
      }

      if (run?.cancelled) {
        yield {
          type: 'failed',
          category: 'CANCELLED',
          message: 'Task cancelled',
          retryable: false,
          at: new Date().toISOString(),
        };
        return;
      }

      yield { type: 'verifying', at: new Date().toISOString() };

      const evidence: CompletionEvidence = {
        nativeSessionMatches: true,
        turnPromptAccepted: true,
        newReplyNodeDetected: true,
        generationEnded: true,
        noPendingApproval: true,
        stabilityVerified: true,
        completionMarkerDetected: !behavior.forceIncompleteEvidence,
        attachmentsCollected: true,
        verifiedAt: new Date().toISOString(),
      };

      const promptSummary = run?.task.promptText ?? '(recovered)';
      const attSummary = run?.task.attachments?.length
        ? ` [attachments:${run.task.attachments.length}]`
        : '';
      const prefix = behavior.replyPrefix ?? `[${this.id}:${receipt.nativeSessionId}]`;

      yield {
        type: 'completed',
        finalText: `${prefix} ${promptSummary}${attSummary}`.trim(),
        attachments: run?.task.attachments ?? [],
        evidence,
        at: new Date().toISOString(),
      };
    } finally {
      this.currentConcurrent -= 1;
    }
  }

  async cancel(receipt: ExecutionReceipt): Promise<CancelResult> {
    const run = this.runs.get(receipt.externalRunId);
    if (run) {
      run.cancelled = true;
      return { cancelled: true };
    }
    return { cancelled: false, reason: 'Run not found' };
  }

  async recover(receipt: ExecutionReceipt): Promise<RecoveryResult> {
    const b = this.recoverBehavior ? this.recoverBehavior(receipt) : {};
    const mode = b.recoverMode ?? 'completed';

    if (mode === 'unrecoverable') {
      return {
        status: 'unrecoverable',
        reason: 'Simulated unrecoverable external state after crash',
      };
    }

    if (mode === 'resume') {
      if (!this.runs.has(receipt.externalRunId)) {
        this.runs.set(receipt.externalRunId, {
          task: {
            taskId: receipt.taskId,
            idempotencyKey: `recovered:${receipt.taskId}`,
            platformId: this.id,
            modelId: this.models[0] ?? 'example-echo',
            promptText: '(resumed after crash)',
            attachments: [],
            nativeSession: {
              platformId: this.id,
              accountId: 'default',
              nativeSessionId: receipt.nativeSessionId,
              createdAt: receipt.submittedAt,
              lastActiveAt: new Date().toISOString(),
            },
          },
          behavior: b,
          cancelled: false,
        });
      }
      return { status: 'resumable', receipt };
    }

    return {
      status: 'completed',
      finalText: `[${this.id}:${receipt.nativeSessionId}] recovered-completion`,
      attachments: [],
      evidence: {
        nativeSessionMatches: true,
        turnPromptAccepted: true,
        newReplyNodeDetected: true,
        generationEnded: true,
        noPendingApproval: true,
        stabilityVerified: true,
        completionMarkerDetected: true,
        attachmentsCollected: true,
        verifiedAt: new Date().toISOString(),
      },
    };
  }
}
