import { spawn } from 'node:child_process';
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
  loadPlaywrightCore,
  type PlaywrightPageLike,
  type RawMediaCandidate,
} from '@maushub/core';

export interface WorkBuddyCdpAdapterOptions {
  cdpUrl?: string;
  mediaDir: string;
  workbuddyExePath?: string;
  maxWaitMs?: number;
  pollIntervalMs?: number;
  withPage?: <T>(fn: (page: PlaywrightPageLike) => Promise<T>) => Promise<T>;
}

function resolveWorkBuddyExePath(explicit?: string): string | null {
  const candidates = [
    explicit,
    process.env.MAUSHUB_WORKBUDDY_EXE,
    'D:\\workbuddy\\WorkBuddy.exe',
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'WorkBuddy', 'WorkBuddy.exe'),
  ].filter((p): p is string => Boolean(p && p.trim()));
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function bringWorkBuddyWindowToFront(): Promise<boolean> {
  const script = [
    'Add-Type @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public class Win32Activate {',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '}',
    '"@',
    "$p = Get-Process -Name 'WorkBuddy-app','WorkBuddy' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1",
    'if ($p) { [Win32Activate]::ShowWindow($p.MainWindowHandle, 9) | Out-Null; [Win32Activate]::SetForegroundWindow($p.MainWindowHandle) | Out-Null; Write-Output "FOUND" }',
  ].join('; ');

  return new Promise<boolean>((resolve) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    );
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c: string) => {
      out += c;
    });
    child.on('error', () => resolve(false));
    child.on('close', () => resolve(out.includes('FOUND')));
  });
}

const WORKBUDDY_MODEL_LABELS: Record<string, string | null> = {
  'workbuddy-auto': null,
  'wb-hy4-flash': 'Hy4 flash',
  'wb-hy4': 'Hy4',
  'wb-deepseek-v4-pro': 'DeepSeek-V4-Pro',
  'wb-glm-5.4': 'GLM-5.4',
  'wb-kimi-k3.1-pro': 'Kimi-K3.1-Pro',
  'wb-minimax-m4': 'MiniMax-M4',
  'workbuddy-fast': '快速',
  'workbuddy-balanced': '均衡',
  'workbuddy-max': '极致',
};

interface WorkBuddyMsgSnap {
  id: string;
  virtualIndex: number | null;
  isDone: boolean;
  text: string;
  media: RawMediaCandidate[];
}

interface WorkBuddyPageSnap {
  ready: boolean;
  sessionId: string;
  currentModel: string;
  isGenerating: boolean;
  hasPendingApproval: boolean;
  agentCount: number;
  messages: WorkBuddyMsgSnap[];
}

