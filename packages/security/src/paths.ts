import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface RuntimePaths {
  rootDir: string;
  dbPath: string;
  logsDir: string;
  mediaDir: string;
  secretsPath: string;
  backupsDir: string;
}

const DEFAULT_REPO_MARKERS = ['pnpm-workspace.yaml', 'packages'];

function looksLikeGitRepo(dirPath: string): boolean {
  const resolved = path.resolve(dirPath);
  const hasGit = fs.existsSync(path.join(resolved, '.git'));
  const hasMarkers = DEFAULT_REPO_MARKERS.every((m) => fs.existsSync(path.join(resolved, m)));
  return hasGit && hasMarkers;
}

export function resolveRuntimePaths(overrideDir?: string): RuntimePaths {
  const candidate =
    overrideDir ??
    process.env.MAUSHUB_DATA_DIR ??
    path.join(process.env.LOCALAPPDATA ?? os.homedir(), 'MausHub');

  const rootDir = path.resolve(candidate);
  const allowInRepoTest = process.env.NODE_ENV === 'test' && rootDir.includes(`${path.sep}tmp`);
  if (!allowInRepoTest) {
    let current = rootDir;
    for (;;) {
      if (looksLikeGitRepo(current)) {
        throw new Error(
          `Refusing to place MausHub runtime data inside Git repository (${current}). Set MAUSHUB_DATA_DIR to an external path.`,
        );
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  return {
    rootDir,
    dbPath: path.join(rootDir, 'maushub.db'),
    logsDir: path.join(rootDir, 'logs'),
    mediaDir: path.join(rootDir, 'media'),
    secretsPath: path.join(rootDir, 'secrets.dpapi.json'),
    backupsDir: path.join(rootDir, 'backups'),
  };
}

export function ensureRuntimePaths(paths: RuntimePaths): RuntimePaths {
  fs.mkdirSync(paths.rootDir, { recursive: true });
  fs.mkdirSync(paths.logsDir, { recursive: true });
  fs.mkdirSync(paths.mediaDir, { recursive: true });
  fs.mkdirSync(paths.backupsDir, { recursive: true });
  return paths;
}
