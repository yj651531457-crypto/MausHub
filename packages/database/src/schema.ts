import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const tasks = sqliteTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    idempotencyKey: text('idempotency_key').notNull(),
    platformId: text('platform_id').notNull(),
    modelId: text('model_id').notNull(),
    bindingId: text('binding_id').notNull(),
    bindingGeneration: integer('binding_generation').notNull(),
    sourceType: text('source_type').notNull(),
    ombThreadId: text('omb_thread_id'),
    ombBotId: text('omb_bot_id'),
    ombTurnId: text('omb_turn_id'),
    ombInstanceId: text('omb_instance_id'),
    promptText: text('prompt_text').notNull(),
    attachmentsJson: text('attachments_json').notNull().default('[]'),
    status: text('status').notNull(),
    executionReceiptJson: text('execution_receipt_json'),
    errorCategory: text('error_category'),
    errorMessage: text('error_message'),
    createdAt: text('created_at').notNull(),
    startedAt: text('started_at'),
    completedAt: text('completed_at'),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('tasks_idempotency_key_uq').on(t.idempotencyKey),
    index('tasks_platform_status_idx').on(t.platformId, t.status),
    index('tasks_omb_thread_bot_idx').on(t.ombThreadId, t.ombBotId),
  ],
);

export const taskEvents = sqliteTable(
  'task_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    taskId: text('task_id').notNull(),
    fromStatus: text('from_status'),
    toStatus: text('to_status').notNull(),
    reason: text('reason'),
    metaJson: text('meta_json'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('task_events_task_id_idx').on(t.taskId, t.id)],
);

export const sessionBindings = sqliteTable(
  'session_bindings',
  {
    id: text('id').primaryKey(),
    bindingKey: text('binding_key').notNull(),
    platformId: text('platform_id').notNull(),
    botId: text('bot_id').notNull(),
    threadId: text('thread_id').notNull(),
    sessionType: text('session_type').notNull(),
    groupId: text('group_id'),
    delegationSource: text('delegation_source'),
    generation: integer('generation').notNull(),
    isActive: integer('is_active').notNull().default(1),
    accountId: text('account_id'),
    nativeSessionId: text('native_session_id'),
    pageOrWindowId: text('page_or_window_id'),
    activeTaskId: text('active_task_id'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('session_bindings_key_gen_uq').on(t.bindingKey, t.generation),
    index('session_bindings_key_active_idx').on(t.bindingKey, t.isActive),
  ],
);

export const platformQueue = sqliteTable(
  'platform_queue',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    taskId: text('task_id').notNull(),
    platformId: text('platform_id').notNull(),
    state: text('state').notNull(), // 'queued' | 'running' | 'done'
    leasedAt: text('leased_at'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('platform_queue_task_id_uq').on(t.taskId),
    index('platform_queue_platform_state_seq_idx').on(t.platformId, t.state, t.seq),
  ],
);

export const taskResults = sqliteTable('task_results', {
  taskId: text('task_id').primaryKey(),
  finalText: text('final_text').notNull(),
  attachmentsJson: text('attachments_json').notNull().default('[]'),
  completionEvidenceJson: text('completion_evidence_json').notNull(),
  createdAt: text('created_at').notNull(),
});

export const deliveries = sqliteTable(
  'deliveries',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id').notNull(),
    target: text('target').notNull(), // 'omb_origin' | 'owner_wechat' | 'attachments'
    dedupKey: text('dedup_key').notNull(),
    status: text('status').notNull(), // 'pending' | 'in_flight' | 'delivered' | 'failed' | 'needs_manual' | 'skipped'
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    lastErrorCategory: text('last_error_category'),
    createdAt: text('created_at').notNull(),
    deliveredAt: text('delivered_at'),
  },
  (t) => [
    uniqueIndex('deliveries_dedup_key_uq').on(t.dedupKey),
    index('deliveries_task_target_idx').on(t.taskId, t.target),
    index('deliveries_status_target_idx').on(t.status, t.target),
  ],
);

export const wechatCursors = sqliteTable('wechat_cursors', {
  channelId: text('channel_id').primaryKey(),
  cursor: text('cursor').notNull(),
  threadGeneration: integer('thread_generation').notNull().default(1),
  ombThreadId: text('omb_thread_id'),
  contextToken: text('context_token'),
  updatedAt: text('updated_at').notNull(),
});

export const wechatInbox = sqliteTable(
  'wechat_inbox',
  {
    id: text('id').primaryKey(),
    externalMsgId: text('external_msg_id').notNull(),
    channelId: text('channel_id').notNull(),
    senderId: text('sender_id').notNull(),
    threadGeneration: integer('thread_generation').notNull(),
    payloadJson: text('payload_json').notNull(),
    taskId: text('task_id'),
    status: text('status').notNull(), // 'pending' | 'processed' | 'ignored' | 'failed'
    createdAt: text('created_at').notNull(),
    processedAt: text('processed_at'),
  },
  (t) => [
    uniqueIndex('wechat_inbox_ext_msg_uq').on(t.externalMsgId),
    index('wechat_inbox_status_idx').on(t.status),
  ],
);

export const wechatOutbox = sqliteTable(
  'wechat_outbox',
  {
    id: text('id').primaryKey(),
    dedupKey: text('dedup_key').notNull(),
    clientId: text('client_id'),
    taskId: text('task_id'),
    kind: text('kind').notNull(), // 'progress' | 'final' | 'alert'
    recipientId: text('recipient_id').notNull(),
    text: text('text').notNull(),
    attachmentsJson: text('attachments_json').notNull().default('[]'),
    status: text('status').notNull(), // 'pending' | 'sending' | 'delivered' | 'failed'
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: text('lease_expires_at'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    lastErrorCategory: text('last_error_category'),
    nextRetryAt: text('next_retry_at'),
    createdAt: text('created_at').notNull(),
    deliveredAt: text('delivered_at'),
  },
  (t) => [
    uniqueIndex('wechat_outbox_dedup_key_uq').on(t.dedupKey),
    index('wechat_outbox_status_kind_idx').on(t.status, t.kind),
  ],
);

export const pendingConfirmations = sqliteTable(
  'pending_confirmations',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id'),
    kind: text('kind').notNull(), // 'ambiguous_prompt' | 'uncertain_completion' | 'session_drift' | 'missing_identity'
    reason: text('reason').notNull(),
    payloadJson: text('payload_json').notNull(),
    status: text('status').notNull(), // 'open' | 'approved' | 'rejected'
    resolutionNote: text('resolution_note'),
    createdAt: text('created_at').notNull(),
    resolvedAt: text('resolved_at'),
  },
  (t) => [index('pending_confirmations_status_idx').on(t.status)],
);
