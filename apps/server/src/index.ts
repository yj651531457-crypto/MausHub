import { createMausHubRuntime } from './app.js';

export * from './app.js';
export * from './control-api.js';

const isMain =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.endsWith('index.js');

if (isMain) {
  const mode = process.env.MAUSHUB_ADAPTER_MODE === 'stub' ? 'stub' : 'live';
  const runtime = createMausHubRuntime({
    adapterMode: mode,
    enableWeChatLiveRunner: process.env.MAUSHUB_ENABLE_WECHAT !== '0',
    enableAutomations: process.env.MAUSHUB_ENABLE_AUTOMATIONS !== '0',
    autoProvisionControlToken: process.env.MAUSHUB_DISABLE_AUTH !== '1',
  });

  await runtime.start();
  runtime.logger.info({ urls: runtime.urls, mode }, 'MausHub server started');

  const shutdown = async () => {
    await runtime.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
