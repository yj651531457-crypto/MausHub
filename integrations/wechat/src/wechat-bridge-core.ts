import { randomUUID } from 'node:crypto';
import { and, asc, eq, isNull, lte, or, sql } from 'drizzle-orm';
import {
  classifyUpstreamError,
  MausHubError,
  type TaskAttachment,
} from '@maushub/contracts';
import {
  wechatCursors,
  wechatInbox,
  wechatOutbox,
  type MausHubDb,
} from '@maushub/database';
import type { Logger } from '@maushub/observability';

export interface InboundWeChatMessage {
  externalMsgId: string;
  channelId: string;
  senderId: string;
  text: string;
  quotedText?: string;
  attachments?: TaskAttachment[];
  receivedAt?: string;
}

export interface WeChatSendRequest {
  recipientId: string;
  kind: 'progress' | 'final' | 'alert';
  text: string;
  attachments: TaskAttachment[];
  dedupKey: string;
  clientId: string;
}

export type WeChatSenderFn = (req: WeChatSendRequest) => Promise<void>;

export interface WeChatBridgeCoreOptions {
  database: MausHubDb;
  logger: Logger;
  allowedOwnerId: string;
  autoAppendPushContext?: boolean; // MUST default to false (P0-02 Source 3)
}

export class WeChatBridgeCore {
  public readonly autoAppendPushContext: boolean;
  private flushing = false;

  constructor(private readonly options: WeChatBridgeCoreOptions) {
    this.autoAppendPushContext = options.autoAppendPushContext ?? false;
  }

  getChannelState(channelId: string): {
    cursor: string;
    threadGeneration: number;
    ombThreadId: string | null;
    contextToken: string | null;
  } {
    const row = this.options.database.db
      .select()
      .from(wechatCursors)
      .where(eq(wechatCursors.channelId, channelId))
      .get();
    return row
      ? {
          cursor: row.cursor,
          threadGeneration: row.threadGeneration,
          ombThreadId: row.ombThreadId ?? null,
          contextToken: row.contextToken ?? null,
        }
      : { cursor: '0', threadGeneration: 1, ombThreadId: null, contextToken: null };
  }

  updateChannelState(
    channelId: string,
    patch: {
      cursor?: string;
      threadGeneration?: number;
      ombThreadId?: string | null;
      contextToken?: string | null;
    },
  ): void {
    const now = new Date().toISOString();
    this.options.database.transaction(() => {
      const existing = this.options.database.db
        .select()
        .from(wechatCursors)
        .where(eq(wechatCursors.channelId, channelId))
        .get();

      if (!existing) {
        this.options.database.db
          .insert(wechatCursors)
          .values({
            channelId,
            cursor: patch.cursor ?? '0',
            threadGeneration: patch.threadGeneration ?? 1,
            ombThreadId: patch.ombThreadId ?? null,
            contextToken: patch.contextToken ?? null,
            updatedAt: now,
          })
          .run();
        return;
      }

      this.options.database.db
        .update(wechatCursors)
        .set({
          cursor: patch.cursor ?? existing.cursor,
          threadGeneration: patch.threadGeneration ?? existing.threadGeneration,
          ombThreadId: patch.ombThreadId !== undefined ? patch.ombThreadId : existing.ombThreadId,
          contextToken: patch.contextToken !== undefined ? patch.contextToken : existing.contextToken,
          updatedAt: now,
        })
        .where(eq(wechatCursors.channelId, channelId))
        .run();
    });
  }

  ingestMessages(
    channelId: string,
    batch: InboundWeChatMessage[],
    nextCursor: string,
  ): { accepted: number; ignored: number; deduplicated: number } {
    const now = new Date().toISOString();
    return this.options.database.transaction(() => {
      const existingCursor = this.options.database.db
        .select()
        .from(wechatCursors)
        .where(eq(wechatCursors.channelId, channelId))
        .get();

      const currentGen = existingCursor?.threadGeneration ?? 1;

      if (!existingCursor) {
        this.options.database.db
          .insert(wechatCursors)
          .values({
            channelId,
            cursor: nextCursor,
            threadGeneration: currentGen,
            updatedAt: now,
          })
          .run();
      } else {
        this.options.database.db
          .update(wechatCursors)
          .set({ cursor: nextCursor, updatedAt: now })
          .where(eq(wechatCursors.channelId, channelId))
          .run();
      }

      let accepted = 0;
      let ignored = 0;
      let deduplicated = 0;

      for (const msg of batch) {
        const dup = this.options.database.db
          .select()
          .from(wechatInbox)
          .where(eq(wechatInbox.externalMsgId, msg.externalMsgId))
          .get();

        if (dup) {
          deduplicated += 1;
          continue;
        }

        const isOwner = msg.senderId === this.options.allowedOwnerId;
        const status = isOwner ? 'pending' : 'ignored';
        if (isOwner) accepted += 1;
        else ignored += 1;

        this.options.database.db
          .insert(wechatInbox)
          .values({
            id: `wxi_${randomUUID()}`,
            externalMsgId: msg.externalMsgId,
            channelId,
            senderId: msg.senderId,
            threadGeneration: currentGen,
            payloadJson: JSON.stringify({
              text: msg.text,
              quotedText: msg.quotedText ?? null,
              attachments: msg.attachments ?? [],
              receivedAt: msg.receivedAt ?? now,
            }),
            taskId: null,
            status,
            createdAt: now,
            processedAt: isOwner ? null : now,
          })
          .run();
      }

      return { accepted, ignored, deduplicated };
    });
  }

