import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import Fastify, { type FastifyInstance } from 'fastify';
import { desc, eq } from 'drizzle-orm';
import { runWorkBuddyCheckin } from '@maushub/adapter-workbuddy';
import { AdapterRegistry, TaskStateMachine } from '@maushub/core';
import type { AgentAdapter, HealthStatus } from '@maushub/contracts';
import {
  pendingConfirmations,
  wechatInbox,
  wechatOutbox,
  type MausHubDb,
} from '@maushub/database';
import type { AutomationScheduler } from '@maushub/feeds';
import type { MausHubEventBus } from '@maushub/observability';
import type { OmbDataReader } from '@maushub/openmausbot';
import { ResultCenter } from '@maushub/result-delivery';
import { PlatformScheduler } from '@maushub/scheduler';
import {
  encryptFileAes256Gcm,
  generateBackupKeyHex,
  type RuntimePaths,
  type SecretStore,
} from '@maushub/security';
import { SessionManager } from '@maushub/session-manager';
import { IlinkClient, type WeChatBridgeCore, type WeChatLiveRunner } from '@maushub/wechat';
import type { WxMemSyncClient, WxMemSyncHealth } from '@maushub/wxmemsync';

export interface ServerSettingsState {
  intakePaused: boolean;
  maintenanceMode: boolean;
  workbuddyCdpUrl: string;
  supervisorUrl: string;
  ports: {
    control: number;
    muse: number;
    yuanbao: number;
    workbuddy: number;
  };
}

export interface ControlApiOptions {
  database: MausHubDb;
  paths: RuntimePaths;
  secretStore: SecretStore;
  registry: AdapterRegistry;
  stateMachine: TaskStateMachine;
  sessionManager: SessionManager;
  resultCenter: ResultCenter;
  scheduler: PlatformScheduler;
  automationScheduler: AutomationScheduler;
  wxMemSyncClient: WxMemSyncClient;
  wechatBridge?: WeChatBridgeCore;
  wechatOwnerId?: string;
  wechatLiveRunner?: WeChatLiveRunner | null;
  ilinkClient?: IlinkClient;
  ombReader?: OmbDataReader | null;
  eventBus: MausHubEventBus;
  settings: ServerSettingsState;
  dashboardDistDir?: string;
  heartbeatIntervalMs?: number;
  controlToken?: string;
  getControlToken?: () => string | undefined;
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.json': 'application/json; charset=utf-8',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
};

