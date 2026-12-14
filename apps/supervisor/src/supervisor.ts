import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { createLogger, type Logger } from '@maushub/observability';
import { ensureRuntimePaths, resolveRuntimePaths } from '@maushub/security';

export type SupervisorHealthState =
  | 'process_alive'
  | 'service_ready'
  | 'business_ready'
  | 'model_callable'
  | 'waiting_login'
  | 'upgrading'
  | 'busy_with_tasks'
  | 'maintenance';

export interface ManagedServiceStatus {
  name: string;
  state: SupervisorHealthState | 'stopped';
  pid: number | null;
  restarts: number;
  lastError: string | null;
  activeTasks: number;
}

export interface RestartPolicyInput {
  maintenanceMode: boolean;
  upgrading: boolean;
  activeTaskCount: number;
  consecutiveFailures: number;
}

export function shouldAllowAutoRestart(input: RestartPolicyInput): {
  allow: boolean;
  reason: string;
} {
  if (input.maintenanceMode) {
    return { allow: false, reason: 'maintenance_mode_active' };
  }
  if (input.upgrading) {
    return { allow: false, reason: 'upgrade_in_progress' };
  }
  if (input.activeTaskCount > 0) {
    return { allow: false, reason: 'busy_with_active_tasks' };
  }
  if (input.consecutiveFailures < 3) {
    return { allow: false, reason: 'below_failure_threshold' };
  }
  return { allow: true, reason: 'confirmed_offline' };
}

export interface SupervisorOptions {
  port?: number;
  serverEntryPath?: string;
  controlUrl?: string;
  ombUrl?: string;
  dataDir?: string;
  autoSpawnServer?: boolean;
  controlToken?: string;
}

export class MausHubSupervisor {
  private readonly logger: Logger;
  private readonly app: FastifyInstance;
  private readonly port: number;
  private readonly controlUrl: string;
  private readonly ombUrl: string;
  private readonly serverEntryPath: string;
  private readonly autoSpawnServer: boolean;
  private readonly controlToken?: string;

  private serverProc: ChildProcess | null = null;
  private serverRestarts = 0;
  private serverLastError: string | null = null;
  private maintenanceMode = false;
  private intakePaused = false;
  private stopping = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private ombConsecutiveFailures = 0;
  private serverConsecutiveFailures = 0;
  private activeTaskCount = 0;
  private serverBusinessReady = false;
  private ombReady = false;

