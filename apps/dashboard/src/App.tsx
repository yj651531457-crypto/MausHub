import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Badge, Layout, Menu, Space, Typography } from 'antd';
import type { MenuProps } from 'antd';
import {
  ApiOutlined,
  AppstoreOutlined,
  BugOutlined,
  ClusterOutlined,
  DashboardOutlined,
  DatabaseOutlined,
  MessageOutlined,
  RobotOutlined,
  SettingOutlined,
  ToolOutlined,
  UnorderedListOutlined,
} from '@ant-design/icons';
import { HttpError, apiJson, type NavKey } from './api';
import { FeedbackProvider, FeedbackStatusBar } from './feedback';
import { OverviewView } from './views/OverviewView';
import { TasksView } from './views/TasksView';
import { WeChatMemoryView } from './views/WeChatMemoryView';
import { PlatformsView } from './views/PlatformsView';
import {
  BackupView,
  LogsAndConfirmationsView,
  ModelsView,
  ServicesView,
  SessionsView,
  SettingsView,
} from './views/AdvancedViews';

const { Header, Sider, Content } = Layout;
const { Text } = Typography;

const LEGACY_HASH_MAP: Record<string, NavKey> = {
  overview: 'overview',
  tasks: 'tasks',
  wechat: 'wechat',
  platforms: 'platforms',
  agents: 'platforms',
  automations: 'platforms',
  diagnostics: 'overview',
  sessions: 'adv-sessions',
  models: 'adv-models',
  services: 'adv-services',
  backup: 'adv-backup',
  settings: 'adv-settings',
  'adv-sessions': 'adv-sessions',
  'adv-models': 'adv-models',
  'adv-services': 'adv-services',
  'adv-logs': 'adv-logs',
  'adv-backup': 'adv-backup',
  'adv-settings': 'adv-settings',
};

