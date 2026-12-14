import { randomUUID } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import {
  canTransition,
  CreateTaskInputSchema,
  MausHubError,
  type CreateTaskInput,
  type TaskAttachment,
  type TaskRecord,
  type TaskSourceType,
  type TaskStatus,
} from '@maushub/contracts';
import { taskEvents, tasks, type MausHubDb } from '@maushub/database';
import type { MausHubEventBus } from '@maushub/observability';

export interface TransitionMeta {
  reason?: string;
  errorCategory?: string | null;
  errorMessage?: string | null;
  executionReceiptJson?: string | null;
  meta?: Record<string, unknown>;
}

function mapTaskRow(row: typeof tasks.$inferSelect): TaskRecord {
  return {
    id: row.id,
    idempotencyKey: row.idempotencyKey,
    platformId: row.platformId,
    modelId: row.modelId,
    bindingId: row.bindingId,
    bindingGeneration: row.bindingGeneration,
    sourceType: row.sourceType as TaskSourceType,
    ombThreadId: row.ombThreadId,
    ombBotId: row.ombBotId,
    ombTurnId: row.ombTurnId,
    ombInstanceId: row.ombInstanceId,
    promptText: row.promptText,
    attachments: JSON.parse(row.attachmentsJson) as TaskAttachment[],
    status: row.status as TaskStatus,
    executionReceiptJson: row.executionReceiptJson,
    errorCategory: row.errorCategory,
    errorMessage: row.errorMessage,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    updatedAt: row.updatedAt,
  };
}

export class TaskStateMachine {
  constructor(
    private readonly database: MausHubDb,
    private readonly eventBus?: MausHubEventBus,
  ) {}

  createTask(rawInput: CreateTaskInput): { task: TaskRecord; created: boolean } {
    const input = CreateTaskInputSchema.parse(rawInput);
    const now = new Date().toISOString();

    return this.database.transaction(() => {
      const existing = this.database.db
        .select()
        .from(tasks)
        .where(eq(tasks.idempotencyKey, input.idempotencyKey))
        .get();

      if (existing) {
        return { task: mapTaskRow(existing), created: false };
      }

      const id = `task_${randomUUID()}`;
      this.database.db
        .insert(tasks)
        .values({
          id,
          idempotencyKey: input.idempotencyKey,
          platformId: input.platformId,
          modelId: input.modelId,
          bindingId: input.bindingId,
          bindingGeneration: input.bindingGeneration,
          sourceType: input.sourceType,
          ombThreadId: input.ombThreadId,
          ombBotId: input.ombBotId,
          ombTurnId: input.ombTurnId,
          ombInstanceId: input.ombInstanceId,
          promptText: input.promptText,
          attachmentsJson: JSON.stringify(input.attachments),
          status: 'Queued',
          executionReceiptJson: null,
          errorCategory: null,
          errorMessage: null,
          createdAt: now,
          startedAt: null,
          completedAt: null,
          updatedAt: now,
        })
        .run();

      this.database.db
        .insert(taskEvents)
        .values({
          taskId: id,
          fromStatus: null,
          toStatus: 'Queued',
          reason: 'Task created',
          metaJson: null,
          createdAt: now,
        })
        .run();

      const inserted = this.database.db.select().from(tasks).where(eq(tasks.id, id)).get()!;
      this.eventBus?.emit({
        type: 'task.transition',
        taskId: id,
        platformId: input.platformId,
        from: null,
        to: 'Queued',
        at: now,
      });

      return { task: mapTaskRow(inserted), created: true };
    });
  }

  transition(taskId: string, toStatus: TaskStatus, meta: TransitionMeta = {}): TaskRecord {
    const now = new Date().toISOString();

    return this.database.transaction(() => {
      const row = this.database.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!row) {
        throw new MausHubError({
          category: 'INTERNAL_ERROR',
          component: 'TaskStateMachine',
          message: `Task not found: ${taskId}`,
        });
      }

      const fromStatus = row.status as TaskStatus;
      if (!canTransition(fromStatus, toStatus)) {
        throw new MausHubError({
          category: 'INTERNAL_ERROR',
          component: 'TaskStateMachine',
          message: `Illegal task state transition from ${fromStatus} to ${toStatus} for task ${taskId}`,
          details: { taskId, fromStatus, toStatus },
        });
      }

      const startedAt =
        toStatus === 'Running' && !row.startedAt ? now : row.startedAt;
      const completedAt =
        toStatus === 'Completed' || toStatus === 'Failed' || toStatus === 'Cancelled'
          ? now
          : row.completedAt;

      this.database.db
        .update(tasks)
        .set({
          status: toStatus,
          startedAt,
          completedAt,
          updatedAt: now,
          ...(meta.errorCategory !== undefined ? { errorCategory: meta.errorCategory } : {}),
          ...(meta.errorMessage !== undefined ? { errorMessage: meta.errorMessage } : {}),
          ...(meta.executionReceiptJson !== undefined
            ? { executionReceiptJson: meta.executionReceiptJson }
            : {}),
        })
        .where(eq(tasks.id, taskId))
        .run();

      this.database.db
        .insert(taskEvents)
        .values({
          taskId,
          fromStatus,
          toStatus,
          reason: meta.reason ?? null,
          metaJson: meta.meta ? JSON.stringify(meta.meta) : null,
          createdAt: now,
        })
        .run();

      const updated = this.database.db.select().from(tasks).where(eq(tasks.id, taskId)).get()!;
      this.eventBus?.emit({
        type: 'task.transition',
        taskId,
        platformId: updated.platformId,
        from: fromStatus,
        to: toStatus,
        at: now,
      });

      return mapTaskRow(updated);
    });
  }

  saveReceipt(taskId: string, receiptJson: string): void {
    const now = new Date().toISOString();
    this.database.db
      .update(tasks)
      .set({ executionReceiptJson: receiptJson, updatedAt: now })
      .where(eq(tasks.id, taskId))
      .run();
  }

  getTask(taskId: string): TaskRecord | null {
    const row = this.database.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    return row ? mapTaskRow(row) : null;
  }

  findByIdempotencyKey(key: string): TaskRecord | null {
    const row = this.database.db
      .select()
      .from(tasks)
      .where(eq(tasks.idempotencyKey, key))
      .get();
    return row ? mapTaskRow(row) : null;
  }

  listTasks(limit = 100): TaskRecord[] {
    const rows = this.database.db
      .select()
      .from(tasks)
      .orderBy(desc(tasks.createdAt))
      .limit(limit)
      .all();
    return rows.map(mapTaskRow);
  }

  getTaskEvents(taskId: string) {
    return this.database.db
      .select()
      .from(taskEvents)
      .where(eq(taskEvents.taskId, taskId))
      .all();
  }
}
