import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray } from 'drizzle-orm';
import {
  isTerminalStatus,
  MausHubError,
  type AgentAdapter,
  type ExecutionReceipt,
  type OmbSessionIdentity,
  type TaskAttachment,
  type TaskRecord,
  type TaskSourceType,
} from '@maushub/contracts';
import {
  AdapterRegistry,
  CompletionVerifier,
  TaskStateMachine,
} from '@maushub/core';
import {
  pendingConfirmations,
  platformQueue,
  tasks,
  type MausHubDb,
} from '@maushub/database';
import type { Logger, MausHubEventBus } from '@maushub/observability';
import { ResultCenter } from '@maushub/result-delivery';
import { SessionManager } from '@maushub/session-manager';

export interface EnqueueTaskRequest {
  idempotencyKey: string;
  platformId: string;
  modelId: string;
  identity: OmbSessionIdentity;
  sourceType: TaskSourceType;
  promptText: string;
  attachments: TaskAttachment[];
}

export interface EnqueueResult {
  task: TaskRecord;
  deduplicated: boolean;
  waitForSettlement: () => Promise<TaskRecord>;
}

export interface PlatformSchedulerOptions {
  database: MausHubDb;
  stateMachine: TaskStateMachine;
  verifier: CompletionVerifier;
  registry: AdapterRegistry;
  sessionManager: SessionManager;
  resultCenter: ResultCenter;
  eventBus?: MausHubEventBus;
  logger: Logger;
  concurrencyByPlatform?: Record<string, number>;
}

interface Waiter {
  resolve: (task: TaskRecord) => void;
}

export class PlatformScheduler {
  private readonly database: MausHubDb;
  private readonly stateMachine: TaskStateMachine;
  private readonly verifier: CompletionVerifier;
  private readonly registry: AdapterRegistry;
  private readonly sessionManager: SessionManager;
  private readonly resultCenter: ResultCenter;
  private readonly eventBus?: MausHubEventBus;
  private readonly logger: Logger;
  private readonly concurrencyByPlatform: Record<string, number>;

  private readonly activeWorkers = new Map<string, number>();
  private readonly waiters = new Map<string, Waiter[]>();
  private stopped = false;

  constructor(options: PlatformSchedulerOptions) {
    this.database = options.database;
    this.stateMachine = options.stateMachine;
    this.verifier = options.verifier;
    this.registry = options.registry;
    this.sessionManager = options.sessionManager;
    this.resultCenter = options.resultCenter;
    this.eventBus = options.eventBus;
    this.logger = options.logger;
    this.concurrencyByPlatform = {
      muse: 1,
      yuanbao: 1,
      workbuddy: 1,
      example: 1,
      ...options.concurrencyByPlatform,
    };
  }

  async enqueueOrAttach(req: EnqueueTaskRequest): Promise<EnqueueResult> {
    // Validate model & adapter before enqueueing
    const resolved = this.registry.resolveModel(req.modelId, req.platformId);

    // Check idempotency first so we never create a duplicate task or re-submit
    const existing = this.stateMachine.findByIdempotencyKey(req.idempotencyKey);
    if (existing) {
      return {
        task: existing,
        deduplicated: true,
        waitForSettlement: () => this.waitForTask(existing.id),
      };
    }

    const binding = this.sessionManager.ensureBindingRecord(
      resolved.platformId,
      req.identity,
    );

    const now = new Date().toISOString();
    const { task, created } = this.database.transaction(() => {
      const createdRes = this.stateMachine.createTask({
        idempotencyKey: req.idempotencyKey,
        platformId: resolved.platformId,
        modelId: req.modelId,
        bindingId: binding.id,
        bindingGeneration: binding.generation,
        sourceType: req.sourceType,
        ombThreadId: req.identity.threadId,
        ombBotId: req.identity.botId,
        ombTurnId: req.idempotencyKey.split(':').at(-1) ?? null,
        ombInstanceId: resolved.platformId,
        promptText: req.promptText,
        attachments: req.attachments,
      });

      if (createdRes.created) {
        this.database.db
          .insert(platformQueue)
          .values({
            taskId: createdRes.task.id,
            platformId: resolved.platformId,
            state: 'queued',
            leasedAt: null,
            createdAt: now,
          })
          .run();
      }

      return createdRes;
    });

    if (created) {
      this.pumpPlatform(resolved.platformId);
    }

    return {
      task,
      deduplicated: !created,
      waitForSettlement: () => this.waitForTask(task.id),
    };
  }

