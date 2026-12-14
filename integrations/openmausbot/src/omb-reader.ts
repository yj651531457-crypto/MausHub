import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TaskAttachment } from '@maushub/contracts';
import type {
  OmbAssignmentContext,
  OmbAuthoritativeMessage,
  OmbContextReader,
  OmbThreadContext,
  OmbThreadContextOptions,
} from '@maushub/context-router';

export interface OmbCompatibilityCheck {
  db: string;
  table: string;
  ok: boolean;
  missingColumns: string[];
  error?: string;
}

export interface OmbCompatibilityReport {
  compatible: boolean;
  ombDataDir: string;
  checks: OmbCompatibilityCheck[];
  checkedAt: string;
}

const EXPECTED_SCHEMA: Array<{ db: string; table: string; columns: string[] }> = [
  {
    db: 'registry.db',
    table: 'threads',
    columns: ['thread_id', 'owner_kind', 'owner_id', 'record'],
  },
  {
    db: 'messages.db',
    table: 'messages',
    columns: ['thread_id', 'id', 'at', 'role', 'kind', 'text', 'json'],
  },
  {
    db: 'runtime.db',
    table: 'assignments',
    columns: [
      'id',
      'status',
      'requester_thread_id',
      'assignee_bot_id',
      'assignee_thread_id',
      'json',
    ],
  },
];

export class OmbDataReader implements OmbContextReader {
  constructor(private readonly ombDataDir: string) {}

