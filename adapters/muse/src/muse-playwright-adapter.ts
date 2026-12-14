import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import {
  MausHubError,
  PLATFORM_MODEL_CATALOGS,
  type AgentAdapter,
  type AgentCapabilities,
  type AgentTask,
  type CancelResult,
  type CompletionEvidence,
  type ExecutionEvent,
  type ExecutionReceipt,
  type HealthCheckOptions,
  type HealthStatus,
  type LaunchWindowResult,
  type NativeSession,
  type RecoveryResult,
  type SessionRequest,
} from '@maushub/contracts';
import {
  downloadPlaywrightMedia,
  findBrowserExecutable,
  loadPlaywrightCore,
  type PlaywrightContextLike,
  type PlaywrightPageLike,
  type RawMediaCandidate,
} from '@maushub/core';

export interface MusePlaywrightAdapterOptions {
  profileDir: string;
  mediaDir: string;
  museUrl?: string;
  proxyUrl?: string;
  proxyBypass?: string;
  headless?: boolean;
  maxWaitMs?: number;
  pollIntervalMs?: number;
  pageProvider?: () => Promise<PlaywrightPageLike>;
}

interface MuseMessageSnap {
  id: string;
  role: string;
  text: string;
  buttons: string[];
  media: RawMediaCandidate[];
}

interface MusePageSnap {
  url: string;
  title: string;
  sessionId: string;
  loggedIn: boolean;
  isGenerating: boolean;
  messages: MuseMessageSnap[];
}

const HIGH_RISK_PATTERNS = [
  /删[除掉]/i,
  /清[掉除空]/i,
  /抹掉/i,
  /重置/i,
  /发[送出]?邮件/i,
  /发[送出]?消息/i,
  /付[款费]/i,
  /支[付]/i,
  /购[买单]/i,
  /下单/i,
  /转账/i,
  /发布/i,
  /提交订单/i,
  /\b(delete|remove|erase|wipe|reset|send email|send message|pay|payment|purchase|buy|checkout|transfer|publish|post)\b/i,
];

const LOW_RISK_BUTTON_PATTERNS = [
  /^(允许|同意|继续|确认读取|仅读取|重新连接|刷新|重试)$/,
  /^(allow|continue|allow once|read only|reconnect|retry|refresh)$/i,
];

function classifyMuseRisk(text: string, buttons: string[]): 'none' | 'low' | 'high' {
  const combined = `${text}\n${buttons.join('\n')}`;
  if (HIGH_RISK_PATTERNS.some((re) => re.test(combined))) return 'high';
  if (buttons.length > 0) {
    const low = buttons.find((b) => LOW_RISK_BUTTON_PATTERNS.some((re) => re.test(b.trim())));
    return low ? 'low' : 'high';
  }
  return 'none';
}

