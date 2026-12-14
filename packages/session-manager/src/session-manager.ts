import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import {
  MausHubError,
  type AgentAdapter,
  type NativeSession,
  type OmbSessionIdentity,
  type SessionBinding,
  type SessionType,
} from '@maushub/contracts';
import { sessionBindings, type MausHubDb } from '@maushub/database';
import type { MausHubEventBus } from '@maushub/observability';

export function buildBindingKey(params: {
  platformId: string;
  botId: string;
  threadId: string;
  sessionType: SessionType;
  groupId?: string;
  delegationTaskId?: string;
}): string {
  if (params.sessionType === 'group') {
    return `${params.platformId}:group:${params.groupId ?? params.threadId}:${params.botId}:${params.threadId}`;
  }
  if (params.sessionType === 'delegation') {
    return `${params.platformId}:delegation:${params.botId}:${params.delegationTaskId ?? params.threadId}`;
  }
  return `${params.platformId}:dm:${params.botId}:${params.threadId}`;
}

function mapBindingRow(row: typeof sessionBindings.$inferSelect): SessionBinding {
  const nativeSession: NativeSession | null = row.nativeSessionId
    ? {
        platformId: row.platformId,
        accountId: row.accountId ?? 'default',
        nativeSessionId: row.nativeSessionId,
        pageOrWindowId: row.pageOrWindowId ?? undefined,
        createdAt: row.createdAt,
        lastActiveAt: row.updatedAt,
      }
    : null;

  return {
    id: row.id,
    bindingKey: row.bindingKey,
    platformId: row.platformId,
    botId: row.botId,
    threadId: row.threadId,
    sessionType: row.sessionType as SessionType,
    groupId: row.groupId,
    delegationSource: row.delegationSource,
    generation: row.generation,
    isActive: row.isActive === 1,
    nativeSession,
    activeTaskId: row.activeTaskId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class SessionManager {
  private readonly bindLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly database: MausHubDb,
    private readonly eventBus?: MausHubEventBus,
  ) {}

  private async withBindingLock<T>(bindingKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.bindLocks.get(bindingKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => current);
    this.bindLocks.set(bindingKey, chain);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.bindLocks.get(bindingKey) === chain) {
        this.bindLocks.delete(bindingKey);
      }
    }
  }

  ensureBindingRecord(
    platformId: string,
    identity: OmbSessionIdentity,
  ): SessionBinding {
    const bindingKey = buildBindingKey({
      platformId,
      botId: identity.botId,
      threadId: identity.threadId,
      sessionType: identity.sessionType,
      groupId: identity.groupId,
      delegationTaskId: identity.delegationTaskId,
    });

    const now = new Date().toISOString();
    return this.database.transaction(() => {
      const existing = this.database.db
        .select()
        .from(sessionBindings)
        .where(and(eq(sessionBindings.bindingKey, bindingKey), eq(sessionBindings.isActive, 1)))
        .get();

      if (existing) {
        return mapBindingRow(existing);
      }

      const id = `bind_${randomUUID()}`;
      const generation = identity.generation || 1;
      this.database.db
        .insert(sessionBindings)
        .values({
          id,
          bindingKey,
          platformId,
          botId: identity.botId,
          threadId: identity.threadId,
          sessionType: identity.sessionType,
          groupId: identity.groupId ?? null,
          delegationSource: identity.delegationSource ?? null,
          generation,
          isActive: 1,
          accountId: null,
          nativeSessionId: null,
          pageOrWindowId: null,
          activeTaskId: null,
          createdAt: now,
          updatedAt: now,
        })
        .run();

      const inserted = this.database.db
        .select()
        .from(sessionBindings)
        .where(eq(sessionBindings.id, id))
        .get()!;
      return mapBindingRow(inserted);
    });
  }

  async activateNativeSession(
    bindingId: string,
    adapter: AgentAdapter,
  ): Promise<SessionBinding> {
    const current = this.getBinding(bindingId);
    if (!current) {
      throw new MausHubError({
        category: 'INTERNAL_ERROR',
        component: 'SessionManager',
        message: `Session binding ${bindingId} not found`,
      });
    }

    return this.withBindingLock(current.bindingKey, async () => {
      let binding = this.getBinding(bindingId) ?? current;
      if (!binding.nativeSession) {
        const native = await adapter.createSession({
          bindingKey: binding.bindingKey,
          generation: binding.generation,
        });
        const updatedAt = new Date().toISOString();
        this.database.db
          .update(sessionBindings)
          .set({
            accountId: native.accountId,
            nativeSessionId: native.nativeSessionId,
            pageOrWindowId: native.pageOrWindowId ?? null,
            updatedAt,
          })
          .where(and(eq(sessionBindings.id, binding.id), eq(sessionBindings.generation, binding.generation)))
          .run();

        binding = {
          ...binding,
          nativeSession: native,
          updatedAt,
        };

        this.eventBus?.emit({
          type: 'session.bound',
          bindingId: binding.id,
          bindingKey: binding.bindingKey,
          platformId: binding.platformId,
          generation: binding.generation,
          at: updatedAt,
        });
      } else {
        await adapter.resumeSession(binding.nativeSession);
      }

      return binding;
    });
  }

  updateNativeSession(
    bindingId: string,
    generation: number,
    patch: { nativeSessionId?: string; pageOrWindowId?: string },
  ): void {
    const setObj: Record<string, unknown> = {
      updatedAt: new Date().toISOString(),
    };
    if (patch.nativeSessionId !== undefined) {
      setObj.nativeSessionId = patch.nativeSessionId;
    }
    if (patch.pageOrWindowId !== undefined) {
      setObj.pageOrWindowId = patch.pageOrWindowId;
    }
    this.database.db
      .update(sessionBindings)
      .set(setObj)
      .where(and(eq(sessionBindings.id, bindingId), eq(sessionBindings.generation, generation)))
      .run();
  }

  async resolveOrBindSession(
    platformId: string,
    identity: OmbSessionIdentity,
    adapter: AgentAdapter,
  ): Promise<SessionBinding> {
    const bindingKey = buildBindingKey({
      platformId,
      botId: identity.botId,
      threadId: identity.threadId,
      sessionType: identity.sessionType,
      groupId: identity.groupId,
      delegationTaskId: identity.delegationTaskId,
    });

    return this.withBindingLock(bindingKey, async () => {
      const now = new Date().toISOString();
      let binding = this.database.transaction(() => {
        const existing = this.database.db
          .select()
          .from(sessionBindings)
          .where(and(eq(sessionBindings.bindingKey, bindingKey), eq(sessionBindings.isActive, 1)))
          .get();

        if (existing) {
          return mapBindingRow(existing);
        }

        const id = `bind_${randomUUID()}`;
        const generation = identity.generation || 1;
        this.database.db
          .insert(sessionBindings)
          .values({
            id,
            bindingKey,
            platformId,
            botId: identity.botId,
            threadId: identity.threadId,
            sessionType: identity.sessionType,
            groupId: identity.groupId ?? null,
            delegationSource: identity.delegationSource ?? null,
            generation,
            isActive: 1,
            accountId: null,
            nativeSessionId: null,
            pageOrWindowId: null,
            activeTaskId: null,
            createdAt: now,
            updatedAt: now,
          })
          .run();

        const inserted = this.database.db
          .select()
          .from(sessionBindings)
          .where(eq(sessionBindings.id, id))
          .get()!;
        return mapBindingRow(inserted);
      });

      if (!binding.nativeSession) {
        const native = await adapter.createSession({
          bindingKey,
          generation: binding.generation,
        });
        const updatedAt = new Date().toISOString();
        this.database.db
          .update(sessionBindings)
          .set({
            accountId: native.accountId,
            nativeSessionId: native.nativeSessionId,
            pageOrWindowId: native.pageOrWindowId ?? null,
            updatedAt,
          })
          .where(and(eq(sessionBindings.id, binding.id), eq(sessionBindings.generation, binding.generation)))
          .run();

        binding = {
          ...binding,
          nativeSession: native,
          updatedAt,
        };

        this.eventBus?.emit({
          type: 'session.bound',
          bindingId: binding.id,
          bindingKey: binding.bindingKey,
          platformId,
          generation: binding.generation,
          at: updatedAt,
        });
      } else {
        await adapter.resumeSession(binding.nativeSession);
      }

      return binding;
    });
  }

  resetSession(bindingKey: string): SessionBinding {
    const now = new Date().toISOString();
    const result = this.database.transaction(() => {
      const current = this.database.db
        .select()
        .from(sessionBindings)
        .where(and(eq(sessionBindings.bindingKey, bindingKey), eq(sessionBindings.isActive, 1)))
        .get();

      if (!current) {
        throw new MausHubError({
          category: 'INTERNAL_ERROR',
          component: 'SessionManager',
          message: `No active session binding found for key: ${bindingKey}`,
        });
      }

      const nextGen = current.generation + 1;
      this.database.db
        .update(sessionBindings)
        .set({ isActive: 0, updatedAt: now })
        .where(eq(sessionBindings.id, current.id))
        .run();

      const newId = `bind_${randomUUID()}`;
      this.database.db
        .insert(sessionBindings)
        .values({
          id: newId,
          bindingKey: current.bindingKey,
          platformId: current.platformId,
          botId: current.botId,
          threadId: current.threadId,
          sessionType: current.sessionType,
          groupId: current.groupId,
          delegationSource: current.delegationSource,
          generation: nextGen,
          isActive: 1,
          accountId: null,
          nativeSessionId: null,
          pageOrWindowId: null,
          activeTaskId: null,
          createdAt: now,
          updatedAt: now,
        })
        .run();

      const inserted = this.database.db
        .select()
        .from(sessionBindings)
        .where(eq(sessionBindings.id, newId))
        .get()!;

      return {
        previousGeneration: current.generation,
        binding: mapBindingRow(inserted),
      };
    });

    this.eventBus?.emit({
      type: 'session.reset',
      bindingKey,
      platformId: result.binding.platformId,
      previousGeneration: result.previousGeneration,
      newGeneration: result.binding.generation,
      at: now,
    });

    return result.binding;
  }

  attachTaskToBinding(bindingId: string, generation: number, taskId: string): void {
    const now = new Date().toISOString();
    this.database.db
      .update(sessionBindings)
      .set({ activeTaskId: taskId, updatedAt: now })
      .where(and(eq(sessionBindings.id, bindingId), eq(sessionBindings.generation, generation)))
      .run();
  }

  recordTaskCompletionOnBinding(
    bindingId: string,
    generation: number,
    taskId: string,
    nativeSession?: NativeSession,
  ): void {
    const now = new Date().toISOString();
    this.database.transaction(() => {
      const row = this.database.db
        .select()
        .from(sessionBindings)
        .where(and(eq(sessionBindings.id, bindingId), eq(sessionBindings.generation, generation)))
        .get();
      if (!row) return;

      this.database.db
        .update(sessionBindings)
        .set({
          activeTaskId: row.activeTaskId === taskId ? null : row.activeTaskId,
          ...(nativeSession
            ? {
                accountId: nativeSession.accountId,
                nativeSessionId: nativeSession.nativeSessionId,
                pageOrWindowId: nativeSession.pageOrWindowId ?? null,
              }
            : {}),
          updatedAt: now,
        })
        .where(and(eq(sessionBindings.id, bindingId), eq(sessionBindings.generation, generation)))
        .run();
    });
  }

  assertNoSessionDrift(binding: SessionBinding, observedNativeSessionId: string): void {
    if (binding.nativeSession && binding.nativeSession.nativeSessionId !== observedNativeSessionId) {
      throw new MausHubError({
        category: 'SESSION_DRIFT',
        component: 'SessionManager',
        message: `Native session drift detected on ${binding.bindingKey}: expected ${binding.nativeSession.nativeSessionId}, observed ${observedNativeSessionId}`,
        retryable: false,
        requiresHuman: true,
        details: {
          bindingId: binding.id,
          bindingKey: binding.bindingKey,
          expectedSessionId: binding.nativeSession.nativeSessionId,
          observedSessionId: observedNativeSessionId,
        },
      });
    }
  }

  getBinding(bindingId: string): SessionBinding | null {
    const row = this.database.db
      .select()
      .from(sessionBindings)
      .where(eq(sessionBindings.id, bindingId))
      .get();
    return row ? mapBindingRow(row) : null;
  }

  getActiveBinding(bindingKey: string): SessionBinding | null {
    const row = this.database.db
      .select()
      .from(sessionBindings)
      .where(and(eq(sessionBindings.bindingKey, bindingKey), eq(sessionBindings.isActive, 1)))
      .get();
    return row ? mapBindingRow(row) : null;
  }

  listBindings(activeOnly = false): SessionBinding[] {
    const rows = activeOnly
      ? this.database.db
          .select()
          .from(sessionBindings)
          .where(eq(sessionBindings.isActive, 1))
          .orderBy(desc(sessionBindings.updatedAt))
          .all()
      : this.database.db
          .select()
          .from(sessionBindings)
          .orderBy(desc(sessionBindings.updatedAt))
          .all();
    return rows.map(mapBindingRow);
  }
}
