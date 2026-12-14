import { z } from 'zod';

export const TaskStatusSchema = z.enum([
  'Queued',
  'Running',
  'WaitingApproval',
  'WaitingExternal',
  'Verifying',
  'Suspended',
  'Completed',
  'Failed',
  'Cancelled',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const ALLOWED_TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  Queued: ['Running', 'Cancelled', 'Failed'],
  Running: ['WaitingApproval', 'WaitingExternal', 'Verifying', 'Suspended', 'Failed', 'Cancelled'],
  WaitingApproval: ['Queued', 'Running', 'Failed', 'Cancelled'],
  WaitingExternal: ['Running', 'WaitingApproval', 'Verifying', 'Suspended', 'Failed', 'Cancelled'],
  Verifying: ['Running', 'Completed', 'WaitingApproval', 'Suspended', 'Failed', 'Cancelled'],
  Suspended: ['Running', 'Failed', 'Cancelled'],
  Completed: [],
  Failed: [],
  Cancelled: [],
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return ALLOWED_TASK_TRANSITIONS[from].includes(to);
}

export function isTerminalStatus(status: TaskStatus): boolean {
  return status === 'Completed' || status === 'Failed' || status === 'Cancelled';
}

export function isSuccessDeliverable(status: TaskStatus): boolean {
  return status === 'Completed';
}

export const TaskSourceTypeSchema = z.enum([
  'omb_dm',
  'omb_group_mention',
  'omb_delegation',
  'wechat',
  'manual',
]);
export type TaskSourceType = z.infer<typeof TaskSourceTypeSchema>;

export const TaskAttachmentSchema = z.object({
  id: z.string(),
  name: z.string(),
  mimeType: z.string(),
  localPath: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  sha256: z.string().optional(),
});
export type TaskAttachment = z.infer<typeof TaskAttachmentSchema>;

export const TaskRecordSchema = z.object({
  id: z.string(),
  idempotencyKey: z.string(),
  platformId: z.string(),
  modelId: z.string(),
  bindingId: z.string(),
  bindingGeneration: z.number().int().positive(),
  sourceType: TaskSourceTypeSchema,
  ombThreadId: z.string().nullable(),
  ombBotId: z.string().nullable(),
  ombTurnId: z.string().nullable(),
  ombInstanceId: z.string().nullable(),
  promptText: z.string(),
  attachments: z.array(TaskAttachmentSchema),
  status: TaskStatusSchema,
  executionReceiptJson: z.string().nullable(),
  errorCategory: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  updatedAt: z.string(),
});
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

export const CreateTaskInputSchema = z.object({
  idempotencyKey: z.string().min(1),
  platformId: z.string().min(1),
  modelId: z.string().min(1),
  bindingId: z.string().min(1),
  bindingGeneration: z.number().int().positive(),
  sourceType: TaskSourceTypeSchema,
  ombThreadId: z.string().nullable().default(null),
  ombBotId: z.string().nullable().default(null),
  ombTurnId: z.string().nullable().default(null),
  ombInstanceId: z.string().nullable().default(null),
  promptText: z.string(),
  attachments: z.array(TaskAttachmentSchema).default([]),
});
export type CreateTaskInput = z.infer<typeof CreateTaskInputSchema>;