  waitForTask(taskId: string): Promise<TaskRecord> {
    const current = this.stateMachine.getTask(taskId);
    if (current && this.isSettledStatus(current.status)) {
      return Promise.resolve(current);
    }
    return new Promise<TaskRecord>((resolve) => {
      const list = this.waiters.get(taskId) ?? [];
      list.push({ resolve });
      this.waiters.set(taskId, list);
    });
  }

  private isSettledStatus(status: TaskRecord['status']): boolean {
    return (
      isTerminalStatus(status) ||
      status === 'WaitingApproval' ||
      status === 'Suspended'
    );
  }

  private notifyWaiters(task: TaskRecord): void {
    if (!this.isSettledStatus(task.status)) return;
    const list = this.waiters.get(task.id);
    if (!list) return;
    this.waiters.delete(task.id);
    for (const w of list) {
      w.resolve(task);
    }
  }

  private pumpPlatform(platformId: string): void {
    if (this.stopped) return;
    const limit = this.concurrencyByPlatform[platformId] ?? 1;
    const running = this.activeWorkers.get(platformId) ?? 0;
    if (running >= limit) return;

    const nextItem = this.database.transaction(() => {
      const row = this.database.db
        .select()
        .from(platformQueue)
        .where(
          and(
            eq(platformQueue.platformId, platformId),
            eq(platformQueue.state, 'queued'),
          ),
        )
        .orderBy(asc(platformQueue.seq))
        .limit(1)
        .get();

      if (!row) return null;
      const now = new Date().toISOString();
      this.database.db
        .update(platformQueue)
        .set({ state: 'running', leasedAt: now })
        .where(eq(platformQueue.seq, row.seq))
        .run();
      return row;
    });

    if (!nextItem) return;

    this.activeWorkers.set(platformId, running + 1);
    void this.executeQueuedTask(nextItem.taskId, platformId, nextItem.seq).finally(() => {
      const cur = this.activeWorkers.get(platformId) ?? 1;
      this.activeWorkers.set(platformId, Math.max(0, cur - 1));
      this.pumpPlatform(platformId);
    });

    // If platform allows >1 concurrent worker, keep pumping up to limit
    if (running + 1 < limit) {
      this.pumpPlatform(platformId);
    }
  }

  private async executeQueuedTask(
    taskId: string,
    platformId: string,
    queueSeq: number,
  ): Promise<void> {
    let task = this.stateMachine.getTask(taskId);
    if (!task || task.status === 'Cancelled') {
      this.releaseQueueItem(queueSeq);
      if (task) this.notifyWaiters(task);
      return;
    }

    const adapter = this.registry.getAdapter(platformId);
    if (!adapter) {
      task = this.stateMachine.transition(taskId, 'Failed', {
        reason: `Adapter missing for platform ${platformId}`,
        errorCategory: 'INTERNAL_ERROR',
        errorMessage: `Adapter missing for platform ${platformId}`,
      });
      this.releaseQueueItem(queueSeq);
      this.notifyWaiters(task);
      return;
    }

    try {
      const binding = await this.sessionManager.activateNativeSession(task.bindingId, adapter);
      if (!binding.nativeSession) {
        throw new MausHubError({
          category: 'INTERNAL_ERROR',
          component: 'PlatformScheduler',
          message: `Session binding ${task.bindingId} missing native session after activation`,
        });
      }

      this.sessionManager.attachTaskToBinding(
        binding.id,
        binding.generation,
        task.id,
      );

      task = this.stateMachine.transition(task.id, 'Running', {
        reason: 'Acquired platform execution slot',
      });

      const receipt = await adapter.submit({
        taskId: task.id,
        idempotencyKey: task.idempotencyKey,
        platformId,
        modelId: task.modelId,
        promptText: task.promptText,
        attachments: task.attachments,
        nativeSession: binding.nativeSession,
      });

      if (receipt.nativeSessionId && receipt.nativeSessionId !== binding.nativeSession.nativeSessionId) {
        this.sessionManager.updateNativeSession(binding.id, binding.generation, {
          nativeSessionId: receipt.nativeSessionId,
        });
      }

      this.stateMachine.saveReceipt(task.id, JSON.stringify(receipt));

      await this.observeAdapterStream(task.id, platformId, adapter, receipt, binding.id, binding.generation);
    } catch (err) {
      const mausErr =
        err instanceof MausHubError
          ? err
          : new MausHubError({
              category: 'INTERNAL_ERROR',
              component: 'PlatformScheduler',
              message: err instanceof Error ? err.message : String(err),
              cause: err,
            });

      const current = this.stateMachine.getTask(taskId);
      if (current && !this.isSettledStatus(current.status)) {
        if (mausErr.category === 'SESSION_DRIFT') {
          this.createPendingConfirmation(taskId, 'session_drift', mausErr.message, mausErr.details ?? {});
          const paused = this.stateMachine.transition(taskId, 'WaitingApproval', {
            reason: mausErr.message,
            errorCategory: mausErr.category,
            errorMessage: mausErr.message,
          });
          this.notifyWaiters(paused);
        } else {
          const failed = this.stateMachine.transition(taskId, 'Failed', {
            reason: mausErr.message,
            errorCategory: mausErr.category,
            errorMessage: mausErr.message,
          });
          this.notifyWaiters(failed);
        }
      }
      this.logger.error({ taskId, platformId, category: mausErr.category, err: mausErr.message }, 'Task execution failed');
    } finally {
      this.releaseQueueItem(queueSeq);
    }
  }

