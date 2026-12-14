import { describe, expect, it } from 'vitest';
import {
  canTransition,
  classifyUpstreamError,
  isSuccessDeliverable,
  isTerminalStatus,
  type CompletionEvidence,
} from '@maushub/contracts';
import { CompletionVerifier, TaskStateMachine } from '@maushub/core';
import { openDatabase } from '@maushub/database';
import { MausHubEventBus } from '@maushub/observability';

describe('TaskStateMachine & CompletionVerifier', () => {
  it('enforces legal state transitions and rejects illegal ones', () => {
    const db = openDatabase(':memory:');
    const bus = new MausHubEventBus();
    const sm = new TaskStateMachine(db, bus);

    const { task, created } = sm.createTask({
      idempotencyKey: 'k1',
      platformId: 'muse',
      modelId: 'muse-ai',
      bindingId: 'bind_1',
      bindingGeneration: 1,
      sourceType: 'omb_dm',
      ombThreadId: 't1',
      ombBotId: 'b1',
      ombTurnId: 'turn1',
      ombInstanceId: 'muse',
      promptText: 'hello',
      attachments: [],
    });
    expect(created).toBe(true);
    expect(task.status).toBe('Queued');
    expect(isSuccessDeliverable(task.status)).toBe(false);

    // Idempotent duplicate create returns same task
    const dup = sm.createTask({
      idempotencyKey: 'k1',
      platformId: 'muse',
      modelId: 'muse-ai',
      bindingId: 'bind_1',
      bindingGeneration: 1,
      sourceType: 'omb_dm',
      ombThreadId: 't1',
      ombBotId: 'b1',
      ombTurnId: 'turn1',
      ombInstanceId: 'muse',
      promptText: 'hello',
      attachments: [],
    });
    expect(dup.created).toBe(false);
    expect(dup.task.id).toBe(task.id);

    // Illegal jump Queued -> Completed must throw
    expect(canTransition('Queued', 'Completed')).toBe(false);
    expect(() => sm.transition(task.id, 'Completed')).toThrow();

    sm.transition(task.id, 'Running');
    sm.transition(task.id, 'WaitingExternal');
    sm.transition(task.id, 'Verifying');
    const done = sm.transition(task.id, 'Completed');
    expect(isTerminalStatus(done.status)).toBe(true);
    expect(isSuccessDeliverable(done.status)).toBe(true);

    // Terminal state cannot transition further
    expect(() => sm.transition(task.id, 'Running')).toThrow();
    db.close();
  });

  it('rejects incomplete completion evidence (silence/timeout is never enough)', () => {
    const verifier = new CompletionVerifier();
    const valid: CompletionEvidence = {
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
    expect(verifier.verify('workbuddy', valid).ok).toBe(true);

    const missingMarker = { ...valid, completionMarkerDetected: false };
    const res = verifier.verify('workbuddy', missingMarker);
    expect(res.ok).toBe(false);
    expect(res.missingCriteria).toContain('completionMarkerDetected');
  });

  it('classifies upstream errors into AUTH_EXPIRED, MODEL_UNAVAILABLE, QUOTA_EXCEEDED, NETWORK_ERROR (T17/T18)', () => {
    expect(classifyUpstreamError(401, 'Unauthorized login expired', 'test').category).toBe(
      'AUTH_EXPIRED',
    );
    expect(classifyUpstreamError(404, 'Model not found: gemini-4-hydrogen', 'test').category).toBe(
      'MODEL_UNAVAILABLE',
    );
    expect(classifyUpstreamError(429, 'Quota exceeded', 'test').category).toBe('QUOTA_EXCEEDED');
    expect(classifyUpstreamError(502, 'Bad gateway', 'test').category).toBe('NETWORK_ERROR');
  });
});
