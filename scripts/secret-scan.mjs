import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'runtime',
  'logs',
  'media',
  'browser-profiles',
  'secrets',
]);

const IGNORED_FILES = new Set([
  path.resolve(REPO_ROOT, 'scripts/secret-scan.mjs'),
  path.resolve(REPO_ROOT, 'pnpm-lock.yaml'),
]);

const PATTERNS = [
  { name: 'sk-key', regex: /\bsk-[A-Za-z0-9]{16,}/g },
  { name: 'bak-key', regex: /\bbak_[A-Za-z0-9_]{16,}/g },
  { name: 'cfut-token', regex: /\bcfut_[A-Za-z0-9]{16,}/g },
  { name: 'tvly-key', regex: /\btvly-[A-Za-z0-9_-]{16,}/g },
  { name: 'fc-key', regex: /\bfc-[a-f0-9]{20,}/g },
  { name: 'ibk-key', regex: /\bibk_[A-Za-z0-9]{16,}/g },
  { name: 'google-api-key', regex: /\bAIza[A-Za-z0-9_-]{20,}/g },
  { name: 'github-pat', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}/g },
  { name: 'private-key', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { name: 'wechat-wxid', regex: /\bwxid_[A-Za-z0-9_-]{6,}\b/g },
  { name: 'wechat-im-id', regex: /\b[A-Za-z0-9_-]{18,}@im\.wechat\b/g },
  { name: 'personal-appdata-path', regex: /C:\\Users\\Administrator\\AppData/gi },
];

const findings = [];

function scanDir(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) {
        scanDir(fullPath);
      }
      continue;
    }
    if (!entry.isFile() || IGNORED_FILES.has(path.resolve(fullPath))) {
      continue;
    }
    const ext = path.extname(entry.name).toLowerCase();
    if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.woff', '.woff2'].includes(ext)) {
      continue;
    }
    let content;
    try {
      content = fs.readFileSync(fullPath, 'utf8');
    } catch {
      continue;
    }
    for (const { name, regex } of PATTERNS) {
      regex.lastIndex = 0;
      const match = regex.exec(content);
      if (match) {
        findings.push({
          file: path.relative(REPO_ROOT, fullPath),
          pattern: name,
          sample: `${match[0].slice(0, 8)}...`,
        });
      }
    }
  }
}

scanDir(REPO_ROOT);

if (findings.length > 0) {
  console.error(`Secret scan failed: ${findings.length} potential secret(s) found:`);
  for (const f of findings) {
    console.error(`  - ${f.file} [${f.pattern}] (${f.sample})`);
  }
  process.exit(1);
}

console.log('Secret scan passed: 0 secrets found.');