  private async observeAdapterStream(
    taskId: string,
    platformId: string,
    adapter: AgentAdapter,
    receipt: ExecutionReceipt,
    bindingId: string,
    bindingGeneration: number,
  ): Promise<void> {
    for await (const event of adapter.observe(receipt)) {
      if (this.stopped) {
        const suspended = this.stateMachine.transition(taskId, 'Suspended', {
          reason: 'Scheduler stopping',
        });
        this.notifyWaiters(suspended);
        return;
      }

      const current = this.stateMachine.getTask(taskId);
      if (!current || current.status === 'Cancelled') {
        if (current) this.notifyWaiters(current);
        return;
      }

      if (event.type === 'progress') {
        this.eventBus?.emit({
          type: 'task.progress',
          taskId,
          platformId,
          message: event.message,
          at: event.at,
        });
        continue;
      }

      if (event.type === 'waiting_external') {
        if (current.status === 'Running') {
          this.stateMachine.transition(taskId, 'WaitingExternal', {
            reason: event.reason,
          });
        }
        continue;
      }

      if (event.type === 'waiting_approval') {
        this.createPendingConfirmation(taskId, 'ambiguous_prompt', event.reason, {});
        const paused = this.stateMachine.transition(taskId, 'WaitingApproval', {
          reason: event.reason,
          errorCategory: 'CONFIRMATION_REQUIRED',
          errorMessage: event.reason,
        });
        this.notifyWaiters(paused);
        return;
      }

      if (event.type === 'session_drift') {
        this.createPendingConfirmation(taskId, 'session_drift', 'Native session drift detected during execution', {
          expectedSessionId: event.expectedSessionId,
          observedSessionId: event.observedSessionId,
        });
        const paused = this.stateMachine.transition(taskId, 'WaitingApproval', {
          reason: `Session drift: expected ${event.expectedSessionId}, got ${event.observedSessionId}`,
          errorCategory: 'SESSION_DRIFT',
          errorMessage: `Session drift: expected ${event.expectedSessionId}, got ${event.observedSessionId}`,
        });
        this.notifyWaiters(paused);
        return;
      }

      if (event.type === 'verifying') {
        if (current.status === 'Running' || current.status === 'WaitingExternal') {
          this.stateMachine.transition(taskId, 'Verifying', {
            reason: 'Verifying completion evidence',
          });
        }
        continue;
      }

      if (event.type === 'completed') {
        const preVerify = this.stateMachine.getTask(taskId)!;
        if (preVerify.status === 'Running' || preVerify.status === 'WaitingExternal') {
          this.stateMachine.transition(taskId, 'Verifying', {
            reason: 'Running CompletionVerifier',
          });
        }

        const check = this.verifier.verify(platformId, event.evidence, {
          expectedTaskId: taskId,
          expectedNativeSessionId: receipt.nativeSessionId,
        });
        if (!check.ok) {
          const reason = `Completion evidence incomplete: ${check.missingCriteria.join(', ')}`;
          this.createPendingConfirmation(taskId, 'uncertain_completion', reason, {
            missingCriteria: check.missingCriteria,
          });
          const paused = this.stateMachine.transition(taskId, 'WaitingApproval', {
            reason,
            errorCategory: 'CONFIRMATION_REQUIRED',
            errorMessage: reason,
          });
          this.notifyWaiters(paused);
          return;
        }

        const latestTask = this.stateMachine.getTask(taskId)!;
        this.resultCenter.recordVerifiedResult(latestTask, {
          finalText: event.finalText,
          attachments: event.attachments,
          evidence: event.evidence,
        });

        this.sessionManager.recordTaskCompletionOnBinding(
          bindingId,
          bindingGeneration,
          taskId,
        );

        const done = this.stateMachine.transition(taskId, 'Completed', {
          reason: 'Completion evidence verified',
        });
        this.notifyWaiters(done);
        return;
      }

      if (event.type === 'failed') {
        const failed = this.stateMachine.transition(taskId, 'Failed', {
          reason: event.message,
          errorCategory: event.category,
          errorMessage: event.message,
        });
        this.notifyWaiters(failed);
        return;
      }

      if (event.type === 'suspended') {
        const suspended = this.stateMachine.transition(taskId, 'Suspended', {
          reason: event.reason,
        });
        this.notifyWaiters(suspended);
        return;
      }
    }

    // Stream ended without terminal/paused event -> NEVER mark Completed!
    const afterLoop = this.stateMachine.getTask(taskId);
    if (afterLoop && !this.isSettledStatus(afterLoop.status)) {
      const suspended = this.stateMachine.transition(taskId, 'Suspended', {
        reason: 'Adapter observation stream ended without verified completion.',
      });
      this.notifyWaiters(suspended);
    }
  }

