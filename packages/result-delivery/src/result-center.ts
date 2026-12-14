import { randomUUID } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import type {
  CompletionEvidence,
  DeliveryRecord,
  DeliveryStatus,
  DeliveryTarget,
  TaskAttachment,
  TaskRecord,
  TaskResult,
} from '@maushub/contracts';
import { deliveries, taskResults, type MausHubDb } from '@maushub/database';
import type { MausHubEventBus } from '@maushub/observability';

export interface RecordVerifiedResultInput {
  finalText: string;
  attachments: TaskAttachment[];
  evidence: CompletionEvidence;
  includeOmbOrigin?: boolean;
  includeOwnerWechat?: boolean;
}

export interface DeliveryAttemptOutcome {
  status: 'delivered' | 'failed' | 'needs_manual' | 'skipped';
  error?: string;
  errorCategory?: string;
}

function mapDeliveryRow(row: typeof deliveries.$inferSelect): DeliveryRecord {
  return {
    id: row.id,
    taskId: row.taskId,
    target: row.target as DeliveryTarget,
    dedupKey: row.dedupKey,
    status: row.status as DeliveryStatus,
    attempts: row.attempts,
    lastError: row.lastError,
    lastErrorCategory: row.lastErrorCategory,
    createdAt: row.createdAt,
    deliveredAt: row.deliveredAt,
  };
}

export class ResultCenter {
  constructor(
    private readonly database: MausHubDb,
    private readonly eventBus?: MausHubEventBus,
  ) {}

  recordVerifiedResult(
    task: TaskRecord,
    input: RecordVerifiedResultInput,
  ): { result: TaskResult; deliveries: DeliveryRecord[] } {
    const now = new Date().toISOString();
    const includeOmb = input.includeOmbOrigin ?? task.sourceType !== 'wechat';
    const includeWechat = input.includeOwnerWechat ?? true;

    return this.database.transaction(() => {
      const existingResult = this.database.db
        .select()
        .from(taskResults)
        .where(eq(taskResults.taskId, task.id))
        .get();

      if (!existingResult) {
        this.database.db
          .insert(taskResults)
          .values({
            taskId: task.id,
            finalText: input.finalText,
            attachmentsJson: JSON.stringify(input.attachments),
            completionEvidenceJson: JSON.stringify(input.evidence),
            createdAt: now,
          })
          .run();
      }

      const targets: DeliveryTarget[] = [];
      if (includeOmb) targets.push('omb_origin');
      if (includeWechat) targets.push('owner_wechat');
      if (input.attachments.length > 0) targets.push('attachments');

      for (const target of targets) {
        const dedupKey = `${task.id}:${target}`;
        const existing = this.database.db
          .select()
          .from(deliveries)
          .where(eq(deliveries.dedupKey, dedupKey))
          .get();

        if (!existing) {
          this.database.db
            .insert(deliveries)
            .values({
              id: `del_${randomUUID()}`,
              taskId: task.id,
              target,
              dedupKey,
              status: 'pending',
              attempts: 0,
              lastError: null,
              lastErrorCategory: null,
              createdAt: now,
              deliveredAt: null,
            })
            .run();
        }
      }

      const savedResultRow = this.database.db
        .select()
        .from(taskResults)
        .where(eq(taskResults.taskId, task.id))
        .get()!;

      const savedDeliveries = this.database.db
        .select()
        .from(deliveries)
        .where(eq(deliveries.taskId, task.id))
        .all()
        .map(mapDeliveryRow);

      return {
        result: {
          taskId: savedResultRow.taskId,
          finalText: savedResultRow.finalText,
          attachments: JSON.parse(savedResultRow.attachmentsJson) as TaskAttachment[],
          evidence: JSON.parse(savedResultRow.completionEvidenceJson) as CompletionEvidence,
          createdAt: savedResultRow.createdAt,
        },
        deliveries: savedDeliveries,
      };
    });
  }

  markDeliveryAttempt(deliveryId: string, outcome: DeliveryAttemptOutcome): DeliveryRecord {
    const now = new Date().toISOString();
    const updated = this.database.transaction(() => {
      const existing = this.database.db
        .select()
        .from(deliveries)
        .where(eq(deliveries.id, deliveryId))
        .get();
      if (!existing) {
        throw new Error(`Delivery not found: ${deliveryId}`);
      }

      this.database.db
        .update(deliveries)
        .set({
          status: outcome.status,
          attempts: existing.attempts + 1,
          lastError: outcome.status === 'delivered' ? null : (outcome.error ?? null),
          lastErrorCategory:
            outcome.status === 'delivered' ? null : (outcome.errorCategory ?? null),
          deliveredAt: outcome.status === 'delivered' ? now : existing.deliveredAt,
        })
        .where(eq(deliveries.id, deliveryId))
        .run();

      const row = this.database.db
        .select()
        .from(deliveries)
        .where(eq(deliveries.id, deliveryId))
        .get()!;
      return mapDeliveryRow(row);
    });

    this.eventBus?.emit({
      type: 'delivery.updated',
      deliveryId: updated.id,
      taskId: updated.taskId,
      target: updated.target,
      status: updated.status,
      at: now,
    });

    return updated;
  }

  getResult(taskId: string): TaskResult | null {
    const row = this.database.db
      .select()
      .from(taskResults)
      .where(eq(taskResults.taskId, taskId))
      .get();
    if (!row) return null;
    return {
      taskId: row.taskId,
      finalText: row.finalText,
      attachments: JSON.parse(row.attachmentsJson) as TaskAttachment[],
      evidence: JSON.parse(row.completionEvidenceJson) as CompletionEvidence,
      createdAt: row.createdAt,
    };
  }

  getTaskDeliverySummary(taskId: string): {
    result: TaskResult | null;
    deliveries: DeliveryRecord[];
  } {
    const result = this.getResult(taskId);
    const rows = this.database.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.taskId, taskId))
      .all();
    return {
      result,
      deliveries: rows.map(mapDeliveryRow),
    };
  }

  listDeliveries(limit = 100): DeliveryRecord[] {
    const rows = this.database.db
      .select()
      .from(deliveries)
      .orderBy(desc(deliveries.createdAt))
      .limit(limit)
      .all();
    return rows.map(mapDeliveryRow);
  }

  listPendingDeliveries(): DeliveryRecord[] {
    const rows = this.database.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.status, 'pending'))
      .all();
    return rows.map(mapDeliveryRow);
  }

  markDeliveryPendingForRetry(deliveryId: string): DeliveryRecord {
    this.database.db
      .update(deliveries)
      .set({ status: 'pending' })
      .where(eq(deliveries.id, deliveryId))
      .run();
    const row = this.database.db
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, deliveryId))
      .get()!;
    return mapDeliveryRow(row);
  }
}
