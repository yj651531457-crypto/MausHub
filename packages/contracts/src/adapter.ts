import { z } from 'zod';
import { TaskAttachmentSchema } from './task.js';
import { NativeSessionSchema } from './session.js';
import { ErrorCategorySchema } from './errors.js';

export const KnownPlatformIdSchema = z.enum(['muse', 'yuanbao', 'workbuddy', 'example']);
export type KnownPlatformId = z.infer<typeof KnownPlatformIdSchema>;

export const PlatformIdSchema = z.string().min(1);
export type PlatformId = z.infer<typeof PlatformIdSchema>;

export const CompletionEvidenceSchema = z.object({
  taskId: z.string().optional(),
  nativeSessionId: z.string().optional(),
  observedSessionId: z.string().optional(),
  nativeSessionMatches: z.boolean(),
  turnPromptAccepted: z.boolean(),
  newReplyNodeDetected: z.boolean(),
  generationEnded: z.boolean(),
  noPendingApproval: z.boolean(),
  stabilityVerified: z.boolean(),
  completionMarkerDetected: z.boolean(),
  attachmentsCollected: z.boolean(),
  verifiedAt: z.string(),
});
export type CompletionEvidence = z.infer<typeof CompletionEvidenceSchema>;

export interface AgentCapabilities {
  platformId: string;
  supportsStreaming: boolean;
  supportsAttachments: boolean;
  supportsSessionCreation: boolean;
  supportsSessionResume: boolean;
  supportsCancel: boolean;
  maxConcurrentSessions: number;
  models: string[];
}

export interface HealthCheckOptions {
  forceLaunch?: boolean;
}

export interface LaunchWindowResult {
  ok: boolean;
  url?: string;
  message: string;
}

export interface HealthStatus {
  platformId: string;
  ok: boolean;
  authenticated: boolean;
  reason?: string;
  checkedAt: string;
}

export interface SessionRequest {
  bindingKey: string;
  generation: number;
  accountId?: string;
}

export interface AgentTask {
  taskId: string;
  idempotencyKey: string;
  platformId: string;
  modelId: string;
  promptText: string;
  attachments: z.infer<typeof TaskAttachmentSchema>[];
  nativeSession: z.infer<typeof NativeSessionSchema>;
}

export interface ExecutionReceipt {
  taskId: string;
  platformId: string;
  nativeSessionId: string;
  externalRunId: string;
  submittedAt: string;
}

export type ExecutionEvent =
  | { type: 'progress'; message: string; at: string }
  | { type: 'waiting_external'; reason: string; at: string }
  | { type: 'waiting_approval'; reason: string; at: string }
  | { type: 'session_drift'; expectedSessionId: string; observedSessionId: string; at: string }
  | { type: 'verifying'; at: string }
  | {
      type: 'completed';
      finalText: string;
      attachments: z.infer<typeof TaskAttachmentSchema>[];
      evidence: CompletionEvidence;
      at: string;
    }
  | {
      type: 'failed';
      category: z.infer<typeof ErrorCategorySchema>;
      message: string;
      retryable: boolean;
      at: string;
    }
  | { type: 'suspended'; reason: string; at: string };

export interface CancelResult {
  cancelled: boolean;
  reason?: string;
}

export type RecoveryResult =
  | { status: 'resumable'; receipt: ExecutionReceipt }
  | {
      status: 'completed';
      finalText: string;
      attachments: z.infer<typeof TaskAttachmentSchema>[];
      evidence: CompletionEvidence;
    }
  | { status: 'unrecoverable'; reason: string };

export interface AgentAdapter {
  id: string;
  capabilities(): AgentCapabilities;
  health(options?: HealthCheckOptions): Promise<HealthStatus>;
  openVisibleWindow?(): Promise<LaunchWindowResult>;
  createSession(request: SessionRequest): Promise<z.infer<typeof NativeSessionSchema>>;
  resumeSession(session: z.infer<typeof NativeSessionSchema>): Promise<void>;
  submit(task: AgentTask): Promise<ExecutionReceipt>;
  observe(receipt: ExecutionReceipt): AsyncIterable<ExecutionEvent>;
  cancel(receipt: ExecutionReceipt): Promise<CancelResult>;
  recover(receipt: ExecutionReceipt): Promise<RecoveryResult>;
}