  buildPromptFromInbound(msg: { text: string; quotedText?: string | null }): string {
    // Only include explicitly quoted text; never auto-prepend unacknowledged push history.
    if (msg.quotedText && msg.quotedText.trim()) {
      return `> ${msg.quotedText.trim()}\n\n${msg.text.trim()}`.trim();
    }
    return msg.text;
  }

  handleNewCommand(channelId: string): number {
    const now = new Date().toISOString();
    return this.options.database.transaction(() => {
      const existing = this.options.database.db
        .select()
        .from(wechatCursors)
        .where(eq(wechatCursors.channelId, channelId))
        .get();

      if (!existing) {
        this.options.database.db
          .insert(wechatCursors)
          .values({
            channelId,
            cursor: '0',
            threadGeneration: 2,
            updatedAt: now,
          })
          .run();
        return 2;
      }

      const nextGen = existing.threadGeneration + 1;
      this.options.database.db
        .update(wechatCursors)
        .set({ threadGeneration: nextGen, ombThreadId: null, updatedAt: now })
        .where(eq(wechatCursors.channelId, channelId))
        .run();
      return nextGen;
    });
  }

  canBindReplyToGeneration(channelId: string, messageGeneration: number): boolean {
    const { threadGeneration } = this.getChannelState(channelId);
    return messageGeneration === threadGeneration;
  }

  listPendingInbox() {
    return this.options.database.db
      .select()
      .from(wechatInbox)
      .where(eq(wechatInbox.status, 'pending'))
      .orderBy(asc(wechatInbox.createdAt), sql`rowid ASC`)
      .all();
  }

  markInboxProcessed(inboxId: string, taskId: string | null): void {
    const now = new Date().toISOString();
    this.options.database.db
      .update(wechatInbox)
      .set({ status: 'processed', taskId, processedAt: now })
      .where(eq(wechatInbox.id, inboxId))
      .run();
  }

  enqueueProgress(taskId: string, recipientId: string, text: string, stepKey = 'latest'): string {
    return this.enqueueOutbox({
      dedupKey: `progress:${taskId}:${stepKey}`,
      taskId,
      kind: 'progress',
      recipientId,
      text,
      attachments: [],
    });
  }

  enqueueFinalReply(
    taskId: string,
    recipientId: string,
    text: string,
    attachments: TaskAttachment[] = [],
  ): string {
    return this.enqueueOutbox({
      dedupKey: `final:${taskId}`,
      taskId,
      kind: 'final',
      recipientId,
      text,
      attachments,
    });
  }

  enqueueAlert(dedupKey: string, recipientId: string, text: string, taskId?: string): string {
    return this.enqueueOutbox({
      dedupKey: `alert:${dedupKey}`,
      taskId: taskId ?? null,
      kind: 'alert',
      recipientId,
      text,
      attachments: [],
    });
  }

  private enqueueOutbox(params: {
    dedupKey: string;
    taskId: string | null;
    kind: 'progress' | 'final' | 'alert';
    recipientId: string;
    text: string;
    attachments: TaskAttachment[];
  }): string {
    const now = new Date().toISOString();
    return this.options.database.transaction(() => {
      const existing = this.options.database.db
        .select()
        .from(wechatOutbox)
        .where(eq(wechatOutbox.dedupKey, params.dedupKey))
        .get();
      if (existing) return existing.id;

      const id = `wxo_${randomUUID()}`;
      const clientId = `mh_${randomUUID().replace(/-/g, '')}`;
      this.options.database.db
        .insert(wechatOutbox)
        .values({
          id,
          dedupKey: params.dedupKey,
          clientId,
          taskId: params.taskId,
          kind: params.kind,
          recipientId: params.recipientId,
          text: params.text,
          attachmentsJson: JSON.stringify(params.attachments),
          status: 'pending',
          leaseOwner: null,
          leaseExpiresAt: null,
          attempts: 0,
          lastError: null,
          lastErrorCategory: null,
          nextRetryAt: null,
          createdAt: now,
          deliveredAt: null,
        })
        .run();
      return id;
    });
  }

  hasDueOutbox(nowDate = new Date()): boolean {
    const nowIso = nowDate.toISOString();
    const row = this.options.database.db
      .select({ id: wechatOutbox.id })
      .from(wechatOutbox)
      .where(
        or(
          and(
            eq(wechatOutbox.status, 'pending'),
            or(isNull(wechatOutbox.nextRetryAt), lte(wechatOutbox.nextRetryAt, nowIso)),
          ),
          and(
            eq(wechatOutbox.status, 'sending'),
            lte(wechatOutbox.leaseExpiresAt, nowIso),
          ),
        ),
      )
      .limit(1)
      .get();
    return Boolean(row);
  }