  private openReadOnly(dbFileName: string): DatabaseSync | null {
    const fullPath = path.join(this.ombDataDir, dbFileName);
    if (!fs.existsSync(fullPath)) {
      return null;
    }
    const db = new DatabaseSync(fullPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000;');
    return db;
  }

  checkCompatibility(): OmbCompatibilityReport {
    const checks: OmbCompatibilityCheck[] = [];

    for (const spec of EXPECTED_SCHEMA) {
      let db: DatabaseSync | null = null;
      try {
        db = this.openReadOnly(spec.db);
        if (!db) {
          checks.push({
            db: spec.db,
            table: spec.table,
            ok: false,
            missingColumns: spec.columns,
            error: `Database file missing: ${spec.db}`,
          });
          continue;
        }
        const cols = db
          .prepare(`PRAGMA table_info(${spec.table})`)
          .all() as Array<{ name: string }>;
        const colNames = new Set(cols.map((c) => c.name));
        const missing = spec.columns.filter((c) => !colNames.has(c));
        checks.push({
          db: spec.db,
          table: spec.table,
          ok: cols.length > 0 && missing.length === 0,
          missingColumns: missing,
          error: cols.length === 0 ? `Table missing: ${spec.table}` : undefined,
        });
      } catch (err) {
        checks.push({
          db: spec.db,
          table: spec.table,
          ok: false,
          missingColumns: spec.columns,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        db?.close();
      }
    }

    return {
      compatible: checks.every((c) => c.ok),
      ombDataDir: this.ombDataDir,
      checks,
      checkedAt: new Date().toISOString(),
    };
  }

  getThreadContext(threadId: string, opts?: OmbThreadContextOptions): OmbThreadContext | null {
    let regDb: DatabaseSync | null = null;
    let msgDb: DatabaseSync | null = null;
    let rtDb: DatabaseSync | null = null;

    try {
      regDb = this.openReadOnly('registry.db');
      if (!regDb) return null;

      const threadRow = regDb
        .prepare('SELECT thread_id, owner_kind, owner_id FROM threads WHERE thread_id = ?')
        .get(threadId) as { thread_id: string; owner_kind: 'bot' | 'group'; owner_id: string } | undefined;

      if (!threadRow) return null;

      let activeAssignment: OmbAssignmentContext | null = null;
      rtDb = this.openReadOnly('runtime.db');
      if (rtDb) {
        const colRows = rtDb
          .prepare('PRAGMA table_info(assignments)')
          .all() as Array<{ name: string }>;
        const colSet = new Set(colRows.map((c) => c.name));
        const hasFinishedAt = colSet.has('finished_at');

        const conditions = [
          'assignee_thread_id = ?',
          `LOWER(status) NOT IN ('completed', 'done', 'succeeded', 'failed', 'error', 'cancelled', 'canceled', 'aborted', 'expired', 'closed', 'rejected', 'timeout')`,
        ];
        const params: string[] = [threadId];
        if (hasFinishedAt) {
          conditions.push('finished_at IS NULL');
        }
        if (opts?.botId) {
          conditions.push('assignee_bot_id = ?');
          params.push(opts.botId);
        }

        const selectCols = hasFinishedAt
          ? 'id, status, requester_thread_id, assignee_bot_id, assignee_thread_id, created_at, finished_at, json'
          : 'id, status, requester_thread_id, assignee_bot_id, assignee_thread_id, created_at, json';

        const assignRow = rtDb
          .prepare(
            `SELECT ${selectCols}
             FROM assignments
             WHERE ${conditions.join(' AND ')}
             ORDER BY created_at DESC
             LIMIT 1`,
          )
          .get(...params) as
          | {
              id: string;
              status: string;
              requester_thread_id: string | null;
              assignee_bot_id: string;
              assignee_thread_id: string;
              created_at?: number;
              finished_at?: number | null;
              json: string;
            }
          | undefined;

        if (assignRow) {
          let brief: string | null = null;
          let roomRequestId: string | null = null;
          let turnId: string | null = null;
          try {
            const parsed = JSON.parse(assignRow.json) as {
              brief?: unknown;
              roomRequestId?: unknown;
              room_request_id?: unknown;
              turnId?: unknown;
              turn_id?: unknown;
            };
            if (typeof parsed.brief === 'string') brief = parsed.brief;
            if (typeof parsed.roomRequestId === 'string') roomRequestId = parsed.roomRequestId;
            else if (typeof parsed.room_request_id === 'string') roomRequestId = parsed.room_request_id;
            if (typeof parsed.turnId === 'string') turnId = parsed.turnId;
            else if (typeof parsed.turn_id === 'string') turnId = parsed.turn_id;
          } catch {
            // ignore malformed json
          }
          activeAssignment = {
            id: assignRow.id,
            status: assignRow.status,
            requesterThreadId: assignRow.requester_thread_id,
            assigneeBotId: assignRow.assignee_bot_id,
            assigneeThreadId: assignRow.assignee_thread_id,
            brief,
            roomRequestId,
            turnId,
            createdAt: assignRow.created_at,
            finishedAt: assignRow.finished_at ?? null,
          };
        }
      }

      const latestUserMessages: OmbAuthoritativeMessage[] = [];
      msgDb = this.openReadOnly('messages.db');
      if (msgDb) {
        const msgRows = msgDb
          .prepare(
            `SELECT id, at, role, kind, text, json
             FROM messages
             WHERE thread_id = ? AND role = 'user'
             ORDER BY at DESC
             LIMIT 5`,
          )
          .all(threadId) as Array<{
          id: string;
          at: number;
          role: string;
          kind: string;
          text: string | null;
          json: string;
        }>;

        for (const r of msgRows) {
          let rawJson: Record<string, unknown> = {};
          try {
            rawJson = JSON.parse(r.json) as Record<string, unknown>;
          } catch {
            rawJson = {};
          }
          const rr = rawJson.roomRequest as { id?: string; phase?: string } | undefined;
          const attachments: TaskAttachment[] = [];
          const rawAtt = Array.isArray(rawJson.attachments) ? rawJson.attachments : [];
          for (let i = 0; i < rawAtt.length; i++) {
            const item = rawAtt[i] as Record<string, unknown>;
            if (item && typeof item === 'object') {
              attachments.push({
                id: String(item.id ?? `att_${i + 1}`),
                name: String(item.name ?? `attachment_${i + 1}`),
                mimeType: String(item.mimeType ?? 'application/octet-stream'),
                localPath: typeof item.path === 'string' ? item.path : undefined,
              });
            }
          }

          latestUserMessages.push({
            id: r.id,
            at: r.at,
            role: r.role,
            kind: r.kind,
            text: r.text,
            roomRequestId: rr?.id ?? null,
            roomRequestPhase: rr?.phase ?? null,
            hasImages: Array.isArray(rawJson.images) && rawJson.images.length > 0,
            hasFiles: Array.isArray(rawJson.files) && rawJson.files.length > 0,
            attachments,
            rawJson,
          });
        }
      }

      return {
        threadId: threadRow.thread_id,
        ownerKind: threadRow.owner_kind,
        ownerId: threadRow.owner_id,
        latestUserMessages,
        activeAssignment,
      };
    } finally {
      regDb?.close();
      msgDb?.close();
      rtDb?.close();
    }
  }
}
