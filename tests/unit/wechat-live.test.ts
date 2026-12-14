import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertSafeOutboundPath,
  decryptAes128Ecb,
  encryptAes128Ecb,
  generateWechatUin,
} from '@maushub/wechat';

describe('WeChat iLink Client Utilities', () => {
  it('encrypts and decrypts AES-128-ECB payloads symmetrically', () => {
    const key = Buffer.from('0123456789abcdef', 'utf8');
    const plain = Buffer.from('Hello MausHub WeChat Media', 'utf8');
    const enc = encryptAes128Ecb(plain, key);
    const dec = decryptAes128Ecb(enc, key);
    expect(dec.toString('utf8')).toBe('Hello MausHub WeChat Media');
  });

  it('generates valid base64 WeChat UIN', () => {
    const uin = generateWechatUin();
    const decoded = Buffer.from(uin, 'base64').toString('utf8');
    expect(/^\d+$/.test(decoded)).toBe(true);
  });

  it('blocks sensitive files like .env, .key, credentials.json', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maushub-wx-safe-'));
    try {
      const envFile = path.join(tmp, '.env');
      const okFile = path.join(tmp, 'report.txt');
      fs.writeFileSync(envFile, 'SECRET=1', 'utf8');
      fs.writeFileSync(okFile, 'safe content', 'utf8');
      expect(() => assertSafeOutboundPath(envFile)).toThrow();
      expect(assertSafeOutboundPath(okFile)).toBe(path.resolve(okFile));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