  private createPendingConfirmation(
    taskId: string,
    kind: 'ambiguous_prompt' | 'uncertain_completion' | 'session_drift' | 'missing_identity',
    reason: string,
    payload: Record<string, unknown>,
  ): void {
    const id = `conf_${randomUUID()}`;
    const now = new Date().toISOString();
    this.database.db
      .insert(pendingConfirmations)
      .values({
        id,
        taskId,
        kind,
        reason,
        payloadJson: JSON.stringify(payload),
        status: 'open',
        resolutionNote: null,
        createdAt: now,
        resolvedAt: null,
      })
      .run();

    this.eventBus?.emit({
      type: 'confirmation.created',
      confirmationId: id,
      taskId,
      kind,
      reason,
      at: now,
    });
  }

  private releaseQueueItem(seq: number): void {
    this.database.db
      .update(platformQueue)
      .set({ state: 'done' })
      .where(eq(platformQueue.seq, seq))
      .run();
  }

  async cancelTask(taskId: string, reason = 'Cancelled by user or control API'): Promise<TaskRecord> {
    const task = this.stateMachine.getTask(taskId);
    if (!task) {
      throw new MausHubError({
        category: 'INTERNAL_ERROR',
        component: 'PlatformScheduler',
        message: `Task not found: ${taskId}`,
      });
    }
    if (isTerminalStatus(task.status)) return task;

    if (task.executionReceiptJson) {
      const adapter = this.registry.getAdapter(task.platformId);
      if (adapter) {
        const receipt = JSON.parse(task.executionReceiptJson) as ExecutionReceipt;
        await adapter.cancel(receipt).catch(() => undefined);
      }
    }

    this.database.db
      .update(platformQueue)
      .set({ state: 'done' })
      .where(eq(platformQueue.taskId, taskId))
      .run();

    const cancelled = this.stateMachine.transition(taskId, 'Cancelled', {
      reason,
      errorCategory: 'CANCELLED',
    });
    this.notifyWaiters(cancelled);
    this.pumpPlatform(task.platformId);
    return cancelled;
  }

  resolveWaitingApproval(
    taskId: string,
    decision: 'approved' | 'rejected',
    note?: string,
  ): TaskRecord {
    const task = this.stateMachine.getTask(taskId);
    if (!task) {
      throw new MausHubError({
        category: 'INTERNAL_ERROR',
        component: 'PlatformScheduler',
        message: `Task not found: ${taskId}`,
      });
    }
    if (task.status !== 'WaitingApproval') {
      return task;
    }

    if (decision === 'rejected') {
      this.database.db
        .update(platformQueue)
        .set({ state: 'done' })
        .where(eq(platformQueue.taskId, taskId))
        .run();

      const cancelled = this.stateMachine.transition(taskId, 'Cancelled', {
        reason: note ? `Rejected: ${note}` : 'Rejected by operator',
        errorCategory: 'CANCELLED',
      });
      this.notifyWaiters(cancelled);
      this.pumpPlatform(task.platformId);
      return cancelled;
    }

    const now = new Date().toISOString();
    const resumed = this.database.transaction(() => {
      const queued = this.stateMachine.transition(taskId, 'Queued', {
        reason: note ? `Approved: ${note}` : 'Approved by operator',
      });
      const existingQueue = this.database.db
        .select()
        .from(platformQueue)
        .where(eq(platformQueue.taskId, taskId))
        .get();
      if (existingQueue) {
        this.database.db
          .update(platformQueue)
          .set({ state: 'queued', leasedAt: null })
          .where(eq(platformQueue.taskId, taskId))
          .run();
      } else {
        this.database.db
          .insert(platformQueue)
          .values({
            taskId,
            platformId: task.platformId,
            state: 'queued',
            leasedAt: null,
            createdAt: now,
          })
          .run();
      }
      return queued;
    });

    this.pumpPlatform(task.platformId);
    return resumed;
  }