  constructor(options: SupervisorOptions = {}) {
    const paths = ensureRuntimePaths(resolveRuntimePaths(options.dataDir));
    this.logger = createLogger({ name: 'maushub-supervisor' });
    this.port = options.port ?? 18891;
    this.controlUrl = options.controlUrl ?? 'http://127.0.0.1:18890';
    this.ombUrl = options.ombUrl ?? 'http://127.0.0.1:8799';
    this.serverEntryPath =
      options.serverEntryPath ??
      path.resolve(import.meta.dirname, '..', '..', 'server', 'dist', 'index.js');
    this.autoSpawnServer = options.autoSpawnServer ?? true;
    this.controlToken = options.controlToken ?? process.env.MAUSHUB_CONTROL_TOKEN;

    this.app = Fastify({ logger: false });
    this.app.addHook('onRequest', async (request, reply) => {
      const origin = request.headers.origin;
      if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
        return reply.code(403).send({ error: 'Forbidden origin' });
      }
      if (this.controlToken && request.method !== 'GET') {
        const authHeader = request.headers.authorization ?? '';
        const provided = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
        const expectedBuf = Buffer.from(this.controlToken, 'utf8');
        const providedBuf = Buffer.from(provided, 'utf8');
        if (
          expectedBuf.length !== providedBuf.length ||
          !crypto.timingSafeEqual(expectedBuf, providedBuf)
        ) {
          return reply.code(401).send({ error: 'Unauthorized' });
        }
      }
    });
    this.registerRoutes(paths.logsDir);
  }

  private registerRoutes(logsDir: string): void {
    this.app.get('/status', async () => {
      const serverState: SupervisorHealthState | 'stopped' = this.maintenanceMode
        ? 'maintenance'
        : this.activeTaskCount > 0
          ? 'busy_with_tasks'
          : this.serverBusinessReady
            ? 'business_ready'
            : this.serverProc
              ? 'process_alive'
              : 'stopped';

      const ombState: SupervisorHealthState | 'stopped' = this.maintenanceMode
        ? 'maintenance'
        : this.ombReady
          ? 'service_ready'
          : 'stopped';

      const services: ManagedServiceStatus[] = [
        {
          name: 'maushub-server',
          state: serverState,
          pid: this.serverProc?.pid ?? null,
          restarts: this.serverRestarts,
          lastError: this.serverLastError,
          activeTasks: this.activeTaskCount,
        },
        {
          name: 'openmausbot-desktop',
          state: ombState,
          pid: null,
          restarts: 0,
          lastError: this.ombReady ? null : `Failures: ${this.ombConsecutiveFailures}`,
          activeTasks: 0,
        },
      ];

      return {
        ok: this.serverBusinessReady || Boolean(this.serverProc),
        maintenanceMode: this.maintenanceMode,
        intakePaused: this.intakePaused,
        services,
        checkedAt: new Date().toISOString(),
      };
    });

    this.app.post<{ Params: { name: string; action: string } }>(
      '/services/:name/:action',
      async (req, reply) => {
        const { name, action } = req.params;
        if (name !== 'maushub-server') {
          return reply.code(400).send({ error: `Unsupported service: ${name}` });
        }
        if (action === 'stop') {
          await this.stopServerProcess();
          return { ok: true, action };
        }
        if (action === 'start') {
          this.spawnServerProcess(logsDir);
          return { ok: true, action };
        }
        if (action === 'restart') {
          await this.stopServerProcess();
          this.spawnServerProcess(logsDir);
          return { ok: true, action };
        }
        return reply.code(400).send({ error: `Unsupported action: ${action}` });
      },
    );

    this.app.post<{ Body: { enabled: boolean } }>('/mode/maintenance', async (req) => {
      this.maintenanceMode = Boolean(req.body?.enabled);
      if (req.headers['x-maushub-source'] !== 'control-api') {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (this.controlToken) headers.authorization = `Bearer ${this.controlToken}`;
        await fetch(`${this.controlUrl}/api/settings`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ maintenanceMode: this.maintenanceMode }),
          signal: AbortSignal.timeout(1500),
        }).catch(() => {});
      }
      return { ok: true, maintenanceMode: this.maintenanceMode };
    });

    this.app.post<{ Body: { paused: boolean } }>('/mode/pause', async (req) => {
      this.intakePaused = Boolean(req.body?.paused);
      if (req.headers['x-maushub-source'] !== 'control-api') {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (this.controlToken) headers.authorization = `Bearer ${this.controlToken}`;
        await fetch(`${this.controlUrl}/api/settings`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ intakePaused: this.intakePaused }),
          signal: AbortSignal.timeout(1500),
        }).catch(() => {});
      }
      return { ok: true, intakePaused: this.intakePaused };
    });
  }

  private spawnServerProcess(logsDir: string): void {
    if (this.serverProc || this.stopping) return;
    fs.mkdirSync(logsDir, { recursive: true });
    const logStream = fs.createWriteStream(path.join(logsDir, 'server.log'), { flags: 'a' });

    const child = spawn(process.execPath, [this.serverEntryPath], {
      env: {
        ...process.env,
        MAUSHUB_ADAPTER_MODE: process.env.MAUSHUB_ADAPTER_MODE ?? 'live',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    child.stdout?.pipe(logStream);
    child.stderr?.pipe(logStream);
    this.serverProc = child;

    child.on('exit', (code, signal) => {
      this.serverProc = null;
      this.serverBusinessReady = false;
      if (this.stopping || this.maintenanceMode) return;
      this.serverRestarts += 1;
      this.serverLastError = `Exited (code=${code}, signal=${signal})`;
      const backoffMs = Math.min(60_000, 2000 * Math.min(10, this.serverRestarts));
      this.logger.warn({ code, signal, backoffMs }, 'maushub-server exited unexpectedly; scheduling restart');
      setTimeout(() => {
        if (!this.stopping && !this.maintenanceMode) {
          this.spawnServerProcess(logsDir);
        }
      }, backoffMs);
    });
  }

  private async stopServerProcess(): Promise<void> {
    if (!this.serverProc) return;
    const proc = this.serverProc;
    this.serverProc = null;
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 1500));
  }

  private async pollHealth(): Promise<void> {
    try {
      const headers: Record<string, string> = {};
      if (this.controlToken) {
        headers.authorization = `Bearer ${this.controlToken}`;
      }
      const res = await fetch(`${this.controlUrl}/api/overview`, {
        headers,
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) {
        const data = (await res.json()) as { activeTaskCount?: number };
        this.activeTaskCount = data.activeTaskCount ?? 0;
        this.serverBusinessReady = true;
        this.serverConsecutiveFailures = 0;
      } else {
        this.serverBusinessReady = false;
        this.serverConsecutiveFailures += 1;
      }
    } catch {
      this.serverBusinessReady = false;
      this.serverConsecutiveFailures += 1;
    }

    try {
      const ombRes = await fetch(this.ombUrl, { signal: AbortSignal.timeout(3000) });
      this.ombReady = ombRes.status > 0;
      this.ombConsecutiveFailures = 0;
    } catch {
      this.ombReady = false;
      this.ombConsecutiveFailures += 1;
    }
  }

  async start(): Promise<string> {
    const paths = ensureRuntimePaths(resolveRuntimePaths());
    if (this.autoSpawnServer) {
      this.spawnServerProcess(paths.logsDir);
    }
    this.pollTimer = setInterval(() => {
      void this.pollHealth();
    }, 10_000);
    await this.pollHealth();
    return this.app.listen({ host: '127.0.0.1', port: this.port });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    await this.stopServerProcess();
    await this.app.close();
  }
}
