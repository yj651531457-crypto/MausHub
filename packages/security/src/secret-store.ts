import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<boolean>;
  listKeys(): Promise<string[]>;
}

export class MemorySecretStore implements SecretStore {
  private readonly store = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }

  async delete(key: string): Promise<boolean> {
    return this.store.delete(key);
  }

  async listKeys(): Promise<string[]> {
    return [...this.store.keys()].sort();
  }
}

export class DpapiSecretStore implements SecretStore {
  private readonly filePath: string;
  private readonly cache = new Map<string, { value: string | null; mtimeMs: number }>();
  private readonly inFlight = new Map<string, Promise<string | null>>();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private readMap(): Record<string, string> {
    if (!fs.existsSync(this.filePath)) return {};
    const raw = fs.readFileSync(this.filePath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, string>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  }

  private writeMap(map: Record<string, string>): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  private runDpapiAsync(mode: 'protect' | 'unprotect', payload: string): Promise<string> {
    const script =
      mode === 'protect'
        ? [
            'Add-Type -AssemblyName System.Security',
            '$raw = [Console]::In.ReadToEnd()',
            '$bytes = [System.Text.Encoding]::UTF8.GetBytes($raw)',
            '$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
            '[Console]::Out.Write([Convert]::ToBase64String($enc))',
          ].join('; ')
        : [
            'Add-Type -AssemblyName System.Security',
            '$raw = [Console]::In.ReadToEnd()',
            '$bytes = [Convert]::FromBase64String($raw.Trim())',
            '$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
            '[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($dec))',
          ].join('; ');

    return new Promise<string>((resolve, reject) => {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', (err) => {
        reject(new Error(`DPAPI ${mode} failed: ${err.message}`));
      });
      child.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`DPAPI ${mode} failed: ${stderr || `exit ${code}`}`));
          return;
        }
        resolve(stdout);
      });
      child.stdin.end(payload, 'utf8');
    });
  }

  async get(key: string): Promise<string | null> {
    if (!fs.existsSync(this.filePath)) {
      this.cache.delete(key);
      return null;
    }
    const mtimeMs = fs.statSync(this.filePath).mtimeMs;
    const cached = this.cache.get(key);
    if (cached && cached.mtimeMs === mtimeMs) {
      return cached.value;
    }

    const flightKey = `${key}:${mtimeMs}`;
    const existingFlight = this.inFlight.get(flightKey);
    if (existingFlight) {
      return existingFlight;
    }

    const promise = (async (): Promise<string | null> => {
      const map = this.readMap();
      const cipher = map[key];
      if (!cipher) {
        this.cache.set(key, { value: null, mtimeMs });
        return null;
      }
      const plain = await this.runDpapiAsync('unprotect', cipher);
      this.cache.set(key, { value: plain, mtimeMs });
      return plain;
    })().finally(() => {
      this.inFlight.delete(flightKey);
    });

    this.inFlight.set(flightKey, promise);
    return promise;
  }

  async set(key: string, value: string): Promise<void> {
    const map = this.readMap();
    map[key] = await this.runDpapiAsync('protect', value);
    this.writeMap(map);
    const mtimeMs = fs.statSync(this.filePath).mtimeMs;
    this.cache.clear();
    this.cache.set(key, { value, mtimeMs });
  }

  async delete(key: string): Promise<boolean> {
    const map = this.readMap();
    if (!(key in map)) return false;
    delete map[key];
    this.writeMap(map);
    const mtimeMs = fs.existsSync(this.filePath) ? fs.statSync(this.filePath).mtimeMs : 0;
    this.cache.clear();
    if (mtimeMs > 0) {
      this.cache.set(key, { value: null, mtimeMs });
    }
    return true;
  }

  async listKeys(): Promise<string[]> {
    return Object.keys(this.readMap()).sort();
  }
}
