import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DpapiSecretStore,
  MemorySecretStore,
  redactSecrets,
  redactString,
  resolveRuntimePaths,
} from '@maushub/security';

describe('Security Baseline (P0-01)', () => {
  it('redacts API keys, bearer tokens, and sensitive fields', () => {
    const fakeKey = ['sk', '1234567890abcdef1234'].join('-');
    const raw = `Authorization: Bearer secret_token_123456 and key ${fakeKey}`;
    const clean = redactString(raw);
    expect(clean).not.toContain('secret_token_123456');
    expect(clean).not.toContain(fakeKey);

    const obj = redactSecrets({
      apiKey: 'my-secret-value',
      nested: { cookie: 'session=abc', ok: 'visible' },
    });
    expect(obj.apiKey).toBe('[REDACTED]');
    expect(obj.nested.cookie).toBe('[REDACTED]');
    expect(obj.nested.ok).toBe('visible');
  });

  it('refuses to place runtime data inside the Git repository', () => {
    expect(() => resolveRuntimePaths('D:\\MausHub\\runtime-bad')).toThrow();
    const external = resolveRuntimePaths(path.join(os.tmpdir(), 'maushub-test-paths'));
    expect(external.dbPath.endsWith('maushub.db')).toBe(true);
  });

  it('MemorySecretStore stores, reads, lists, and deletes secrets', async () => {
    const store = new MemorySecretStore();
    await store.set('wechat_key', 'secret-val');
    expect(await store.get('wechat_key')).toBe('secret-val');
    expect(await store.listKeys()).toEqual(['wechat_key']);
    expect(await store.delete('wechat_key')).toBe(true);
    expect(await store.get('wechat_key')).toBeNull();
  });

  it('secret-scan.mjs passes with 0 secrets in D:\\MausHub', () => {
    const out = execFileSync('node', ['scripts/secret-scan.mjs'], {
      cwd: 'D:\\MausHub',
      encoding: 'utf8',
    });
    expect(out).toContain('0 secrets found');
  });

  it('DpapiSecretStore caches reads across mtime and invalidates on set/delete', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maushub-dpapi-'));
    try {
      const secretsFile = path.join(tmpDir, 'secrets.dpapi.json');
      const store = new DpapiSecretStore(secretsFile);
      await store.set('demo_key', 'demo_secret_123');
      expect(await store.get('demo_key')).toBe('demo_secret_123');

      // Second read should hit mtime cache instantaneously
      const t0 = Date.now();
      expect(await store.get('demo_key')).toBe('demo_secret_123');
      expect(Date.now() - t0).toBeLessThan(100);

      expect(await store.delete('demo_key')).toBe(true);
      expect(await store.get('demo_key')).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
