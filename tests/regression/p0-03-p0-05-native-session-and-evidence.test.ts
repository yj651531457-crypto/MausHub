import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AgentAdapter,
  AgentCapabilities,
  AgentTask,
  CompletionEvidence,
  ExecutionEvent,
  ExecutionReceipt,
  SessionRequest,
} from '@maushub/contracts';
import {
  AdapterRegistry,
  CompletionVerifier,
  TaskStateMachine,
  type PlaywrightPageLike,
} from '@maushub/core';
import { openDatabase, pendingConfirmations, type MausHubDb } from '@maushub/database';
import { createLogger } from '@maushub/observability';
import { createOmbGatewayServer } from '@maushub/openmausbot';
import { ResultCenter } from '@maushub/result-delivery';
import { PlatformScheduler } from '@maushub/scheduler';
import { SessionManager } from '@maushub/session-manager';
import { MusePlaywrightAdapter } from '@maushub/adapter-muse';
import { WorkBuddyCdpAdapter } from '@maushub/adapter-workbuddy';
import { YuanbaoPlaywrightAdapter } from '@maushub/adapter-yuanbao';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeLocator() {
  return {
    first: () => makeFakeLocator(),
    count: async () => 1,
    isVisible: async () => true,
    click: async () => {},
    fill: async () => {},
    press: async () => {},
    setInputFiles: async () => {},
  };
}

function makeFakePage(opts: {
  getUrl: () => string;
  setUrl?: (u: string) => void;
  onEvaluate: (fn: unknown, arg?: unknown) => unknown;
}): PlaywrightPageLike {
  return {
    url: opts.getUrl,
    isClosed: () => false,
    goto: async (url: string) => {
      opts.setUrl?.(url);
      return null;
    },
    waitForSelector: async () => null,
    locator: () => makeFakeLocator() as never,
    keyboard: { press: async () => {} } as never,
    waitForEvent: async () => ({ setFiles: async () => {} }) as never,
    evaluate: async <T, Arg = unknown>(fn: (arg: Arg) => T, arg?: Arg): Promise<T> => {
      return opts.onEvaluate(fn, arg) as T;
    },
  } as unknown as PlaywrightPageLike;
}

