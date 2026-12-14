import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AgentAdapter } from '@maushub/contracts';
import {
  AdapterRegistry,
  CompletionVerifier,
  TaskStateMachine,
} from '@maushub/core';
import { openDatabase, type MausHubDb } from '@maushub/database';
import { AutomationScheduler } from '@maushub/feeds';
import {
  createLogger,
  MausHubEventBus,
  type Logger,
} from '@maushub/observability';
import { createOmbGatewayServer, OmbDataReader } from '@maushub/openmausbot';
import { ResultCenter } from '@maushub/result-delivery';
import { PlatformScheduler } from '@maushub/scheduler';
import {
  DpapiSecretStore,
  ensureRuntimePaths,
  generateBackupKeyHex,
  MemorySecretStore,
  resolveRuntimePaths,
  type SecretStore,
} from '@maushub/security';
import { SessionManager } from '@maushub/session-manager';
import {
  IlinkClient,
  OmbHookClient,
  WeChatBridgeCore,
  WeChatLiveRunner,
  type IlinkCredentials,
} from '@maushub/wechat';
import { WxMemSyncClient } from '@maushub/wxmemsync';
import { MusePlaywrightAdapter, MuseStubAdapter } from '@maushub/adapter-muse';
import {
  WorkBuddyCdpAdapter,
  WorkBuddyStubAdapter,
  runWorkBuddyCheckin,
} from '@maushub/adapter-workbuddy';
import { YuanbaoPlaywrightAdapter, YuanbaoStubAdapter } from '@maushub/adapter-yuanbao';
import { createControlApiServer, type ServerSettingsState } from './control-api.js';

export interface LocalFileConfig {
  ombDataDir?: string;
  ombHookBaseUrl?: string;
  ombWeChatBotId?: string;
  wechatOwnerId?: string;
  wechatChannelId?: string;
  proxyUrl?: string;
  proxyBypass?: string;
  workbuddyCdpUrl?: string;
  workbuddyExePath?: string;
  wxMemSyncUrl?: string;
  supervisorUrl?: string;
  headless?: boolean;
  ports?: {
    control?: number;
    muse?: number;
    yuanbao?: number;
    workbuddy?: number;
  };
}

export interface MausHubRuntimeConfig {
  dataDir?: string;
  ombDataDir?: string;
  wechatOwnerId?: string;
  adapterMode?: 'live' | 'stub';
  enableWeChatLiveRunner?: boolean;
  enableAutomations?: boolean;
  adapters?: AgentAdapter[];
  secretStore?: SecretStore;
  ports?: {
    control?: number;
    muse?: number;
    yuanbao?: number;
    workbuddy?: number;
  };
  heartbeatIntervalMs?: number;
  allowDirectUnverifiedTestMode?: boolean;
  concurrencyByPlatform?: Record<string, number>;
  controlToken?: string;
  autoProvisionControlToken?: boolean;
}

export interface MausHubRuntime {
  database: MausHubDb;
  logger: Logger;
  eventBus: MausHubEventBus;
  registry: AdapterRegistry;
  stateMachine: TaskStateMachine;
  verifier: CompletionVerifier;
  sessionManager: SessionManager;
  resultCenter: ResultCenter;
  scheduler: PlatformScheduler;
  automationScheduler: AutomationScheduler;
  wechatBridge: WeChatBridgeCore;
  wechatLiveRunner: WeChatLiveRunner | null;
  ombReader: OmbDataReader | null;
  secretStore: SecretStore;
  settings: ServerSettingsState;
  urls: {
    control: string;
    muse: string;
    yuanbao: string;
    workbuddy: string;
  };
  start(): Promise<void>;
  stop(): Promise<void>;
}

