export interface WxMemSyncHealth {
  ok: boolean;
  baseUrl: string;
  details?: Record<string, unknown>;
  error?: string;
}

export class WxMemSyncClient {
  private readonly baseUrl: string;

  constructor(baseUrl = 'http://127.0.0.1:8798') {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  async health(): Promise<WxMemSyncHealth> {
    try {
      const res = await fetch(`${this.baseUrl}/api/status`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) {
        return { ok: false, baseUrl: this.baseUrl, error: `HTTP ${res.status}` };
      }
      const details = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return { ok: true, baseUrl: this.baseUrl, details };
    } catch (err) {
      return {
        ok: false,
        baseUrl: this.baseUrl,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async search(query: string): Promise<unknown> {
    const res = await fetch(
      `${this.baseUrl}/api/search?q=${encodeURIComponent(query)}`,
      { signal: AbortSignal.timeout(5000) },
    );
    if (!res.ok) throw new Error(`WxMemSync search HTTP ${res.status}`);
    return res.json();
  }

  async triggerSync(): Promise<unknown> {
    const res = await fetch(`${this.baseUrl}/api/sync`, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`WxMemSync sync HTTP ${res.status}`);
    return res.json().catch(() => ({ ok: true }));
  }
}
