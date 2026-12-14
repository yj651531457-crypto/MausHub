import { classifyUpstreamError, MausHubError } from '@maushub/contracts';
import type { Logger } from '@maushub/observability';

export interface OmbHookClientOptions {
  baseUrl: string;
  botId: string;
  apiKey: string;
  waitSeconds?: number;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  busyWaitMs?: number;
  logger?: Logger;
}

export interface OmbHookReply {
  reply: string;
  threadId: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class OmbHookClient {
  constructor(private readonly options: OmbHookClientOptions) {}

  private get endpoint(): string {
    return `${this.options.baseUrl.replace(/\/+$/, '')}/hooks/api/bots/${encodeURIComponent(
      this.options.botId,
    )}/messages`;
  }

  private get headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.options.apiKey}`,
      'Content-Type': 'application/json',
    };
  }

  async sendMessage(params: {
    message: string;
    threadId?: string;
    onThreadId?: (threadId: string) => void;
    onNeedsApproval?: () => Promise<void> | void;
  }): Promise<OmbHookReply> {
    const waitSeconds = this.options.waitSeconds ?? 50;
    const pollIntervalMs = this.options.pollIntervalMs ?? 2000;
    const maxWaitMs = this.options.maxWaitMs ?? 600_000;
    const busyWaitMs = this.options.busyWaitMs ?? 600_000;
    const busyDeadline = Date.now() + busyWaitMs;

    let currentThreadId = params.threadId;
    let busyWaits = 0;

    while (true) {
      let res: Response;
      try {
        res = await fetch(this.endpoint, {
          method: 'POST',
          headers: this.headers,
          body: JSON.stringify({
            message: params.message,
            wait: waitSeconds,
            ...(currentThreadId ? { thread: currentThreadId } : {}),
          }),
          signal: AbortSignal.timeout((waitSeconds + 15) * 1000),
        });
      } catch (err) {
        // Non-idempotent POST timeout/network error: check if thread already accepted the turn before failing
        throw new MausHubError({
          category: 'NETWORK_ERROR',
          component: 'OmbHookClient',
          message: err instanceof Error ? err.message : String(err),
          retryable: false,
          cause: err,
        });
      }

      const data = (await res.json().catch(() => ({}))) as {
        thread?: string;
        reply?: string;
        status?: string;
        error?: string;
      };

      if (res.status === 200 && typeof data.reply === 'string') {
        const tid = data.thread || currentThreadId || '';
        if (tid) params.onThreadId?.(tid);
        return { reply: data.reply, threadId: tid };
      }

      if (res.status === 202 && data.thread) {
        currentThreadId = data.thread;
        params.onThreadId?.(data.thread);
        return this.pollThreadUntilDone(
          data.thread,
          pollIntervalMs,
          maxWaitMs,
          params.onNeedsApproval,
        );
      }

      if (res.status === 409) {
        if (Date.now() >= busyDeadline) {
          throw new MausHubError({
            category: 'PLATFORM_BUSY',
            component: 'OmbHookClient',
            message: 'Current OMB thread remained busy past busy-wait budget.',
            retryable: true,
          });
        }
        busyWaits += 1;
        const delayMs = Math.min(15_000, pollIntervalMs * Math.min(8, busyWaits));
        this.options.logger?.warn({ threadId: currentThreadId, delayMs }, 'OMB hook 409 busy, backing off');
        await sleep(delayMs);
        continue;
      }

      throw classifyUpstreamError(
        res.status,
        data.error || JSON.stringify(data),
        'OmbHookClient',
      );
    }
  }

  private async pollThreadUntilDone(
    threadId: string,
    pollIntervalMs: number,
    maxWaitMs: number,
    onNeedsApproval?: () => Promise<void> | void,
  ): Promise<OmbHookReply> {
    const start = Date.now();
    let notifiedApproval = false;

    while (Date.now() - start < maxWaitMs) {
      await sleep(pollIntervalMs);
      let res: Response;
      try {
        res = await fetch(`${this.endpoint}?thread=${encodeURIComponent(threadId)}`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${this.options.apiKey}` },
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        continue;
      }

      const data = (await res.json().catch(() => ({}))) as {
        reply?: string;
        thread?: string;
        status?: string;
        error?: string;
      };

      if (res.status === 200 && typeof data.reply === 'string') {
        return { reply: data.reply, threadId: data.thread || threadId };
      }

      if (res.status === 202) {
        if (data.status === 'needs_approval' && !notifiedApproval) {
          notifiedApproval = true;
          await onNeedsApproval?.();
        }
        continue;
      }

      if (res.status >= 500) {
        continue;
      }

      throw classifyUpstreamError(
        res.status,
        data.error || JSON.stringify(data),
        'OmbHookClient',
      );
    }

    throw new MausHubError({
      category: 'NETWORK_ERROR',
      component: 'OmbHookClient',
      message: 'Timed out waiting for OMB Bot reply',
      retryable: true,
    });
  }
}
