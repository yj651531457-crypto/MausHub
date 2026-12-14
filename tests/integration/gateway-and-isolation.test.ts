import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { SimulatedAgentAdapter } from '@maushub/adapter-example';
import { MausHubError } from '@maushub/contracts';
import { OmbDataReader } from '@maushub/openmausbot';
import { createMausHubRuntime, type MausHubRuntime } from '@maushub/server';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createSyntheticOmbFixtureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });

  const reg = new DatabaseSync(path.join(dir, 'registry.db'));
  reg.exec(`
    CREATE TABLE threads (
      thread_id TEXT PRIMARY KEY,
      owner_kind TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      record TEXT NOT NULL
    );
    INSERT INTO threads VALUES ('dm-1', 'bot', 'bot-yb', '{}');
    INSERT INTO threads VALUES ('dm-2', 'bot', 'bot-yb', '{}');
    INSERT INTO threads VALUES ('grp-wb', 'group', 'group-alpha', '{}');
    INSERT INTO threads VALUES ('dm-wb', 'bot', 'bot-wb', '{}');
  `);
  reg.close();

  const msg = new DatabaseSync(path.join(dir, 'messages.db'));
  msg.exec(`
    CREATE TABLE messages (
      thread_id TEXT NOT NULL,
      id TEXT NOT NULL,
      at INTEGER NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT,
      json TEXT NOT NULL,
      PRIMARY KEY (thread_id, id)
    );
    INSERT INTO messages VALUES ('dm-1', 'm1', 100, 'user', 'text', 'DM-1 prompt', '{}');
    INSERT INTO messages VALUES ('dm-2', 'm2', 100, 'user', 'text', 'DM-2 prompt', '{}');
    INSERT INTO messages VALUES ('grp-wb', 'm3', 100, 'user', 'text', 'Group mention task', '{"roomRequest":{"id":"rr-1","phase":"ask"}}');
    INSERT INTO messages VALUES ('dm-wb', 'm4', 100, 'user', 'text', 'DM WorkBuddy task', '{}');
  `);
  msg.close();

  const rt = new DatabaseSync(path.join(dir, 'runtime.db'));
  rt.exec(`
    CREATE TABLE assignments (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      requester_thread_id TEXT,
      assignee_bot_id TEXT NOT NULL,
      assignee_thread_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      json TEXT NOT NULL
    );
  `);
  rt.close();

  return dir;
}

async function postChat(
  baseUrl: string,
  model: string,
  content: string,
  headers: Record<string, string>,
  stream = false,
) {
  return fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({
      model,
      stream,
      messages: [{ role: 'user', content }],
    }),
  });
}

