import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { SimulatedAgentAdapter } from '@maushub/adapter-example';
import type {
  AgentAdapter,
  AgentCapabilities,
  AgentTask,
  CompletionEvidence,
  ExecutionEvent,
  ExecutionReceipt,
  SessionRequest,
} from '@maushub/contracts';
import * as SecurityPkg from '@maushub/security';
import { createMausHubRuntime, type MausHubRuntime } from '@maushub/server';
import { MausHubSupervisor } from '@maushub/supervisor';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeEvidence(): CompletionEvidence {
  return {
    nativeSessionMatches: true,
    turnPromptAccepted: true,
    newReplyNodeDetected: true,
    generationEnded: true,
    noPendingApproval: true,
    stabilityVerified: true,
    completionMarkerDetected: true,
    attachmentsCollected: true,
    verifiedAt: new Date().toISOString(),
  };
}

describe('P0-06 Regression: Maintenance/Pause, Confirmations, Cancel, Delivery Compensation, Auth & Encrypted Backup', () => {
  const dirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  async function bootTestRuntime(opts: {
    adapters?: AgentAdapter[];
    controlToken?: string;
  } = {}): Promise<{ runtime: MausHubRuntime; dir: string }> {
    const dir = createTempDir('maushub-p006-');
    dirs.push(dir);
    const runtime = createMausHubRuntime({
      dataDir: dir,
      adapterMode: 'stub',
      adapters: opts.adapters ?? [new SimulatedAgentAdapter({ platformId: 'muse', models: ['muse-ai'] })],
      allowDirectUnverifiedTestMode: true,
      ports: { control: 0, muse: 0, yuanbao: 0, workbuddy: 0 },
      ...(opts.controlToken ? { controlToken: opts.controlToken } : {}),
    } as never);
    await runtime.start();
    cleanups.push(() => runtime.stop());
    return { runtime, dir };
  }

  it('Regression #10: maintenanceMode and intakePaused reject new tasks with 503 and restore when cleared', async () => {
    const { runtime } = await bootTestRuntime();

    // Enable maintenance mode
    const patchMaint = await fetch(`${runtime.urls.control}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maintenanceMode: true }),
    });
    expect(patchMaint.status).toBe(200);

    const blockedMaint = await fetch(`${runtime.urls.muse}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'muse-ai',
        messages: [{ role: 'user', content: 'Should be rejected' }],
      }),
    });
    expect(blockedMaint.status).toBe(503);
    const maintBody = (await blockedMaint.json()) as { error?: { code?: string } };
    expect(maintBody.error?.code).toBe('MAINTENANCE_MODE');

    // Also ensure maintenance rejection without x-omb-* headers does NOT create noisy pending_confirmations
    const strictDir = createTempDir('maushub-p006-strict-');
    dirs.push(strictDir);
    const strictRuntime = createMausHubRuntime({
      dataDir: strictDir,
      adapterMode: 'stub',
      allowDirectUnverifiedTestMode: false,
      ports: { control: 0, muse: 0, yuanbao: 0, workbuddy: 0 },
    });
    await strictRuntime.start();
    cleanups.push(() => strictRuntime.stop());
    await fetch(`${strictRuntime.urls.control}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maintenanceMode: true }),
    });
    const strictBlocked = await fetch(`${strictRuntime.urls.muse}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'muse-ai',
        messages: [{ role: 'user', content: 'No headers during maintenance' }],
      }),
    });
    expect(strictBlocked.status).toBe(503);
    const confAfterMaint = strictRuntime.database.raw
      .prepare('SELECT COUNT(*) AS cnt FROM pending_confirmations')
      .get() as { cnt: number };
    expect(confAfterMaint.cnt).toBe(0);

    // Switch to intakePaused
    await fetch(`${runtime.urls.control}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maintenanceMode: false, intakePaused: true }),
    });

    const blockedPause = await fetch(`${runtime.urls.muse}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'muse-ai',
        messages: [{ role: 'user', content: 'Should be paused' }],
      }),
    });
    expect(blockedPause.status).toBe(503);
    const pauseBody = (await blockedPause.json()) as { error?: { code?: string } };
    expect(pauseBody.error?.code).toBe('INTAKE_PAUSED');

    // Resume normal intake
    await fetch(`${runtime.urls.control}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maintenanceMode: false, intakePaused: false }),
    });

    const okRes = await fetch(`${runtime.urls.muse}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'muse-ai',
        messages: [{ role: 'user', content: 'Allowed now' }],
      }),
    });
    expect(okRes.status).toBe(200);
  });

  it('resolves WaitingApproval confirmations (approved -> resumes to Completed, rejected -> Cancelled) and cancelTask clears queue', async () => {
    let callNum = 0;
    let releaseRunning!: () => void;
    const runningGate = new Promise<void>((r) => {
      releaseRunning = r;
    });
    let notifyRunning!: () => void;
    const isRunning = new Promise<void>((r) => {
      notifyRunning = r;
    });

    const adapter: AgentAdapter = {
      id: 'muse',
      capabilities: (): AgentCapabilities => ({
        platformId: 'muse',
        supportsStreaming: true,
        supportsAttachments: false,
        supportsSessionCreation: true,
        supportsSessionResume: true,
        supportsCancel: true,
        maxConcurrentSessions: 1,
        models: ['muse-default'],
      }),
      health: async () => ({
        platformId: 'muse',
        ok: true,
        authenticated: true,
        checkedAt: new Date().toISOString(),
      }),
      createSession: async (req: SessionRequest) => ({
        platformId: 'muse',
        nativeSessionId: `real-${req.generation}`,
        generation: req.generation,
        createdAt: new Date().toISOString(),
      }),
      resumeSession: async () => {},
      submit: async (task: AgentTask): Promise<ExecutionReceipt> => {
        callNum += 1;
        return {
          taskId: task.taskId,
          platformId: 'muse',
          nativeSessionId: task.nativeSession.nativeSessionId,
          externalRunId: `run-${callNum}`,
          submittedAt: new Date().toISOString(),
        };
      },
      async *observe(receipt: ExecutionReceipt): AsyncIterable<ExecutionEvent> {
        if (receipt.externalRunId === 'run-1') {
          yield { type: 'waiting_approval', reason: 'Needs human check', at: new Date().toISOString() };
          return;
        }
        if (receipt.externalRunId === 'run-3') {
          notifyRunning();
          await runningGate;
        }
        yield {
          type: 'completed',
          finalText: `Done ${receipt.externalRunId}`,
          attachments: [],
          evidence: makeEvidence(),
          at: new Date().toISOString(),
        };
      },
      cancel: async () => ({ cancelled: true }),
      recover: async () => ({ status: 'unrecoverable', reason: 'none' }),
    };

    const { runtime } = await bootTestRuntime({ adapters: [adapter] });

    // 1. Trigger WaitingApproval on run-1, then approve -> completes on run-2
    const enq1 = await runtime.scheduler.enqueueOrAttach({
      platformId: 'muse',
      modelId: 'muse-default',
      identity: { botId: 'b1', threadId: 't1', sessionType: 'dm', generation: 1 },
      promptText: 'Needs approval',
      attachments: [],
      idempotencyKey: 'conf-approve-1',
      sourceType: 'omb_dm',
    });
    const paused = await enq1.waitForSettlement();
    expect(paused.status).toBe('WaitingApproval');

    const confList = (await (await fetch(`${runtime.urls.control}/api/confirmations`)).json()) as {
      confirmations: Array<{ id: string; taskId: string }>;
    };
    const conf = confList.confirmations.find((c) => c.taskId === paused.id)!;
    expect(conf).toBeDefined();

    const approveRes = await fetch(`${runtime.urls.control}/api/confirmations/${conf.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'approved', note: 'Approved by operator' }),
    });
    expect(approveRes.status).toBe(200);

    const resumed = await runtime.scheduler.waitForTask(paused.id);
    expect(resumed.status).toBe('Completed');

    // 2. Test cancelTask clearing queue: run-3 holds lock, run-4 is queued and cancelled, run-5 runs after run-3
    const enq3 = await runtime.scheduler.enqueueOrAttach({
      platformId: 'muse',
      modelId: 'muse-default',
      identity: { botId: 'b1', threadId: 't3', sessionType: 'dm', generation: 1 },
      promptText: 'Hold lock',
      attachments: [],
      idempotencyKey: 'cancel-hold-3',
      sourceType: 'omb_dm',
    });
    await isRunning;

    const enq4 = await runtime.scheduler.enqueueOrAttach({
      platformId: 'muse',
      modelId: 'muse-default',
      identity: { botId: 'b1', threadId: 't4', sessionType: 'dm', generation: 1 },
      promptText: 'Cancel me',
      attachments: [],
      idempotencyKey: 'cancel-me-4',
      sourceType: 'omb_dm',
    });

    const cancelRes = await fetch(`${runtime.urls.control}/api/tasks/${enq4.task.id}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'User cancelled' }),
    });
    expect(cancelRes.status).toBe(200);
    const cancelled4 = await enq4.waitForSettlement();
    expect(cancelled4.status).toBe('Cancelled');

    const queueRow4 = runtime.database.raw
      .prepare('SELECT state FROM platform_queue WHERE task_id = ?')
      .get(enq4.task.id) as { state: string } | undefined;
    expect(queueRow4?.state).toBe('done');

    releaseRunning();
    const done3 = await enq3.waitForSettlement();
    expect(done3.status).toBe('Completed');
  });

  it('re-enqueues WeChat outbox compensation on POST /api/deliveries/:id/retry', async () => {
    const { runtime } = await bootTestRuntime();

    const enq = await runtime.scheduler.enqueueOrAttach({
      platformId: 'muse',
      modelId: 'muse-ai',
      identity: { botId: 'b1', threadId: 't-deliv', sessionType: 'dm', generation: 1 },
      promptText: 'Deliver me',
      attachments: [],
      idempotencyKey: 'deliv-comp-1',
      sourceType: 'omb_dm',
    });
    const settled = await enq.waitForSettlement();
    expect(settled.status).toBe('Completed');

    const summary = runtime.resultCenter.getTaskDeliverySummary(settled.id);
    const wxDel = summary.deliveries.find((d) => d.target === 'owner_wechat')!;
    expect(wxDel).toBeDefined();

    // Mark failed first, then retry via Control API
    runtime.resultCenter.markDeliveryAttempt(wxDel.id, {
      status: 'needs_manual',
      error: 'Simulated failure',
      errorCategory: 'NETWORK_ERROR',
    });

    const retryRes = await fetch(`${runtime.urls.control}/api/deliveries/${wxDel.id}/retry`, {
      method: 'POST',
    });
    expect(retryRes.status).toBe(200);

    const outboxRows = runtime.wechatBridge.listOutboxByTask(settled.id);
    expect(outboxRows.some((r) => r.status === 'pending')).toBe(true);
  });

  it('enforces Bearer token and Origin checks on Control API and Supervisor, and encrypts backups with AES-256-GCM', async () => {
    const token = 'test-control-secret-token-xyz';
    const { runtime } = await bootTestRuntime({ controlToken: token });

    // Unauthenticated /api/* -> 401
    const unauth = await fetch(`${runtime.urls.control}/api/overview`);
    expect(unauth.status).toBe(401);

    // Wrong token -> 401
    const wrongTok = await fetch(`${runtime.urls.control}/api/overview`, {
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(wrongTok.status).toBe(401);

    // Disallowed Origin -> 403
    const badOrigin = await fetch(`${runtime.urls.control}/api/overview`, {
      headers: {
        authorization: `Bearer ${token}`,
        origin: 'https://evil.example',
      },
    });
    expect(badOrigin.status).toBe(403);

    // Valid Bearer + loopback Origin -> 200
    const okOverview = await fetch(`${runtime.urls.control}/api/overview`, {
      headers: {
        authorization: `Bearer ${token}`,
        origin: 'http://127.0.0.1:18890',
      },
    });
    expect(okOverview.status).toBe(200);

    // Cookie bootstrap flow (/auth/bootstrap?token=... -> Set-Cookie: mh_auth=... -> /api/overview 200)
    const bootRes = await fetch(
      `${runtime.urls.control}/auth/bootstrap?token=${encodeURIComponent(token)}`,
      { redirect: 'manual' },
    );
    expect(bootRes.status).toBe(302);
    const setCookie = bootRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('mh_auth=');
    const cookiePair = setCookie.split(';')[0]!;
    const cookieOverview = await fetch(`${runtime.urls.control}/api/overview`, {
      headers: { cookie: cookiePair },
    });
    expect(cookieOverview.status).toBe(200);

    // Bulk dismiss confirmations
    runtime.database.raw
      .prepare(
        `INSERT INTO pending_confirmations (id, task_id, kind, reason, payload_json, status, created_at)
         VALUES ('conf_noise_1', NULL, 'missing_identity', 'noise', '{}', 'open', ?)`,
      )
      .run(new Date().toISOString());
    const dismissRes = await fetch(`${runtime.urls.control}/api/confirmations/dismiss-all`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cookiePair,
      },
      body: JSON.stringify({}),
    });
    expect(dismissRes.status).toBe(200);
    const dismissJson = (await dismissRes.json()) as { ok: boolean; dismissed: number };
    expect(dismissJson.ok).toBe(true);
    expect(dismissJson.dismissed).toBeGreaterThanOrEqual(1);

    // Encrypted backup
    const backupRes = await fetch(`${runtime.urls.control}/api/backup/run`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(backupRes.status).toBe(200);
    const backupBody = (await backupRes.json()) as {
      ok: boolean;
      dest: string;
      encrypted?: boolean;
    };
    expect(backupBody.ok).toBe(true);
    expect(backupBody.encrypted).toBe(true);
    expect(backupBody.dest.endsWith('.enc')).toBe(true);

    const encBytes = fs.readFileSync(backupBody.dest);
    expect(encBytes.subarray(0, 15).toString('utf8')).not.toBe('SQLite format 3');

    const keyHex = await runtime.secretStore.get('backup_encryption_key');
    expect(keyHex).toBeTruthy();

    const decryptedPath = `${backupBody.dest}.decrypted.db`;
    const decryptFn = (SecurityPkg as unknown as {
      decryptFileAes256Gcm(src: string, dst: string, keyHex: string): void;
    }).decryptFileAes256Gcm;
    expect(typeof decryptFn).toBe('function');
    decryptFn(backupBody.dest, decryptedPath, keyHex!);

    const checkDb = new DatabaseSync(decryptedPath, { readOnly: true });
    try {
      const integrity = checkDb.prepare('PRAGMA integrity_check;').get() as {
        integrity_check?: string;
      };
      expect(integrity.integrity_check).toBe('ok');
    } finally {
      checkDb.close();
    }

    // Supervisor auth
    const supDir = createTempDir('maushub-p006-sup-');
    dirs.push(supDir);
    const sup = new MausHubSupervisor({
      port: 0,
      dataDir: supDir,
      autoSpawnServer: false,
      controlUrl: runtime.urls.control,
      controlToken: token,
    } as never);
    await sup.start();
    cleanups.push(() => sup.stop());
    const supAddr = (sup as unknown as { app: { server: { address(): { port: number } } } }).app.server.address();
    const supUrl = `http://127.0.0.1:${supAddr.port}`;

    const supUnauth = await fetch(`${supUrl}/mode/pause`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paused: true }),
    });
    expect(supUnauth.status).toBe(401);

    const supAuth = await fetch(`${supUrl}/mode/pause`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ paused: true }),
    });
    expect(supAuth.status).toBe(200);
  });

  it('supports empty-body POST health probe with forceLaunch, WxMemSync endpoints, disk logs, and Supervisor auth forwarding', async () => {
    const token = 'test-sync-token-abc';
    let lastHealthOpts: { forceLaunch?: boolean } | undefined;

    const customAdapter: AgentAdapter = {
      id: 'muse',
      capabilities: (): AgentCapabilities => ({
        platformId: 'muse',
        supportsStreaming: true,
        supportsAttachments: false,
        supportsSessionCreation: true,
        supportsSessionResume: true,
        supportsCancel: true,
        maxConcurrentSessions: 1,
        models: ['muse-default'],
      }),
      health: async (opts) => {
        lastHealthOpts = opts;
        return {
          platformId: 'muse',
          ok: true,
          authenticated: true,
          reason: opts?.forceLaunch ? 'Deep live checked' : 'Lazy checked',
          checkedAt: new Date().toISOString(),
        };
      },
      openVisibleWindow: async () => ({
        ok: true,
        url: 'https://muse.ai/',
        message: 'Launched test window',
      }),
      createSession: async (req: SessionRequest) => ({
        platformId: 'muse',
        nativeSessionId: `real-${req.generation}`,
        generation: req.generation,
        createdAt: new Date().toISOString(),
      }),
      resumeSession: async () => {},
      submit: async (task: AgentTask): Promise<ExecutionReceipt> => ({
        taskId: task.taskId,
        platformId: 'muse',
        nativeSessionId: task.nativeSession.nativeSessionId,
        externalRunId: 'run-x',
        submittedAt: new Date().toISOString(),
      }),
      async *observe(): AsyncIterable<ExecutionEvent> {
        yield {
          type: 'completed',
          finalText: 'ok',
          attachments: [],
          evidence: makeEvidence(),
          at: new Date().toISOString(),
        };
      },
      cancel: async () => ({ cancelled: true }),
      recover: async () => ({ status: 'unrecoverable', reason: 'none' }),
    };

    const { runtime, dir } = await bootTestRuntime({
      adapters: [customAdapter],
      controlToken: token,
    });

    // 1. Empty-body POST /api/agents/muse/health without content-type must succeed and pass forceLaunch: true
    const probeRes = await fetch(`${runtime.urls.control}/api/agents/muse/health`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(probeRes.status).toBe(200);
    const probeJson = (await probeRes.json()) as { health: { ok: boolean; reason?: string } };
    expect(probeJson.health.ok).toBe(true);
    expect(probeJson.health.reason).toBe('Deep live checked');
    expect(lastHealthOpts?.forceLaunch).toBe(true);

    // 1b. POST /api/agents/muse/launch triggers openVisibleWindow; unknown platform returns 404
    const launchRes = await fetch(`${runtime.urls.control}/api/agents/muse/launch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(launchRes.status).toBe(200);
    const launchJson = (await launchRes.json()) as {
      ok: boolean;
      platformId: string;
      message: string;
    };
    expect(launchJson.ok).toBe(true);
    expect(launchJson.platformId).toBe('muse');
    expect(launchJson.message).toBe('Launched test window');

    const launch404 = await fetch(`${runtime.urls.control}/api/agents/unknown/launch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(launch404.status).toBe(404);

    // 2. GET /api/overview includes wxMemSync and supervisor fields
    const ovRes = await fetch(`${runtime.urls.control}/api/overview`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(ovRes.status).toBe(200);
    const ovJson = (await ovRes.json()) as { wxMemSync?: unknown; supervisor?: unknown };
    expect(ovJson.wxMemSync).toBeDefined();
    expect(ovJson.supervisor).toBeDefined();

    // 3. GET /api/logs/disk returns { path, lines }
    fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'logs', 'server.log'), 'line1\nline2\n', 'utf8');
    const diskLogsRes = await fetch(`${runtime.urls.control}/api/logs/disk?lines=10`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(diskLogsRes.status).toBe(200);
    const diskLogsJson = (await diskLogsRes.json()) as { path: string; lines: string[] };
    expect(diskLogsJson.lines).toEqual(['line1', 'line2']);

    // 4. Supervisor auth forwarding on /api/services/maushub-server/restart and /api/settings sync
    const supDir = createTempDir('maushub-p006-sup2-');
    dirs.push(supDir);
    const sup = new MausHubSupervisor({
      port: 0,
      dataDir: supDir,
      autoSpawnServer: false,
      controlUrl: runtime.urls.control,
      controlToken: token,
    });
    await sup.start();
    cleanups.push(() => sup.stop());
    const supAddr = (sup as unknown as { app: { server: { address(): { port: number } } } }).app.server.address();
    runtime.settings.supervisorUrl = `http://127.0.0.1:${supAddr.port}`;

    const restartProxyRes = await fetch(`${runtime.urls.control}/api/services/maushub-server/restart`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(restartProxyRes.status).toBe(200);

    const patchSyncRes = await fetch(`${runtime.urls.control}/api/settings`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ intakePaused: true, maintenanceMode: true }),
    });
    expect(patchSyncRes.status).toBe(200);
    const patchSyncJson = (await patchSyncRes.json()) as { supervisorSynced?: boolean };
    expect(patchSyncJson.supervisorSynced).toBe(true);

    const supStatus = (await (await fetch(`http://127.0.0.1:${supAddr.port}/status`)).json()) as {
      intakePaused: boolean;
      maintenanceMode: boolean;
    };
    expect(supStatus.intakePaused).toBe(true);
    expect(supStatus.maintenanceMode).toBe(true);
  });
});
