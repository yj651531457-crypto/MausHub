import path from 'node:path';
import { defineConfig } from 'vitest/config';

const root = import.meta.dirname;

export default defineConfig({
  resolve: {
    alias: {
      '@maushub/contracts': path.resolve(root, 'packages/contracts/dist/index.js'),
      '@maushub/security': path.resolve(root, 'packages/security/dist/index.js'),
      '@maushub/observability': path.resolve(root, 'packages/observability/dist/index.js'),
      '@maushub/database': path.resolve(root, 'packages/database/dist/index.js'),
      '@maushub/core': path.resolve(root, 'packages/core/dist/index.js'),
      '@maushub/session-manager': path.resolve(root, 'packages/session-manager/dist/index.js'),
      '@maushub/context-router': path.resolve(root, 'packages/context-router/dist/index.js'),
      '@maushub/scheduler': path.resolve(root, 'packages/scheduler/dist/index.js'),
      '@maushub/result-delivery': path.resolve(root, 'packages/result-delivery/dist/index.js'),
      '@maushub/openmausbot': path.resolve(root, 'integrations/openmausbot/dist/index.js'),
      '@maushub/wechat': path.resolve(root, 'integrations/wechat/dist/index.js'),
      '@maushub/adapter-example': path.resolve(root, 'adapters/example/dist/index.js'),
      '@maushub/adapter-muse': path.resolve(root, 'adapters/muse/dist/index.js'),
      '@maushub/adapter-yuanbao': path.resolve(root, 'adapters/yuanbao/dist/index.js'),
      '@maushub/adapter-workbuddy': path.resolve(root, 'adapters/workbuddy/dist/index.js'),
      '@maushub/server': path.resolve(root, 'apps/server/dist/index.js'),
      '@maushub/supervisor': path.resolve(root, 'apps/supervisor/dist/index.js'),
      '@maushub/wxmemsync': path.resolve(root, 'integrations/wxmemsync/dist/index.js'),
      '@maushub/feeds': path.resolve(root, 'integrations/feeds/dist/index.js'),
    },
  },
  test: {
    environment: 'node',
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
