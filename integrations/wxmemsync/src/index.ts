export interface WxMemSyncHealth {
  ok: boolean;
  baseUrl: string;
  details?: Record<string, unknown>;
  error?: string;
}

export class WxMemSyncClient {
  private readonly baseUrl: string;
  private cachedCsrfToken: string | null = null;

  constructor(baseUrl = 'http://127.0.0.1:8798') {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private async getCsrfToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.cachedCsrfToken) {
      return this.cachedCsrfToken;
    }
    const res = await fetch(`${this.baseUrl}/`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      throw new Error(`WxMemSync root HTTP ${res.status}`);
    }
    const html = await res.text();
    const match = html.match(/const\s+TOKEN\s*=\s*"([^"]+)"/);
    if (!match?.[1]) {
      throw new Error('WxMemSync CSRF token not found in console HTML');
    }
    this.cachedCsrfToken = match[1];
    return this.cachedCsrfToken;
  }

  private async postWithCsrf<T>(
    apiPath: string,
    body: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<T> {
    const sendOnce = async (token: string) =>
      fetch(`${this.baseUrl}${apiPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': token,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });

    let token = await this.getCsrfToken(false);
    let res = await sendOnce(token);
    if (res.status === 403) {
      this.cachedCsrfToken = null;
      token = await this.getCsrfToken(true);
      res = await sendOnce(token);
    }

    if (!res.ok) {
      const errBody = (await res.json().catch(() => null)) as { error?: string } | null;
      const detail = errBody?.error ? `: ${errBody.error}` : '';
      throw new Error(`WxMemSync ${apiPath} HTTP ${res.status}${detail}`);
    }
    return (await res.json().catch(() => ({ ok: true }))) as T;
  }

  async health(): Promise<WxMemSyncHealth> {
    try {
      const res = await fetch(`${this.baseUrl}/api/health`, {
        signal: AbortSignal.timeout(6000),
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

  async search(query: string, opts?: { tier?: string; limit?: number }): Promise<unknown> {
    return this.postWithCsrf(
      '/api/search',
      {
        query,
        tier: opts?.tier ?? 'all',
        limit: opts?.limit ?? 20,
      },
      8000,
    );
  }

  async triggerSync(): Promise<unknown> {
    return this.postWithCsrf('/api/sync', {}, 10_000);
  }
}