  async recoverOnStartup(): Promise<{
    requeued: number;
    resumed: number;
    completed: number;
    suspended: number;
  }> {
    const stats = { requeued: 0, resumed: 0, completed: 0, suspended: 0 };

    const activeRows = this.database.db
      .select()
      .from(tasks)
      .where(inArray(tasks.status, ['Queued', 'Running', 'WaitingExternal', 'Verifying']))
      .all();

    const platformsToPump = new Set<string>();

    for (const row of activeRows) {
      if (row.status === 'Queued') {
        this.database.db
          .update(platformQueue)
          .set({ state: 'queued', leasedAt: null })
          .where(eq(platformQueue.taskId, row.id))
          .run();
        platformsToPump.add(row.platformId);
        stats.requeued += 1;
        continue;
      }

      // Running / WaitingExternal / Verifying
      const adapter = this.registry.getAdapter(row.platformId);
      if (!adapter || !row.executionReceiptJson) {
        this.stateMachine.transition(row.id, 'Suspended', {
          reason: 'Recovered after restart without active execution receipt; paused safely.',
        });
        this.database.db
          .update(platformQueue)
          .set({ state: 'done' })
          .where(eq(platformQueue.taskId, row.id))
          .run();
        stats.suspended += 1;
        continue;
      }

      const receipt = JSON.parse(row.executionReceiptJson) as ExecutionReceipt;
      const recovery = await adapter.recover(receipt);

      if (recovery.status === 'completed') {
        const check = this.verifier.verify(row.platformId, recovery.evidence);
        if (check.ok) {
          const taskObj = this.stateMachine.getTask(row.id)!;
          this.resultCenter.recordVerifiedResult(taskObj, {
            finalText: recovery.finalText,
            attachments: recovery.attachments,
            evidence: recovery.evidence,
          });
          if (row.status === 'Running' || row.status === 'WaitingExternal') {
            this.stateMachine.transition(row.id, 'Verifying', {
              reason: 'Verifying recovered completion',
            });
          }
          this.stateMachine.transition(row.id, 'Completed', {
            reason: 'Recovered completed result after restart',
          });
          this.database.db
            .update(platformQueue)
            .set({ state: 'done' })
            .where(eq(platformQueue.taskId, row.id))
            .run();
          stats.completed += 1;
          continue;
        }
      }

      if (recovery.status === 'resumable') {
        const queueRow = this.database.db
          .select()
          .from(platformQueue)
          .where(eq(platformQueue.taskId, row.id))
          .get();
        const queueSeq = queueRow?.seq ?? -1;

        stats.resumed += 1;
        const limit = this.concurrencyByPlatform[row.platformId] ?? 1;
        const running = this.activeWorkers.get(row.platformId) ?? 0;
        this.activeWorkers.set(row.platformId, running + 1);

        void this.observeAdapterStream(
          row.id,
          row.platformId,
          adapter,
          recovery.receipt,
          row.bindingId,
          row.bindingGeneration,
        ).finally(() => {
          if (queueSeq !== -1) this.releaseQueueItem(queueSeq);
          const cur = this.activeWorkers.get(row.platformId) ?? 1;
          this.activeWorkers.set(row.platformId, Math.max(0, cur - 1));
          if (cur - 1 < limit) this.pumpPlatform(row.platformId);
        });
        continue;
      }

      // Unrecoverable -> explicitly Suspend, never silently drop or blindly re-submit
      this.stateMachine.transition(row.id, 'Suspended', {
        reason:
          recovery.status === 'unrecoverable'
            ? recovery.reason
            : 'Recovery evidence incomplete; suspended safely.',
      });
      this.database.db
        .update(platformQueue)
        .set({ state: 'done' })
        .where(eq(platformQueue.taskId, row.id))
        .run();
      stats.suspended += 1;
    }

    for (const p of platformsToPump) {
      this.pumpPlatform(p);
    }

    return stats;
  }

  stop(): void {
    this.stopped = true;
  }
}
