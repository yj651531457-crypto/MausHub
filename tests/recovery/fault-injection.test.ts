import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SimulatedAgentAdapter } from '@maushub/adapter-example';
import { platformQueue } from '@maushub/database';
import { createMausHubRuntime, type MausHubRuntime } from '@maushub/server';

describe('Fault Injection, Disconnect & Crash Recovery (T13 & T14)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('T13: mid-SSE client disconnect does not cancel task and reconnect re-attaches without duplicate submit', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maushub-t13-'));
    const yuanbao = new SimulatedAgentAdapter({ platformId: 'yuanbao', defaultDelayMs: 180 });
    const runtime = createMausHubRuntime({
      dataDir,
      adapters: [
        new SimulatedAgentAdapter({ platformId: 'muse' }),
        yuanbao,
        new SimulatedAgentAdapter({ platformId: 'workbuddy' }),
      ],
      ports: { control: 0, muse: 0, yuanbao: 0, workbuddy: 0 },
      heartbeatIntervalMs: 30,
      allowDirectUnverifiedTestMode: true,
    });
    await runtime.start();
    cleanups.push(async () => {
      await runtime.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const controller = new AbortController();
    const headers = {
      'content-type': 'application/json',
      'x-omb-thread': 't13-thread',
      'x-omb-bot': 'b-yb',
      'x-omb-turn': 'turn-t13',
      'x-omb-instance': 'yuanbao',
    };

    const req1 = fetch(`${runtime.urls.yuanbao}/v1/chat/completions`, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: 'yuanbao-auto',
        stream: true,
        messages: [{ role: 'user', content: 'long task before disconnect' }],
      }),
    }).catch(() => null);

    // Wait until task is submitted and running, then abort connection
    await new Promise((r) => setTimeout(r, 50));
    controller.abort();
    await req1;

    expect(yuanbao.getSubmitCount()).toBe(1);

    // Reconnect with the exact same turn idempotency headers -> attaches cleanly without re-submitting!
    const req2 = await fetch(`${runtime.urls.yuanbao}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'yuanbao-auto',
        stream: false,
        messages: [{ role: 'user', content: 'long task before disconnect' }],
      }),
    });
    expect(req2.status).toBe(200);
    const body2 = (await req2.json()) as { choices: Array<{ message: { content: string } }> };
    expect(body2.choices[0]?.message.content).toContain('long task before disconnect');
    expect(yuanbao.getSubmitCount()).toBe(1);
  });

  it('T14: crash recovery recovers completed/resumable/queued tasks, suspends unrecoverable tasks, and preserves WeChat inbox/outbox', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maushub-t14-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    // Phase A: Boot Runtime A, create tasks & WeChat state, then abruptly close DB
    const museA = new SimulatedAgentAdapter({ platformId: 'muse', defaultDelayMs: 5 });
    const runtimeA: MausHubRuntime = createMausHubRuntime({
      dataDir,
      adapters: [
        museA,
        new SimulatedAgentAdapter({ platformId: 'yuanbao' }),
        new SimulatedAgentAdapter({ platformId: 'workbuddy' }),
      ],
      ports: { control: 0, muse: 0, yuanbao: 0, workbuddy: 0 },
      allowDirectUnverifiedTestMode: true,
    });
    await runtimeA.start();

    const b1 = await runtimeA.sessionManager.resolveOrBindSession(
      'muse',
      { botId: 'b1', threadId: 'rec-1', sessionType: 'dm', generation: 1 },
      museA,
    );

    const tCompleted = runtimeA.stateMachine.createTask({
      idempotencyKey: 'rec:completed',
      platformId: 'muse',
      modelId: 'muse-ai',
      bindingId: b1.id,
      bindingGeneration: 1,
      sourceType: 'omb_dm',
      ombThreadId: 'rec-1',
      ombBotId: 'b1',
      ombTurnId: 'rec-1',
      ombInstanceId: 'muse',
      promptText: 'completed before crash',
      attachments: [],
    }).task;
    runtimeA.stateMachine.transition(tCompleted.id, 'Running');
    runtimeA.stateMachine.saveReceipt(
      tCompleted.id,
      JSON.stringify({
        taskId: tCompleted.id,
        platformId: 'muse',
        nativeSessionId: b1.nativeSession!.nativeSessionId,
        externalRunId: 'run-rec-completed',
        submittedAt: new Date().toISOString(),
      }),
    );

    const tResume = runtimeA.stateMachine.createTask({
      idempotencyKey: 'rec:resume',
      platformId: 'muse',
      modelId: 'muse-ai',
      bindingId: b1.id,
      bindingGeneration: 1,
      sourceType: 'omb_dm',
      ombThreadId: 'rec-1',
      ombBotId: 'b1',
      ombTurnId: 'rec-2',
      ombInstanceId: 'muse',
      promptText: 'resume after crash',
      attachments: [],
    }).task;
    runtimeA.stateMachine.transition(tResume.id, 'Running');
    runtimeA.stateMachine.saveReceipt(
      tResume.id,
      JSON.stringify({
        taskId: tResume.id,
        platformId: 'muse',
        nativeSessionId: b1.nativeSession!.nativeSessionId,
        externalRunId: 'run-rec-resume',
        submittedAt: new Date().toISOString(),
      }),
    );

    const tUnrec = runtimeA.stateMachine.createTask({
      idempotencyKey: 'rec:unrec',
      platformId: 'muse',
      modelId: 'muse-ai',
      bindingId: b1.id,
      bindingGeneration: 1,
      sourceType: 'omb_dm',
      ombThreadId: 'rec-1',
      ombBotId: 'b1',
      ombTurnId: 'rec-3',
      ombInstanceId: 'muse',
      promptText: 'unrecoverable after crash',
      attachments: [],
    }).task;
    runtimeA.stateMachine.transition(tUnrec.id, 'Running');
    runtimeA.stateMachine.saveReceipt(
      tUnrec.id,
      JSON.stringify({
        taskId: tUnrec.id,
        platformId: 'muse',
        nativeSessionId: b1.nativeSession!.nativeSessionId,
        externalRunId: 'run-rec-unrec',
        submittedAt: new Date().toISOString(),
      }),
    );

    // Also insert a Queued task directly into tasks + platform_queue before crash
    const tQueuedTask = runtimeA.stateMachine.createTask({
      idempotencyKey: 'rec:queued',
      platformId: 'muse',
      modelId: 'muse-ai',
      bindingId: b1.id,
      bindingGeneration: 1,
      sourceType: 'omb_dm',
      ombThreadId: 'rec-1',
      ombBotId: 'b1',
      ombTurnId: 'rec-q',
      ombInstanceId: 'muse',
      promptText: 'queued task',
      attachments: [],
    }).task;
    runtimeA.database.db
      .insert(platformQueue)
      .values({
        taskId: tQueuedTask.id,
        platformId: 'muse',
        state: 'queued',
        leasedAt: null,
        createdAt: new Date().toISOString(),
      })
      .run();

    runtimeA.wechatBridge.ingestMessages(
      'wx-rec',
      [
        {
          externalMsgId: 'wx-rec-1',
          channelId: 'wx-rec',
          senderId: 'owner@im.wechat',
          text: 'survives crash',
        },
      ],
      'cur-99',
    );
    runtimeA.wechatBridge.enqueueFinalReply('task-wx-rec', 'owner@im.wechat', 'unsent before crash');

    // Simulate abrupt crash
    await runtimeA.stop();

    // Phase B: Boot Runtime B on the exact same dataDir
    const museB = new SimulatedAgentAdapter({
      platformId: 'muse',
      defaultDelayMs: 10,
      recoverBehavior: (receipt) => {
        if (receipt.externalRunId === 'run-rec-completed') return { recoverMode: 'completed' };
        if (receipt.externalRunId === 'run-rec-resume') return { recoverMode: 'resume', delayMs: 20 };
        return { recoverMode: 'unrecoverable' };
      },
    });

    const runtimeB = createMausHubRuntime({
      dataDir,
      adapters: [
        museB,
        new SimulatedAgentAdapter({ platformId: 'yuanbao' }),
        new SimulatedAgentAdapter({ platformId: 'workbuddy' }),
      ],
      ports: { control: 0, muse: 0, yuanbao: 0, workbuddy: 0 },
      allowDirectUnverifiedTestMode: true,
    });
    cleanups.push(() => runtimeB.stop());
    await runtimeB.start();

    // Wait briefly for resumed & queued tasks to settle
    const settledResume = await runtimeB.scheduler.waitForTask(tResume.id);
    const settledQueued = await runtimeB.scheduler.waitForTask(tQueuedTask.id);

    expect(runtimeB.stateMachine.getTask(tCompleted.id)?.status).toBe('Completed');
    expect(runtimeB.resultCenter.getResult(tCompleted.id)?.finalText).toContain('recovered-completion');
    expect(settledResume.status).toBe('Completed');
    expect(settledQueued.status).toBe('Completed');
    expect(runtimeB.stateMachine.getTask(tUnrec.id)?.status).toBe('Suspended');

    // Verify WeChat inbox & outbox survived crash with 0 silent losses
    expect(runtimeB.wechatBridge.getChannelState('wx-rec').cursor).toBe('cur-99');
    expect(runtimeB.wechatBridge.listPendingInbox().length).toBe(1);
    const flushRes = await runtimeB.wechatBridge.flushOutbox(async () => {});
    expect(flushRes.delivered).toBe(1);

    // Verify online SQLite backup works cleanly
    const backupPath = path.join(dataDir, 'backups', 'test-backup.db');
    await runtimeB.database.backupTo(backupPath);
    expect(fs.existsSync(backupPath)).toBe(true);
    expect(fs.statSync(backupPath).size).toBeGreaterThan(0);
  });
});
