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
} from '@maushub/core';
import { openDatabase, type MausHubDb } from '@maushub/database';
import { createLogger } from '@maushub/observability';
import { ResultCenter } from '@maushub/result-delivery';
import { PlatformScheduler } from '@maushub/scheduler';
import { SessionManager } from '@maushub/session-manager';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createEvidence(overrides: Partial<CompletionEvidence> = {}): CompletionEvidence {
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
    ...overrides,
  };
}

describe('P0-02 Regression: PlatformScheduler exclusive lock around native session/window ops', () => {
  const dirs: string[] = [];
  const dbs: MausHubDb[] = [];

  afterEach(() => {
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

  it('Regression #4: Task B must NOT call createSession/resumeSession while Task A is running observe', async () => {
    const dir = createTempDir('maushub-p002-');
    dirs.push(dir);
    const db = openDatabase(path.join(dir, 'maushub.db'));
    dbs.push(db);

    const events: string[] = [];
    let releaseTaskAObserve!: () => void;
    let notifyTaskAInObserve!: () => void;
    const taskAInObservePromise = new Promise<void>((r) => {
      notifyTaskAInObserve = r;
    });
    const taskAObserveGate = new Promise<void>((r) => {
      releaseTaskAObserve = r;
    });

    let sessionSeq = 0;
    const spyAdapter: AgentAdapter = {
      id: 'muse',
      capabilities: (): AgentCapabilities => ({
        platformId: 'muse',
        supportsStreaming: true,
        supportsAttachments: true,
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
      createSession: async (request: SessionRequest) => {
        events.push(`createSession:${request.bindingKey}`);
        sessionSeq += 1;
        return {
          platformId: 'muse',
          nativeSessionId: `native-${sessionSeq}`,
          generation: request.generation,
          createdAt: new Date().toISOString(),
        };
      },
      resumeSession: async (session) => {
        events.push(`resumeSession:${session.nativeSessionId}`);
      },
      submit: async (task: AgentTask): Promise<ExecutionReceipt> => {
        events.push(`submit:${task.taskId}`);
        return {
          taskId: task.taskId,
          platformId: 'muse',
          nativeSessionId: task.nativeSession.nativeSessionId,
          externalRunId: `run-${task.taskId}`,
          submittedAt: new Date().toISOString(),
        };
      },
      async *observe(receipt: ExecutionReceipt): AsyncIterable<ExecutionEvent> {
        events.push(`enter:observe:${receipt.taskId}`);
        if (events.filter((e) => e.startsWith('enter:observe:')).length === 1) {
          notifyTaskAInObserve();
          await taskAObserveGate;
        }
        events.push(`exit:observe:${receipt.taskId}`);
        yield {
          type: 'completed',
          finalText: `Answer for ${receipt.taskId}`,
          attachments: [],
          evidence: createEvidence(),
          at: new Date().toISOString(),
        };
      },
      cancel: async () => ({ cancelled: true }),
      recover: async () => ({ status: 'unrecoverable', reason: 'not needed' }),
    };

    const logger = createLogger({ name: 'p0-02-test', level: 'silent' });
    const registry = new AdapterRegistry();
    registry.register(spyAdapter);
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

    // Enqueue Task A (DM thread-A)
    const resA = await scheduler.enqueueOrAttach({
      platformId: 'muse',
      modelId: 'muse-default',
      identity: { botId: 'bot-muse', threadId: 'thread-A', sessionType: 'dm', generation: 1 },
      promptText: 'Task A prompt',
      attachments: [],
      idempotencyKey: 'key-A',
      sourceType: 'omb_dm',
    });

    await taskAInObservePromise;

    // While Task A is inside observe() holding the native window, enqueue Task B (thread-B).
    const resB = await scheduler.enqueueOrAttach({
      platformId: 'muse',
      modelId: 'muse-default',
      identity: { botId: 'bot-muse', threadId: 'thread-B', sessionType: 'dm', generation: 1 },
      promptText: 'Task B prompt',
      attachments: [],
      idempotencyKey: 'key-B',
      sourceType: 'omb_dm',
    });

    await new Promise((r) => setTimeout(r, 30));

    const bEventsWhileARunning = events.filter(
      (e) => e.includes('thread-B') || e.includes(resB.task.id),
    );
    expect(bEventsWhileARunning).toEqual([]);

    releaseTaskAObserve();

    const finalA = await resA.waitForSettlement();
    const finalB = await resB.waitForSettlement();

    expect(finalA.status).toBe('Completed');
    expect(finalB.status).toBe('Completed');

    const idxExitA = events.indexOf(`exit:observe:${resA.task.id}`);
    const idxCreateB = events.findIndex((e) => e.startsWith('createSession:') && e.includes('thread-B'));
    expect(idxExitA).toBeGreaterThan(-1);
    expect(idxCreateB).toBeGreaterThan(idxExitA);
  });
});
