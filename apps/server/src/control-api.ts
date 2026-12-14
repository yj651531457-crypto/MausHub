import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { desc, eq } from 'drizzle-orm';
import { runWorkBuddyCheckin } from '@maushub/adapter-workbuddy';
import { AdapterRegistry, TaskStateMachine } from '@maushub/core';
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
import type { RuntimePaths, SecretStore } from '@maushub/security';
import { SessionManager } from '@maushub/session-manager';
import type { WeChatLiveRunner } from '@maushub/wechat';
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
  wechatLiveRunner?: WeChatLiveRunner | null;
  ombReader?: OmbDataReader | null;
  eventBus: MausHubEventBus;
  settings: ServerSettingsState;
  dashboardDistDir?: string;
  heartbeatIntervalMs?: number;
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

  app.get('/api/health', async () => {
    const adapters = options.registry.listAdapters();
    const health = await Promise.all(adapters.map((a) => a.health()));
    return {
      ok: health.every((h) => h.ok),
      platforms: health,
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

    const adapters = options.registry.listAdapters();
    const platforms = await Promise.all(adapters.map((a) => a.health()));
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
      const health = await adapter.health();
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
          .filter((f) => f.endsWith('.db'))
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
    const dest = path.join(options.paths.backupsDir, `maushub-${stamp}.db`);
    await options.database.backupTo(dest);
    return { ok: true, dest };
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