interface WorkBuddyBaseline {
  prevCount: number;
  prevLatestId: string;
  prevLatestIndex: number | null;
  prevLatestText: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function withWorkBuddyPage<T>(
  cdpUrl: string,
  fn: (page: PlaywrightPageLike) => Promise<T>,
): Promise<T> {
  const pw = loadPlaywrightCore();
  const browser = await pw.chromium.connectOverCDP(cdpUrl, { timeout: 8000 });
  try {
    const page = browser
      .contexts()
      .flatMap((c) => c.pages())
      .find(
        (p) =>
          p.url().includes('renderer/index.html') || p.url().toLowerCase().includes('workbuddy'),
      );
    if (!page) {
      throw new MausHubError({
        category: 'NETWORK_ERROR',
        component: 'WorkBuddyCdpAdapter',
        message: 'WorkBuddy CDP connected, but main chat renderer page was not found.',
        retryable: true,
      });
    }
    return await fn(page);
  } finally {
    await browser.close().catch(() => {});
  }
}

async function inspectWorkBuddyPage(page: PlaywrightPageLike): Promise<WorkBuddyPageSnap> {
  return page.evaluate<WorkBuddyPageSnap>(() => {
    const editor = document.querySelector('[data-slate-editor="true"][contenteditable="true"]');
    const activeItem = document.querySelector(
      '[data-session-id], [data-conversation-id], [data-task-id], .workspace-task-item.active, .workspace-task-item.is-active, [aria-current="page"]',
    );
    const attrSessionId =
      activeItem?.getAttribute('data-session-id') ||
      activeItem?.getAttribute('data-conversation-id') ||
      activeItem?.getAttribute('data-task-id') ||
      activeItem?.getAttribute('data-id') ||
      '';
    const hashMatch = location.hash.match(/(?:session|task|chat|id)=([^&/]+)/i);
    const headerTitle = (
      (document.querySelector('.workspace-header-title, .conversation-title, h1') as HTMLElement | null)
        ?.innerText || ''
    ).trim();
    const sessionId =
      attrSessionId ||
      (hashMatch?.[1] ?? '') ||
      (headerTitle ? `wb-title:${headerTitle}` : '') ||
      (location.hash ? `wb-hash:${location.hash}` : 'wb-active');

    const modelBtn = document.querySelector('button[aria-label^="Select model:"]') as HTMLElement | null;
    const currentModel = modelBtn ? (modelBtn.innerText || '').trim() : '';
    const stopBtn = document.querySelector(
      'button[aria-label*="停止"], button[aria-label*="Stop"], button[class*="stop"]',
    ) as HTMLElement | null;
    const isGenerating = Boolean(stopBtn && stopBtn.offsetParent !== null);
    const approvalEl = document.querySelector(
      '[class*="approval"], [data-testid*="approval"], [role="dialog"] button[class*="confirm"]',
    ) as HTMLElement | null;
    const hasPendingApproval = Boolean(approvalEl && approvalEl.offsetParent !== null);

    const agentItems = Array.from(document.querySelectorAll('.cr-agent'));
    const messages = agentItems.slice(-10).map((el) => {
      const id = el.getAttribute('data-message-id') || '';
      const vItem = el.closest('[data-index]');
      const vIdxRaw = vItem ? vItem.getAttribute('data-index') : null;
      const virtualIndex = vIdxRaw !== null && /^\d+$/.test(vIdxRaw) ? Number(vIdxRaw) : null;
      const mds = Array.from(el.querySelectorAll('.cr-markdown')).filter(
        (m) => !m.closest('[class*="thinking"], [class*="thought"], [class*="reason"]'),
      );
      const text = mds
        .map((m) => ((m as HTMLElement).innerText || '').trim())
        .filter(Boolean)
        .join('\n\n');
      const hasFinishedFooter = Boolean(el.querySelector('.conversation-finished-footer__feedback'));
      const media: Array<{ kind: 'image' | 'file'; url: string; label?: string }> = [];
      for (const img of el.querySelectorAll('.cr-markdown img')) {
        const imgEl = img as HTMLImageElement;
        const r = imgEl.getBoundingClientRect();
        const src = imgEl.currentSrc || imgEl.src || '';
        if (src && r.width >= 64 && r.height >= 64) {
          media.push({ kind: 'image', url: src, label: imgEl.alt || 'WorkBuddyImage' });
        }
      }
      return { id, virtualIndex, isDone: hasFinishedFooter, text, media };
    });

    return {
      ready: Boolean(editor),
      sessionId,
      currentModel,
      isGenerating,
      hasPendingApproval,
      agentCount: agentItems.length,
      messages,
    };
  });
}

function findNewWorkBuddyReply(
  snap: WorkBuddyPageSnap,
  baseline: WorkBuddyBaseline,
): WorkBuddyMsgSnap | null {
  if (!snap.messages.length) return null;
  const latest = snap.messages[snap.messages.length - 1];
  if (!latest) return null;

  if (
    latest.virtualIndex !== null &&
    baseline.prevLatestIndex !== null &&
    latest.virtualIndex > baseline.prevLatestIndex
  ) {
    return latest;
  }
  if (latest.id && baseline.prevLatestId && latest.id !== baseline.prevLatestId) {
    return latest;
  }
  if (baseline.prevCount === 0 && snap.agentCount > 0) {
    return latest;
  }
  if (snap.agentCount > baseline.prevCount) {
    return latest;
  }
  if (
    !latest.id &&
    latest.virtualIndex === null &&
    latest.text &&
    latest.text !== baseline.prevLatestText
  ) {
    return latest;
  }
  return null;
}

export async function runWorkBuddyCheckin(cdpUrl = 'http://127.0.0.1:9223'): Promise<{
  ok: boolean;
  status?: string;
  preBalance?: string;
  postBalance?: string;
  summary?: string;
  error?: string;
}> {
  try {
    return await withWorkBuddyPage(cdpUrl, async (page) => {
      const readBalance = async () => {
        const refresh = page.locator('button.user-menu-credits-refresh[aria-label="刷新"]').first();
        if ((await refresh.count()) > 0) {
          await refresh.click().catch(() => {});
          await sleep(800);
        }
        return page.evaluate<string>(() => {
          const vals = Array.from(document.querySelectorAll('.user-menu-billing-cell-value-main')).map(
            (e) => ((e as HTMLElement).innerText || '').trim(),
          );
          return vals.find((v) => /^[\d,.]+$/.test(v)) || vals[1] || '未知';
        });
      };

      await page.locator('button.user-menu-trigger').first().click();
      await sleep(500);
      const preBalance = await readBalance();

      const gasEntry = page.locator('.fuel-menu-entry').first();
      if ((await gasEntry.count()) === 0) {
        await page.keyboard.press('Escape').catch(() => {});
        return { ok: false, error: '未在头像菜单中找到 Buddy加油站入口' };
      }
      await gasEntry.click();
      await sleep(1400);

      const btnInfo = await page.evaluate<{ found: boolean; text?: string }>(() => {
        const host = document.querySelector('.wb-slot--avatar-top-combo');
        const sr = host && host.shadowRoot;
        const go = sr?.querySelector('button.go') as HTMLButtonElement | null;
        if (!go) return { found: false };
        return { found: true, text: (go.innerText || go.textContent || '').trim() };
      });

      if (!btnInfo.found) {
        await page.keyboard.press('Escape').catch(() => {});
        return { ok: false, error: '未找到签到按钮（Shadow DOM 未渲染）', preBalance };
      }

      let status = 'already_claimed';
      let postBalance = preBalance;
      const btnText = btnInfo.text ?? '';

      if (!/今日已领取|已签到|明日再来/.test(btnText) && /立即领取|签到|领取/.test(btnText)) {
        await page.evaluate(() => {
          const go = document
            .querySelector('.wb-slot--avatar-top-combo')
            ?.shadowRoot?.querySelector('button.go') as HTMLElement | null;
          go?.click();
        });
        await sleep(1600);
        status = 'claimed_now';
        await page.evaluate(() => {
          const x = document
            .querySelector('.wb-slot--avatar-top-combo')
            ?.shadowRoot?.querySelector('button.x') as HTMLElement | null;
          x?.click();
        });
        await sleep(400);
        await page.locator('button.user-menu-trigger').first().click();
        await sleep(500);
        postBalance = await readBalance();
      }

      await page.evaluate(() => {
        const x = document
          .querySelector('.wb-slot--avatar-top-combo')
          ?.shadowRoot?.querySelector('button.x') as HTMLElement | null;
        x?.click();
      });
      await page.keyboard.press('Escape').catch(() => {});

      const summary =
        status === 'claimed_now'
          ? `每日签到成功（点击「${btnText}」）| 积分 ${preBalance} → ${postBalance}`
          : `今日已领取（无需重复签到）| 当前积分 ${preBalance}`;

      return { ok: true, status, preBalance, postBalance, summary };
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export class WorkBuddyCdpAdapter implements AgentAdapter {
  public readonly id = 'workbuddy';
  private readonly activeRuns = new Map<
    string,
    {
      task: AgentTask;
      baseline: WorkBuddyBaseline;
      expectedSessionId: string;
      submitted: boolean;
      cancelled: boolean;
    }
  >();

  constructor(private readonly options: WorkBuddyCdpAdapterOptions) {}

  private get cdpUrl(): string {
    return this.options.cdpUrl ?? 'http://127.0.0.1:9223';
  }

  private async runWithPage<T>(fn: (page: PlaywrightPageLike) => Promise<T>): Promise<T> {
    if (this.options.withPage) {
      return this.options.withPage(fn);
    }
    return withWorkBuddyPage(this.cdpUrl, fn);
  }

  capabilities(): AgentCapabilities {
    return {
      platformId: this.id,
      supportsStreaming: true,
      supportsAttachments: true,
      supportsSessionCreation: true,
      supportsSessionResume: true,
      supportsCancel: true,
      maxConcurrentSessions: 1,
      models: [...PLATFORM_MODEL_CATALOGS.workbuddy!],
    };
  }

  async health(_options?: HealthCheckOptions): Promise<HealthStatus> {
    const checkedAt = new Date().toISOString();
    if (this.options.withPage) {
      try {
        const snap = await this.runWithPage((page) => inspectWorkBuddyPage(page));
        return {
          platformId: this.id,
          ok: snap.ready,
          authenticated: snap.ready,
          reason: snap.ready ? 'CDP 已连接，聊天窗口就绪' : 'WorkBuddy 输入框未就绪',
          checkedAt,
        };
      } catch (err) {
        return {
          platformId: this.id,
          ok: false,
          authenticated: false,
          reason: err instanceof Error ? err.message : String(err),
          checkedAt,
        };
      }
    }

    try {
      const base = this.cdpUrl.replace(/\/+$/, '');
      const res = await fetch(`${base}/json/list`, {
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) {
        return {
          platformId: this.id,
          ok: false,
          authenticated: false,
          reason: `WorkBuddy CDP /json/list HTTP ${res.status}`,
          checkedAt,
        };
      }
      const targets = (await res.json()) as Array<{ type?: string; url?: string }>;
      const found = targets.some(
        (t) =>
          t.type === 'page' &&
          typeof t.url === 'string' &&
          (t.url.includes('renderer/index.html') || t.url.toLowerCase().includes('workbuddy')),
      );
      return {
        platformId: this.id,
        ok: found,
        authenticated: found,
        reason: found ? 'CDP 已连接，聊天窗口就绪' : '未检测到 WorkBuddy 聊天窗口（请确认客户端已启动）',
        checkedAt,
      };
    } catch (err) {
      return {
        platformId: this.id,
        ok: false,
        authenticated: false,
        reason: err instanceof Error ? err.message : String(err),
        checkedAt,
      };
    }
  }

  async openVisibleWindow(): Promise<LaunchWindowResult> {
    const base = this.cdpUrl.replace(/\/+$/, '');
    let cdpPort = '9223';
    try {
      const parsed = new URL(base);
      if (parsed.port) cdpPort = parsed.port;
    } catch {
      // keep default 9223
    }

    const exePath = resolveWorkBuddyExePath(this.options.workbuddyExePath);
    let cdpAlive = false;
    try {
      const res = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(1500) });
      cdpAlive = res.ok;
    } catch {
      cdpAlive = false;
    }

    if (cdpAlive) {
      const brought = await bringWorkBuddyWindowToFront();
      if (brought) {
        return {
          ok: true,
          message: '已前置显示 WorkBuddy 桌面客户端窗口',
        };
      }
      if (exePath) {
        const child = spawn(exePath, [], { detached: true, stdio: 'ignore' });
        child.unref();
        return {
          ok: true,
          message: '已唤起 WorkBuddy 桌面客户端窗口',
        };
      }
      return {
        ok: true,
        message: 'WorkBuddy 后台 CDP 已连接（请从系统托盘打开主窗口）',
      };
    }

    if (!exePath) {
      return {
        ok: false,
        message: '未找到 WorkBuddy.exe，请在 config.json 中配置 workbuddyExePath',
      };
    }

    const child = spawn(exePath, [`--remote-debugging-port=${cdpPort}`], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return {
      ok: true,
      message: `已启动 WorkBuddy 桌面客户端（CDP 端口 ${cdpPort}），请稍候几秒再探测`,
    };
  }

  async createSession(request: SessionRequest): Promise<NativeSession> {
    const snap = await this.runWithPage(async (page) => {
      const newBtn = page
        .locator('button.workspace-new-task-button[aria-label="新建任务"], button[aria-label="新建任务"]')
        .first();
      if ((await newBtn.count()) > 0 && (await newBtn.isVisible().catch(() => false))) {
        await newBtn.click();
        await sleep(this.options.pollIntervalMs ?? 600);
      }
      return inspectWorkBuddyPage(page);
    });

    if (!snap.sessionId) {
      throw new MausHubError({
        category: 'SESSION_DRIFT',
        component: 'WorkBuddyCdpAdapter',
        message: 'Unable to observe a real WorkBuddy native session ID.',
      });
    }

    const now = new Date().toISOString();
    return {
      platformId: this.id,
      accountId: request.accountId ?? 'default',
      nativeSessionId: snap.sessionId,
      pageOrWindowId: 'workbuddy-cdp',
      createdAt: now,
      lastActiveAt: now,
    };
  }

  async resumeSession(session: NativeSession): Promise<void> {
    const snap = await this.runWithPage((page) => inspectWorkBuddyPage(page));
    if (snap.sessionId && session.nativeSessionId && snap.sessionId !== session.nativeSessionId) {
      throw new MausHubError({
        category: 'SESSION_DRIFT',
        component: 'WorkBuddyCdpAdapter',
        message: `WorkBuddy session drift on resume: expected "${session.nativeSessionId}", observed "${snap.sessionId}"`,
        details: {
          expectedSessionId: session.nativeSessionId,
          observedSessionId: snap.sessionId,
        },
      });
    }
  }

  async submit(task: AgentTask): Promise<ExecutionReceipt> {
    const baseline = await this.runWithPage(async (page) => {
      const before = await inspectWorkBuddyPage(page);
      if (!before.ready) {
        throw new MausHubError({
          category: 'NETWORK_ERROR',
          component: 'WorkBuddyCdpAdapter',
          message: 'WorkBuddy composer not ready',
          retryable: true,
        });
      }
      if (
        before.sessionId &&
        task.nativeSession.nativeSessionId &&
        before.sessionId !== task.nativeSession.nativeSessionId
      ) {
        throw new MausHubError({
          category: 'SESSION_DRIFT',
          component: 'WorkBuddyCdpAdapter',
          message: `WorkBuddy session drift before submit: expected "${task.nativeSession.nativeSessionId}", observed "${before.sessionId}"`,
          details: {
            expectedSessionId: task.nativeSession.nativeSessionId,
            observedSessionId: before.sessionId,
          },
        });
      }

      const targetModelLabel = WORKBUDDY_MODEL_LABELS[task.modelId] ?? null;
      if (targetModelLabel && before.currentModel.trim() !== targetModelLabel.trim()) {
        const btn = page.locator('button[aria-label^="Select model:"]').first();
        if ((await btn.count()) > 0) {
          await btn.click();
          await sleep(600);
          const clicked = await page.evaluate<boolean, string>((label) => {
            const items = Array.from(document.querySelectorAll('.cr-model-selector__item'));
            const exact = items.find(
              (el) =>
                ((el.querySelector('.cr-model-selector__item-name') as HTMLElement | null)?.innerText || '').trim() ===
                label,
            );
            const target = exact || items.find((el) => ((el as HTMLElement).innerText || '').includes(label));
            if (target) {
              target.scrollIntoView({ block: 'nearest' });
              (target as HTMLElement).click();
              return true;
            }
            return false;
          }, targetModelLabel);
          await sleep(400);
          if (!clicked) await page.keyboard.press('Escape').catch(() => {});
        }
      }

      const filePaths = task.attachments
        .map((a) => a.localPath)
        .filter((p): p is string => Boolean(p && fs.existsSync(p)));
      if (filePaths.length > 0) {
        const fileInput = page.locator('input[type="file"]').first();
        if ((await fileInput.count()) > 0) {
          await fileInput.setInputFiles(filePaths);
          await sleep(1500);
        }
      }

      const editor = page.locator('[data-slate-editor="true"][contenteditable="true"]').first();
      await editor.click();
      if (task.promptText.trim()) {
        await editor.fill(task.promptText);
        await sleep(250);
      }
      await editor.press('Enter');

      const prevLast = before.messages[before.messages.length - 1];
      return {
        prevCount: before.agentCount,
        prevLatestId: prevLast?.id ?? '',
        prevLatestIndex: prevLast?.virtualIndex ?? null,
        prevLatestText: prevLast?.text ?? '',
      } satisfies WorkBuddyBaseline;
    });

    const receipt: ExecutionReceipt = {
      taskId: task.taskId,
      platformId: this.id,
      nativeSessionId: task.nativeSession.nativeSessionId,
      externalRunId: `wb_run_${randomUUID()}`,
      submittedAt: new Date().toISOString(),
    };

    this.activeRuns.set(receipt.externalRunId, {
      task,
      baseline,
      expectedSessionId: task.nativeSession.nativeSessionId,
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
        message: 'WorkBuddy run context not found',
        retryable: false,
        at: new Date().toISOString(),
      };
      return;
    }

    const maxWaitMs = this.options.maxWaitMs ?? 30 * 60 * 1000;
    const deadline = Date.now() + maxWaitMs;
    let lastText = '';
    let stableTicks = 0;

    yield {
      type: 'waiting_external',
      reason: 'WorkBuddy desktop client is executing task',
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

      await sleep(this.options.pollIntervalMs ?? 2000);
      const outcome = await this.runWithPage(async (page) => {
        const snap = await inspectWorkBuddyPage(page);
        if (snap.sessionId && run.expectedSessionId && snap.sessionId !== run.expectedSessionId) {
          return { drift: true as const, observedSessionId: snap.sessionId };
        }
        if (snap.hasPendingApproval) {
          return { waitingApproval: true as const };
        }
        const latest = findNewWorkBuddyReply(snap, run.baseline);
        if (latest && (latest.text || latest.media.length > 0)) {
          if (!snap.isGenerating && latest.isDone && latest.text === lastText) {
            stableTicks += 1;
          } else {
            lastText = latest.text;
            stableTicks = 0;
          }

          if (!snap.isGenerating && latest.isDone && stableTicks >= 2) {
            const attachments = await downloadPlaywrightMedia(
              page,
              this.options.mediaDir,
              'workbuddy',
              latest.media,
            );
            return {
              completed: true as const,
              text: latest.text,
              attachments,
              snap,
              latest,
              mediaCount: latest.media.length,
            };
          }
        }
        return { completed: false as const };
      });

      if ('drift' in outcome && outcome.drift) {
        yield {
          type: 'session_drift',
          expectedSessionId: run.expectedSessionId,
          observedSessionId: outcome.observedSessionId,
          at: new Date().toISOString(),
        };
        return;
      }

      if ('waitingApproval' in outcome && outcome.waitingApproval) {
        yield {
          type: 'waiting_approval',
          reason: 'WorkBuddy requires manual approval confirmation',
          at: new Date().toISOString(),
        };
        return;
      }

      if ('completed' in outcome && outcome.completed) {
        yield { type: 'verifying', at: new Date().toISOString() };
        const evidence: CompletionEvidence = {
          taskId: receipt.taskId,
          nativeSessionId: run.expectedSessionId,
          observedSessionId: outcome.snap.sessionId,
          nativeSessionMatches: Boolean(
            outcome.snap.sessionId &&
              run.expectedSessionId &&
              outcome.snap.sessionId === run.expectedSessionId,
          ),
          turnPromptAccepted: run.submitted,
          newReplyNodeDetected: Boolean(outcome.latest),
          generationEnded: !outcome.snap.isGenerating,
          noPendingApproval: !outcome.snap.hasPendingApproval,
          stabilityVerified: stableTicks >= 2,
          completionMarkerDetected: Boolean(outcome.latest.isDone),
          attachmentsCollected:
            outcome.mediaCount === 0 || outcome.attachments.length === outcome.mediaCount,
          verifiedAt: new Date().toISOString(),
        };
        yield {
          type: 'completed',
          finalText: outcome.text,
          attachments: outcome.attachments,
          evidence,
          at: new Date().toISOString(),
        };
        return;
      }
    }

    yield {
      type: 'suspended',
      reason: 'WorkBuddy task exceeded observation window; preserved in Suspended state.',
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
      reason: 'WorkBuddy run context is no longer in memory after restart.',
    };
  }
}