function findAutoApproveButton(text: string, buttons: string[]): string | null {
  if (classifyMuseRisk(text, buttons) !== 'low') return null;
  return buttons.find((b) => LOW_RISK_BUTTON_PATTERNS.some((re) => re.test(b.trim()))) ?? null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class MusePlaywrightAdapter implements AgentAdapter {
  public readonly id = 'muse';
  private context: PlaywrightContextLike | null = null;
  private page: PlaywrightPageLike | null = null;
  private currentHeadless: boolean | null = null;
  private readonly seenProactiveIds = new Set<string>();
  private proactiveInitialized = false;
  private readonly activeRuns = new Map<
    string,
    {
      task: AgentTask;
      knownIds: Set<string>;
      expectedSessionId: string;
      cancelled: boolean;
      submitted: boolean;
    }
  >();

  constructor(private readonly options: MusePlaywrightAdapterOptions) {}

  capabilities(): AgentCapabilities {
    return {
      platformId: this.id,
      supportsStreaming: true,
      supportsAttachments: true,
      supportsSessionCreation: true,
      supportsSessionResume: true,
      supportsCancel: true,
      maxConcurrentSessions: 1,
      models: [...PLATFORM_MODEL_CATALOGS.muse!],
    };
  }

  private async ensurePage(opts?: { headless?: boolean }): Promise<PlaywrightPageLike> {
    if (this.options.pageProvider) {
      return this.options.pageProvider();
    }
    if (this.page && !this.page.isClosed()) return this.page;
    if (!this.context) {
      fs.mkdirSync(this.options.profileDir, { recursive: true });
      const pw = loadPlaywrightCore();
      const executablePath = findBrowserExecutable(pw);
      const wantHeadless = opts?.headless ?? this.options.headless ?? true;
      const launchOpts: Record<string, unknown> = {
        executablePath,
        headless: wantHeadless,
        viewport: { width: 1280, height: 900 },
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-first-run',
          '--no-default-browser-check',
        ],
      };
      if (this.options.proxyUrl) {
        launchOpts.proxy = {
          server: this.options.proxyUrl,
          bypass: this.options.proxyBypass ?? 'localhost,127.0.0.1',
        };
      }
      this.context = await pw.chromium.launchPersistentContext(this.options.profileDir, launchOpts);
      this.currentHeadless = wantHeadless;
      this.context.on('close', () => {
        this.context = null;
        this.page = null;
        this.currentHeadless = null;
      });
    }

    const existing = this.context.pages();
    const targetUrl = this.options.museUrl ?? 'https://muse.ai/';
    this.page =
      existing.find((p) => p.url().includes('muse.ai')) ??
      existing[0] ??
      (await this.context.newPage());
    if (!this.page.url().includes('muse.ai')) {
      await this.page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    }
    await this.page
      .waitForSelector(
        'textarea[data-hatch-composer-prehydration-input], textarea[aria-label="消息"], [data-message-item="true"]',
        { timeout: 20_000 },
      )
      .catch(() => {});
    return this.page;
  }

  private async inspectPage(page: PlaywrightPageLike, limit = 15): Promise<MusePageSnap> {
    return page.evaluate<MusePageSnap, number>((maxItems) => {
      const url = location.href;
      const title = document.title;
      const urlMatch = url.match(/\/(?:c|chat|thread|conversation)\/([^/?#]+)/i);
      const activeEl = document.querySelector(
        '[data-conversation-id], [data-session-id], [data-thread-id], [aria-current="page"]',
      );
      const attrId =
        activeEl?.getAttribute('data-conversation-id') ||
        activeEl?.getAttribute('data-session-id') ||
        activeEl?.getAttribute('data-thread-id') ||
        '';
      const sessionId =
        attrId || (urlMatch?.[1] ?? '') || `${location.pathname || '/'}:${title || 'muse'}`;
      const composer =
        document.querySelector('textarea[data-hatch-composer-prehydration-input]') ||
        document.querySelector('textarea[aria-label="消息"]') ||
        document.querySelector('textarea[placeholder="消息"]') ||
        document.querySelector('textarea');
      const loggedIn = Boolean(composer) && !/login|signin|auth/i.test(location.pathname);

      const stopBtn = document.querySelector(
        'button[aria-label*="停止"], button[aria-label*="Stop"], button[data-pel-click*="stop"], button[data-testid*="stop"]',
      ) as HTMLElement | null;
      const busyEl = document.querySelector(
        '[aria-busy="true"], [data-streaming="true"], [data-status="streaming"], [data-status="running"]',
      ) as HTMLElement | null;
      const isGenerating = Boolean(
        (stopBtn && stopBtn.offsetParent !== null) || (busyEl && busyEl.offsetParent !== null),
      );

      const allItems = Array.from(document.querySelectorAll('[data-message-item="true"]'));
      const slice = allItems.slice(-Math.max(1, maxItems));
      const messages = slice.map((el) => {
        const id = el.getAttribute('data-message-id') || '';
        const role =
          el.getAttribute('data-message-role') || el.getAttribute('data-message-side') || 'unknown';
        const hoverLabels = new Set([
          '留下心情',
          '回复',
          '更多选项',
          '复制',
          'React',
          'Reply',
          'More options',
          'Copy',
        ]);
        const actionButtons = Array.from(el.querySelectorAll('button'))
          .map((b) => ({
            text: ((b as HTMLElement).innerText || '').trim(),
            ariaLabel: (b.getAttribute('aria-label') || '').trim(),
            visible: (b as HTMLElement).offsetParent !== null,
          }))
          .filter(
            (b) =>
              b.visible &&
              b.text.length > 0 &&
              !hoverLabels.has(b.ariaLabel) &&
              !hoverLabels.has(b.text),
          );

        const media: Array<{ kind: 'image' | 'file'; url: string; label?: string }> = [];
        for (const img of el.querySelectorAll('img')) {
          const r = img.getBoundingClientRect();
          const src = img.currentSrc || img.src || '';
          if (src && r.width >= 64 && r.height >= 64 && !/avatar|icon|emoji/i.test(img.className || '')) {
            media.push({ kind: 'image', url: src, label: img.alt || 'MuseImage' });
          }
        }
        for (const a of el.querySelectorAll('a[href]')) {
          const anchor = a as HTMLAnchorElement;
          const href = anchor.href || '';
          if (
            anchor.hasAttribute('download') ||
            /\.(pdf|docx?|xlsx?|pptx?|csv|zip|rar|7z|mp3|mp4|txt|md)(\?|$)/i.test(href)
          ) {
            media.push({ kind: 'file', url: href, label: (anchor.innerText || '').trim() || 'MuseFile' });
          }
        }

        let raw = ((el as HTMLElement).innerText || '').trim();
        for (const sr of el.querySelectorAll('.sr-only')) {
          const t = (sr.textContent || '').trim();
          if (t && raw.startsWith(t)) raw = raw.slice(t.length).trim();
        }
        raw = raw.replace(/^(用户消息：|助手消息：|你：)\s*/u, '').trim();
        for (let i = actionButtons.length - 1; i >= 0; i--) {
          const bt = actionButtons[i]!.text;
          if (raw.endsWith(bt)) raw = raw.slice(0, raw.length - bt.length).trim();
        }
        return { id, role, text: raw, buttons: actionButtons.map((b) => b.text), media };
      });

      return { url, title, sessionId, loggedIn, isGenerating, messages };
    }, limit);
  }

  private async clickButton(page: PlaywrightPageLike, buttonText: string): Promise<boolean> {
    return page.evaluate<boolean, string>((targetText) => {
      const items = Array.from(document.querySelectorAll('[data-message-item="true"]'));
      for (const el of items.slice(-3).reverse()) {
        const btns = Array.from(el.querySelectorAll('button')).filter(
          (b) => (b as HTMLElement).offsetParent !== null,
        );
        const match =
          btns.find((b) => ((b as HTMLElement).innerText || '').trim() === targetText.trim()) ||
          btns.find((b) => ((b as HTMLElement).innerText || '').trim().includes(targetText.trim()));
        if (match) {
          (match as HTMLElement).click();
          return true;
        }
      }
      return false;
    }, buttonText);
  }

  async health(options?: HealthCheckOptions): Promise<HealthStatus> {
    if ((!this.page || this.page.isClosed()) && !options?.forceLaunch) {
      const hasProfile = fs.existsSync(this.options.profileDir);
      return {
        platformId: this.id,
        ok: hasProfile,
        authenticated: hasProfile,
        reason: hasProfile
          ? '休眠待命（本地配置就绪，点“立即探测”可实测登录）'
          : '本地浏览器配置未初始化',
        checkedAt: new Date().toISOString(),
      };
    }
    try {
      const page = !this.page || this.page.isClosed() ? await this.ensurePage() : this.page;
      const snap = await this.inspectPage(page, 3);
      return {
        platformId: this.id,
        ok: snap.loggedIn,
        authenticated: snap.loggedIn,
        reason: snap.loggedIn
          ? '浏览器已连接，登录态正常'
          : 'Muse 未登录或登录已过期，需要重新登录',
        checkedAt: new Date().toISOString(),
      };
    } catch (err) {
      return {
        platformId: this.id,
        ok: false,
        authenticated: false,
        reason: err instanceof Error ? err.message : String(err),
        checkedAt: new Date().toISOString(),
      };
    }
  }

  async createSession(request: SessionRequest): Promise<NativeSession> {
    const page = await this.ensurePage();
    const snap = await this.inspectPage(page, 3);
    if (!snap.sessionId) {
      throw new MausHubError({
        category: 'SESSION_DRIFT',
        component: 'MusePlaywrightAdapter',
        message: 'Unable to observe a real Muse native session ID from the page.',
      });
    }
    const now = new Date().toISOString();
    return {
      platformId: this.id,
      accountId: request.accountId ?? 'default',
      nativeSessionId: snap.sessionId,
      pageOrWindowId: snap.url || 'muse-main',
      createdAt: now,
      lastActiveAt: now,
    };
  }

  async resumeSession(session: NativeSession): Promise<void> {
    const page = await this.ensurePage();
    const snap = await this.inspectPage(page, 3);
    if (snap.sessionId && session.nativeSessionId && snap.sessionId !== session.nativeSessionId) {
      throw new MausHubError({
        category: 'SESSION_DRIFT',
        component: 'MusePlaywrightAdapter',
        message: `Muse session drift on resume: expected "${session.nativeSessionId}", observed "${snap.sessionId}"`,
        details: {
          expectedSessionId: session.nativeSessionId,
          observedSessionId: snap.sessionId,
        },
      });
    }
  }

  async submit(task: AgentTask): Promise<ExecutionReceipt> {
    const page = await this.ensurePage();
    const before = await this.inspectPage(page, 15);
    if (!before.loggedIn) {
      throw new MausHubError({
        category: 'AUTH_EXPIRED',
        component: 'MusePlaywrightAdapter',
        message: 'Muse login expired; please sign in again via Dashboard.',
        requiresHuman: true,
      });
    }

    const expectedSessionId = task.nativeSession.nativeSessionId;
    if (before.sessionId && expectedSessionId && before.sessionId !== expectedSessionId) {
      throw new MausHubError({
        category: 'SESSION_DRIFT',
        component: 'MusePlaywrightAdapter',
        message: `Muse session drift before submit: expected "${expectedSessionId}", observed "${before.sessionId}"`,
        details: {
          expectedSessionId,
          observedSessionId: before.sessionId,
        },
      });
    }

    const knownIds = new Set(before.messages.map((m) => m.id).filter(Boolean));
    for (const id of knownIds) this.seenProactiveIds.add(id);
    this.proactiveInitialized = true;

    const filePaths = task.attachments
      .map((a) => a.localPath)
      .filter((p): p is string => Boolean(p && fs.existsSync(p)));

    if (filePaths.length > 0) {
      const fileInput = page.locator('input[type="file"]').first();
      if ((await fileInput.count()) > 0) {
        await fileInput.setInputFiles(filePaths);
        await sleep(2000);
      }
    }

    const composer = page
      .locator(
        'textarea[data-hatch-composer-prehydration-input], textarea[aria-label="消息"], textarea[placeholder="消息"], textarea',
      )
      .first();

    if (task.promptText.trim()) {
      await composer.fill(task.promptText);
      await sleep(250);
    }

    const sendBtn = page
      .locator('button[aria-label*="发送"], button[aria-label*="Send"], button[data-pel-click*="send"]')
      .first();
    if ((await sendBtn.count()) > 0 && (await sendBtn.isVisible().catch(() => false))) {
      await sendBtn.click();
    } else {
      await composer.press('Enter');
    }

    const receipt: ExecutionReceipt = {
      taskId: task.taskId,
      platformId: this.id,
      nativeSessionId: task.nativeSession.nativeSessionId,
      externalRunId: `muse_run_${randomUUID()}`,
      submittedAt: new Date().toISOString(),
    };

    this.activeRuns.set(receipt.externalRunId, {
      task,
      knownIds,
      expectedSessionId: expectedSessionId || before.sessionId,
      cancelled: false,
      submitted: true,
    });

    return receipt;
  }

  async *observe(receipt: ExecutionReceipt): AsyncIterable<ExecutionEvent> {
    const run = this.activeRuns.get(receipt.externalRunId);
    if (!run) {
      yield {
        type: 'failed',
        category: 'INTERNAL_ERROR',
        message: 'Muse run context not found',
        retryable: false,
        at: new Date().toISOString(),
      };
      return;
    }

    const page = await this.ensurePage();
    const maxWaitMs = this.options.maxWaitMs ?? 20 * 60 * 1000;
    const pollIntervalMs = this.options.pollIntervalMs ?? 2000;
    const deadline = Date.now() + maxWaitMs;
    let lastReply = '';
    let stableTicks = 0;

    yield {
      type: 'waiting_external',
      reason: 'Muse is processing request',
      at: new Date().toISOString(),
    };

    while (Date.now() < deadline) {
      if (run.cancelled) {
        yield {
          type: 'failed',
          category: 'CANCELLED',
          message: 'Cancelled by user',
          retryable: false,
          at: new Date().toISOString(),
        };
        return;
      }

      await sleep(pollIntervalMs);
      const snap = await this.inspectPage(page, 15);
      if (!snap.loggedIn) {
        yield {
          type: 'failed',
          category: 'AUTH_EXPIRED',
          message: 'Muse login expired during generation',
          retryable: false,
          at: new Date().toISOString(),
        };
        return;
      }

      if (snap.sessionId && run.expectedSessionId && snap.sessionId !== run.expectedSessionId) {
        yield {
          type: 'session_drift',
          expectedSessionId: run.expectedSessionId,
          observedSessionId: snap.sessionId,
          at: new Date().toISOString(),
        };
        return;
      }

      const newMsgs = snap.messages.filter(
        (m) => m.role === 'assistant' && m.id && !run.knownIds.has(m.id),
      );
      const combinedText = newMsgs.map((m) => m.text).filter(Boolean).join('\n\n');
      const combinedMedia = newMsgs.flatMap((m) => m.media);
      const lastButtons = newMsgs.length > 0 ? newMsgs[newMsgs.length - 1]!.buttons : [];

      if (lastButtons.length > 0) {
        const autoBtn = findAutoApproveButton(combinedText, lastButtons);
        if (autoBtn) {
          await this.clickButton(page, autoBtn);
          stableTicks = 0;
          continue;
        }
        yield {
          type: 'waiting_approval',
          reason: `Muse requires manual approval: ${lastButtons.join(', ')}`,
          at: new Date().toISOString(),
        };
        return;
      }

      if (newMsgs.length > 0 && (combinedText || combinedMedia.length > 0)) {
        if (!snap.isGenerating && combinedText === lastReply) {
          stableTicks += 1;
        } else {
          lastReply = combinedText;
          stableTicks = 0;
        }

        if (!snap.isGenerating && stableTicks >= 3) {
          yield { type: 'verifying', at: new Date().toISOString() };
          for (const m of newMsgs) this.seenProactiveIds.add(m.id);
          const attachments = await downloadPlaywrightMedia(
            page,
            this.options.mediaDir,
            'muse',
            combinedMedia,
          );
          const evidence: CompletionEvidence = {
            taskId: receipt.taskId,
            nativeSessionId: receipt.nativeSessionId,
            observedSessionId: snap.sessionId,
            nativeSessionMatches: Boolean(
              snap.sessionId && run.expectedSessionId && snap.sessionId === run.expectedSessionId,
            ),
            turnPromptAccepted: run.submitted,
            newReplyNodeDetected: newMsgs.length > 0,
            generationEnded: !snap.isGenerating,
            noPendingApproval: lastButtons.length === 0,
            stabilityVerified: stableTicks >= 3,
            completionMarkerDetected: !snap.isGenerating && newMsgs.length > 0 && lastButtons.length === 0,
            attachmentsCollected:
              combinedMedia.length === 0 || attachments.length === combinedMedia.length,
            verifiedAt: new Date().toISOString(),
          };
          yield {
            type: 'completed',
            finalText: combinedText,
            attachments,
            evidence,
            at: new Date().toISOString(),
          };
          return;
        }
      }
    }

    yield {
      type: 'suspended',
      reason: 'Muse task exceeded observation window; preserved in Suspended state.',
      at: new Date().toISOString(),
    };
  }

  async cancel(receipt: ExecutionReceipt): Promise<CancelResult> {
    const run = this.activeRuns.get(receipt.externalRunId);
    if (run) {
      run.cancelled = true;
      return { cancelled: true };
    }
    return { cancelled: false, reason: 'Run not found' };
  }

  async recover(receipt: ExecutionReceipt): Promise<RecoveryResult> {
    if (this.activeRuns.has(receipt.externalRunId)) {
      return { status: 'resumable', receipt };
    }
    return {
      status: 'unrecoverable',
      reason: 'Muse browser run state is no longer in memory after restart.',
    };
  }

  async pollProactive(): Promise<{
    loggedIn: boolean;
    newMessages: Array<{ text: string; attachments: Awaited<ReturnType<typeof downloadPlaywrightMedia>> }>;
  }> {
    const page = await this.ensurePage();
    const snap = await this.inspectPage(page, 20);
    if (!snap.loggedIn) {
      return { loggedIn: false, newMessages: [] };
    }
    if (!this.proactiveInitialized) {
      for (const m of snap.messages) {
        if (m.id) this.seenProactiveIds.add(m.id);
      }
      this.proactiveInitialized = true;
      return { loggedIn: true, newMessages: [] };
    }
    if (snap.isGenerating) {
      return { loggedIn: true, newMessages: [] };
    }
    const unseen = snap.messages.filter(
      (m) => m.role === 'assistant' && m.id && !this.seenProactiveIds.has(m.id),
    );
    if (unseen.length === 0) {
      return { loggedIn: true, newMessages: [] };
    }
    const combinedText = unseen.map((m) => m.text).filter(Boolean).join('\n\n');
    const combinedMedia = unseen.flatMap((m) => m.media);
    if (!combinedText && combinedMedia.length === 0) {
      return { loggedIn: true, newMessages: [] };
    }
    for (const m of unseen) this.seenProactiveIds.add(m.id);
    const attachments = await downloadPlaywrightMedia(
      page,
      this.options.mediaDir,
      'muse',
      combinedMedia,
    );
    return {
      loggedIn: true,
      newMessages: [{ text: combinedText, attachments }],
    };
  }

  async openVisibleWindow(): Promise<LaunchWindowResult> {
    if (this.activeRuns.size > 0) {
      return {
        ok: false,
        message: 'Muse 当前有任务正在执行，请等待完成或取消后再打开可视化窗口',
      };
    }
    if (this.context && this.currentHeadless === false && this.page && !this.page.isClosed()) {
      await this.page.bringToFront?.().catch(() => {});
      return {
        ok: true,
        url: this.page.url(),
        message: '已将 Muse 浏览器窗口前置显示',
      };
    }
    if (this.context && this.currentHeadless !== false) {
      await this.close();
    }
    const page = await this.ensurePage({ headless: false });
    await page.bringToFront?.().catch(() => {});
    return {
      ok: true,
      url: page.url(),
      message: '已拉起 Muse 可视化浏览器窗口（关闭窗口后自动恢复后台模式）',
    };
  }

  async close(): Promise<void> {
    await this.context?.close().catch(() => {});
    this.context = null;
    this.page = null;
    this.currentHeadless = null;
  }
}
