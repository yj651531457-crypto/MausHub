import { spawnSync } from 'node:child_process';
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

  private runDpapi(mode: 'protect' | 'unprotect', payload: string): string {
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

    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        input: payload,
        encoding: 'utf8',
        windowsHide: true,
      },
    );
    if (res.status !== 0) {
      throw new Error(`DPAPI ${mode} failed: ${res.stderr || `exit ${res.status}`}`);
    }
    return res.stdout;
  }

  async get(key: string): Promise<string | null> {
    const map = this.readMap();
    const cipher = map[key];
    if (!cipher) return null;
    return this.runDpapi('unprotect', cipher);
  }

  async set(key: string, value: string): Promise<void> {
    const map = this.readMap();
    map[key] = this.runDpapi('protect', value);
    this.writeMap(map);
  }

  async delete(key: string): Promise<boolean> {
    const map = this.readMap();
    if (!(key in map)) return false;
    delete map[key];
    this.writeMap(map);
    return true;
  }

  async listKeys(): Promise<string[]> {
    return Object.keys(this.readMap()).sort();
  }
}