export function createControlApiServer(options: ControlApiOptions): FastifyInstance {
  const app = Fastify({ logger: false });
  const heartbeatMs = options.heartbeatIntervalMs ?? 15_000;
  const recentLogs: Array<{ at: string; type: string; summary: string }> = [];

  const getToken = () =>
    options.getControlToken?.() ?? options.controlToken ?? process.env.MAUSHUB_CONTROL_TOKEN;

  const isTokenValid = (provided: string, expected: string): boolean => {
    const expectedBuf = Buffer.from(expected, 'utf8');
    const providedBuf = Buffer.from(provided, 'utf8');
    return (
      expectedBuf.length === providedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, providedBuf)
    );
  };

  const readCookie = (cookieHeader: string | undefined, name: string): string => {
    if (!cookieHeader) return '';
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      if (part.slice(0, idx).trim() === name) {
        return decodeURIComponent(part.slice(idx + 1).trim());
      }
    }
    return '';
  };

  app.addHook('onRequest', async (request, reply) => {
    const origin = request.headers.origin;
    if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
      return reply.code(403).send({ error: 'Forbidden origin' });
    }

    const effectiveToken = getToken();
    if (
      effectiveToken &&
      request.url.startsWith('/api/') &&
      !request.url.startsWith('/api/health')
    ) {
      const authHeader = request.headers.authorization ?? '';
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
      const cookieToken = readCookie(request.headers.cookie, 'mh_auth');
      if (!isTokenValid(bearer, effectiveToken) && !isTokenValid(cookieToken, effectiveToken)) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }
    }
  });

  app.get<{ Querystring: { token?: string } }>('/auth/bootstrap', async (req, reply) => {
    const effectiveToken = getToken();
    if (!effectiveToken) {
      return reply.redirect('/');
    }
    const provided = typeof req.query?.token === 'string' ? req.query.token : '';
    if (!isTokenValid(provided, effectiveToken)) {
      return reply.code(401).send({ error: 'Invalid bootstrap token' });
    }
    reply.header(
      'Set-Cookie',
      `mh_auth=${encodeURIComponent(effectiveToken)}; HttpOnly; SameSite=Strict; Path=/`,
    );
    return reply.redirect('/');
  });

  options.eventBus.subscribe((ev) => {
    recentLogs.push({
      at: ev.at,
      type: ev.type,
      summary: JSON.stringify(ev),
    });
    if (recentLogs.length > 300) {
      recentLogs.shift();
    }
  });

  const buildSupervisorHeaders = (withJsonBody = false): Record<string, string> => {
    const headers: Record<string, string> = {};
    const token = getToken();
    if (token) {
      headers.authorization = `Bearer ${token}`;
    }
    if (withJsonBody) {
      headers['content-type'] = 'application/json';
    }
    return headers;
  };

  const healthCache = new Map<string, { value: HealthStatus; expiresAt: number }>();
  const inFlightProbes = new Map<string, Promise<HealthStatus>>();
  const HEALTH_CACHE_TTL_MS = 30_000;
  const PASSIVE_PROBE_TIMEOUT_MS = 1200;
  const DEEP_PROBE_TIMEOUT_MS = 20_000;

  const probeAdapterHealth = async (
    adapter: AgentAdapter,
    opts: { forceRefresh?: boolean; forceLaunch?: boolean; timeoutMs?: number } = {},
  ): Promise<HealthStatus> => {
    const forceRefresh = Boolean(opts.forceRefresh);
    const forceLaunch = Boolean(opts.forceLaunch);
    const timeoutMs = opts.timeoutMs ?? PASSIVE_PROBE_TIMEOUT_MS;
    const nowMs = Date.now();
    const cached = healthCache.get(adapter.id);
    if (!forceRefresh && cached && cached.expiresAt > nowMs) {
      return cached.value;
    }

    const existing = inFlightProbes.get(adapter.id);
    if (existing && !forceLaunch) {
      return existing;
    }

    const run = (async (): Promise<HealthStatus> => {
      let timeoutHandle: NodeJS.Timeout | null = null;
      try {
        const result = await Promise.race([
          adapter.health({ forceLaunch }),
          new Promise<HealthStatus>((resolve) => {
            timeoutHandle = setTimeout(() => {
              resolve({
                platformId: adapter.id,
                ok: false,
                authenticated: false,
                reason: `探测超时 (${timeoutMs}ms)`,
                checkedAt: new Date().toISOString(),
              });
            }, timeoutMs);
          }),
        ]);
        healthCache.set(adapter.id, {
          value: result,
          expiresAt: Date.now() + (result.ok ? HEALTH_CACHE_TTL_MS : 10_000),
        });
        return result;
      } catch (err) {
        const fallback: HealthStatus = {
          platformId: adapter.id,
          ok: false,
          authenticated: false,
          reason: err instanceof Error ? err.message : String(err),
          checkedAt: new Date().toISOString(),
        };
        healthCache.set(adapter.id, { value: fallback, expiresAt: Date.now() + 10_000 });
        return fallback;
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }
    })().finally(() => {
      inFlightProbes.delete(adapter.id);
    });

    inFlightProbes.set(adapter.id, run);
    return run;
  };

  const getOverviewPlatformsHealth = async (): Promise<HealthStatus[]> => {
    const adapters = options.registry.listAdapters();
    const nowMs = Date.now();
    return Promise.all(
      adapters.map(async (adapter) => {
        const cached = healthCache.get(adapter.id);
        if (cached) {
          if (cached.expiresAt <= nowMs && !inFlightProbes.has(adapter.id)) {
            void probeAdapterHealth(adapter, {
              forceRefresh: true,
              forceLaunch: false,
              timeoutMs: PASSIVE_PROBE_TIMEOUT_MS,
            });
          }
          return cached.value;
        }
        return probeAdapterHealth(adapter, {
          forceRefresh: false,
          forceLaunch: false,
          timeoutMs: 800,
        });
      }),
    );
  };

  let wxMemSyncCache: { value: WxMemSyncHealth; expiresAt: number } | null = null;
  let wxMemSyncInFlight: Promise<WxMemSyncHealth> | null = null;
  const WXMEMSYNC_CACHE_TTL_MS = 30_000;

  const refreshWxMemSync = (): Promise<WxMemSyncHealth> => {
    if (wxMemSyncInFlight) return wxMemSyncInFlight;
    let timer: NodeJS.Timeout | null = null;
    wxMemSyncInFlight = Promise.race([
      options.wxMemSyncClient.health(),
      new Promise<WxMemSyncHealth>((resolve) => {
        timer = setTimeout(() => {
          resolve({
            ok: false,
            baseUrl: 'http://127.0.0.1:8798',
            error: 'WxMemSync health check timed out',
          });
        }, 3500);
      }),
    ])
      .then((res) => {
        wxMemSyncCache = {
          value: res,
          expiresAt: Date.now() + (res.ok ? WXMEMSYNC_CACHE_TTL_MS : 10_000),
        };
        return res;
      })
      .finally(() => {
        if (timer) clearTimeout(timer);
        wxMemSyncInFlight = null;
      });
    return wxMemSyncInFlight;
  };

  const getCachedWxMemSyncHealth = async (
    forceRefresh = false,
    waitIfCold = false,
  ): Promise<WxMemSyncHealth> => {
    if (forceRefresh) {
      return refreshWxMemSync();
    }
    const nowMs = Date.now();
    if (wxMemSyncCache) {
      if (wxMemSyncCache.expiresAt <= nowMs) {
        void refreshWxMemSync();
      }
      return wxMemSyncCache.value;
    }
    const pending = refreshWxMemSync();
    if (!waitIfCold) {
      return { ok: false, baseUrl: 'http://127.0.0.1:8798', error: '正在检测中...' };
    }
    let timer: NodeJS.Timeout | null = null;
    try {
      return await Promise.race([
        pending,
        new Promise<WxMemSyncHealth>((resolve) => {
          timer = setTimeout(() => {
            resolve({ ok: false, baseUrl: 'http://127.0.0.1:8798', error: '正在检测中...' });
          }, 600);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  interface SupervisorSummary {
    online: boolean;
    services: Array<Record<string, unknown>>;
  }

  let supervisorCache: { value: SupervisorSummary; expiresAt: number } | null = null;
  let supervisorInFlight: Promise<SupervisorSummary> | null = null;
  const SUPERVISOR_CACHE_TTL_MS = 10_000;

  const fetchSupervisorLive = (): Promise<SupervisorSummary> => {
    if (supervisorInFlight) return supervisorInFlight;
    supervisorInFlight = fetch(`${options.settings.supervisorUrl}/status`, {
      signal: AbortSignal.timeout(1500),
    })
      .then(async (res) => {
        if (!res.ok) return { online: false, services: [] };
        const data = (await res.json()) as { services?: Array<Record<string, unknown>> };
        return {
          online: true,
          services: Array.isArray(data.services) ? data.services : [],
        };
      })
      .catch(() => ({ online: false, services: [] }))
      .then((summary) => {
        supervisorCache = {
          value: summary,
          expiresAt: Date.now() + SUPERVISOR_CACHE_TTL_MS,
        };
        return summary;
      })
      .finally(() => {
        supervisorInFlight = null;
      });
    return supervisorInFlight;
  };

  const getCachedSupervisorSummary = (): SupervisorSummary => {
    const nowMs = Date.now();
    if (supervisorCache) {
      if (supervisorCache.expiresAt <= nowMs) {
        void fetchSupervisorLive();
      }
      return supervisorCache.value;
    }
    void fetchSupervisorLive();
    return { online: false, services: [] };
  };

  app.get('/api/health', async () => {
    const platforms = options.registry.listAdapters().map(
      (a) =>
        healthCache.get(a.id)?.value ?? {
          platformId: a.id,
          ok: true,
          authenticated: true,
          reason: 'Cached pending',
          checkedAt: new Date().toISOString(),
        },
    );
    return {
      ok: true,
      serverReady: true,
      platforms,
      intakePaused: options.settings.intakePaused,
      maintenanceMode: options.settings.maintenanceMode,
      checkedAt: new Date().toISOString(),
    };
  });

  app.get('/api/overview', async () => {
    const allTasks = options.stateMachine.listTasks(200);
    const activeTasks = allTasks.filter(
      (t) =>
        t.status === 'Queued' ||
        t.status === 'Running' ||
        t.status === 'WaitingExternal' ||
        t.status === 'Verifying',
    );
    const openConfirmations = options.database.db
      .select()
      .from(pendingConfirmations)
      .where(eq(pendingConfirmations.status, 'open'))
      .all();

    const platforms = await getOverviewPlatformsHealth();
    const wechat = options.wechatLiveRunner?.getStatus() ?? {
      running: false,
      connected: false,
    };
    const wxMemSync = await getCachedWxMemSyncHealth(false, false);
    const supervisor = getCachedSupervisorSummary();

    return {
      ok: platforms.every((p) => p.ok),
      intakePaused: options.settings.intakePaused,
      maintenanceMode: options.settings.maintenanceMode,
      activeTaskCount: activeTasks.length,
      totalTaskCount: allTasks.length,
      openConfirmationCount: openConfirmations.length,
      platforms,
      wechat,
      wxMemSync,
      supervisor,
      activeTasks: activeTasks.slice(0, 20),
      openConfirmations: openConfirmations.slice(0, 20),
      checkedAt: new Date().toISOString(),
    };
  });

  app.get('/api/models', async () => {
    const models = options.registry.listAdapters().flatMap((adapter) => {
      const caps = adapter.capabilities();
      return caps.models.map((modelId) => ({
        modelId,
        platformId: adapter.id,
        supportsStreaming: caps.supportsStreaming,
        supportsAttachments: caps.supportsAttachments,
      }));
    });
    return { models };
  });

  app.post<{ Params: { platform: string } }>(
    '/api/agents/:platform/health',
    async (req, reply) => {
      const adapter = options.registry.getAdapter(req.params.platform);
      if (!adapter) return reply.code(404).send({ error: 'Adapter not found' });
      const health = await probeAdapterHealth(adapter, {
        forceRefresh: true,
        forceLaunch: true,
        timeoutMs: DEEP_PROBE_TIMEOUT_MS,
      });
      return { health };
    },
  );

  app.post<{ Params: { platform: string } }>(
    '/api/agents/:platform/launch',
    async (req, reply) => {
      const adapter = options.registry.getAdapter(req.params.platform);
      if (!adapter) return reply.code(404).send({ error: 'Adapter not found' });
      if (!adapter.openVisibleWindow) {
        return reply.code(400).send({ error: `平台 ${adapter.id} 不支持拉起可视化窗口` });
      }
      const result = await adapter.openVisibleWindow();
      healthCache.delete(adapter.id);
      if (!result.ok) {
        return reply.code(409).send({ ...result, platformId: adapter.id });
      }
      return { ...result, platformId: adapter.id };
    },
  );

  app.post('/api/agents/workbuddy/checkin', async () => {
    return runWorkBuddyCheckin(options.settings.workbuddyCdpUrl);
  });

  app.get('/api/tasks', async () => {
    return { tasks: options.stateMachine.listTasks(200) };
  });

  app.get<{ Params: { id: string } }>('/api/tasks/:id', async (req, reply) => {
    const task = options.stateMachine.getTask(req.params.id);
    if (!task) return reply.code(404).send({ error: 'Task not found' });
    const summary = options.resultCenter.getTaskDeliverySummary(task.id);
    return { task, ...summary };
  });

  app.get<{ Params: { id: string } }>('/api/tasks/:id/events', async (req) => {
    return { events: options.stateMachine.getTaskEvents(req.params.id) };
  });

  app.post<{ Params: { id: string } }>('/api/tasks/:id/cancel', async (req) => {
    const task = await options.scheduler.cancelTask(req.params.id);
    return { task };
  });

  app.get('/api/sessions', async () => {
    return { sessions: options.sessionManager.listBindings(false) };
  });

  app.post<{ Params: { key: string } }>('/api/sessions/:key/reset', async (req) => {
    const binding = options.sessionManager.resetSession(decodeURIComponent(req.params.key));
    return { binding };
  });

  app.get('/api/deliveries', async () => {
    return { deliveries: options.resultCenter.listDeliveries(200) };
  });

  app.post<{ Params: { id: string } }>('/api/deliveries/:id/retry', async (req) => {
    const delivery = options.resultCenter.markDeliveryPendingForRetry(req.params.id);
    if (delivery.target === 'owner_wechat' && options.wechatBridge) {
      const existingOutbox = options.database.db
        .select()
        .from(wechatOutbox)
        .where(eq(wechatOutbox.dedupKey, `final:${delivery.taskId}`))
        .get();
      if (existingOutbox) {
        options.database.db
          .update(wechatOutbox)
          .set({
            status: 'pending',
            nextRetryAt: null,
            leaseOwner: null,
            leaseExpiresAt: null,
          })
          .where(eq(wechatOutbox.id, existingOutbox.id))
          .run();
      } else {
        const result = options.resultCenter.getResult(delivery.taskId);
        if (result) {
          options.wechatBridge.enqueueFinalReply(
            delivery.taskId,
            options.wechatOwnerId ?? 'owner@im.wechat',
            result.finalText || '任务已完成',
            result.attachments,
          );
        }
      }
    }
    return { delivery };
  });

  app.get('/api/wechat/status', async () => {
    return options.wechatLiveRunner?.getStatus() ?? { running: false, connected: false };
  });

  app.get('/api/wechat/inbox', async () => {
    const rows = options.database.db
      .select()
      .from(wechatInbox)
      .orderBy(desc(wechatInbox.createdAt))
      .limit(100)
      .all();
    return { inbox: rows };
  });

  app.get('/api/wechat/outbox', async () => {
    const rows = options.database.db
      .select()
      .from(wechatOutbox)
      .orderBy(desc(wechatOutbox.createdAt))
      .limit(100)
      .all();
    return { outbox: rows };
  });

  app.post<{ Params: { id: string } }>('/api/wechat/outbox/:id/retry', async (req) => {
    options.database.db
      .update(wechatOutbox)
      .set({ status: 'pending', nextRetryAt: null })
      .where(eq(wechatOutbox.id, req.params.id))
      .run();
    return { ok: true };
  });

  app.post('/api/wechat/login/start', async (_req, reply) => {
    try {
      const ilink = options.ilinkClient ?? new IlinkClient();
      const qr = await ilink.getBotQrCode();
      return {
        ok: true,
        qrcode: qr.qrcode,
        qrcodeImgContent: qr.qrcode_img_content,
      };
    } catch (err) {
      return reply.code(502).send({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get<{ Querystring: { qrcode?: string } }>('/api/wechat/login/poll', async (req, reply) => {
    const qrcode = typeof req.query?.qrcode === 'string' ? req.query.qrcode.trim() : '';
    if (!qrcode) {
      return reply.code(400).send({ ok: false, error: 'Missing qrcode parameter' });
    }
    try {
      const ilink = options.ilinkClient ?? new IlinkClient();
      const st = await ilink.getQrCodeStatus(qrcode);
      if (st.status === 'confirmed' && st.bot_token && st.ilink_user_id) {
        await options.secretStore.set(
          'wechat_ilink_credentials',
          JSON.stringify({
            botToken: st.bot_token,
            baseUrl: st.baseurl || 'https://ilinkai.weixin.qq.com',
            ilinkBotId: st.ilink_bot_id || '',
            ilinkUserId: st.ilink_user_id,
          }),
        );
        return {
          ok: true,
          status: 'confirmed',
          saved: true,
          ilinkUserId: st.ilink_user_id,
        };
      }
      return { ok: true, status: st.status };
    } catch (err) {
      return reply.code(502).send({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get<{ Querystring: { refresh?: string } }>('/api/wxmemsync/status', async (req) => {
    return getCachedWxMemSyncHealth(req.query?.refresh === '1', true);
  });

  app.post('/api/wxmemsync/sync', async (_req, reply) => {
    try {
      const result = await options.wxMemSyncClient.triggerSync();
      wxMemSyncCache = null;
      void refreshWxMemSync();
      return { ok: true, result };
    } catch (err) {
      return reply.code(502).send({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get<{ Querystring: { q?: string } }>('/api/wxmemsync/search', async (req, reply) => {
    const q = typeof req.query?.q === 'string' ? req.query.q.trim() : '';
    if (!q) {
      return { ok: true, query: '', results: [] };
    }
    try {
      const results = await options.wxMemSyncClient.search(q);
      return { ok: true, query: q, results };
    } catch (err) {
      return reply.code(502).send({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get('/api/automations', async () => {
    return { jobs: options.automationScheduler.listJobs() };
  });

  app.post<{ Params: { id: string } }>('/api/automations/:id/run', async (req) => {
    const job = await options.automationScheduler.runJob(req.params.id);
    return { job };
  });

  app.get('/api/backup/status', async () => {
    const files = fs.existsSync(options.paths.backupsDir)
      ? fs
          .readdirSync(options.paths.backupsDir)
          .filter((f) => f.endsWith('.db') || f.endsWith('.enc'))
          .sort()
          .reverse()
      : [];
    return {
      backupsDir: options.paths.backupsDir,
      dbPath: options.paths.dbPath,
      backups: files.slice(0, 20),
    };
  });

  app.post('/api/backup/run', async () => {
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
    const tmpDest = path.join(options.paths.backupsDir, `maushub-${stamp}.tmp.db`);
    const encDest = path.join(options.paths.backupsDir, `maushub-${stamp}.db.enc`);
    await options.database.backupTo(tmpDest);
    try {
      let keyHex = await options.secretStore.get('backup_encryption_key');
      if (!keyHex) {
        keyHex = generateBackupKeyHex();
        await options.secretStore.set('backup_encryption_key', keyHex);
      }
      encryptFileAes256Gcm(tmpDest, encDest, keyHex);
    } finally {
      if (fs.existsSync(tmpDest)) {
        fs.unlinkSync(tmpDest);
      }
    }
    return { ok: true, dest: encDest, encrypted: true };
  });

  app.get('/api/backup/integrity', async () => {
    const row = options.database.raw.prepare('PRAGMA integrity_check;').get() as {
      integrity_check?: string;
    };
    return {
      ok: row?.integrity_check === 'ok',
      result: row?.integrity_check ?? 'unknown',
    };
  });

  app.get('/api/logs', async () => {
    return { logs: [...recentLogs].reverse() };
  });

  app.get<{ Querystring: { lines?: string } }>('/api/logs/disk', async (req) => {
    const requested = Number(req.query?.lines ?? 200);
    const maxLines = Number.isFinite(requested) ? Math.min(500, Math.max(10, Math.trunc(requested))) : 200;
    const logPath = path.join(options.paths.logsDir, 'server.log');
    if (!fs.existsSync(logPath)) {
      return { path: logPath, lines: [] };
    }
    const stat = fs.statSync(logPath);
    const readBytes = Math.min(stat.size, 65_536);
    const startOffset = Math.max(0, stat.size - readBytes);
    const buf = Buffer.alloc(readBytes);
    const fd = fs.openSync(logPath, 'r');
    try {
      fs.readSync(fd, buf, 0, readBytes, startOffset);
    } finally {
      fs.closeSync(fd);
    }
    const rawLines = buf
      .toString('utf8')
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
    const tail = startOffset > 0 && rawLines.length > 1 ? rawLines.slice(1) : rawLines;
    return { path: logPath, lines: tail.slice(-maxLines) };
  });

  app.get('/api/settings', async () => {
    const secretKeys = await options.secretStore.listKeys();
    const wxMemSync = await getCachedWxMemSyncHealth(false, true);
    return {
      settings: options.settings,
      paths: options.paths,
      secretKeys,
      wxMemSync,
    };
  });

  app.patch<{
    Body: { intakePaused?: boolean; maintenanceMode?: boolean };
  }>('/api/settings', async (req) => {
    const syncTasks: Array<Promise<boolean>> = [];
    if (typeof req.body?.intakePaused === 'boolean') {
      options.settings.intakePaused = req.body.intakePaused;
      syncTasks.push(
        fetch(`${options.settings.supervisorUrl}/mode/pause`, {
          method: 'POST',
          headers: { ...buildSupervisorHeaders(true), 'x-maushub-source': 'control-api' },
          body: JSON.stringify({ paused: options.settings.intakePaused }),
          signal: AbortSignal.timeout(1500),
        })
          .then((r) => r.ok)
          .catch(() => false),
      );
    }
    if (typeof req.body?.maintenanceMode === 'boolean') {
      options.settings.maintenanceMode = req.body.maintenanceMode;
      syncTasks.push(
        fetch(`${options.settings.supervisorUrl}/mode/maintenance`, {
          method: 'POST',
          headers: { ...buildSupervisorHeaders(true), 'x-maushub-source': 'control-api' },
          body: JSON.stringify({ enabled: options.settings.maintenanceMode }),
          signal: AbortSignal.timeout(1500),
        })
          .then((r) => r.ok)
          .catch(() => false),
      );
    }
    const results = await Promise.all(syncTasks);
    supervisorCache = null;
    return {
      settings: options.settings,
      supervisorSynced: results.length > 0 ? results.every(Boolean) : true,
    };
  });

  app.get('/api/services', async () => {
    try {
      const res = await fetch(`${options.settings.supervisorUrl}/status`, {
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return { supervisorOnline: false, services: [] };
      const data = (await res.json()) as Record<string, unknown>;
      return { supervisorOnline: true, ...data };
    } catch {
      return { supervisorOnline: false, services: [] };
    }
  });

  app.post<{ Params: { name: string; action: string } }>(
    '/api/services/:name/:action',
    async (req, reply) => {
      const { name, action } = req.params;
      if (!['start', 'stop', 'restart'].includes(action)) {
        return reply.code(400).send({ error: 'Invalid service action' });
      }
      try {
        const res = await fetch(
          `${options.settings.supervisorUrl}/services/${encodeURIComponent(name)}/${action}`,
          {
            method: 'POST',
            headers: buildSupervisorHeaders(false),
            signal: AbortSignal.timeout(5000),
          },
        );
        supervisorCache = null;
        const body = await res.json().catch(() => ({}));
        return reply.code(res.status).send(body);
      } catch {
        return reply.code(503).send({ error: 'Supervisor is not reachable' });
      }
    },
  );

  app.get('/api/confirmations', async () => {
    const rows = options.database.db
      .select()
      .from(pendingConfirmations)
      .orderBy(desc(pendingConfirmations.createdAt))
      .all();
    return { confirmations: rows };
  });

  app.post<{
    Body?: { kind?: string; includeTaskBound?: boolean };
  }>('/api/confirmations/dismiss-all', async (req) => {
    const now = new Date().toISOString();
    const kindFilter = req.body?.kind;
    const includeTaskBound = Boolean(req.body?.includeTaskBound);
    const openRows = options.database.db
      .select()
      .from(pendingConfirmations)
      .where(eq(pendingConfirmations.status, 'open'))
      .all();

    let dismissed = 0;
    for (const row of openRows) {
      if (kindFilter && row.kind !== kindFilter) continue;
      if (row.taskId && !includeTaskBound) continue;
      options.database.db
        .update(pendingConfirmations)
        .set({
          status: 'rejected',
          resolutionNote: '批量清理',
          resolvedAt: now,
        })
        .where(eq(pendingConfirmations.id, row.id))
        .run();
      if (row.taskId) {
        options.scheduler.resolveWaitingApproval(row.taskId, 'rejected', '批量清理');
      }
      dismissed += 1;
    }
    return { ok: true, dismissed };
  });

  app.post<{
    Params: { id: string };
    Body: { status: 'approved' | 'rejected'; note?: string };
  }>('/api/confirmations/:id/resolve', async (req) => {
    const now = new Date().toISOString();
    options.database.db
      .update(pendingConfirmations)
      .set({
        status: req.body.status,
        resolutionNote: req.body.note ?? null,
        resolvedAt: now,
      })
      .where(eq(pendingConfirmations.id, req.params.id))
      .run();
    const row = options.database.db
      .select()
      .from(pendingConfirmations)
      .where(eq(pendingConfirmations.id, req.params.id))
      .get();
    if (row?.taskId) {
      options.scheduler.resolveWaitingApproval(
        row.taskId,
        req.body.status,
        req.body.note,
      );
    }
    return { confirmation: row };
  });

  app.get('/api/omb/compatibility', async () => {
    if (!options.ombReader) {
      return { compatible: false, reason: 'OMB data directory not configured' };
    }
    return options.ombReader.checkCompatibility();
  });

  app.get('/api/events', async (request, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    const unsubscribe = options.eventBus.subscribe((event) => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
    });

    const heartbeat = setInterval(() => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(`: heartbeat ${Date.now()}\n\n`);
      }
    }, heartbeatMs);

    request.raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  app.get<{ Params: { site: string; filename: string } }>(
    '/media/:site/:filename',
    async (req, reply) => {
      const safeSite = path.basename(req.params.site);
      const safeFile = path.basename(req.params.filename);
      const fullPath = path.join(options.paths.mediaDir, safeSite, safeFile);
      if (!fs.existsSync(fullPath)) {
        return reply.code(404).send({ error: 'Media file not found' });
      }
      const ext = path.extname(safeFile).toLowerCase();
      reply.type(MIME_BY_EXT[ext] ?? 'application/octet-stream');
      return fs.readFileSync(fullPath);
    },
  );

  // Serve built React Dashboard if present
  const distDir = options.dashboardDistDir;
  if (distDir && fs.existsSync(path.join(distDir, 'index.html'))) {
    const assetCache = new Map<string, { raw: Buffer; gz: Buffer; mtimeMs: number }>();
    app.get('/*', async (req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/media/')) {
        return reply.code(404).send({ error: 'Not found' });
      }
      const reqPath = req.url.split('?')[0] ?? '/';
      const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
      const candidate = path.resolve(distDir, rel);
      const fileToSend =
        candidate.startsWith(path.resolve(distDir)) &&
        fs.existsSync(candidate) &&
        fs.statSync(candidate).isFile()
          ? candidate
          : path.join(distDir, 'index.html');

      const ext = path.extname(fileToSend).toLowerCase();
      reply.type(MIME_BY_EXT[ext] ?? 'application/octet-stream');
      const isHashedAsset = fileToSend.includes(`${path.sep}assets${path.sep}`);
      reply.header(
        'Cache-Control',
        isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
      );

      const mtimeMs = fs.statSync(fileToSend).mtimeMs;
      let entry = assetCache.get(fileToSend);
      if (!entry || entry.mtimeMs !== mtimeMs) {
        const raw = fs.readFileSync(fileToSend);
        entry = { raw, gz: gzipSync(raw), mtimeMs };
        assetCache.set(fileToSend, entry);
      }

      const acceptEnc = String(req.headers['accept-encoding'] ?? '');
      if (acceptEnc.includes('gzip') && entry.raw.length > 512) {
        reply.header('Content-Encoding', 'gzip');
        reply.header('Vary', 'Accept-Encoding');
        return entry.gz;
      }
      return entry.raw;
    });
  }

  return app;
}
