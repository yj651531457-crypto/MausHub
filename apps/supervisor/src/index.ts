import {
  DpapiSecretStore,
  ensureRuntimePaths,
  generateBackupKeyHex,
  resolveRuntimePaths,
} from '@maushub/security';
import { MausHubSupervisor } from './supervisor.js';

export * from './supervisor.js';

const isMain =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.endsWith('index.js');

if (isMain) {
  let controlToken = process.env.MAUSHUB_CONTROL_TOKEN;
  if (!controlToken && process.env.MAUSHUB_DISABLE_AUTH !== '1') {
    const paths = ensureRuntimePaths(resolveRuntimePaths());
    const store = new DpapiSecretStore(paths.secretsPath);
    controlToken = (await store.get('control_api_token')) ?? undefined;
    if (!controlToken) {
      controlToken = generateBackupKeyHex();
      await store.set('control_api_token', controlToken);
    }
  }

  const sup = new MausHubSupervisor({ controlToken });
  const addr = await sup.start();
  console.log(`MausHub Supervisor listening on ${addr}`);

  const shutdown = async () => {
    await sup.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
