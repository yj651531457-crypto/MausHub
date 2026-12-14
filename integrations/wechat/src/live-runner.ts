import fs from 'node:fs';
import path from 'node:path';
import type { TaskAttachment } from '@maushub/contracts';
import type { Logger, MausHubEventBus } from '@maushub/observability';
import { ResultCenter } from '@maushub/result-delivery';
import {
  IlinkClient,
  type IlinkCredentials,
  type IlinkUpdateMessage,
} from './ilink-client.js';
import { OmbHookClient } from './omb-hook-client.js';
import { WeChatBridgeCore } from './wechat-bridge-core.js';

export interface WeChatLiveRunnerOptions {
  bridge: WeChatBridgeCore;
  ilinkClient: IlinkClient;
  ombHookClient: OmbHookClient;
  resultCenter: ResultCenter;
  eventBus: MausHubEventBus;
  logger: Logger;
  getCredentials: () => Promise<IlinkCredentials | null>;
  channelId?: string;
  ownerId: string;
  mediaDir?: string;
}

export class WeChatLiveRunner {
  private running = false;
  private flushing = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private outboxTimer: NodeJS.Timeout | null = null;
  private unsubscribeBus: (() => void) | null = null;
  private currentOmbThreadId: string | undefined;
  private lastContextToken = '';
  private lastError: string | null = null;
  private connected = false;
  private readonly notes: Array<{ id: string; text: string; createdAt: string }> = [];

  constructor(private readonly options: WeChatLiveRunnerOptions) {
    const restored = this.options.bridge.getChannelState(this.channelId);
    this.currentOmbThreadId = restored.ombThreadId ?? undefined;
    this.lastContextToken = restored.contextToken ?? '';
  }

  private get channelId(): string {
    return this.options.channelId ?? 'wx-main';
  }