describe('MausHub Gateway, Isolation & P0 Acceptance Tests (T01-T24)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function bootRuntime(opts: {
    muse?: SimulatedAgentAdapter;
    yuanbao?: SimulatedAgentAdapter;
    workbuddy?: SimulatedAgentAdapter;
    ombDataDir?: string;
    heartbeatIntervalMs?: number;
    allowDirectUnverifiedTestMode?: boolean;
  } = {}) {
    const dataDir = createTempDir('maushub-int-');
    const muse = opts.muse ?? new SimulatedAgentAdapter({ platformId: 'muse', defaultDelayMs: 10 });
    const yuanbao =
      opts.yuanbao ?? new SimulatedAgentAdapter({ platformId: 'yuanbao', defaultDelayMs: 10 });
    const workbuddy =
      opts.workbuddy ?? new SimulatedAgentAdapter({ platformId: 'workbuddy', defaultDelayMs: 10 });

    const runtime: MausHubRuntime = createMausHubRuntime({
      dataDir,
      ombDataDir: opts.ombDataDir,
      adapters: [muse, yuanbao, workbuddy],
      ports: { control: 0, muse: 0, yuanbao: 0, workbuddy: 0 },
      heartbeatIntervalMs: opts.heartbeatIntervalMs ?? 50,
      allowDirectUnverifiedTestMode: opts.allowDirectUnverifiedTestMode ?? true,
    });
    await runtime.start();
    cleanups.push(async () => {
      await runtime.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    return { runtime, muse, yuanbao, workbuddy, dataDir };
  }

  it('T01 & T02: isolates two DMs on Yuanbao and serializes group+DM on WorkBuddy without cross-pollution', async () => {
    const ombDir = createSyntheticOmbFixtureDir(createTempDir('maushub-omb-'));
    cleanups.push(() => fs.rmSync(ombDir, { recursive: true, force: true }));

    const workbuddy = new SimulatedAgentAdapter({ platformId: 'workbuddy', defaultDelayMs: 40 });
    const { runtime, yuanbao } = await bootRuntime({ ombDataDir: ombDir, workbuddy });

    // T01: two DMs simultaneously to Yuanbao
    const [r1, r2] = await Promise.all([
      postChat(runtime.urls.yuanbao, 'yuanbao-auto', 'DM-1 prompt', {
        'x-omb-thread': 'dm-1',
        'x-omb-bot': 'bot-yb',
        'x-omb-turn': 'turn-dm1',
        'x-omb-instance': 'yuanbao',
      }),
      postChat(runtime.urls.yuanbao, 'yuanbao-auto', 'DM-2 prompt', {
        'x-omb-thread': 'dm-2',
        'x-omb-bot': 'bot-yb',
        'x-omb-turn': 'turn-dm2',
        'x-omb-instance': 'yuanbao',
      }),
    ]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const j1 = (await r1.json()) as { choices: Array<{ message: { content: string } }> };
    const j2 = (await r2.json()) as { choices: Array<{ message: { content: string } }> };
    expect(j1.choices[0]?.message.content).toContain('DM-1 prompt');
    expect(j2.choices[0]?.message.content).toContain('DM-2 prompt');
    expect(yuanbao.sessions.size).toBe(2);

    // T02: group + DM simultaneously to WorkBuddy -> serialized (maxObservedConcurrency === 1)
    const [w1, w2] = await Promise.all([
      postChat(runtime.urls.workbuddy, 'workbuddy-auto', 'Group mention task', {
        'x-omb-thread': 'grp-wb',
        'x-omb-bot': 'bot-wb',
        'x-omb-turn': 'turn-grp',
        'x-omb-instance': 'workbuddy',
      }),
      postChat(runtime.urls.workbuddy, 'workbuddy-auto', 'DM WorkBuddy task', {
        'x-omb-thread': 'dm-wb',
        'x-omb-bot': 'bot-wb',
        'x-omb-turn': 'turn-dmwb',
        'x-omb-instance': 'workbuddy',
      }),
    ]);

    expect(w1.status).toBe(200);
    expect(w2.status).toBe(200);
    expect(workbuddy.getMaxObservedConcurrency()).toBe(1);
    expect(workbuddy.sessions.size).toBe(2);
  });

  it('T03 & T04: runs 3 platforms in parallel on separate ports and executes 10 same-platform tasks in strict FIFO', async () => {
    const muse = new SimulatedAgentAdapter({ platformId: 'muse', defaultDelayMs: 120 });
    const yuanbao = new SimulatedAgentAdapter({ platformId: 'yuanbao', defaultDelayMs: 120 });
    const workbuddy = new SimulatedAgentAdapter({ platformId: 'workbuddy', defaultDelayMs: 120 });
    const { runtime } = await bootRuntime({ muse, yuanbao, workbuddy });

    const t0 = Date.now();
    const [mRes, yRes, wRes] = await Promise.all([
      postChat(runtime.urls.muse, 'muse-ai', 'parallel muse', {
        'x-omb-thread': 'p-m',
        'x-omb-bot': 'b-m',
        'x-omb-turn': 't-m',
        'x-omb-instance': 'muse',
      }),
      postChat(runtime.urls.yuanbao, 'yuanbao-fast', 'parallel yuanbao', {
        'x-omb-thread': 'p-y',
        'x-omb-bot': 'b-y',
        'x-omb-turn': 't-y',
        'x-omb-instance': 'yuanbao',
      }),
      postChat(runtime.urls.workbuddy, 'wb-hy4', 'parallel wb', {
        'x-omb-thread': 'p-w',
        'x-omb-bot': 'b-w',
        'x-omb-turn': 't-w',
        'x-omb-instance': 'workbuddy',
      }),
    ]);
    const elapsed = Date.now() - t0;
    expect(mRes.status).toBe(200);
    expect(yRes.status).toBe(200);
    expect(wRes.status).toBe(200);
    expect(elapsed).toBeLessThan(330);

    // T04: 10 sequential requests on Muse
    const fastMuse = new SimulatedAgentAdapter({ platformId: 'muse', defaultDelayMs: 5 });
    const r2 = await bootRuntime({ muse: fastMuse });
    const seqPromises = Array.from({ length: 10 }, (_, idx) =>
      postChat(r2.runtime.urls.muse, 'muse-ai', `seq-${idx}`, {
        'x-omb-thread': 'seq-thread',
        'x-omb-bot': 'b-m',
        'x-omb-turn': `turn-${idx}`,
        'x-omb-instance': 'muse',
      }),
    );
    const seqResponses = await Promise.all(seqPromises);
    for (const res of seqResponses) {
      expect(res.status).toBe(200);
    }
    expect(fastMuse.getMaxObservedConcurrency()).toBe(1);
    const hist = fastMuse.getSessionPromptHistory('muse_ns_1');
    expect(hist).toEqual(Array.from({ length: 10 }, (_, i) => `seq-${i}`));
  });

  it('T05 & T07: SSE keeps alive with heartbeats during long/paused tasks and never emits premature stop', async () => {
    const workbuddy = new SimulatedAgentAdapter({
      platformId: 'workbuddy',
      defaultDelayMs: 60,
      behaviorForTask: (task) =>
        task.promptText.includes('incomplete')
          ? { forceIncompleteEvidence: true }
          : { pauseMs: 100 },
    });
    const { runtime } = await bootRuntime({ workbuddy, heartbeatIntervalMs: 35 });

    const sseRes = await postChat(
      runtime.urls.workbuddy,
      'workbuddy-auto',
      'long paused task',
      {
        'x-omb-thread': 'sse-thread',
        'x-omb-bot': 'b-wb',
        'x-omb-turn': 'turn-sse-1',
        'x-omb-instance': 'workbuddy',
      },
      true,
    );
    expect(sseRes.status).toBe(200);
    const rawSse = await sseRes.text();
    expect(rawSse).toContain(': heartbeat');
    expect(rawSse).toContain('"finish_reason":"stop"');
    expect(rawSse).toContain('data: [DONE]');

    // Incomplete evidence must NOT emit stop or [DONE]
    const badRes = await postChat(
      runtime.urls.workbuddy,
      'workbuddy-auto',
      'incomplete task',
      {
        'x-omb-thread': 'sse-thread',
        'x-omb-bot': 'b-wb',
        'x-omb-turn': 'turn-sse-2',
        'x-omb-instance': 'workbuddy',
      },
      true,
    );
    const badSse = await badRes.text();
    expect(badSse).not.toContain('"finish_reason":"stop"');
    expect(badSse).not.toContain('data: [DONE]');
    expect(badSse).toContain('CONFIRMATION_REQUIRED');
  });

  it('T12: /new advances session generation so old tasks never overwrite new generation', async () => {
    const yuanbao = new SimulatedAgentAdapter({
      platformId: 'yuanbao',
      defaultDelayMs: 100,
    });
    const { runtime } = await bootRuntime({ yuanbao });

    const inFlight = postChat(runtime.urls.yuanbao, 'yuanbao-auto', 'gen1 prompt', {
      'x-omb-thread': 'gen-thread',
      'x-omb-bot': 'b-yb',
      'x-omb-turn': 'turn-g1',
      'x-omb-instance': 'yuanbao',
    });

    // Wait briefly so gen1 binding is created & running, then send /new
    await new Promise((r) => setTimeout(r, 25));
    const resetRes = await postChat(runtime.urls.yuanbao, 'yuanbao-auto', '/new', {
      'x-omb-thread': 'gen-thread',
      'x-omb-bot': 'b-yb',
      'x-omb-turn': 'turn-new',
      'x-omb-instance': 'yuanbao',
    });
    expect(resetRes.status).toBe(200);

    const gen1Done = await inFlight;
    expect(gen1Done.status).toBe(200);

    const gen2Res = await postChat(runtime.urls.yuanbao, 'yuanbao-auto', 'gen2 prompt', {
      'x-omb-thread': 'gen-thread',
      'x-omb-bot': 'b-yb',
      'x-omb-turn': 'turn-g2',
      'x-omb-instance': 'yuanbao',
    });
    expect(gen2Res.status).toBe(200);
    const j2 = (await gen2Res.json()) as { choices: Array<{ message: { content: string } }> };
    expect(j2.choices[0]?.message.content).toContain('yuanbao_ns_2');

    // Also verify WeChatBridgeCore generation guard
    const newGen = runtime.wechatBridge.handleNewCommand('wx-chan-1');
    expect(newGen).toBe(2);
    expect(runtime.wechatBridge.canBindReplyToGeneration('wx-chan-1', 1)).toBe(false);
    expect(runtime.wechatBridge.canBindReplyToGeneration('wx-chan-1', 2)).toBe(true);
  });

  it('T06, T15, T16: WeChat transactional inbox/outbox, progress + final separation, and quota retry', async () => {
    const { runtime } = await bootRuntime();
    const wx = runtime.wechatBridge;

    // Default push-context auto-append must be false
    expect(wx.autoAppendPushContext).toBe(false);

    // T06: atomic cursor + inbox ingest (owner accepted, non-owner ignored)
    const ing = wx.ingestMessages(
      'wx-main',
      [
        {
          externalMsgId: 'wxm-1',
          channelId: 'wx-main',
          senderId: 'owner@im.wechat',
          text: 'Owner msg',
        },
        {
          externalMsgId: 'wxm-2',
          channelId: 'wx-main',
          senderId: 'stranger@im.wechat',
          text: 'Stranger msg',
        },
      ],
      'cursor-42',
    );
    expect(ing).toEqual({ accepted: 1, ignored: 1, deduplicated: 0 });
    expect(wx.getChannelState('wx-main').cursor).toBe('cursor-42');
    expect(wx.listPendingInbox().length).toBe(1);

    // T16: progress message does NOT skip final reply
    wx.enqueueProgress('task-x', 'owner@im.wechat', '正在处理...', 'step1');
    const finalId = wx.enqueueFinalReply('task-x', 'owner@im.wechat', '最终完整答案');

    const sent: string[] = [];
    const flush1 = await wx.flushOutbox(async (req) => {
      sent.push(`${req.kind}:${req.text}`);
    });
    expect(flush1).toEqual({ delivered: 2, deferred: 0, failed: 0 });
    expect(sent).toEqual(['progress:正在处理...', 'final:最终完整答案']);
    expect(wx.getOutboxItem(finalId)?.status).toBe('delivered');

    // T15: quota exceeded preserves outbox item and retries later
    const quotaId = wx.enqueueFinalReply('task-quota', 'owner@im.wechat', '配额受限消息');
    let failQuota = true;
    const tNow = new Date('2026-12-14T12:00:00Z');
    const flush2 = await wx.flushOutbox(async () => {
      if (failQuota) {
        throw new MausHubError({
          category: 'QUOTA_EXCEEDED',
          component: 'iLink',
          message: 'Daily quota exceeded',
          retryable: true,
        });
      }
    }, tNow);
    expect(flush2).toEqual({ delivered: 0, deferred: 1, failed: 0 });
    expect(wx.getOutboxItem(quotaId)?.status).toBe('pending');
    expect(wx.getOutboxItem(quotaId)?.lastErrorCategory).toBe('QUOTA_EXCEEDED');

    failQuota = false;
    const flush3 = await wx.flushOutbox(
      async () => {},
      new Date(tNow.getTime() + 120_000),
    );
    expect(flush3).toEqual({ delivered: 1, deferred: 0, failed: 0 });
    expect(wx.getOutboxItem(quotaId)?.status).toBe('delivered');
  });

  it('T17, T18, T19, T21, T22, T24: auth expiry, model unavailable, CLI auth failure preservation, dedup, session drift, dual delivery', async () => {
    const muse = new SimulatedAgentAdapter({
      platformId: 'muse',
      defaultDelayMs: 5,
      behaviorForTask: (task) => {
        if (task.promptText.includes('auth-err')) return { forceAuthExpired: true };
        if (task.promptText.includes('drift-err')) return { forceSessionDrift: 'hijacked_session_99' };
        return {};
      },
    });
    const { runtime } = await bootRuntime({ muse });

    // T18: model unavailable
    const badModel = await postChat(runtime.urls.muse, 'gemini-4-hydrogen', 'hello', {
      'x-omb-thread': 't18',
      'x-omb-bot': 'b1',
      'x-omb-turn': 'turn18',
      'x-omb-instance': 'muse',
    });
    expect(badModel.status).toBe(404);
    const badModelJson = (await badModel.json()) as { error: { code: string } };
    expect(badModelJson.error.code).toBe('MODEL_UNAVAILABLE');

    // T17: auth expired -> HTTP 401, never stop
    const authRes = await postChat(runtime.urls.muse, 'muse-ai', 'auth-err', {
      'x-omb-thread': 't17',
      'x-omb-bot': 'b1',
      'x-omb-turn': 'turn17',
      'x-omb-instance': 'muse',
    });
    expect(authRes.status).toBe(401);
    const authJson = (await authRes.json()) as { error: { code: string } };
    expect(authJson.error.code).toBe('AUTH_EXPIRED');

    // T22: session drift -> HTTP 409 + pending_confirmations
    const driftRes = await postChat(runtime.urls.muse, 'muse-ai', 'drift-err', {
      'x-omb-thread': 't22',
      'x-omb-bot': 'b1',
      'x-omb-turn': 'turn22',
      'x-omb-instance': 'muse',
    });
    expect(driftRes.status).toBe(409);
    const confRes = await fetch(`${runtime.urls.control}/api/confirmations`);
    const confJson = (await confRes.json()) as { confirmations: Array<{ kind: string }> };
    expect(confJson.confirmations.some((c) => c.kind === 'session_drift')).toBe(true);

    // T21: duplicate turn ID executes adapter.submit() only once
    const submitsBefore = muse.getSubmitCount();
    const [d1, d2] = await Promise.all([
      postChat(runtime.urls.muse, 'muse-ai', 'dedup-me', {
        'x-omb-thread': 't21',
        'x-omb-bot': 'b1',
        'x-omb-turn': 'turn-same',
        'x-omb-instance': 'muse',
      }),
      postChat(runtime.urls.muse, 'muse-ai', 'dedup-me', {
        'x-omb-thread': 't21',
        'x-omb-bot': 'b1',
        'x-omb-turn': 'turn-same',
        'x-omb-instance': 'muse',
      }),
    ]);
    expect(d1.status).toBe(200);
    expect(d2.status).toBe(200);
    expect(muse.getSubmitCount() - submitsBefore).toBe(1);

    // T19 & T24: dual delivery & result preservation on OMB failure
    const tasksList = runtime.stateMachine.listTasks(10);
    const completedTask = tasksList.find((t) => t.ombTurnId === 'turn-same')!;
    const summary = runtime.resultCenter.getTaskDeliverySummary(completedTask.id);
    expect(summary.result?.finalText).toContain('dedup-me');
    const ombDel = summary.deliveries.find((d) => d.target === 'omb_origin')!;
    const wxDel = summary.deliveries.find((d) => d.target === 'owner_wechat')!;
    expect(ombDel.status).toBe('delivered');
    expect(wxDel.status).toBe('pending');

    // Simulate OMB archive failure (T19) while owner_wechat succeeds independently
    runtime.resultCenter.markDeliveryAttempt(ombDel.id, {
      status: 'failed',
      error: 'CLI auth expired',
      errorCategory: 'AUTH_EXPIRED',
    });
    runtime.resultCenter.markDeliveryAttempt(wxDel.id, { status: 'delivered' });

    const updatedSummary = runtime.resultCenter.getTaskDeliverySummary(completedTask.id);
    expect(updatedSummary.result?.finalText).toContain('dedup-me');
    expect(updatedSummary.deliveries.find((d) => d.target === 'omb_origin')?.status).toBe('failed');
    expect(updatedSummary.deliveries.find((d) => d.target === 'owner_wechat')?.status).toBe('delivered');

    // Control API health check
    const healthRes = await fetch(`${runtime.urls.control}/api/health`);
    expect(healthRes.status).toBe(200);
  });

  it('T20: checks OMB schema compatibility on synthetic fixture and live read-only D:\\OpenMausBot\\omb-data', () => {
    const ombDir = createSyntheticOmbFixtureDir(createTempDir('maushub-compat-'));
    cleanups.push(() => fs.rmSync(ombDir, { recursive: true, force: true }));

    const okReader = new OmbDataReader(ombDir);
    expect(okReader.checkCompatibility().compatible).toBe(true);

    const brokenDir = createTempDir('maushub-broken-omb-');
    cleanups.push(() => fs.rmSync(brokenDir, { recursive: true, force: true }));
    expect(new OmbDataReader(brokenDir).checkCompatibility().compatible).toBe(false);

    if (fs.existsSync('D:\\OpenMausBot\\omb-data\\registry.db')) {
      const liveReport = new OmbDataReader('D:\\OpenMausBot\\omb-data').checkCompatibility();
      expect(liveReport.compatible).toBe(true);
    }
  });
});
