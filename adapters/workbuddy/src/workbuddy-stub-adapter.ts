import {
  MausHubError,
  PLATFORM_MODEL_CATALOGS,
  type AgentAdapter,
  type AgentCapabilities,
  type AgentTask,
  type CancelResult,
  type ExecutionEvent,
  type ExecutionReceipt,
  type HealthStatus,
  type NativeSession,
  type RecoveryResult,
  type SessionRequest,
} from '@maushub/contracts';

export class WorkBuddyStubAdapter implements AgentAdapter {
  public readonly id = 'workbuddy';

  capabilities(): AgentCapabilities {
    return {
      platformId: this.id,
      supportsStreaming: true,
      supportsAttachments: true,
      supportsSessionCreation: true,
      supportsSessionResume: true,
      supportsCancel: true,
      maxConcurrentSessions: 1,
      models: [...PLATFORM_MODEL_CATALOGS.workbuddy!],
    };
  }

  async health(): Promise<HealthStatus> {
    return {
      platformId: this.id,
      ok: true,
      authenticated: true,
      reason: 'Stub adapter ready',
      checkedAt: new Date().toISOString(),
    };
  }

  async createSession(request: SessionRequest): Promise<NativeSession> {
    const now = new Date().toISOString();
    return {
      platformId: this.id,
      accountId: request.accountId ?? 'default',
      nativeSessionId: `workbuddy_stub_${Date.now()}`,
      createdAt: now,
      lastActiveAt: now,
    };
  }

  async resumeSession(_session: NativeSession): Promise<void> {}

  async submit(_task: AgentTask): Promise<ExecutionReceipt> {
    throw new MausHubError({
      category: 'INTERNAL_ERROR',
      component: 'WorkBuddyStubAdapter',
      message: 'WorkBuddyStubAdapter cannot execute live tasks.',
    });
  }

  async *observe(_receipt: ExecutionReceipt): AsyncIterable<ExecutionEvent> {
    yield {
      type: 'failed',
      category: 'INTERNAL_ERROR',
      message: 'WorkBuddyStubAdapter cannot execute live tasks.',
      retryable: false,
      at: new Date().toISOString(),
    };
  }

  async cancel(_receipt: ExecutionReceipt): Promise<CancelResult> {
    return { cancelled: false, reason: 'Stub adapter' };
  }

  async recover(_receipt: ExecutionReceipt): Promise<RecoveryResult> {
    return { status: 'unrecoverable', reason: 'Stub adapter' };
  }
}