  getStatus() {
    const state = this.options.bridge.getChannelState(this.channelId);
    return {
      running: this.running,
      connected: this.connected,
      channelId: this.channelId,
      cursor: state.cursor,
      threadGeneration: state.threadGeneration,
      hasContextToken: Boolean(this.lastContextToken),
      lastError: this.lastError,
    };
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const restored = this.options.bridge.getChannelState(this.channelId);
    this.currentOmbThreadId = restored.ombThreadId ?? undefined;
    this.lastContextToken = restored.contextToken ?? '';

    this.unsubscribeBus = this.options.eventBus.subscribe((event) => {
      if (event.type === 'task.transition' && event.to === 'Completed') {
        const summary = this.options.resultCenter.getTaskDeliverySummary(event.taskId);
        const wxDel = summary.deliveries.find((d) => d.target === 'owner_wechat');
        if (wxDel && wxDel.status === 'pending' && summary.result) {
          const prefix =
            event.platformId === 'yuanbao'
              ? '（元宝）'
              : event.platformId === 'workbuddy'
                ? '（workbuddy）'
                : event.platformId === 'muse'
                  ? '（muse）'
                  : '';
          const text = summary.result.finalText
            ? `${prefix}${summary.result.finalText}`
            : `${prefix}任务已完成`;
          this.options.bridge.enqueueFinalReply(
            event.taskId,
            this.options.ownerId,
            text,
            summary.result.attachments,
          );
        }
      }
    });

    this.outboxTimer = setInterval(() => {
      void this.flushOnce();
    }, 1500);

    void this.pollLoop();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.outboxTimer) clearInterval(this.outboxTimer);
    this.unsubscribeBus?.();
    this.pollTimer = null;
    this.outboxTimer = null;
    this.unsubscribeBus = null;
  }

  private async pollLoop(): Promise<void> {
    while (this.running) {
      try {
        const creds = await this.options.getCredentials();
        if (!creds) {
          this.connected = false;
          await new Promise((r) => setTimeout(r, 5000));
          continue;
        }
        const state = this.options.bridge.getChannelState(this.channelId);
        const resp = await this.options.ilinkClient.getUpdates(creds, state.cursor, 35_000);
        this.connected = true;
        this.lastError = null;

        const nextCursor = resp.get_updates_buf ?? state.cursor;
        const msgs = resp.msgs ?? [];
        if (msgs.length > 0 || nextCursor !== state.cursor) {
          const mapped = [];
          for (const m of msgs as IlinkUpdateMessage[]) {
            if (m.context_token && m.from_user_id === this.options.ownerId) {
              this.lastContextToken = m.context_token;
              this.options.bridge.updateChannelState(this.channelId, {
                contextToken: m.context_token,
              });
            }
            const textParts: string[] = [];
            const attachments: TaskAttachment[] = [];
            for (const it of m.item_list ?? []) {
              if (it.text_item?.text) textParts.push(it.text_item.text);
              if (it.image_item?.media?.encrypt_query_param && this.options.mediaDir) {
                const key = it.image_item.media.aes_key ?? it.image_item.aeskey ?? '';
                if (key) {
                  try {
                    const buf = await this.options.ilinkClient.downloadAndDecryptImage(
                      it.image_item.media.encrypt_query_param,
                      key,
                    );
                    fs.mkdirSync(this.options.mediaDir, { recursive: true });
                    const localPath = path.join(this.options.mediaDir, `wx_img_${Date.now()}.png`);
                    fs.writeFileSync(localPath, buf);
                    attachments.push({
                      id: `wxatt_${Date.now()}`,
                      name: path.basename(localPath),
                      mimeType: 'image/png',
                      localPath,
                      sizeBytes: buf.length,
                    });
                  } catch (dlErr) {
                    this.options.logger.warn({ err: String(dlErr) }, 'Failed downloading WeChat image');
                  }
                }
              }
              if (it.file_item?.media?.encrypt_query_param && this.options.mediaDir) {
                const key = it.file_item.media.aes_key ?? '';
                if (key) {
                  try {
                    const buf = await this.options.ilinkClient.downloadAndDecryptFile(
                      it.file_item.media.encrypt_query_param,
                      key,
                    );
                    fs.mkdirSync(this.options.mediaDir, { recursive: true });
                    const safeName = path.basename(it.file_item.file_name ?? `wx_file_${Date.now()}`);
                    const localPath = path.join(this.options.mediaDir, safeName);
                    fs.writeFileSync(localPath, buf);
                    attachments.push({
                      id: `wxatt_${Date.now()}`,
                      name: safeName,
                      mimeType: 'application/octet-stream',
                      localPath,
                      sizeBytes: buf.length,
                    });
                  } catch (dlErr) {
                    this.options.logger.warn({ err: String(dlErr) }, 'Failed downloading WeChat file');
                  }
                }
              }
            }
            mapped.push({
              externalMsgId: m.msg_id ?? `wx_${Date.now()}_${Math.random()}`,
              channelId: this.channelId,
              senderId: m.from_user_id ?? '',
              text: textParts.join('\n'),
              attachments,
            });
          }

          this.options.bridge.ingestMessages(this.channelId, mapped, nextCursor);
          await this.processPendingInbox();
        }
      } catch (err) {
        this.connected = false;
        this.lastError = err instanceof Error ? err.message : String(err);
        this.options.logger.warn({ err: this.lastError }, 'WeChat getUpdates poll error');
        await new Promise((r) => setTimeout(r, 4000));
      }
    }
  }

  async processPendingInbox(): Promise<void> {
    const pending = this.options.bridge.listPendingInbox();
    for (const row of pending) {
      try {
        const payload = JSON.parse(row.payloadJson) as {
          text?: string;
          quotedText?: string | null;
          attachments?: TaskAttachment[];
        };
        const rawText = (payload.text ?? '').trim();

        if (/^\/(new|reset|clear)$/i.test(rawText)) {
          const gen = this.options.bridge.handleNewCommand(this.channelId);
          this.currentOmbThreadId = undefined;
          this.options.bridge.markInboxProcessed(row.id, null);
          this.options.bridge.enqueueFinalReply(
            `cmd_new_${row.id}`,
            this.options.ownerId,
            `已开启新对话（代次 ${gen}）。`,
          );
          continue;
        }

        if (/^\/help$/i.test(rawText)) {
          this.options.bridge.markInboxProcessed(row.id, null);
          this.options.bridge.enqueueFinalReply(
            `cmd_help_${row.id}`,
            this.options.ownerId,
            '可用指令：/new /clear 开启新对话、/status 查看状态、/todo 查看待办、/记 内容、/找 关键词、/sync 同步状态、/help 查看帮助。',
          );
          continue;
        }

        if (/^\/status$/i.test(rawText)) {
          const st = this.getStatus();
          this.options.bridge.markInboxProcessed(row.id, null);
          this.options.bridge.enqueueFinalReply(
            `cmd_status_${row.id}`,
            this.options.ownerId,
            `微信桥接状态：channel=${st.channelId}, gen=${st.threadGeneration}, connected=${st.connected}, thread=${this.currentOmbThreadId ?? '未绑定'}`,
          );
          continue;
        }

        if (/^\/todo$/i.test(rawText)) {
          this.options.bridge.markInboxProcessed(row.id, null);
          const list = this.notes.length > 0 ? this.notes.map((n, i) => `${i + 1}. ${n.text}`).join('\n') : '暂无待办记录。';
          this.options.bridge.enqueueFinalReply(`cmd_todo_${row.id}`, this.options.ownerId, `当前待办：\n${list}`);
          continue;
        }

        const noteMatch = rawText.match(/^\/记\s+(.+)$/);
        if (noteMatch) {
          const content = noteMatch[1]!.trim();
          this.notes.push({ id: `note_${Date.now()}`, text: content, createdAt: new Date().toISOString() });
          this.options.bridge.markInboxProcessed(row.id, null);
          this.options.bridge.enqueueFinalReply(`cmd_note_${row.id}`, this.options.ownerId, `已记录：${content}`);
          continue;
        }

        const searchMatch = rawText.match(/^\/找\s+(.+)$/);
        if (searchMatch) {
          const q = searchMatch[1]!.trim().toLowerCase();
          const hits = this.notes.filter((n) => n.text.toLowerCase().includes(q));
          this.options.bridge.markInboxProcessed(row.id, null);
          const reply = hits.length > 0 ? hits.map((h) => `- ${h.text}`).join('\n') : `未找到包含「${searchMatch[1]!.trim()}」的记录。`;
          this.options.bridge.enqueueFinalReply(`cmd_find_${row.id}`, this.options.ownerId, reply);
          continue;
        }

        if (/^\/sync$/i.test(rawText)) {
          this.options.bridge.markInboxProcessed(row.id, null);
          this.options.bridge.enqueueFinalReply(
            `cmd_sync_${row.id}`,
            this.options.ownerId,
            `同步状态正常（记录数=${this.notes.length}, gen=${this.options.bridge.getChannelState(this.channelId).threadGeneration}）。`,
          );
          continue;
        }

        const prompt = this.options.bridge.buildPromptFromInbound({
          text: rawText,
          quotedText: payload.quotedText,
        });

        const res = await this.options.ombHookClient.sendMessage({
          message: prompt,
          threadId: this.currentOmbThreadId,
          onThreadId: (tid) => {
            if (this.options.bridge.canBindReplyToGeneration(this.channelId, row.threadGeneration)) {
              this.currentOmbThreadId = tid;
              this.options.bridge.updateChannelState(this.channelId, { ombThreadId: tid });
            }
          },
          onNeedsApproval: () => {
            this.options.bridge.enqueueProgress(
              row.id,
              this.options.ownerId,
              '任务需要你在 OpenMausBot 客户端确认授权后继续。',
              'approval',
            );
          },
        });

        this.options.bridge.markInboxProcessed(row.id, res.threadId);
        if (this.options.bridge.canBindReplyToGeneration(this.channelId, row.threadGeneration)) {
          this.options.bridge.enqueueFinalReply(row.id, this.options.ownerId, res.reply);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.options.logger.error({ inboxId: row.id, err: msg }, 'Failed processing WeChat inbox item');
        this.options.bridge.markInboxProcessed(row.id, null);
        this.options.bridge.enqueueAlert(`err_${row.id}`, this.options.ownerId, `处理失败：${msg}`);
      }
    }
  }

  async flushOnce(): Promise<void> {
    if (this.flushing) return;
    if (!this.options.bridge.hasDueOutbox()) return;
    this.flushing = true;
    try {
      const creds = await this.options.getCredentials();
      const state = this.options.bridge.getChannelState(this.channelId);
      const token = this.lastContextToken || state.contextToken || '';
      if (!creds || !token) return;

      await this.options.bridge.flushOutbox(async (req) => {
        if (req.text.trim()) {
          await this.options.ilinkClient.sendMessage(
            creds,
            req.recipientId,
            token,
            req.text,
            req.clientId,
          );
        }
        for (const att of req.attachments) {
          if (!att.localPath) continue;
          const isImage =
            att.mimeType.startsWith('image/') ||
            /\.(png|jpe?g|webp|gif|bmp)$/i.test(att.localPath);
          if (isImage) {
            await this.options.ilinkClient.sendImageMessage(
              creds,
              req.recipientId,
              att.localPath,
              token,
              `${req.clientId}_img`,
            );
          } else {
            await this.options.ilinkClient.sendFileMessage(
              creds,
              req.recipientId,
              att.localPath,
              token,
              `${req.clientId}_file`,
            );
          }
        }
        if (req.kind === 'final' && req.dedupKey.startsWith('final:task_')) {
          const taskId = req.dedupKey.slice('final:'.length);
          const summary = this.options.resultCenter.getTaskDeliverySummary(taskId);
          const wxDel = summary.deliveries.find((d) => d.target === 'owner_wechat');
          if (wxDel && wxDel.status !== 'delivered') {
            this.options.resultCenter.markDeliveryAttempt(wxDel.id, { status: 'delivered' });
          }
        }
      });
    } finally {
      this.flushing = false;
    }
  }
}
