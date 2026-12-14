import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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

export interface YuanbaoPlaywrightAdapterOptions {
  profileDir: string;
  mediaDir: string;
  yuanbaoUrl?: string;
  headless?: boolean;
  maxWaitMs?: number;
  pollIntervalMs?: number;
  pageProvider?: () => Promise<PlaywrightPageLike>;
}

const YUANBAO_MODE_LABELS: Record<string, string | null> = {
  'yuanbao-auto': null,
  'yuanbao-fast': '快速回答',
  'yuanbao-think': '深度思考',
  'yuanbao-expert': '专家模式',
};

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

interface YuanbaoMessageSnap {
  id: string;
  convIdx: string;
  isDone: boolean;
  text: string;
  media: RawMediaCandidate[];
}

interface YuanbaoPageSnap {
  url: string;
  title: string;
  loggedIn: boolean;
  currentMode: string;
  isGenerating: boolean;
  aiCount: number;
  messages: YuanbaoMessageSnap[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class YuanbaoPlaywrightAdapter implements AgentAdapter {
  public readonly id = 'yuanbao';
  private context: PlaywrightContextLike | null = null;
  private page: PlaywrightPageLike | null = null;
  private currentHeadless: boolean | null = null;
  private readonly activeRuns = new Map<
    string,
    {
      task: AgentTask;
      prevCount: number;
      expectedUrl: string;
      submitted: boolean;
      cancelled: boolean;
    }
  >();

  constructor(private readonly options: YuanbaoPlaywrightAdapterOptions) {}

  capabilities(): AgentCapabilities {
    return {
      platformId: this.id,
      supportsStreaming: true,
      supportsAttachments: true,
      supportsSessionCreation: true,
      supportsSessionResume: true,
      supportsCancel: true,
      maxConcurrentSessions: 1,
      models: [...PLATFORM_MODEL_CATALOGS.yuanbao!],
    };
  }

  private get baseUrl(): string {
    return this.options.yuanbaoUrl ?? 'https://yuanbao.tencent.com/chat/naQivTmsDa';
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
      this.context = await pw.chromium.launchPersistentContext(this.options.profileDir, {
        executablePath,
        headless: wantHeadless,
        viewport: { width: 1280, height: 900 },
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-first-run',
          '--no-default-browser-check',
        ],
      });
      this.currentHeadless = wantHeadless;
      this.context.on('close', () => {
        this.context = null;
        this.page = null;
        this.currentHeadless = null;
      });
    }

    const existing = this.context.pages();
    this.page =
      existing.find((p) => p.url().includes('yuanbao.tencent.com')) ??
      existing[0] ??
      (await this.context.newPage());
    if (!this.page.url().includes('yuanbao.tencent.com')) {
      await this.page.goto(this.baseUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    }
    await this.page.waitForSelector('.ql-editor, [class*="login"]', { timeout: 20_000 }).catch(() => {});
    return this.page;
  }

  private async dismissPopups(
    page: PlaywrightPageLike,
  ): Promise<{ blockedByAuth: boolean; hasCaptcha?: boolean; hasLoginModal?: boolean }> {
    const authCheck = await page.evaluate<{
      hasCaptcha: boolean;
      hasLoginModal: boolean;
    }>(() => {
      const bodyText = (document.body.innerText || '').slice(0, 3000);
      const hasCaptcha = Boolean(
        document.querySelector(
          '#tcaptcha_iframe, iframe[src*="captcha"], [class*="captcha"], [id*="captcha"]',
        ),
      );
      const hasLoginModal =
        Boolean(
          document.querySelector(
            '[class*="login-modal"], [class*="login-dialog"], [class*="qrcode"]',
          ),
        ) && /扫码登录|微信登录|QQ登录|请先登录/.test(bodyText);
      return { hasCaptcha, hasLoginModal };
    });

    if (authCheck.hasCaptcha || authCheck.hasLoginModal) {
      return { blockedByAuth: true, ...authCheck };
    }

    await page.keyboard.press('Escape').catch(() => {});
    await page.evaluate(() => {
      const safeCloseRe = /^(关闭|跳过|暂不|知道了|下次再说|以后再说|不再提示|取消|我知道了|close|skip)$/i;
      const dangerRe = /登录|扫码|安装|下载|升级|开通|付费|购买/i;
      const btns = Array.from(
        document.querySelectorAll(
          'button, [role="button"], .t-dialog__close, [class*="close-btn"], [class*="modal"] [class*="close"]',
        ),
      );
      for (const b of btns) {
        const el = b as HTMLElement;
        if (el.offsetParent === null) continue;
        const t = (el.innerText || '').trim();
        const aria = (el.getAttribute('aria-label') || '').trim();
        if (dangerRe.test(t) || dangerRe.test(aria)) continue;
        if (
          safeCloseRe.test(t) ||
          /关闭|close/i.test(aria) ||
          (el.className || '').toString().includes('dialog__close')
        ) {
          if (!el.closest('.agent-chat__input-box') && !el.closest('[class*="sidebar"]')) {
            el.click();
          }
        }
      }

      const editor = document.querySelector('.ql-editor');
      if (editor) {
        const r = editor.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        if (cx > 0 && cy > 0) {
          const topEl = document.elementFromPoint(cx, cy);
          if (topEl && !editor.contains(topEl) && !topEl.contains(editor)) {
            const modal = topEl.closest(
              '[role="dialog"], [class*="modal"], [class*="mask"], [class*="popup"], [class*="overlay"]',
            ) as HTMLElement | null;
            if (modal && !/登录|扫码|验证|captcha/i.test(modal.innerText || '')) {
              modal.style.display = 'none';
            }
          }
        }
      }
    });
    await sleep(250);
    return { blockedByAuth: false };
  }

  private async inspectPage(page: PlaywrightPageLike): Promise<YuanbaoPageSnap> {
    return page.evaluate<YuanbaoPageSnap>(() => {
      const url = location.href;
      const title = document.title;
      const editor = document.querySelector('.ql-editor[contenteditable="true"]');
      const loginBtnVisible = Array.from(document.querySelectorAll('button, a')).some(
        (el) =>
          (el as HTMLElement).offsetParent !== null &&
          /^(登录|立即登录|微信登录)$/.test(((el as HTMLElement).innerText || '').trim()),
      );
      const loggedIn = Boolean(editor) && !loginBtnVisible;

      const modeBtn = document.querySelector(
        'button[data-thinking-mode-switcher-trigger="true"], button[aria-label="切换模型"]',
      ) as HTMLElement | null;
      const currentMode = modeBtn ? (modeBtn.innerText || '').trim() : '';

      const stopBtn = document.querySelector(
        'button[aria-label*="停止"], button[aria-label*="Stop"], [class*="stop-btn"], [class*="icon-stop"]',
      ) as HTMLElement | null;
      const isGenerating = Boolean(stopBtn && stopBtn.offsetParent !== null);

      const aiItems = Array.from(document.querySelectorAll('.agent-chat__list__item--ai'));
      const messages = aiItems.slice(-10).map((el, idx) => {
        const convIdx = el.getAttribute('data-conv-idx') || String(idx);
        const allMds = Array.from(el.querySelectorAll('.hyc-content-md')).filter(
          (m) =>
            !m.closest(
              '[class*="reasoner"], [class*="thinking"], [class*="thought"], [class*="cot-body"], [class*="cot-content"]',
            ),
        );
        const mdEl = (allMds[allMds.length - 1] as HTMLElement | undefined) ?? null;
        const toolbar = el.querySelector('.agent-chat__conv--ai__toolbar') as HTMLElement | null;
        const hasVisibleToolbar = Boolean(
          toolbar &&
            toolbar.offsetParent !== null &&
            toolbar.getBoundingClientRect().height > 16 &&
            (toolbar.querySelectorAll('button, [role="button"], svg').length >= 2 ||
              (toolbar.innerText || '').trim().length > 0),
        );
        const isDone = Boolean(mdEl && hasVisibleToolbar);
        const text = mdEl ? (mdEl.innerText || '').trim() : '';

        const media: Array<{ kind: 'image' | 'file'; url: string; label?: string }> = [];
        if (mdEl) {
          for (const img of mdEl.querySelectorAll('img')) {
            const r = img.getBoundingClientRect();
            const src = img.currentSrc || img.src || '';
            if (
              src &&
              r.width >= 64 &&
              r.height >= 64 &&
              !/avatar|icon|logo|emoji/i.test(img.className || '')
            ) {
              media.push({ kind: 'image', url: src, label: img.alt || 'YuanbaoImage' });
            }
          }
          for (const a of mdEl.querySelectorAll('a[href]')) {
            const anchor = a as HTMLAnchorElement;
            const href = anchor.href || '';
            if (
              anchor.hasAttribute('download') ||
              /\.(pdf|docx?|xlsx?|pptx?|csv|zip|mp3|mp4|txt|md)(\?|$)/i.test(href)
            ) {
              media.push({ kind: 'file', url: href, label: (anchor.innerText || '').trim() || 'YuanbaoFile' });
            }
          }
        }
        return { id: `yb-${convIdx}`, convIdx, isDone, text, media };
      });

      return {
        url,
        title,
        loggedIn,
        currentMode,
        isGenerating,
        aiCount: aiItems.length,
        messages,
      };
    });
  }

  private async switchMode(page: PlaywrightPageLike, targetModeLabel: string): Promise<void> {
    const cur = await this.inspectPage(page);
    if (cur.currentMode && cur.currentMode.includes(targetModeLabel)) return;

    const switcher = page
      .locator('button[data-thinking-mode-switcher-trigger="true"], button[aria-label="切换模型"]')
      .first();
    if ((await switcher.count()) === 0) return;

    await switcher.click();
    await sleep(500);
    const clicked = await page.evaluate<boolean, string>((label) => {
      const btns = Array.from(
        document.querySelectorAll('button, [role="menuitem"], [role="option"]'),
      ).filter(
        (b) => (b as HTMLElement).offsetParent !== null && ((b as HTMLElement).innerText || '').includes(label),
      );
      const target =
        btns.find((b) => !b.hasAttribute('data-thinking-mode-switcher-trigger')) || btns[0];
      if (target) {
        (target as HTMLElement).click();
        return true;
      }
      return false;
    }, targetModeLabel);

    await sleep(400);
    if (!clicked) await page.keyboard.press('Escape').catch(() => {});
  }

  private async uploadFiles(page: PlaywrightPageLike, filePaths: string[]): Promise<void> {
    const imgs = filePaths.filter((p) => IMAGE_EXTS.has(path.extname(p).toLowerCase()));
    const others = filePaths.filter((p) => !IMAGE_EXTS.has(path.extname(p).toLowerCase()));

    for (const group of [
      { files: imgs, menuLabel: '上传图片' },
      { files: others, menuLabel: '本地文件' },
    ]) {
      if (group.files.length === 0) continue;
      const addBtn = page
        .locator('button[data-new-input-control="add-tools-trigger"], button[aria-label="添加"]')
        .first();
      if ((await addBtn.count()) === 0) continue;
      await addBtn.click();
      await sleep(500);
      const itemBtn = page.locator(`button:has-text("${group.menuLabel}")`).first();
      if ((await itemBtn.count()) === 0) {
        await page.keyboard.press('Escape').catch(() => {});
        continue;
      }
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 10_000 }),
        itemBtn.click(),
      ]);
      await chooser.setFiles(group.files);
      await sleep(2500);
    }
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
      const pop = await this.dismissPopups(page);
      if (pop.blockedByAuth) {
        return {
          platformId: this.id,
          ok: false,
          authenticated: false,
          reason: '检测到元宝登录弹窗或验证码，需要重新登录',
          checkedAt: new Date().toISOString(),
        };
      }
      const snap = await this.inspectPage(page);
      return {
        platformId: this.id,
        ok: snap.loggedIn,
        authenticated: snap.loggedIn,
        reason: snap.loggedIn ? '浏览器已连接，登录态正常' : '元宝未登录或登录已过期',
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
    if (!page.url().includes('yuanbao.tencent.com')) {
      await page.goto(this.baseUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    }
    await page.waitForSelector('.ql-editor[contenteditable="true"]', { timeout: 15_000 }).catch(() => {});
    await this.dismissPopups(page);

    const now = new Date().toISOString();
    return {
      platformId: this.id,
      accountId: request.accountId ?? 'default',
      nativeSessionId: page.url() || this.baseUrl,
      pageOrWindowId: 'yuanbao-page',
      createdAt: now,
      lastActiveAt: now,
    };
  }

  async resumeSession(session: NativeSession): Promise<void> {
    const page = await this.ensurePage();
    if (
      session.nativeSessionId.startsWith('http') &&
      page.url() !== session.nativeSessionId &&
      session.nativeSessionId !== this.baseUrl
    ) {
      await page.goto(session.nativeSessionId, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await page.waitForSelector('.ql-editor[contenteditable="true"]', { timeout: 15_000 }).catch(() => {});
      const landedUrl = page.url();
      if (landedUrl !== session.nativeSessionId) {
        throw new MausHubError({
          category: 'SESSION_DRIFT',
          component: 'YuanbaoPlaywrightAdapter',
          message: `Yuanbao session drift on resume: expected "${session.nativeSessionId}", landed on "${landedUrl}"`,
          details: {
            expectedSessionId: session.nativeSessionId,
            observedSessionId: landedUrl,
          },
        });
      }
    }
  }

  async submit(task: AgentTask): Promise<ExecutionReceipt> {
    const page = await this.ensurePage();
    const pop = await this.dismissPopups(page);
    if (pop.blockedByAuth) {
      throw new MausHubError({
        category: 'AUTH_EXPIRED',
        component: 'YuanbaoPlaywrightAdapter',
        message: 'Yuanbao login or captcha verification required.',
        requiresHuman: true,
      });
    }

    const before = await this.inspectPage(page);
    if (!before.loggedIn) {
      throw new MausHubError({
        category: 'AUTH_EXPIRED',
        component: 'YuanbaoPlaywrightAdapter',
        message: 'Yuanbao is not logged in.',
        requiresHuman: true,
      });
    }

    const targetModeLabel = YUANBAO_MODE_LABELS[task.modelId] ?? null;
    if (targetModeLabel) {
      await this.switchMode(page, targetModeLabel);
    }

    const filePaths = task.attachments
      .map((a) => a.localPath)
      .filter((p): p is string => Boolean(p && fs.existsSync(p)));
    if (filePaths.length > 0) {
      await this.uploadFiles(page, filePaths);
    }

    const editor = page.locator('.ql-editor[contenteditable="true"]').first();
    await editor.click();
    if (task.promptText.trim()) {
      await editor.fill(task.promptText);
      await sleep(250);
    }
    await editor.press('Enter');
    await sleep(600);

    const receipt: ExecutionReceipt = {
      taskId: task.taskId,
      platformId: this.id,
      nativeSessionId: page.url() || task.nativeSession.nativeSessionId,
      externalRunId: `yb_run_${randomUUID()}`,
      submittedAt: new Date().toISOString(),
    };

    this.activeRuns.set(receipt.externalRunId, {
      task,
      prevCount: before.aiCount,
      expectedUrl: receipt.nativeSessionId,
      submitted: true,
      cancelled: false,
    });

    return receipt;
  }

  async *observe(receipt: ExecutionReceipt): AsyncIterable<ExecutionEvent> {
    const run = this.activeRuns.get(receipt.externalRunId);
    if (!run) {
      yield {
        type: 'failed',
        category: 'INTERNAL_ERROR',
        message: 'Yuanbao run context not found',
        retryable: false,
        at: new Date().toISOString(),
      };
      return;
    }

    const page = await this.ensurePage();
    const maxWaitMs = this.options.maxWaitMs ?? 20 * 60 * 1000;
    const pollIntervalMs = this.options.pollIntervalMs ?? 2000;
    const deadline = Date.now() + maxWaitMs;
    let lastText = '';
    let stableTicks = 0;

    yield {
      type: 'waiting_external',
      reason: 'Yuanbao is generating response',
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
      const snap = await this.inspectPage(page);

      if (!snap.loggedIn) {
        yield {
          type: 'failed',
          category: 'AUTH_EXPIRED',
          message: 'Yuanbao session expired during generation',
          retryable: false,
          at: new Date().toISOString(),
        };
        return;
      }

      if (run.expectedUrl && snap.url && snap.url !== run.expectedUrl) {
        if (run.expectedUrl === this.baseUrl && snap.url.startsWith(`${this.baseUrl}/`)) {
          run.expectedUrl = snap.url;
        } else {
          yield {
            type: 'session_drift',
            expectedSessionId: run.expectedUrl,
            observedSessionId: snap.url,
            at: new Date().toISOString(),
          };
          return;
        }
      }

      if (snap.aiCount > run.prevCount) {
        const latest = snap.messages[snap.messages.length - 1];
        if (latest && (latest.text || latest.media.length > 0)) {
          if (!snap.isGenerating && latest.isDone && latest.text === lastText) {
            stableTicks += 1;
          } else {
            lastText = latest.text;
            stableTicks = 0;
          }

          if (!snap.isGenerating && latest.isDone && stableTicks >= 2) {
            yield { type: 'verifying', at: new Date().toISOString() };
            const attachments = await downloadPlaywrightMedia(
              page,
              this.options.mediaDir,
              'yuanbao',
              latest.media,
            );
            const evidence: CompletionEvidence = {
              taskId: receipt.taskId,
              nativeSessionId: run.expectedUrl,
              observedSessionId: snap.url,
              nativeSessionMatches: Boolean(snap.url && snap.url === run.expectedUrl),
              turnPromptAccepted: run.submitted,
              newReplyNodeDetected: snap.aiCount > run.prevCount,
              generationEnded: !snap.isGenerating,
              noPendingApproval: snap.loggedIn && !snap.isGenerating,
              stabilityVerified: stableTicks >= 2,
              completionMarkerDetected: Boolean(latest.isDone),
              attachmentsCollected:
                latest.media.length === 0 || attachments.length === latest.media.length,
              verifiedAt: new Date().toISOString(),
            };
            yield {
              type: 'completed',
              finalText: latest.text,
              attachments,
              evidence,
              at: new Date().toISOString(),
            };
            return;
          }
        }
      }
    }

    yield {
      type: 'suspended',
      reason: 'Yuanbao task exceeded observation window; preserved in Suspended state.',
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
      reason: 'Yuanbao browser run state is no longer in memory after restart.',
    };
  }

  async openVisibleWindow(): Promise<LaunchWindowResult> {
    if (this.activeRuns.size > 0) {
      return {
        ok: false,
        message: '元宝当前有任务正在执行，请等待完成或取消后再打开可视化窗口',
      };
    }
    if (this.context && this.currentHeadless === false && this.page && !this.page.isClosed()) {
      await this.page.bringToFront?.().catch(() => {});
      return {
        ok: true,
        url: this.page.url(),
        message: '已将元宝浏览器窗口前置显示',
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
      message: '已拉起元宝可视化浏览器窗口（关闭窗口后自动恢复后台模式）',
    };
  }

  async close(): Promise<void> {
    await this.context?.close().catch(() => {});
    this.context = null;
    this.page = null;
    this.currentHeadless = null;
  }
}
