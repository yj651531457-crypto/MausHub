import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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
import type { WeChatBridgeCore, WeChatLiveRunner } from '@maushub/wechat';
import type { WxMemSyncClient } from '@maushub/wxmemsync';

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

  const healthCache = new Map<string, { value: HealthStatus; expiresAt: number }>();
  const HEALTH_CACHE_TTL_MS = 15_000;
  const HEALTH_PROBE_TIMEOUT_MS = 2500;

  const probeAdapterHealth = async (
    adapter: AgentAdapter,
    forceRefresh = false,
  ): Promise<HealthStatus> => {
    const nowMs = Date.now();
    const cached = healthCache.get(adapter.id);
    if (!forceRefresh && cached && cached.expiresAt > nowMs) {
      return cached.value;
    }

    let timeoutHandle: NodeJS.Timeout | null = null;
    try {
      const result = await Promise.race([
        adapter.health(),
        new Promise<HealthStatus>((resolve) => {
          timeoutHandle = setTimeout(() => {
            resolve({
              platformId: adapter.id,
              ok: false,
              authenticated: false,
              reason: `Health check timed out after ${HEALTH_PROBE_TIMEOUT_MS}ms`,
              checkedAt: new Date().toISOString(),
            });
          }, HEALTH_PROBE_TIMEOUT_MS);
        }),
      ]);
      healthCache.set(adapter.id, { value: result, expiresAt: Date.now() + HEALTH_CACHE_TTL_MS });
      return result;
    } catch (err) {
      const fallback: HealthStatus = {
        platformId: adapter.id,
        ok: false,
        authenticated: false,
        reason: err instanceof Error ? err.message : String(err),
        checkedAt: new Date().toISOString(),
      };
      healthCache.set(adapter.id, { value: fallback, expiresAt: Date.now() + 5000 });
      return fallback;
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  };

  const getCachedPlatformsHealth = async (forceRefresh = false): Promise<HealthStatus[]> => {
    const adapters = options.registry.listAdapters();
    return Promise.all(adapters.map((a) => probeAdapterHealth(a, forceRefresh)));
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

    const platforms = await getCachedPlatformsHealth(false);
    const wechat = options.wechatLiveRunner?.getStatus() ?? {
      running: false,
      connected: false,
    };

    return {
      ok: platforms.every((p) => p.ok),
      intakePaused: options.settings.intakePaused,
      maintenanceMode: options.settings.maintenanceMode,
      activeTaskCount: activeTasks.length,
      totalTaskCount: allTasks.length,
      openConfirmationCount: openConfirmations.length,
      platforms,
      wechat,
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
      const health = await probeAdapterHealth(adapter, true);
      return { health };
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

  app.get('/api/settings', async () => {
    const secretKeys = await options.secretStore.listKeys();
    const wxMemSync = await options.wxMemSyncClient.health();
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
    if (typeof req.body?.intakePaused === 'boolean') {
      options.settings.intakePaused = req.body.intakePaused;
    }
    if (typeof req.body?.maintenanceMode === 'boolean') {
      options.settings.maintenanceMode = req.body.maintenanceMode;
    }
    return { settings: options.settings };
  });

  app.get('/api/services', async () => {
    try {
      const res = await fetch(`${options.settings.supervisorUrl}/status`, {
        signal: AbortSignal.timeout(2000),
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
          { method: 'POST', signal: AbortSignal.timeout(5000) },
        );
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
      return fs.readFileSync(fileToSend);
    });
  }

  return app;
}
