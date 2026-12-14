import { z } from 'zod';
import { CompletionEvidenceSchema } from './adapter.js';
import { TaskAttachmentSchema } from './task.js';

export const DeliveryTargetSchema = z.enum(['omb_origin', 'owner_wechat', 'attachments']);
export type DeliveryTarget = z.infer<typeof DeliveryTargetSchema>;

export const DeliveryStatusSchema = z.enum([
  'pending',
  'in_flight',
  'delivered',
  'failed',
  'needs_manual',
  'skipped',
]);
export type DeliveryStatus = z.infer<typeof DeliveryStatusSchema>;

export const TaskResultSchema = z.object({
  taskId: z.string(),
  finalText: z.string(),
  attachments: z.array(TaskAttachmentSchema),
  evidence: CompletionEvidenceSchema,
  createdAt: z.string(),
});
export type TaskResult = z.infer<typeof TaskResultSchema>;

export const DeliveryRecordSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  target: DeliveryTargetSchema,
  dedupKey: z.string(),
  status: DeliveryStatusSchema,
  attempts: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
  lastErrorCategory: z.string().nullable(),
  createdAt: z.string(),
  deliveredAt: z.string().nullable(),
});
export type DeliveryRecord = z.infer<typeof DeliveryRecordSchema>;