describe('P0-03 & P0-05 Regression: Real native session binding, drift detection & CompletionEvidence', () => {
  const dirs: string[] = [];
  const dbs: MausHubDb[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    while (dbs.length > 0) {
      try {
        dbs.pop()!.close();
      } catch {
        // ignore
      }
    }
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('P0-03: Muse, WorkBuddy, and Yuanbao createSession return real observed session IDs, not synthetic bindingKey strings', async () => {
    const dir = createTempDir('maushub-p003-');
    dirs.push(dir);

    const musePage = makeFakePage({
      getUrl: () => 'https://muse.ai/c/muse-real-991',
      onEvaluate: () => ({
        url: 'https://muse.ai/c/muse-real-991',
        title: 'Muse Chat',
        sessionId: 'muse-real-991',
        loggedIn: true,
        isGenerating: false,
        messages: [],
      }),
    });

    const muse = new MusePlaywrightAdapter({
      profileDir: path.join(dir, 'muse-prof'),
      mediaDir: path.join(dir, 'media'),
      pageProvider: async () => musePage,
      pollIntervalMs: 5,
    } as never);
    const museSession = await muse.createSession({
      bindingKey: 'muse:dm:bot1:thread1',
      generation: 1,
    });
    expect(museSession.nativeSessionId).not.toContain('muse:muse:dm:bot1:thread1:g1');
    expect(museSession.nativeSessionId).toContain('muse-real-991');

    const wbPage = makeFakePage({
      getUrl: () => 'http://localhost/renderer/index.html',
      onEvaluate: () => ({
        ready: true,
        sessionId: 'wb-real-882',
        currentModel: 'Hy4',
        isGenerating: false,
        hasPendingApproval: false,
        agentCount: 0,
        messages: [],
      }),
    });

    const wb = new WorkBuddyCdpAdapter({
      mediaDir: path.join(dir, 'media'),
      withPage: async (fn: (p: PlaywrightPageLike) => Promise<unknown>) => fn(wbPage),
      pollIntervalMs: 5,
    } as never);
    const wbSession = await wb.createSession({
      bindingKey: 'workbuddy:dm:bot2:thread2',
      generation: 1,
    });
    expect(wbSession.nativeSessionId).not.toContain('workbuddy:workbuddy:dm:bot2:thread2:g1');
    expect(wbSession.nativeSessionId).toContain('wb-real-882');

    let ybUrl = 'https://yuanbao.tencent.com/chat/naQivTmsDa/conv-773';
    const ybPage = makeFakePage({
      getUrl: () => ybUrl,
      setUrl: (u) => {
        ybUrl = u;
      },
      onEvaluate: () => ({
        url: ybUrl,
        title: 'Yuanbao',
        loggedIn: true,
        currentMode: '',
        isGenerating: false,
        aiCount: 0,
        messages: [],
      }),
    });
    const yb = new YuanbaoPlaywrightAdapter({
      profileDir: path.join(dir, 'yb-prof'),
      mediaDir: path.join(dir, 'media'),
      pageProvider: async () => ybPage,
      pollIntervalMs: 5,
    } as never);
    const ybSession = await yb.createSession({
      bindingKey: 'yuanbao:dm:bot3:thread3',
      generation: 1,
    });
    expect(ybSession.nativeSessionId).toContain('conv-773');

    // Simulate manual URL drift before resumeSession
    ybUrl = 'https://yuanbao.tencent.com/chat/naQivTmsDa/hijacked-other';
    // Make goto fail to restore expected URL (e.g. session lost/redirected)
    ybPage.goto = async () => null;
    await expect(yb.resumeSession(ybSession)).rejects.toMatchObject({
      category: 'SESSION_DRIFT',
    });
  });

  it('Regression #8: manual window/session switch during observe pauses task into WaitingApproval', async () => {
    const dir = createTempDir('maushub-p003-drift-');
    dirs.push(dir);
    const db = openDatabase(path.join(dir, 'maushub.db'));
    dbs.push(db);

    let inspectCalls = 0;
    let currentSessionId = 'wb-session-A';
    const wbPage = makeFakePage({
      getUrl: () => 'http://localhost/renderer/index.html',
      onEvaluate: () => {
        inspectCalls += 1;
        // After submit (which calls inspect once), simulate manual switch during observe
        if (inspectCalls >= 3) {
          currentSessionId = 'wb-session-MANUAL-SWITCH';
        }
        return {
          ready: true,
          sessionId: currentSessionId,
          currentModel: 'Hy4',
          isGenerating: true,
          hasPendingApproval: false,
          agentCount: 0,
          messages: [],
        };
      },
    });

    const wb = new WorkBuddyCdpAdapter({
      mediaDir: path.join(dir, 'media'),
      withPage: async (fn: (p: PlaywrightPageLike) => Promise<unknown>) => fn(wbPage),
      pollIntervalMs: 5,
    } as never);

    const logger = createLogger({ name: 'p0-03-drift', level: 'silent' });
    const registry = new AdapterRegistry();
    registry.register(wb);
    const stateMachine = new TaskStateMachine(db);
    const verifier = new CompletionVerifier();
    const sessionManager = new SessionManager(db);
    const resultCenter = new ResultCenter(db);
    const scheduler = new PlatformScheduler({
      database: db,
      stateMachine,
      verifier,
      registry,
      sessionManager,
      resultCenter,
      logger,
    });

    const res = await scheduler.enqueueOrAttach({
      platformId: 'workbuddy',
      modelId: 'workbuddy-auto',
      identity: { botId: 'bot-wb', threadId: 't-drift', sessionType: 'dm', generation: 1 },
      promptText: 'Run long task',
      attachments: [],
      idempotencyKey: 'key-drift-1',
      sourceType: 'omb_dm',
    });

    const settled = await res.waitForSettlement();
    expect(settled.status).toBe('WaitingApproval');
    expect(settled.errorCategory).toBe('SESSION_DRIFT');

    const confs = db.db.select().from(pendingConfirmations).all();
    expect(confs.some((c) => c.taskId === settled.id && c.kind === 'session_drift')).toBe(true);
  });

  it('Regression #9 & P0-05: CompletionVerifier rejects unconfirmed evidence and gateway never emits stop/[DONE]', async () => {
    const dir = createTempDir('maushub-p005-');
    dirs.push(dir);
    const db = openDatabase(path.join(dir, 'maushub.db'));
    dbs.push(db);

    const verifier = new CompletionVerifier();
    const badMissingFlag = verifier.verify('muse', {
      taskId: 't1',
      nativeSessionId: 's1',
      nativeSessionMatches: true,
      turnPromptAccepted: true,
      newReplyNodeDetected: true,
      generationEnded: false,
      noPendingApproval: true,
      stabilityVerified: true,
      completionMarkerDetected: true,
      attachmentsCollected: true,
      verifiedAt: new Date().toISOString(),
    });
    expect(badMissingFlag.ok).toBe(false);
    expect(badMissingFlag.missingCriteria).toContain('generationEnded');

    const badTaskMismatch = verifier.verify(
      'muse',
      {
        taskId: 'wrong-task',
        nativeSessionId: 's1',
        nativeSessionMatches: true,
        turnPromptAccepted: true,
        newReplyNodeDetected: true,
        generationEnded: true,
        noPendingApproval: true,
        stabilityVerified: true,
        completionMarkerDetected: true,
        attachmentsCollected: true,
        verifiedAt: new Date().toISOString(),
      },
      { expectedTaskId: 'expected-task', expectedNativeSessionId: 's1' },
    );
    expect(badTaskMismatch.ok).toBe(false);
    expect(badTaskMismatch.missingCriteria).toContain('taskId_mismatch');

    const unconfirmedAdapter: AgentAdapter = {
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
        nativeSessionId: 'real-muse-1',
        generation: req.generation,
        createdAt: new Date().toISOString(),
      }),
      resumeSession: async () => {},
      submit: async (task: AgentTask): Promise<ExecutionReceipt> => ({
        taskId: task.taskId,
        platformId: 'muse',
        nativeSessionId: task.nativeSession.nativeSessionId,
        externalRunId: 'run-1',
        submittedAt: new Date().toISOString(),
      }),
      async *observe(): AsyncIterable<ExecutionEvent> {
        yield {
          type: 'completed',
          finalText: 'Unverified partial text',
          attachments: [],
          evidence: {
            nativeSessionMatches: true,
            turnPromptAccepted: true,
            newReplyNodeDetected: true,
            generationEnded: false,
            noPendingApproval: true,
            stabilityVerified: false,
            completionMarkerDetected: false,
            attachmentsCollected: true,
            verifiedAt: new Date().toISOString(),
          } satisfies CompletionEvidence,
          at: new Date().toISOString(),
        };
      },
      cancel: async () => ({ cancelled: true }),
      recover: async () => ({ status: 'unrecoverable', reason: 'none' }),
    };

    const logger = createLogger({ name: 'p0-05-gw', level: 'silent' });
    const registry = new AdapterRegistry();
    registry.register(unconfirmedAdapter);
    const stateMachine = new TaskStateMachine(db);
    const sessionManager = new SessionManager(db);
    const resultCenter = new ResultCenter(db);
    const scheduler = new PlatformScheduler({
      database: db,
      stateMachine,
      verifier,
      registry,
      sessionManager,
      resultCenter,
      logger,
    });

    const app = createOmbGatewayServer({
      platformId: 'muse',
      database: db,
      registry,
      scheduler,
      sessionManager,
      resultCenter,
      stateMachine,
      logger,
      allowDirectUnverifiedTestMode: true,
    });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    cleanups.push(() => app.close());

    // Stream=false must NOT return finish_reason: 'stop'
    const nonStreamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'muse-default',
        stream: false,
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    });
    expect(nonStreamRes.status).toBeGreaterThanOrEqual(400);
    const nonStreamText = await nonStreamRes.text();
    expect(nonStreamText).not.toContain('"finish_reason":"stop"');

    // Stream=true must NOT emit finish_reason: 'stop' or [DONE]
    const streamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'muse-default',
        stream: true,
        messages: [{ role: 'user', content: 'Hello stream' }],
      }),
    });
    const sseBody = await streamRes.text();
    expect(sseBody).not.toContain('"finish_reason":"stop"');
    expect(sseBody).not.toContain('[DONE]');
  });
});