function loadLocalFileConfig(rootDir: string): LocalFileConfig {
  const cfgPath = path.join(rootDir, 'config.json');
  if (!fs.existsSync(cfgPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as LocalFileConfig;
  } catch {
    return {};
  }
}

async function listenLoopback(app: FastifyInstance, port: number): Promise<string> {
  return app.listen({ host: '127.0.0.1', port });
}

export function createMausHubRuntime(config: MausHubRuntimeConfig = {}): MausHubRuntime {
  const paths = ensureRuntimePaths(resolveRuntimePaths(config.dataDir));
  const localCfg = loadLocalFileConfig(paths.rootDir);
  const database = openDatabase(paths.dbPath);
  const logger = createLogger({ name: 'maushub-server' });
  const eventBus = new MausHubEventBus();

  const secretStore =
    config.secretStore ??
    (process.env.NODE_ENV === 'test'
      ? new MemorySecretStore()
      : new DpapiSecretStore(paths.secretsPath));

  const adapterMode =
    config.adapterMode ??
    (process.env.MAUSHUB_ADAPTER_MODE === 'live' ? 'live' : 'stub');

  const workbuddyCdpUrl = localCfg.workbuddyCdpUrl ?? 'http://127.0.0.1:9223';

  const museAdapter =
    adapterMode === 'live'
      ? new MusePlaywrightAdapter({
          profileDir: path.join(paths.rootDir, 'browser-profiles', 'muse'),
          mediaDir: paths.mediaDir,
          proxyUrl: localCfg.proxyUrl,
          proxyBypass: localCfg.proxyBypass,
          headless: localCfg.headless ?? true,
        })
      : new MuseStubAdapter();

  const yuanbaoAdapter =
    adapterMode === 'live'
      ? new YuanbaoPlaywrightAdapter({
          profileDir: path.join(paths.rootDir, 'browser-profiles', 'yuanbao'),
          mediaDir: paths.mediaDir,
          headless: localCfg.headless ?? true,
        })
      : new YuanbaoStubAdapter();

  const workbuddyAdapter =
    adapterMode === 'live'
      ? new WorkBuddyCdpAdapter({
          cdpUrl: workbuddyCdpUrl,
          mediaDir: paths.mediaDir,
          workbuddyExePath: localCfg.workbuddyExePath,
        })
      : new WorkBuddyStubAdapter();

  const registry = new AdapterRegistry();
  const adapters = config.adapters ?? [museAdapter, yuanbaoAdapter, workbuddyAdapter];
  for (const adapter of adapters) {
    registry.register(adapter);
  }

  const stateMachine = new TaskStateMachine(database, eventBus);
  const verifier = new CompletionVerifier();
  const sessionManager = new SessionManager(database, eventBus);
  const resultCenter = new ResultCenter(database, eventBus);
  const effectiveOmbDataDir = config.ombDataDir ?? localCfg.ombDataDir;
  const ombReader = effectiveOmbDataDir ? new OmbDataReader(effectiveOmbDataDir) : null;

  const scheduler = new PlatformScheduler({
    database,
    stateMachine,
    verifier,
    registry,
    sessionManager,
    resultCenter,
    eventBus,
    logger,
    concurrencyByPlatform: config.concurrencyByPlatform,
  });

  const wechatOwnerId = config.wechatOwnerId ?? localCfg.wechatOwnerId ?? 'owner@im.wechat';
  const wechatBridge = new WeChatBridgeCore({
    database,
    logger,
    allowedOwnerId: wechatOwnerId,
    autoAppendPushContext: false,
  });

  const ilinkClient = new IlinkClient();
  let wechatLiveRunner: WeChatLiveRunner | null = null;
  if (config.enableWeChatLiveRunner) {
    const ombHookClient = new OmbHookClient({
      baseUrl: localCfg.ombHookBaseUrl ?? 'http://127.0.0.1:8800',
      botId: localCfg.ombWeChatBotId ?? '',
      apiKey: '',
      logger,
    });
    wechatLiveRunner = new WeChatLiveRunner({
      bridge: wechatBridge,
      ilinkClient,
      ombHookClient: {
        sendMessage: async (p) => {
          const apiKey = (await secretStore.get('omb_bot_api_key')) ?? '';
          const botId = (await secretStore.get('omb_wechat_bot_id')) ?? localCfg.ombWeChatBotId ?? '';
          const client = new OmbHookClient({
            baseUrl: localCfg.ombHookBaseUrl ?? 'http://127.0.0.1:8800',
            botId,
            apiKey,
            logger,
          });
          return client.sendMessage(p);
        },
      } as OmbHookClient,
      resultCenter,
      eventBus,
      logger,
      ownerId: wechatOwnerId,
      channelId: localCfg.wechatChannelId ?? 'wx-main',
      mediaDir: paths.mediaDir,
      getCredentials: async (): Promise<IlinkCredentials | null> => {
        const raw = await secretStore.get('wechat_ilink_credentials');
        if (!raw) return null;
        return JSON.parse(raw) as IlinkCredentials;
      },
    });
  }

  const automationScheduler = new AutomationScheduler(logger);
  automationScheduler.register({
    id: 'workbuddy-daily-checkin',
    name: 'WorkBuddy Daily Check-in',
    intervalMs: 60 * 60 * 1000,
    enabled: Boolean(config.enableAutomations),
    run: async () => {
      const r = await runWorkBuddyCheckin(workbuddyCdpUrl);
      return r.ok ? (r.summary ?? 'OK') : (r.error ?? 'Failed');
    },
  });
  automationScheduler.register({
    id: 'muse-proactive-poll',
    name: 'Muse Proactive Message Poll',
    intervalMs: 30_000,
    enabled: Boolean(config.enableAutomations) && museAdapter instanceof MusePlaywrightAdapter,
    run: async () => {
      if (!(museAdapter instanceof MusePlaywrightAdapter)) return 'Skipped (stub)';
      const res = await museAdapter.pollProactive();
      for (const msg of res.newMessages) {
        const text = msg.text ? `（muse）${msg.text}` : '（muse）发来新图片/文件';
        wechatBridge.enqueueFinalReply(`muse_proactive_${Date.now()}`, wechatOwnerId, text, msg.attachments);
      }
      return `loggedIn=${res.loggedIn}, new=${res.newMessages.length}`;
    },
  });

  const ports = {
    control: config.ports?.control ?? localCfg.ports?.control ?? 18890,
    muse: config.ports?.muse ?? localCfg.ports?.muse ?? 18897,
    yuanbao: config.ports?.yuanbao ?? localCfg.ports?.yuanbao ?? 18898,
    workbuddy: config.ports?.workbuddy ?? localCfg.ports?.workbuddy ?? 18899,
  };

  const settings: ServerSettingsState = {
    intakePaused: false,
    maintenanceMode: false,
    workbuddyCdpUrl,
    supervisorUrl: localCfg.supervisorUrl ?? 'http://127.0.0.1:18891',
    ports,
  };

  const wxMemSyncClient = new WxMemSyncClient(localCfg.wxMemSyncUrl ?? 'http://127.0.0.1:8798');
  const dashboardDistDir = path.resolve(import.meta.dirname, '..', '..', 'dashboard', 'dist');

  let activeControlToken = config.controlToken ?? process.env.MAUSHUB_CONTROL_TOKEN;

  const controlApp = createControlApiServer({
    database,
    paths,
    secretStore,
    registry,
    stateMachine,
    sessionManager,
    resultCenter,
    scheduler,
    automationScheduler,
    wxMemSyncClient,
    wechatBridge,
    wechatOwnerId,
    wechatLiveRunner,
    ilinkClient,
    ombReader,
    eventBus,
    settings,
    dashboardDistDir,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    controlToken: activeControlToken,
    getControlToken: () => activeControlToken,
  });

  const makeGateway = (platformId: string) =>
    createOmbGatewayServer({
      platformId,
      database,
      registry,
      scheduler,
      sessionManager,
      resultCenter,
      stateMachine,
      ombReader,
      eventBus,
      logger,
      heartbeatIntervalMs: config.heartbeatIntervalMs,
      allowDirectUnverifiedTestMode: config.allowDirectUnverifiedTestMode,
      getSettings: () => settings,
    });

  const museApp = makeGateway('muse');
  const yuanbaoApp = makeGateway('yuanbao');
  const workbuddyApp = makeGateway('workbuddy');

  const urls = {
    control: '',
    muse: '',
    yuanbao: '',
    workbuddy: '',
  };

  return {
    database,
    logger,
    eventBus,
    registry,
    stateMachine,
    verifier,
    sessionManager,
    resultCenter,
    scheduler,
    automationScheduler,
    wechatBridge,
    wechatLiveRunner,
    ombReader,
    secretStore,
    settings,
    urls,
    async start(): Promise<void> {
      if (!activeControlToken && config.autoProvisionControlToken) {
        let stored = await secretStore.get('control_api_token');
        if (!stored) {
          stored = generateBackupKeyHex();
          await secretStore.set('control_api_token', stored);
        }
        activeControlToken = stored;
      }
      await scheduler.recoverOnStartup();
      if (config.enableAutomations) {
        automationScheduler.start();
      }
      if (wechatLiveRunner) {
        await wechatLiveRunner.start();
      }
      urls.control = await listenLoopback(controlApp, ports.control);
      urls.muse = await listenLoopback(museApp, ports.muse);
      urls.yuanbao = await listenLoopback(yuanbaoApp, ports.yuanbao);
      urls.workbuddy = await listenLoopback(workbuddyApp, ports.workbuddy);
    },
    async stop(): Promise<void> {
      scheduler.stop();
      automationScheduler.stop();
      await wechatLiveRunner?.stop();
      await Promise.all([
        controlApp.close(),
        museApp.close(),
        yuanbaoApp.close(),
        workbuddyApp.close(),
      ]);
      if (museAdapter instanceof MusePlaywrightAdapter) await museAdapter.close();
      if (yuanbaoAdapter instanceof YuanbaoPlaywrightAdapter) await yuanbaoAdapter.close();
      database.close();
    },
  };
}
