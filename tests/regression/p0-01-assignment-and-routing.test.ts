import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { routeInboundRequest } from '@maushub/context-router';
import { OmbDataReader } from '@maushub/openmausbot';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createOmbFixture(dir: string, options?: { withFinishedAtColumn?: boolean }): string {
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
    INSERT INTO threads VALUES ('grp-wb', 'group', 'group-alpha', '{}');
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
  `);
  msg.close();

  const rt = new DatabaseSync(path.join(dir, 'runtime.db'));
  const finishedAtCol = options?.withFinishedAtColumn ? ', finished_at INTEGER' : '';
  rt.exec(`
    CREATE TABLE assignments (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      requester_thread_id TEXT,
      assignee_bot_id TEXT NOT NULL,
      assignee_thread_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      json TEXT NOT NULL${finishedAtCol}
    );
  `);
  rt.close();

  return dir;
}

describe('P0-01 Regression: Assignment validation & ContextRouter ordering', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const d = dirs.pop()!;
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function setupDir(withFinishedAtColumn = true): string {
    const dir = createTempDir('maushub-p001-');
    dirs.push(dir);
    return createOmbFixture(dir, { withFinishedAtColumn });
  }

  it('Regression #1: completed assignment must NOT hijack a new DM message', () => {
    const dir = setupDir(true);

    const msg = new DatabaseSync(path.join(dir, 'messages.db'));
    msg.exec(`
      INSERT INTO messages VALUES ('dm-1', 'm1', 100, 'user', 'text', 'Old task prompt', '{}');
      INSERT INTO messages VALUES ('dm-1', 'm2', 200, 'user', 'text', 'New ordinary DM question', '{}');
    `);
    msg.close();

    const rt = new DatabaseSync(path.join(dir, 'runtime.db'));
    rt.exec(`
      INSERT INTO assignments (id, status, requester_thread_id, assignee_bot_id, assignee_thread_id, created_at, json, finished_at)
      VALUES ('asg-done-1', 'completed', 'grp-main', 'bot-yb', 'dm-1', 150, '{"brief":"Old completed brief"}', 180);
    `);
    rt.close();

    const reader = new OmbDataReader(dir);
    const ctx = reader.getThreadContext('dm-1', { botId: 'bot-yb' });
    expect(ctx?.activeAssignment ?? null).toBeNull();

    const decision = routeInboundRequest({
      platformId: 'yuanbao',
      headers: {
        'x-omb-thread': 'dm-1',
        'x-omb-bot': 'bot-yb',
        'x-omb-turn': 'turn-new-dm',
      },
      body: {
        model: 'yuanbao',
        messages: [{ role: 'user', content: 'New ordinary DM question' }],
      },
      ombReader: reader,
    });

    expect(decision.kind).toBe('execute');
    if (decision.kind === 'execute') {
      expect(decision.identity.sessionType).toBe('dm');
      expect(decision.promptText).toContain('New ordinary DM question');
      expect(decision.promptText).not.toContain('Old completed brief');
    }
  });

  it('Regression #2: unmentioned group chat with historical or active assignment must NOT execute', () => {
    const dir = setupDir(true);

    const msg = new DatabaseSync(path.join(dir, 'messages.db'));
    msg.exec(`
      INSERT INTO messages VALUES ('grp-wb', 'm-unmentioned', 200, 'user', 'text', 'Casual chat in group without mentioning bot', '{}');
    `);
    msg.close();

    const rt = new DatabaseSync(path.join(dir, 'runtime.db'));
    rt.exec(`
      INSERT INTO assignments (id, status, requester_thread_id, assignee_bot_id, assignee_thread_id, created_at, json, finished_at)
      VALUES ('asg-grp-old', 'completed', 'grp-main', 'bot-wb', 'grp-wb', 100, '{"brief":"Historical group brief"}', 120);
    `);
    rt.close();

    const reader = new OmbDataReader(dir);
    const decision = routeInboundRequest({
      platformId: 'workbuddy',
      headers: {
        'x-omb-thread': 'grp-wb',
        'x-omb-bot': 'bot-wb',
        'x-omb-turn': 'turn-grp-unmentioned',
      },
      body: {
        model: 'workbuddy',
        messages: [{ role: 'user', content: 'Casual chat in group without mentioning bot' }],
      },
      ombReader: reader,
    });

    expect(decision.kind).toBe('ignore_unaddressed');
  });

  it('Regression #3: /new must NOT re-run an active or historical assignment', () => {
    const dir = setupDir(true);

    const msg = new DatabaseSync(path.join(dir, 'messages.db'));
    msg.exec(`
      INSERT INTO messages VALUES ('dm-1', 'm1', 200, 'user', 'text', '/new', '{}');
    `);
    msg.close();

    const rt = new DatabaseSync(path.join(dir, 'runtime.db'));
    rt.exec(`
      INSERT INTO assignments (id, status, requester_thread_id, assignee_bot_id, assignee_thread_id, created_at, json, finished_at)
      VALUES ('asg-active-1', 'running', 'grp-main', 'bot-yb', 'dm-1', 150, '{"brief":"Active brief that must not run on /new"}', NULL);
    `);
    rt.close();

    const reader = new OmbDataReader(dir);
    const decision = routeInboundRequest({
      platformId: 'yuanbao',
      headers: {
        'x-omb-thread': 'dm-1',
        'x-omb-bot': 'bot-yb',
        'x-omb-turn': 'turn-new-cmd',
      },
      body: {
        model: 'yuanbao',
        messages: [{ role: 'user', content: '/new' }],
      },
      ombReader: reader,
    });

    expect(decision.kind).toBe('command');
    if (decision.kind === 'command') {
      expect(decision.command).toBe('new');
    }
  });

  it('ignores active assignment belonging to a different assignee_bot_id', () => {
    const dir = setupDir(true);

    const msg = new DatabaseSync(path.join(dir, 'messages.db'));
    msg.exec(`
      INSERT INTO messages VALUES ('dm-1', 'm1', 200, 'user', 'text', 'Hello bot-yb', '{}');
    `);
    msg.close();

    const rt = new DatabaseSync(path.join(dir, 'runtime.db'));
    rt.exec(`
      INSERT INTO assignments (id, status, requester_thread_id, assignee_bot_id, assignee_thread_id, created_at, json, finished_at)
      VALUES ('asg-other-bot', 'running', 'grp-main', 'bot-other', 'dm-1', 150, '{"brief":"Brief for bot-other"}', NULL);
    `);
    rt.close();

    const reader = new OmbDataReader(dir);
    const ctx = reader.getThreadContext('dm-1', { botId: 'bot-yb' });
    expect(ctx?.activeAssignment ?? null).toBeNull();

    const decision = routeInboundRequest({
      platformId: 'yuanbao',
      headers: {
        'x-omb-thread': 'dm-1',
        'x-omb-bot': 'bot-yb',
        'x-omb-turn': 'turn-dm-yb',
      },
      body: {
        model: 'yuanbao',
        messages: [{ role: 'user', content: 'Hello bot-yb' }],
      },
      ombReader: reader,
    });

    expect(decision.kind).toBe('execute');
    if (decision.kind === 'execute') {
      expect(decision.identity.sessionType).toBe('dm');
      expect(decision.promptText).not.toContain('Brief for bot-other');
    }
  });

  it('ignores active assignment when roomRequest.id does not match current turn roomRequest', () => {
    const dir = setupDir(true);

    const msg = new DatabaseSync(path.join(dir, 'messages.db'));
    msg.exec(`
      INSERT INTO messages VALUES ('grp-wb', 'm-rr-new', 200, 'user', 'text', 'Fresh group request', '{"roomRequest":{"id":"rr-new","phase":"ask"}}');
    `);
    msg.close();

    const rt = new DatabaseSync(path.join(dir, 'runtime.db'));
    rt.exec(`
      INSERT INTO assignments (id, status, requester_thread_id, assignee_bot_id, assignee_thread_id, created_at, json, finished_at)
      VALUES ('asg-rr-old', 'running', 'grp-main', 'bot-wb', 'grp-wb', 150, '{"brief":"Stale rr-old brief","roomRequestId":"rr-old"}', NULL);
    `);
    rt.close();

    const reader = new OmbDataReader(dir);
    const decision = routeInboundRequest({
      platformId: 'workbuddy',
      headers: {
        'x-omb-thread': 'grp-wb',
        'x-omb-bot': 'bot-wb',
        'x-omb-turn': 'turn-rr-new',
      },
      body: {
        model: 'workbuddy',
        messages: [{ role: 'user', content: 'Fresh group request' }],
      },
      ombReader: reader,
    });

    expect(decision.kind).toBe('execute');
    if (decision.kind === 'execute') {
      expect(decision.identity.sessionType).toBe('group');
      expect(decision.promptText).toContain('Fresh group request');
      expect(decision.promptText).not.toContain('Stale rr-old brief');
    }
  });

  it('routes valid active delegation when status is active, bot matches, and roomRequest.id matches', () => {
    const dir = setupDir(true);

    const msg = new DatabaseSync(path.join(dir, 'messages.db'));
    msg.exec(`
      INSERT INTO messages VALUES ('grp-wb', 'm-rr-valid', 200, 'user', 'text', 'Please analyze logs', '{"roomRequest":{"id":"rr-valid","phase":"ask"}}');
    `);
    msg.close();

    const rt = new DatabaseSync(path.join(dir, 'runtime.db'));
    rt.exec(`
      INSERT INTO assignments (id, status, requester_thread_id, assignee_bot_id, assignee_thread_id, created_at, json, finished_at)
      VALUES ('asg-rr-valid', 'running', 'grp-main', 'bot-wb', 'grp-wb', 150, '{"brief":"Analyze production logs for rr-valid","roomRequestId":"rr-valid"}', NULL);
    `);
    rt.close();

    const reader = new OmbDataReader(dir);
    const decision = routeInboundRequest({
      platformId: 'workbuddy',
      headers: {
        'x-omb-thread': 'grp-wb',
        'x-omb-bot': 'bot-wb',
        'x-omb-turn': 'turn-rr-valid',
      },
      body: {
        model: 'workbuddy',
        messages: [{ role: 'user', content: 'Please analyze logs' }],
      },
      ombReader: reader,
    });

    expect(decision.kind).toBe('execute');
    if (decision.kind === 'execute') {
      expect(decision.identity.sessionType).toBe('delegation');
      expect(decision.identity.delegationTaskId).toBe('asg-rr-valid');
      expect(decision.promptText).toContain('Analyze production logs for rr-valid');
    }
  });
});
