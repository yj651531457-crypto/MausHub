import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { TaskAttachment } from '@maushub/contracts';

export interface PlaywrightLike {
  chromium: {
    launchPersistentContext(
      userDataDir: string,
      options?: Record<string, unknown>,
    ): Promise<PlaywrightContextLike>;
    connectOverCDP(
      endpointURL: string,
      options?: Record<string, unknown>,
    ): Promise<PlaywrightBrowserLike>;
    executablePath?(): string;
  };
}

export interface PlaywrightBrowserLike {
  contexts(): PlaywrightContextLike[];
  close(): Promise<void>;
}

export interface PlaywrightContextLike {
  pages(): PlaywrightPageLike[];
  newPage(): Promise<PlaywrightPageLike>;
  close(): Promise<void>;
  on(event: string, listener: (...args: unknown[]) => void): void;
}

export interface PlaywrightLocatorLike {
  first(): PlaywrightLocatorLike;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  click(): Promise<void>;
  fill(value: string): Promise<void>;
  press(key: string): Promise<void>;
  setInputFiles(files: string | string[]): Promise<void>;
}

export interface PlaywrightPageLike {
  url(): string;
  isClosed(): boolean;
  bringToFront?(): Promise<void>;
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
  waitForSelector(selector: string, options?: Record<string, unknown>): Promise<unknown>;
  waitForEvent(event: string, options?: Record<string, unknown>): Promise<{
    setFiles(files: string | string[]): Promise<void>;
  }>;
  locator(selector: string): PlaywrightLocatorLike;
  evaluate<T, A = unknown>(fn: (arg: A) => T | Promise<T>, arg?: A): Promise<T>;
  keyboard: {
    press(key: string): Promise<void>;
  };
  request: {
    get(url: string, options?: Record<string, unknown>): Promise<{
      ok(): boolean;
      headers(): Record<string, string>;
      body(): Promise<Buffer>;
    }>;
  };
}

export function loadPlaywrightCore(): PlaywrightLike {
  const require = createRequire(import.meta.url);
  const candidates = [
    process.env.PLAYWRIGHT_CORE_PATH,
    'playwright-core',
    path.join(
      process.env.APPDATA ?? '',
      'npm',
      'node_modules',
      '@playwright',
      'mcp',
      'node_modules',
      'playwright-core',
    ),
    path.join(process.env.APPDATA ?? '', 'npm', 'node_modules', 'playwright-core'),
  ].filter((x): x is string => Boolean(x));

  for (const mod of candidates) {
    try {
      return require(mod) as PlaywrightLike;
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    'Cannot locate playwright-core. Set PLAYWRIGHT_CORE_PATH or install @playwright/mcp / playwright-core.',
  );
}

export function findBrowserExecutable(pw?: PlaywrightLike): string {
  const candidates = [
    process.env.MAUSHUB_BROWSER_EXE,
    pw?.chromium.executablePath?.(),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ].filter((x): x is string => Boolean(x));

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('No Chromium/Edge executable found. Set MAUSHUB_BROWSER_EXE.');
}

export function guessMediaExt(contentType: string, urlStr: string, fallback = '.bin'): string {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('image/png')) return '.png';
  if (ct.includes('image/jpeg') || ct.includes('image/jpg')) return '.jpg';
  if (ct.includes('image/webp')) return '.webp';
  if (ct.includes('image/gif')) return '.gif';
  if (ct.includes('application/pdf')) return '.pdf';
  if (ct.includes('text/csv')) return '.csv';
  if (ct.includes('text/plain')) return '.txt';
  try {
    const ext = path.extname(new URL(urlStr).pathname);
    if (ext && ext.length <= 6) return ext;
  } catch {
    // ignore invalid URL
  }
  return fallback;
}

export interface RawMediaCandidate {
  kind: 'image' | 'file';
  url: string;
  label?: string;
}

export async function downloadPlaywrightMedia(
  page: PlaywrightPageLike,
  mediaRoot: string,
  site: string,
  mediaList: RawMediaCandidate[],
): Promise<TaskAttachment[]> {
  if (!Array.isArray(mediaList) || mediaList.length === 0) return [];
  const dir = path.join(mediaRoot, site);
  fs.mkdirSync(dir, { recursive: true });
  const saved: TaskAttachment[] = [];
  const seenUrls = new Set<string>();

  for (const item of mediaList.slice(0, 8)) {
    const url = item.url || '';
    if (!url || seenUrls.has(url)) continue;
    seenUrls.add(url);

    try {
      let buf: Buffer | null = null;
      let ct = '';
      if (url.startsWith('data:')) {
        const m = url.match(/^data:([^;]+);base64,(.+)$/);
        if (!m || !m[1] || !m[2]) continue;
        ct = m[1];
        buf = Buffer.from(m[2], 'base64');
      } else if (url.startsWith('blob:')) {
        const b64 = await page.evaluate<{ ct: string; b64: string }, string>(async (blobUrl) => {
          const r = await fetch(blobUrl);
          const ab = await r.arrayBuffer();
          const bytes = new Uint8Array(ab);
          let bin = '';
          for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
          return { ct: r.headers.get('content-type') || '', b64: btoa(bin) };
        }, url);
        ct = b64.ct;
        buf = Buffer.from(b64.b64, 'base64');
      } else if (/^https?:\/\//i.test(url)) {
        const resp = await page.request.get(url, { timeout: 20_000 });
        if (!resp.ok()) continue;
        ct = resp.headers()['content-type'] || '';
        buf = await resp.body();
      }
      if (!buf || buf.length < 100) continue;

      const isImg = item.kind === 'image' || ct.startsWith('image/');
      const ext = guessMediaExt(ct, url, isImg ? '.png' : '.bin');
      const hash = crypto.createHash('sha1').update(url).digest('hex').slice(0, 10);
      const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
      const safeName = `${stamp}-${hash}${ext}`;
      const fullPath = path.join(dir, safeName);
      fs.writeFileSync(fullPath, buf);
      saved.push({
        id: `${site}_${hash}`,
        name: item.label || safeName,
        mimeType: ct || (isImg ? 'image/png' : 'application/octet-stream'),
        localPath: fullPath,
        sizeBytes: buf.length,
        sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      });
    } catch {
      // Skip individual media download failure without failing the whole task
    }
  }
  return saved;
}
