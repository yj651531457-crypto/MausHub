import type { DatabaseSync } from 'node:sqlite';

const DDL_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL,
    platform_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    binding_generation INTEGER NOT NULL,
    source_type TEXT NOT NULL,
    omb_thread_id TEXT,
    omb_bot_id TEXT,
    omb_turn_id TEXT,
    omb_instance_id TEXT,
    prompt_text TEXT NOT NULL,
    attachments_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL,
    execution_receipt_json TEXT,
    error_category TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    completed_at TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS tasks_idempotency_key_uq ON tasks (idempotency_key)`,
  `CREATE INDEX IF NOT EXISTS tasks_platform_status_idx ON tasks (platform_id, status)`,
  `CREATE INDEX IF NOT EXISTS tasks_omb_thread_bot_idx ON tasks (omb_thread_id, omb_bot_id)`,

  `CREATE TABLE IF NOT EXISTS task_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    from_status TEXT,
    to_status TEXT NOT NULL,
    reason TEXT,
    meta_json TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS task_events_task_id_idx ON task_events (task_id, id)`,

  `CREATE TABLE IF NOT EXISTS session_bindings (
    id TEXT PRIMARY KEY,
    binding_key TEXT NOT NULL,
    platform_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    session_type TEXT NOT NULL,
    group_id TEXT,
    delegation_source TEXT,
    generation INTEGER NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1,
    account_id TEXT,
    native_session_id TEXT,
    page_or_window_id TEXT,
    active_task_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS session_bindings_key_gen_uq ON session_bindings (binding_key, generation)`,
  `CREATE INDEX IF NOT EXISTS session_bindings_key_active_idx ON session_bindings (binding_key, is_active)`,

  `CREATE TABLE IF NOT EXISTS platform_queue (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    platform_id TEXT NOT NULL,
    state TEXT NOT NULL,
    leased_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS platform_queue_task_id_uq ON platform_queue (task_id)`,
  `CREATE INDEX IF NOT EXISTS platform_queue_platform_state_seq_idx ON platform_queue (platform_id, state, seq)`,

  `CREATE TABLE IF NOT EXISTS task_results (
    task_id TEXT PRIMARY KEY,
    final_text TEXT NOT NULL,
    attachments_json TEXT NOT NULL DEFAULT '[]',
    completion_evidence_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS deliveries (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    target TEXT NOT NULL,
    dedup_key TEXT NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    last_error_category TEXT,
    created_at TEXT NOT NULL,
    delivered_at TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS deliveries_dedup_key_uq ON deliveries (dedup_key)`,
  `CREATE INDEX IF NOT EXISTS deliveries_task_target_idx ON deliveries (task_id, target)`,
  `CREATE INDEX IF NOT EXISTS deliveries_status_target_idx ON deliveries (status, target)`,

  `CREATE TABLE IF NOT EXISTS wechat_cursors (
    channel_id TEXT PRIMARY KEY,
    cursor TEXT NOT NULL,
    thread_generation INTEGER NOT NULL DEFAULT 1,
    omb_thread_id TEXT,
    context_token TEXT,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS wechat_inbox (
    id TEXT PRIMARY KEY,
    external_msg_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    thread_generation INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    task_id TEXT,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    processed_at TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS wechat_inbox_ext_msg_uq ON wechat_inbox (external_msg_id)`,
  `CREATE INDEX IF NOT EXISTS wechat_inbox_status_idx ON wechat_inbox (status)`,

  `CREATE TABLE IF NOT EXISTS wechat_outbox (
    id TEXT PRIMARY KEY,
    dedup_key TEXT NOT NULL,
    client_id TEXT,
    task_id TEXT,
    kind TEXT NOT NULL,
    recipient_id TEXT NOT NULL,
    text TEXT NOT NULL,
    attachments_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL,
    lease_owner TEXT,
    lease_expires_at TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    last_error_category TEXT,
    next_retry_at TEXT,
    created_at TEXT NOT NULL,
    delivered_at TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS wechat_outbox_dedup_key_uq ON wechat_outbox (dedup_key)`,
  `CREATE INDEX IF NOT EXISTS wechat_outbox_status_kind_idx ON wechat_outbox (status, kind)`,

  `CREATE TABLE IF NOT EXISTS pending_confirmations (
    id TEXT PRIMARY KEY,
    task_id TEXT,
    kind TEXT NOT NULL,
    reason TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL,
    resolution_note TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS pending_confirmations_status_idx ON pending_confirmations (status)`,
];

function ensureColumn(raw: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

export function runMigrations(raw: DatabaseSync): void {
  raw.exec(DDL_STATEMENTS.join(';\n') + ';');
  ensureColumn(raw, 'wechat_cursors', 'omb_thread_id', 'TEXT');
  ensureColumn(raw, 'wechat_cursors', 'context_token', 'TEXT');
  ensureColumn(raw, 'wechat_outbox', 'client_id', 'TEXT');
  ensureColumn(raw, 'wechat_outbox', 'lease_owner', 'TEXT');
  ensureColumn(raw, 'wechat_outbox', 'lease_expires_at', 'TEXT');
}
