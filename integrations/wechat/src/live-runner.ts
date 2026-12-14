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
}

export class WeChatLiveRunner {
  private running = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private outboxTimer: NodeJS.Timeout | null = null;
  private unsubscribeBus: (() => void) | null = null;
  private currentOmbThreadId: string | undefined;
  private lastContextToken = '';
  private lastError: string | null = null;
  private connected = false;

  constructor(private readonly options: WeChatLiveRunnerOptions) {}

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
          const mapped = msgs.map((m: IlinkUpdateMessage) => {
            if (m.context_token && m.from_user_id === this.options.ownerId) {
              this.lastContextToken = m.context_token;
            }
            const text = (m.item_list ?? [])
              .map((it) => it.text_item?.text ?? '')
              .filter(Boolean)
              .join('\n');
            return {
              externalMsgId: m.msg_id ?? `wx_${Date.now()}_${Math.random()}`,
              channelId: this.channelId,
              senderId: m.from_user_id ?? '',
              text,
            };
          });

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

  private async processPendingInbox(): Promise<void> {
    const pending = this.options.bridge.listPendingInbox();
    for (const row of pending) {
      try {
        const payload = JSON.parse(row.payloadJson) as {
          text?: string;
          quotedText?: string | null;
        };
        const rawText = (payload.text ?? '').trim();

        if (/^\/(new|reset)$/i.test(rawText)) {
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
            '可用指令：/new 开启新对话、/status 查看状态、/help 查看帮助。',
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
    const creds = await this.options.getCredentials();
    if (!creds || !this.lastContextToken) return;

    await this.options.bridge.flushOutbox(async (req) => {
      await this.options.ilinkClient.sendMessage(
        creds,
        req.recipientId,
        this.lastContextToken,
        req.text,
      );
      if (req.kind === 'final' && req.dedupKey.startsWith('final:task_')) {
        const taskId = req.dedupKey.slice('final:'.length);
        const summary = this.options.resultCenter.getTaskDeliverySummary(taskId);
        const wxDel = summary.deliveries.find((d) => d.target === 'owner_wechat');
        if (wxDel && wxDel.status !== 'delivered') {
          this.options.resultCenter.markDeliveryAttempt(wxDel.id, { status: 'delivered' });
        }
      }
    });
  }
}