function resolveInitialNav(): NavKey {
  const hash = window.location.hash.replace(/^#/, '');
  return LEGACY_HASH_MAP[hash] ?? 'overview';
}

function DashboardShell() {
  const [nav, setNav] = useState<NavKey>(() => resolveInitialNav());
  const [openKeys, setOpenKeys] = useState<string[]>(() =>
    resolveInitialNav().startsWith('adv-') ? ['advanced'] : [],
  );

  const [authError, setAuthError] = useState(false);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [tabLoading, setTabLoading] = useState(false);

  const [overview, setOverview] = useState<any>(null);
  const [tasks, setTasks] = useState<any[]>([]);
  const [deliveries, setDeliveries] = useState<any[]>([]);
  const [wechatData, setWechatData] = useState<{
    status: any;
    inbox: any[];
    outbox: any[];
    wxMemSync: any;
  }>({ status: null, inbox: [], outbox: [], wxMemSync: null });
  const [automations, setAutomations] = useState<any[]>([]);
  const [sessions, setSessions] = useState<any[]>([]);
  const [models, setModels] = useState<any[]>([]);
  const [services, setServices] = useState<any>(null);
  const [logsData, setLogsData] = useState<{ logs: any[]; confirmations: any[] }>({
    logs: [],
    confirmations: [],
  });
  const [diskLogs, setDiskLogs] = useState<{ path: string; lines: string[] } | null>(null);
  const [backupStatus, setBackupStatus] = useState<any>(null);
  const [settingsBundle, setSettingsBundle] = useState<{ settings: any; compat: any }>({
    settings: null,
    compat: null,
  });

  const navRef = useRef<NavKey>(nav);
  navRef.current = nav;

  const handleApiError = useCallback((err: unknown, rethrow = false) => {
    if (err instanceof HttpError && err.status === 401) {
      setAuthError(true);
    }
    if (rethrow) throw err;
  }, []);

  const refreshOverview = useCallback(
    async (rethrow = false) => {
      setOverviewLoading(true);
      try {
        const ov = await apiJson<any>('/api/overview');
        setAuthError(false);
        setOverview(ov);
      } catch (err) {
        handleApiError(err, rethrow);
      } finally {
        setOverviewLoading(false);
      }
    },
    [handleApiError],
  );

  const refreshTab = useCallback(
    async (target: NavKey, rethrow = false) => {
      if (target === 'overview') {
        await refreshOverview(rethrow);
        return;
      }
      setTabLoading(true);
      try {
        if (target === 'tasks') {
          const [tk, dl] = await Promise.all([
            apiJson<{ tasks: any[] }>('/api/tasks'),
            apiJson<{ deliveries: any[] }>('/api/deliveries'),
          ]);
          setTasks(tk.tasks);
          setDeliveries(dl.deliveries);
        } else if (target === 'wechat') {
          const [st, inboxRes, outboxRes, wxMem] = await Promise.all([
            apiJson<any>('/api/wechat/status'),
            apiJson<{ inbox: any[] }>('/api/wechat/inbox'),
            apiJson<{ outbox: any[] }>('/api/wechat/outbox'),
            apiJson<any>('/api/wxmemsync/status'),
          ]);
          setWechatData({
            status: st,
            inbox: inboxRes.inbox,
            outbox: outboxRes.outbox,
            wxMemSync: wxMem,
          });
        } else if (target === 'platforms') {
          const [ov, auto] = await Promise.all([
            apiJson<any>('/api/overview'),
            apiJson<{ jobs: any[] }>('/api/automations'),
          ]);
          setOverview(ov);
          setAutomations(auto.jobs);
        } else if (target === 'adv-sessions') {
          const res = await apiJson<{ sessions: any[] }>('/api/sessions');
          setSessions(res.sessions);
        } else if (target === 'adv-models') {
          const res = await apiJson<{ models: any[] }>('/api/models');
          setModels(res.models);
        } else if (target === 'adv-services') {
          const res = await apiJson<any>('/api/services');
          setServices(res);
        } else if (target === 'adv-logs') {
          const [lg, cf] = await Promise.all([
            apiJson<{ logs: any[] }>('/api/logs'),
            apiJson<{ confirmations: any[] }>('/api/confirmations'),
          ]);
          setLogsData({ logs: lg.logs, confirmations: cf.confirmations });
        } else if (target === 'adv-backup') {
          const bk = await apiJson<any>('/api/backup/status');
          setBackupStatus(bk);
        } else if (target === 'adv-settings') {
          const [st, cp] = await Promise.all([
            apiJson<any>('/api/settings'),
            apiJson<any>('/api/omb/compatibility'),
          ]);
          setSettingsBundle({ settings: st, compat: cp });
        }
        setAuthError(false);
      } catch (err) {
        handleApiError(err, rethrow);
      } finally {
        setTabLoading(false);
      }
    },
    [handleApiError, refreshOverview],
  );

  const loadDiskLogs = useCallback(async () => {
    try {
      const res = await apiJson<{ path: string; lines: string[] }>('/api/logs/disk?lines=200');
      setDiskLogs(res);
      return res;
    } catch (err) {
      handleApiError(err, true);
      throw err;
    }
  }, [handleApiError]);

  useEffect(() => {
    void refreshOverview(false);
  }, [refreshOverview]);

  useEffect(() => {
    if (nav !== 'overview') {
      void refreshTab(nav, false);
    }
  }, [nav, refreshTab]);

  useEffect(() => {
    let debounceTimer: number | null = null;
    const scheduleRefresh = () => {
      if (debounceTimer !== null) return;
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null;
        void refreshTab(navRef.current, false);
        if (navRef.current !== 'overview') {
          void refreshOverview(false);
        }
      }, 500);
    };

    const es = new EventSource('/api/events');
    es.addEventListener('task.transition', scheduleRefresh);
    es.addEventListener('session.bound', scheduleRefresh);
    es.addEventListener('session.reset', scheduleRefresh);
    es.addEventListener('delivery.updated', scheduleRefresh);
    es.addEventListener('confirmation.created', scheduleRefresh);

    const timer = window.setInterval(() => {
      void refreshTab(navRef.current, false);
    }, 15_000);

    return () => {
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      es.close();
      window.clearInterval(timer);
    };
  }, [refreshOverview, refreshTab]);

  const openConfCount = overview?.openConfirmationCount ?? 0;

  const menuItems: MenuProps['items'] = [
    {
      key: 'overview',
      icon: <DashboardOutlined />,
      label: (
        <Space size={6}>
          <span>首页概览</span>
          {openConfCount > 0 && <Badge count={openConfCount} size="small" />}
        </Space>
      ),
    },
    { key: 'tasks', icon: <UnorderedListOutlined />, label: '任务与投递' },
    { key: 'wechat', icon: <MessageOutlined />, label: '微信与记忆' },
    { key: 'platforms', icon: <RobotOutlined />, label: '平台与自动化' },
    {
      key: 'advanced',
      icon: <ToolOutlined />,
      label: '高级与诊断',
      children: [
        { key: 'adv-sessions', icon: <ClusterOutlined />, label: '会话隔离 (Binding Key)' },
        { key: 'adv-models', icon: <AppstoreOutlined />, label: '模型清单' },
        { key: 'adv-services', icon: <ApiOutlined />, label: '服务进程' },
        { key: 'adv-logs', icon: <BugOutlined />, label: '运行日志与历史' },
        { key: 'adv-backup', icon: <DatabaseOutlined />, label: '数据与加密备份' },
        { key: 'adv-settings', icon: <SettingOutlined />, label: '系统与兼容设置' },
      ],
    },
  ];

  const handleNavigate = (key: NavKey) => {
    setNav(key);
    if (key.startsWith('adv-') && !openKeys.includes('advanced')) {
      setOpenKeys(['advanced']);
    }
    window.location.hash = key;
  };

  return (
    <Layout style={{ minHeight: '100vh' }}>
      <Sider width={230} theme="dark">
        <div style={{ padding: '16px 20px', color: '#fff', fontWeight: 700, fontSize: 18 }}>
          MausHub 控制台
        </div>
        <Menu
          theme="dark"
          mode="inline"
          selectedKeys={[nav]}
          openKeys={openKeys}
          onOpenChange={(keys) => setOpenKeys(keys)}
          items={menuItems}
          onClick={(e) => handleNavigate(e.key as NavKey)}
        />
      </Sider>
      <Layout>
        <Header
          style={{
            background: '#fff',
            padding: '0 24px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            borderBottom: '1px solid #f0f0f0',
          }}
        >
          <Space size="large">
            <Badge
              status={
                overview?.maintenanceMode
                  ? 'warning'
                  : overview?.intakePaused
                    ? 'warning'
                    : overview?.ok
                      ? 'success'
                      : 'processing'
              }
              text={
                overview?.maintenanceMode
                  ? '维护模式中'
                  : overview?.intakePaused
                    ? '已暂停接新任务'
                    : overview?.ok
                      ? '系统运行正常'
                      : '部分平台待探测或未就绪'
              }
            />
            <Text type="secondary">运行中任务：{overview?.activeTaskCount ?? 0}</Text>
            {openConfCount > 0 && (
              <Text type="warning" strong>
                待人工确认：{openConfCount}
              </Text>
            )}
          </Space>
          <Text type="secondary" style={{ fontSize: 12 }}>
            MausHub 本地控制台
          </Text>
        </Header>

        <Content style={{ padding: 24 }}>
          {authError && (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 16 }}
              message="需要本机认证才能访问控制台"
              description="当前页面缺少本机认证 Cookie。请双击桌面上的「MausHub 管理后台」快捷方式，或右键系统托盘图标点击“打开管理后台”，系统会自动完成本机免密登录。"
            />
          )}

          <FeedbackStatusBar />

          {nav === 'overview' && (
            <OverviewView
              overview={overview}
              loading={overviewLoading}
              onRefresh={() => refreshOverview(true)}
              onNavigate={handleNavigate}
            />
          )}

          {nav === 'tasks' && (
            <TasksView
              tasks={tasks}
              deliveries={deliveries}
              loading={tabLoading}
              onRefresh={() => refreshTab('tasks', true)}
            />
          )}

          {nav === 'wechat' && (
            <WeChatMemoryView
              status={wechatData.status}
              inbox={wechatData.inbox}
              outbox={wechatData.outbox}
              wxMemSync={wechatData.wxMemSync}
              loading={tabLoading}
              onRefresh={() => refreshTab('wechat', true)}
            />
          )}

          {nav === 'platforms' && (
            <PlatformsView
              platforms={overview?.platforms ?? []}
              automations={automations}
              loading={tabLoading}
              onRefresh={() => refreshTab('platforms', true)}
            />
          )}

          {nav === 'adv-sessions' && (
            <SessionsView
              sessions={sessions}
              loading={tabLoading}
              onRefresh={() => refreshTab('adv-sessions', true)}
            />
          )}

          {nav === 'adv-models' && (
            <ModelsView
              models={models}
              loading={tabLoading}
              onRefresh={() => refreshTab('adv-models', true)}
            />
          )}

          {nav === 'adv-services' && (
            <ServicesView
              services={services}
              loading={tabLoading}
              onRefresh={() => refreshTab('adv-services', true)}
            />
          )}

          {nav === 'adv-logs' && (
            <LogsAndConfirmationsView
              logs={logsData.logs}
              diskLogs={diskLogs}
              confirmations={logsData.confirmations}
              loading={tabLoading}
              onRefresh={() => refreshTab('adv-logs', true)}
              onLoadDiskLogs={loadDiskLogs}
            />
          )}

          {nav === 'adv-backup' && (
            <BackupView
              backupStatus={backupStatus}
              loading={tabLoading}
              onRefresh={() => refreshTab('adv-backup', true)}
            />
          )}

          {nav === 'adv-settings' && (
            <SettingsView
              settingsData={settingsBundle.settings}
              compat={settingsBundle.compat}
              loading={tabLoading}
              onRefresh={() => refreshTab('adv-settings', true)}
            />
          )}
        </Content>
      </Layout>
    </Layout>
  );
}

export default function App() {
  return (
    <FeedbackProvider>
      <DashboardShell />
    </FeedbackProvider>
  );
}