  claimOutboxBatch(
    workerId: string,
    nowDate = new Date(),
    limit = 10,
    leaseMs = 60_000,
  ) {
    const nowIso = nowDate.toISOString();
    const leaseExpiresIso = new Date(nowDate.getTime() + leaseMs).toISOString();

    return this.options.database.transaction(() => {
      const candidates = this.options.database.db
        .select()
        .from(wechatOutbox)
        .where(
          or(
            and(
              eq(wechatOutbox.status, 'pending'),
              or(isNull(wechatOutbox.nextRetryAt), lte(wechatOutbox.nextRetryAt, nowIso)),
            ),
            and(
              eq(wechatOutbox.status, 'sending'),
              lte(wechatOutbox.leaseExpiresAt, nowIso),
            ),
          ),
        )
        .orderBy(asc(wechatOutbox.createdAt), sql`rowid ASC`)
        .limit(limit)
        .all();

      const claimed: Array<(typeof candidates)[number] & { clientId: string }> = [];
      for (const row of candidates) {
        const stableClientId = row.clientId || `mh_${randomUUID().replace(/-/g, '')}`;
        this.options.database.db
          .update(wechatOutbox)
          .set({
            status: 'sending',
            clientId: stableClientId,
            leaseOwner: workerId,
            leaseExpiresAt: leaseExpiresIso,
            attempts: row.attempts + 1,
          })
          .where(eq(wechatOutbox.id, row.id))
          .run();

        claimed.push({
          ...row,
          clientId: stableClientId,
          status: 'sending',
          leaseOwner: workerId,
          leaseExpiresAt: leaseExpiresIso,
          attempts: row.attempts + 1,
        });
      }

      return claimed;
    });
  }

  async flushOutbox(
    sender: WeChatSenderFn,
    nowDate = new Date(),
    opts: { workerId?: string; leaseMs?: number; limit?: number } = {},
  ): Promise<{ delivered: number; deferred: number; failed: number }> {
    if (this.flushing) {
      return { delivered: 0, deferred: 0, failed: 0 };
    }
    this.flushing = true;

    const workerId = opts.workerId ?? `wxw_${randomUUID()}`;
    const leaseMs = opts.leaseMs ?? 60_000;
    const limit = opts.limit ?? 10;

    let delivered = 0;
    let deferred = 0;
    let failed = 0;

    try {
      const claimed = this.claimOutboxBatch(workerId, nowDate, limit, leaseMs);

      for (const row of claimed) {
        try {
          await sender({
            recipientId: row.recipientId,
            kind: row.kind as 'progress' | 'final' | 'alert',
            text: row.text,
            attachments: JSON.parse(row.attachmentsJson) as TaskAttachment[],
            dedupKey: row.dedupKey,
            clientId: row.clientId,
          });

          this.options.database.db
            .update(wechatOutbox)
            .set({
              status: 'delivered',
              leaseOwner: null,
              leaseExpiresAt: null,
              lastError: null,
              lastErrorCategory: null,
              deliveredAt: new Date().toISOString(),
            })
            .where(and(eq(wechatOutbox.id, row.id), eq(wechatOutbox.leaseOwner, workerId)))
            .run();
          delivered += 1;
        } catch (err) {
          const mausErr =
            err instanceof MausHubError
              ? err
              : classifyUpstreamError(
                  (err as { status?: number })?.status ?? null,
                  err instanceof Error ? err.message : String(err),
                  'WeChatBridgeCore',
                );

          const retryDelayMs =
            mausErr.category === 'QUOTA_EXCEEDED'
              ? 60_000
              : mausErr.category === 'PLATFORM_BUSY'
                ? 10_000
                : 15_000;

          const nextRetryAt = new Date(nowDate.getTime() + retryDelayMs).toISOString();
          const shouldKeepPending = mausErr.retryable || mausErr.category === 'QUOTA_EXCEEDED';

          this.options.database.db
            .update(wechatOutbox)
            .set({
              status: shouldKeepPending ? 'pending' : 'failed',
              leaseOwner: null,
              leaseExpiresAt: null,
              lastError: mausErr.message,
              lastErrorCategory: mausErr.category,
              nextRetryAt: shouldKeepPending ? nextRetryAt : null,
            })
            .where(and(eq(wechatOutbox.id, row.id), eq(wechatOutbox.leaseOwner, workerId)))
            .run();

          if (shouldKeepPending) deferred += 1;
          else failed += 1;
        }
      }

      return { delivered, deferred, failed };
    } finally {
      this.flushing = false;
    }
  }

  getOutboxItem(id: string) {
    return this.options.database.db
      .select()
      .from(wechatOutbox)
      .where(eq(wechatOutbox.id, id))
      .get();
  }

  listOutboxByTask(taskId: string) {
    return this.options.database.db
      .select()
      .from(wechatOutbox)
      .where(eq(wechatOutbox.taskId, taskId))
      .orderBy(asc(wechatOutbox.createdAt), sql`rowid ASC`)
      .all();
  }
}
