import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAGIC = Buffer.from('MHENC1', 'ascii'); // 6 bytes
const IV_BYTES = 12;
const TAG_BYTES = 16;

export function generateBackupKeyHex(): string {
  return crypto.randomBytes(32).toString('hex');
}

function parseKeyHex(keyHex: string): Buffer {
  const key = Buffer.from(keyHex.trim(), 'hex');
  if (key.length !== 32) {
    throw new Error('AES-256-GCM backup key must be 32 bytes (64 hex characters)');
  }
  return key;
}

export function encryptBufferAes256Gcm(plain: Buffer, keyHex: string): Buffer {
  const key = parseKeyHex(keyHex);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([MAGIC, iv, tag, encrypted]);
}

export function decryptBufferAes256Gcm(payload: Buffer, keyHex: string): Buffer {
  if (payload.length < MAGIC.length + IV_BYTES + TAG_BYTES) {
    throw new Error('Encrypted payload is too short');
  }
  if (!payload.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('Invalid encrypted backup header');
  }
  const key = parseKeyHex(keyHex);
  const ivStart = MAGIC.length;
  const tagStart = ivStart + IV_BYTES;
  const dataStart = tagStart + TAG_BYTES;

  const iv = payload.subarray(ivStart, tagStart);
  const tag = payload.subarray(tagStart, dataStart);
  const ciphertext = payload.subarray(dataStart);

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function encryptFileAes256Gcm(srcPath: string, destPath: string, keyHex: string): void {
  const plain = fs.readFileSync(srcPath);
  const encrypted = encryptBufferAes256Gcm(plain, keyHex);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, encrypted);
}

export function decryptFileAes256Gcm(srcPath: string, destPath: string, keyHex: string): void {
  const payload = fs.readFileSync(srcPath);
  const plain = decryptBufferAes256Gcm(payload, keyHex);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, plain);
}
