import { MausHubSupervisor } from './supervisor.js';

export * from './supervisor.js';

const isMain =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.endsWith('index.js');

if (isMain) {
  const sup = new MausHubSupervisor();
  const addr = await sup.start();
  console.log(`MausHub Supervisor listening on ${addr}`);

  const shutdown = async () => {
    await sup.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
