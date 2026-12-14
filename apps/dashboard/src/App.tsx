import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  Col,
  Descriptions,
  Layout,
  Menu,
  message,
  Radio,
  Row,
  Space,
  Statistic,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  ApiOutlined,
  AppstoreOutlined,
  BugOutlined,
  ClockCircleOutlined,
  ClusterOutlined,
  DashboardOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  MessageOutlined,
  QuestionCircleOutlined,
  ReloadOutlined,
  RobotOutlined,
  SettingOutlined,
  UnorderedListOutlined,
} from '@ant-design/icons';

const { Header, Sider, Content } = Layout;
const { Title, Text } = Typography;

type NavKey =
  | 'overview'
  | 'tasks'
  | 'agents'
  | 'models'
  | 'sessions'
  | 'wechat'
  | 'services'
  | 'automations'
  | 'backup'
  | 'diagnostics'
  | 'settings';

class HttpError extends Error {
  constructor(public readonly status: number) {
    super(`HTTP ${status}`);
  }
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    ...init,
  });
  if (!res.ok) {
    throw new HttpError(res.status);
  }
  return res.json() as Promise<T>;
}

const TASK_STATUS_LABEL: Record<string, string> = {
  Queued: '排队中',
  Running: '执行中',
  WaitingExternal: '等待 AI 回复',
  WaitingApproval: '等待你确认',
  Verifying: '校验结果中',
  Suspended: '已挂起',
  Completed: '已完成',
  Failed: '执行失败',
  Cancelled: '已取消',
};

const CONFIRMATION_KIND_INFO: Record<string, { label: string; tip: string }> = {
  missing_identity: {
    label: '来源身份缺失',
    tip: '通常是外部探测或缺少聊天来源信息的无效请求，可直接点击“忽略清理”。',
  },
  session_drift: {
    label: '软件窗口被手动切换',
    tip: '执行期间检测到你切换了目标软件窗口。为防止回复发错人，系统已自动暂停；切回原窗口后点“批准继续”即可恢复。',
  },
  uncertain_completion: {
    label: 'AI 回复未确认完整',
    tip: '未检测到明确的完成标志，系统不敢把半截内容发出去；若确认已完成可点“批准继续”，否则点“拒绝取消”。',
  },
  ambiguous_prompt: {
    label: '高风险/需人工确认',
    tip: '目标软件弹窗请求操作授权或内容需确认；在客户端确认后点“批准继续”。',
  },
};

const PAGE_GUIDE: Record<NavKey, { title: string; desc: string }> = {
  overview: {
    title: '系统总览（仪表盘）',
    desc: '一眼查看当前有多少任务正在排队/执行、有哪些异常需要你点一下确认、以及元宝 / Muse / WorkBuddy / 微信是否在线。平时不用管，出红标再点进去处理即可。',
  },
  tasks: {
    title: '任务中心 = 所有 AI 对话任务的“运行流水账”',
    desc: '你每次在微信或 OpenMausBot 里向元宝、Muse、WorkBuddy 提问，都会在这里生成一条任务记录，可以看到它是在排队、执行中、等待确认还是已完成；卡住时可点右侧“取消任务”释放队列。',
  },
  agents: {
    title: 'Agent 中心 = 外部 AI 客户端连接与签到控制',
    desc: '监控元宝（浏览器）、Muse（浏览器）、WorkBuddy（桌面端）的登录状态。若某平台显示“未就绪”，可点“立即探测”检查，或在此手动触发 WorkBuddy 每日积分签到。',
  },
  models: {
    title: '模型中心 = 已打通可用的 AI 模型清单（只读）',
    desc: '展示当前 MausHub 已注册并隔离路由的直连模型 ID 列表，供 OpenMausBot 调用，无需手动配置。',
  },
  sessions: {
    title: '会话管理 = 聊天窗口与 AI 对话的“隔离房间表”',
    desc: '保证“私聊、群聊、子任务”各自使用独立的外部对话窗口，绝不串话。若你想强制某个对话重新开一个新窗口，点右侧“重开新对话 (/new)”即可。',
  },
  wechat: {
    title: '微信中心 = 微信消息桥接与防丢发件箱',
    desc: '显示微信长轮询连接状态和待发队列（Outbox）。即使遇到断网或重启，未发出的微信回复都会安全保存在这里，网络恢复后自动补发；也可手动点“重试发送”。',
  },
  services: {
    title: '服务管理 = 后台守护进程开关',
    desc: '查看 MausHub 后台服务与 OpenMausBot 桌面端存活状态。改完配置或遇到异常卡死时，可直接点“重启服务”（会自动等待在途任务安全结束）。',
  },
  automations: {
    title: '自动化 = 后台定时巡检与签到任务',
    desc: '展示已开启的定时任务（如 WorkBuddy 每日自动签到、Muse 主动消息轮询）的上次运行时间与结果摘要，也可点“立即运行”手动触发一次。',
  },
  backup: {
    title: '数据与备份 = 数据库健康检查与加密热备',
    desc: '点击“立即加密备份”会把运行数据库无锁快照并使用本机 AES-256-GCM 密钥加密保存为 .db.enc 文件，防止误删或损坏。',
  },
  diagnostics: {
    title: '人工确认与日志 = 需要你拍板的拦截项 & 运行事件',
    desc: '当系统检测到“来源不明的请求”、“手动切换了 AI 窗口”或“回复疑似没生成完”时，会停在这里等你确认。历史调试产生的“来源身份缺失”噪音可直接点“一键清理无效待办”。',
  },
  settings: {
    title: '系统设置 = 全局总闸与周边服务状态',
    desc: '控制是否暂停接收新任务、是否进入维护模式（开启后新任务会直接返回 503 提示维护中），并查看 OpenMausBot 数据库与 WxMemSync 记忆服务的连通情况。',
  },
};

function statusColor(status: string): string {
  if (status === 'Completed' || status === 'delivered' || status === 'ok') return 'green';
  if (status === 'Running' || status === 'WaitingExternal' || status === 'Verifying' || status === 'Queued') return 'blue';
  if (status === 'WaitingApproval' || status === 'Suspended' || status === 'needs_manual') return 'orange';
  if (status === 'Failed' || status === 'failed' || status === 'error') return 'red';
  return 'default';
}

export default function App() {
  const [nav, setNav] = useState<NavKey>(() => {
    const hash = window.location.hash.replace('#', '') as NavKey;
    return hash && hash in PAGE_GUIDE ? hash : 'overview';
  });

  const [authError, setAuthError] = useState(false);
  const [confFilter, setConfFilter] = useState<'open' | 'all'>('open');
  const [overview, setOverview] = useState<any>(null);
  const [tasks, setTasks] = useState<any[]>([]);
  const [models, setModels] = useState<any[]>([]);
  const [sessions, setSessions] = useState<any[]>([]);
  const [wechat, setWechat] = useState<{ status: any; inbox: any[]; outbox: any[] }>({
    status: null,
    inbox: [],
    outbox: [],
  });
  const [services, setServices] = useState<any>(null);
  const [automations, setAutomations] = useState<any[]>([]);
  const [backup, setBackup] = useState<{ status: any; integrity: any }>({
    status: null,
    integrity: null,
  });
  const [diagnostics, setDiagnostics] = useState<{ logs: any[]; confirmations: any[] }>({
    logs: [],
    confirmations: [],
  });
  const [settingsData, setSettingsData] = useState<any>(null);
  const [compat, setCompat] = useState<any>(null);

  const refreshAll = useCallback(async () => {
    try {
      const [ov, tk, md, ss, wxSt, wxIn, wxOut, svc, auto, bkSt, bkInt, lg, cf, st, cp] =
        await Promise.all([
          apiJson<any>('/api/overview'),
          apiJson<{ tasks: any[] }>('/api/tasks'),
          apiJson<{ models: any[] }>('/api/models'),
          apiJson<{ sessions: any[] }>('/api/sessions'),
          apiJson<any>('/api/wechat/status'),
          apiJson<{ inbox: any[] }>('/api/wechat/inbox'),
          apiJson<{ outbox: any[] }>('/api/wechat/outbox'),
          apiJson<any>('/api/services'),
          apiJson<{ jobs: any[] }>('/api/automations'),
          apiJson<any>('/api/backup/status'),
          apiJson<any>('/api/backup/integrity'),
          apiJson<{ logs: any[] }>('/api/logs'),
          apiJson<{ confirmations: any[] }>('/api/confirmations'),
          apiJson<any>('/api/settings'),
          apiJson<any>('/api/omb/compatibility'),
        ]);
      setAuthError(false);
      setOverview(ov);
      setTasks(tk.tasks);
      setModels(md.models);
      setSessions(ss.sessions);
      setWechat({ status: wxSt, inbox: wxIn.inbox, outbox: wxOut.outbox });
      setServices(svc);
      setAutomations(auto.jobs);
      setBackup({ status: bkSt, integrity: bkInt });
      setDiagnostics({ logs: lg.logs, confirmations: cf.confirmations });
      setSettingsData(st);
      setCompat(cp);
    } catch (err) {
      if (err instanceof HttpError && err.status === 401) {
        setAuthError(true);
      }
    }
  }, []);

  useEffect(() => {
    void refreshAll();
    const es = new EventSource('/api/events');
    const onEv = () => {
      void refreshAll();
    };
    es.addEventListener('task.transition', onEv);
    es.addEventListener('session.bound', onEv);
    es.addEventListener('session.reset', onEv);
    es.addEventListener('delivery.updated', onEv);
    es.addEventListener('confirmation.created', onEv);
    const timer = setInterval(() => void refreshAll(), 10_000);
    return () => {
      es.close();
      clearInterval(timer);
    };
  }, [refreshAll]);

  const openConfirmations = useMemo(
    () => diagnostics.confirmations.filter((c) => c.status === 'open'),
    [diagnostics.confirmations],
  );

  const visibleConfirmations = useMemo(
    () => (confFilter === 'open' ? openConfirmations : diagnostics.confirmations),
    [confFilter, openConfirmations, diagnostics.confirmations],
  );

  const menuItems = [
    { key: 'overview', icon: <DashboardOutlined />, label: '系统总览' },
    { key: 'tasks', icon: <UnorderedListOutlined />, label: '任务中心' },
    { key: 'agents', icon: <RobotOutlined />, label: 'Agent 中心' },
    { key: 'models', icon: <AppstoreOutlined />, label: '模型中心' },
    { key: 'sessions', icon: <ClusterOutlined />, label: '会话管理' },
    { key: 'wechat', icon: <MessageOutlined />, label: '微信中心' },
    { key: 'services', icon: <ApiOutlined />, label: '服务管理' },
    { key: 'automations', icon: <ClockCircleOutlined />, label: '自动化' },
    { key: 'backup', icon: <DatabaseOutlined />, label: '数据与备份' },
    {
      key: 'diagnostics',
      icon: <BugOutlined />,
      label: (
        <Space size={6}>
          <span>人工确认与日志</span>
          {openConfirmations.length > 0 && <Badge count={openConfirmations.length} size="small" />}
        </Space>
      ),
    },
    { key: 'settings', icon: <SettingOutlined />, label: '系统设置' },
  ];

  const onMenuClick = (key: NavKey) => {
    setNav(key);
    window.location.hash = key;
  };

  const guide = PAGE_GUIDE[nav];

  return (
    <Layout style={{ minHeight: '100vh' }}>
      <Sider width={220} theme="dark">
        <div style={{ padding: '16px 20px', color: '#fff', fontWeight: 700, fontSize: 18 }}>
          MausHub 控制台
        </div>
        <Menu
          theme="dark"
          mode="inline"
          selectedKeys={[nav]}
          items={menuItems}
          onClick={(e) => onMenuClick(e.key as NavKey)}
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
              status={overview?.maintenanceMode ? 'warning' : overview?.ok ? 'success' : 'warning'}
              text={
                overview?.maintenanceMode
                  ? '维护模式中（暂停接单）'
                  : overview?.intakePaused
                    ? '已暂停接新任务'
                    : overview?.ok
                      ? '系统运行正常'
                      : '部分平台未就绪'
              }
            />
            <Text>运行任务：{overview?.activeTaskCount ?? 0}</Text>
            <Button
              type="link"
              style={{ padding: 0 }}
              onClick={() => onMenuClick('diagnostics')}
            >
              待人工确认：{openConfirmations.length}
            </Button>
          </Space>
          <Tooltip title="立即从后台重新拉取所有状态与日志">
            <Button icon={<ReloadOutlined />} onClick={() => void refreshAll()}>
              刷新
            </Button>
          </Tooltip>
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

          <Alert
            type="info"
            showIcon
            icon={<QuestionCircleOutlined />}
            message={guide.title}
            description={guide.desc}
            style={{ marginBottom: 16 }}
          />

          {nav === 'overview' && (
            <Space direction="vertical" size="large" style={{ width: '100%' }}>
              <Row gutter={16}>
                <Col span={6}>
                  <Card>
                    <Statistic title="正在执行的任务" value={overview?.activeTaskCount ?? 0} />
                  </Card>
                </Col>
                <Col span={6}>
                  <Card>
                    <Statistic title="累计处理任务" value={overview?.totalTaskCount ?? 0} />
                  </Card>
                </Col>
                <Col span={6}>
                  <Card
                    hoverable
                    onClick={() => onMenuClick('diagnostics')}
                    title={null}
                  >
                    <Statistic
                      title="待人工确认（点击查看）"
                      value={openConfirmations.length}
                      valueStyle={openConfirmations.length > 0 ? { color: '#fa8c16' } : undefined}
                    />
                  </Card>
                </Col>
                <Col span={6}>
                  <Card>
                    <Statistic
                      title="微信桥接状态"
                      value={overview?.wechat?.connected ? '在线' : '未连接'}
                    />
                  </Card>
                </Col>
              </Row>

              <Card title="直连执行平台状态（元宝 / Muse / WorkBuddy）">
                <Row gutter={16}>
                  {(overview?.platforms ?? []).map((p: any) => (
                    <Col span={8} key={p.platformId}>
                      <Card size="small" title={p.platformId.toUpperCase()}>
                        <Space direction="vertical">
                          <Tag color={p.ok ? 'green' : 'red'}>{p.ok ? '已就绪' : '未就绪'}</Tag>
                          <Text type="secondary">{p.reason || '登录态与连接正常'}</Text>
                        </Space>
                      </Card>
                    </Col>
                  ))}
                </Row>
              </Card>
            </Space>
          )}

          {nav === 'tasks' && (
            <Card title="任务中心（最近 200 条）">
              <Table
                rowKey="id"
                dataSource={tasks}
                size="small"
                columns={[
                  { title: '任务 ID', dataIndex: 'id', width: 210, ellipsis: true },
                  { title: '执行平台', dataIndex: 'platformId', width: 100 },
                  { title: '模型', dataIndex: 'modelId', width: 140 },
                  {
                    title: '当前状态',
                    dataIndex: 'status',
                    width: 130,
                    render: (v: string) => (
                      <Tag color={statusColor(v)}>{TASK_STATUS_LABEL[v] ?? v}</Tag>
                    ),
                  },
                  { title: '提问内容摘要', dataIndex: 'promptText', ellipsis: true },
                  {
                    title: '操作',
                    width: 110,
                    render: (_: unknown, row: any) => (
                      <Tooltip title="中止此任务并立即释放该平台的排队名额，让后面的任务继续执行">
                        <Button
                          size="small"
                          danger
                          disabled={['Completed', 'Failed', 'Cancelled'].includes(row.status)}
                          onClick={async () => {
                            await apiJson(`/api/tasks/${row.id}/cancel`, { method: 'POST' });
                            void message.success('已取消任务并释放队列');
                            void refreshAll();
                          }}
                        >
                          取消任务
                        </Button>
                      </Tooltip>
                    ),
                  },
                ]}
              />
            </Card>
          )}

          {nav === 'agents' && (
            <Card
              title="Agent 中心"
              extra={
                <Tooltip title="自动连接 WorkBuddy 桌面端并领取今日 Buddy 加油站积分">
                  <Button
                    type="primary"
                    onClick={async () => {
                      const res = await apiJson<any>('/api/agents/workbuddy/checkin', {
                        method: 'POST',
                      });
                      if (res.ok) void message.success(res.summary || '签到完成');
                      else void message.error(res.error || '签到失败');
                    }}
                  >
                    立即 WorkBuddy 签到
                  </Button>
                </Tooltip>
              }
            >
              <Table
                rowKey="platformId"
                dataSource={overview?.platforms ?? []}
                columns={[
                  { title: '平台', dataIndex: 'platformId' },
                  {
                    title: '状态',
                    dataIndex: 'ok',
                    render: (ok: boolean) => (
                      <Tag color={ok ? 'green' : 'red'}>{ok ? '在线就绪' : '未就绪'}</Tag>
                    ),
                  },
                  { title: '状态说明', dataIndex: 'reason' },
                  {
                    title: '操作',
                    render: (_: unknown, row: any) => (
                      <Tooltip title="实时检测该平台的浏览器/客户端是否已打开并登录">
                        <Button
                          size="small"
                          onClick={async () => {
                            await apiJson(`/api/agents/${row.platformId}/health`, {
                              method: 'POST',
                            });
                            void message.success(`已完成 ${row.platformId} 实时探测`);
                            void refreshAll();
                          }}
                        >
                          立即探测
                        </Button>
                      </Tooltip>
                    ),
                  },
                ]}
              />
            </Card>
          )}

          {nav === 'models' && (
            <Card title={`模型中心（已注册 ${models.length} 个直连模型）`}>
              <Table
                rowKey="modelId"
                dataSource={models}
                size="small"
                columns={[
                  { title: '模型 ID', dataIndex: 'modelId' },
                  { title: '所属隔离平台', dataIndex: 'platformId' },
                  {
                    title: '流式输出',
                    dataIndex: 'supportsStreaming',
                    render: (v: boolean) => (v ? '支持' : '否'),
                  },
                  {
                    title: '文件/图片附件',
                    dataIndex: 'supportsAttachments',
                    render: (v: boolean) => (v ? '支持' : '否'),
                  },
                ]}
              />
            </Card>
          )}

          {nav === 'sessions' && (
            <Card title="会话绑定与隔离管理">
              <Table
                rowKey="id"
                dataSource={sessions}
                size="small"
                columns={[
                  { title: '会话隔离键 (Binding Key)', dataIndex: 'bindingKey', ellipsis: true },
                  { title: '类型', dataIndex: 'sessionType', width: 100 },
                  { title: '代次', dataIndex: 'generation', width: 70 },
                  {
                    title: '状态',
                    dataIndex: 'isActive',
                    width: 80,
                    render: (v: boolean) => (
                      <Tag color={v ? 'green' : 'default'}>{v ? '当前生效' : '历史'}</Tag>
                    ),
                  },
                  {
                    title: '操作',
                    width: 130,
                    render: (_: unknown, row: any) =>
                      row.isActive ? (
                        <Tooltip title="等同于发送 /new：下次该聊天来消息时将在目标软件里开启全新对话，不接续旧上下文">
                          <Button
                            size="small"
                            onClick={async () => {
                              await apiJson(
                                `/api/sessions/${encodeURIComponent(row.bindingKey)}/reset`,
                                { method: 'POST' },
                              );
                              void message.success('已开启新代次会话');
                              void refreshAll();
                            }}
                          >
                            重开新对话
                          </Button>
                        </Tooltip>
                      ) : null,
                  },
                ]}
              />
            </Card>
          )}

          {nav === 'wechat' && (
            <Space direction="vertical" size="large" style={{ width: '100%' }}>
              <Card title="微信连接状态">
                <Descriptions size="small" column={3}>
                  <Descriptions.Item label="桥接服务">
                    {wechat.status?.running ? '运行中' : '未启用'}
                  </Descriptions.Item>
                  <Descriptions.Item label="长轮询连接">
                    {wechat.status?.connected ? '已连接' : '未连接'}
                  </Descriptions.Item>
                  <Descriptions.Item label="当前对话代次">
                    {wechat.status?.threadGeneration ?? 1}
                  </Descriptions.Item>
                </Descriptions>
              </Card>
              <Card title="持久化发件箱 (Outbox)">
                <Table
                  rowKey="id"
                  dataSource={wechat.outbox}
                  size="small"
                  columns={[
                    { title: '消息类型', dataIndex: 'kind', width: 90 },
                    {
                      title: '发送状态',
                      dataIndex: 'status',
                      width: 100,
                      render: (v: string) => <Tag color={statusColor(v)}>{v}</Tag>,
                    },
                    { title: '正文内容', dataIndex: 'text', ellipsis: true },
                    { title: '失败原因', dataIndex: 'lastError', ellipsis: true },
                    {
                      title: '操作',
                      width: 100,
                      render: (_: unknown, row: any) =>
                        row.status !== 'delivered' ? (
                          <Tooltip title="立即重新放入发送队列尝试向微信补发">
                            <Button
                              size="small"
                              onClick={async () => {
                                await apiJson(`/api/wechat/outbox/${row.id}/retry`, {
                                  method: 'POST',
                                });
                                void message.success('已重新加入发送队列');
                                void refreshAll();
                              }}
                            >
                              重试发送
                            </Button>
                          </Tooltip>
                        ) : null,
                    },
                  ]}
                />
              </Card>
            </Space>
          )}

          {nav === 'services' && (
            <Card title="服务管理 (Supervisor)">
              <Alert
                type={services?.supervisorOnline ? 'success' : 'info'}
                message={
                  services?.supervisorOnline
                    ? '守护进程 Supervisor 在线（异常退出会自动拉起）'
                    : 'Supervisor 未连接（当前以独立 Server 模式运行）'
                }
                style={{ marginBottom: 16 }}
              />
              <Table
                rowKey="name"
                dataSource={services?.services ?? []}
                columns={[
                  { title: '服务名', dataIndex: 'name' },
                  { title: '运行状态', dataIndex: 'state' },
                  { title: '进程 PID', dataIndex: 'pid' },
                  {
                    title: '控制',
                    render: (_: unknown, row: any) => (
                      <Tooltip title="通知守护进程重启核心服务（仅 maushub-server 支持热重启）">
                        <Button
                          size="small"
                          disabled={row.name !== 'maushub-server'}
                          onClick={async () => {
                            await apiJson(`/api/services/${row.name}/restart`, { method: 'POST' });
                            void message.success('已发送重启请求');
                          }}
                        >
                          重启服务
                        </Button>
                      </Tooltip>
                    ),
                  },
                ]}
              />
            </Card>
          )}

          {nav === 'automations' && (
            <Card title="自动化与定时巡检任务">
              <Table
                rowKey="id"
                dataSource={automations}
                columns={[
                  { title: '任务名称', dataIndex: 'name' },
                  { title: '上次状态', dataIndex: 'lastStatus' },
                  { title: '上次执行时间', dataIndex: 'lastRunAt' },
                  { title: '执行摘要', dataIndex: 'lastSummary', ellipsis: true },
                  {
                    title: '操作',
                    render: (_: unknown, row: any) => (
                      <Tooltip title="不等定时器，立即手动跑一次该自动化任务">
                        <Button
                          size="small"
                          onClick={async () => {
                            await apiJson(`/api/automations/${row.id}/run`, { method: 'POST' });
                            void message.success('已触发执行');
                            void refreshAll();
                          }}
                        >
                          立即运行
                        </Button>
                      </Tooltip>
                    ),
                  },
                ]}
              />
            </Card>
          )}

          {nav === 'backup' && (
            <Card
              title="数据与 AES-256-GCM 加密热备"
              extra={
                <Tooltip title="无锁在线快照主数据库并用本机 DPAPI 密钥加密为 .db.enc 文件">
                  <Button
                    type="primary"
                    onClick={async () => {
                      const res = await apiJson<any>('/api/backup/run', { method: 'POST' });
                      void message.success(`加密备份完成：${res.dest}`);
                      void refreshAll();
                    }}
                  >
                    立即加密备份
                  </Button>
                </Tooltip>
              }
            >
              <Descriptions size="small" column={2} style={{ marginBottom: 16 }}>
                <Descriptions.Item label="数据库文件路径">
                  {backup.status?.dbPath}
                </Descriptions.Item>
                <Descriptions.Item label="数据库完整性检查">
                  <Tag color={backup.integrity?.ok ? 'green' : 'red'}>
                    {backup.integrity?.result}
                  </Tag>
                </Descriptions.Item>
              </Descriptions>
              <Title level={5}>最近备份文件列表</Title>
              {(backup.status?.backups ?? []).map((f: string) => (
                <div key={f}>{f}</div>
              ))}
            </Card>
          )}

          {nav === 'diagnostics' && (
            <Space direction="vertical" size="large" style={{ width: '100%' }}>
              <Card
                title={`待人工确认事项（待处理 ${openConfirmations.length} 条）`}
                extra={
                  <Space>
                    <Radio.Group
                      size="small"
                      value={confFilter}
                      onChange={(e) => setConfFilter(e.target.value)}
                    >
                      <Radio.Button value="open">
                        仅看待处理 ({openConfirmations.length})
                      </Radio.Button>
                      <Radio.Button value="all">
                        全部历史 ({diagnostics.confirmations.length})
                      </Radio.Button>
                    </Radio.Group>
                    <Tooltip title="一键关闭所有没有绑定具体任务的无效待处理项（如外部测试产生的“来源身份缺失”）">
                      <Button
                        size="small"
                        icon={<DeleteOutlined />}
                        disabled={openConfirmations.length === 0}
                        onClick={async () => {
                          const res = await apiJson<{ ok: boolean; dismissed: number }>(
                            '/api/confirmations/dismiss-all',
                            { method: 'POST', body: JSON.stringify({}) },
                          );
                          void message.success(`已一键清理 ${res.dismissed} 条无效待处理项`);
                          void refreshAll();
                        }}
                      >
                        一键清理无效待办
                      </Button>
                    </Tooltip>
                  </Space>
                }
              >
                <Table
                  rowKey="id"
                  dataSource={visibleConfirmations}
                  size="small"
                  columns={[
                    {
                      title: '拦截类型（通俗说明）',
                      dataIndex: 'kind',
                      width: 200,
                      render: (k: string) => {
                        const info = CONFIRMATION_KIND_INFO[k];
                        return (
                          <Tooltip title={info?.tip ?? k}>
                            <Tag color={k === 'session_drift' ? 'red' : 'orange'}>
                              {info?.label ?? k}
                            </Tag>
                          </Tooltip>
                        );
                      },
                    },
                    { title: '具体原因', dataIndex: 'reason' },
                    {
                      title: '状态',
                      dataIndex: 'status',
                      width: 90,
                      render: (s: string) => (
                        <Tag color={s === 'open' ? 'orange' : 'default'}>
                          {s === 'open' ? '待处理' : s === 'approved' ? '已批准' : '已清理/拒绝'}
                        </Tag>
                      ),
                    },
                    {
                      title: '处理操作',
                      width: 180,
                      render: (_: unknown, row: any) =>
                        row.status === 'open' ? (
                          <Space>
                            <Tooltip title="确认无误：若绑定了暂停中的任务，会立即放行重新排队继续执行">
                              <Button
                                size="small"
                                type="primary"
                                onClick={async () => {
                                  await apiJson(`/api/confirmations/${row.id}/resolve`, {
                                    method: 'POST',
                                    body: JSON.stringify({ status: 'approved' }),
                                  });
                                  void message.success('已批准并继续执行');
                                  void refreshAll();
                                }}
                              >
                                批准继续
                              </Button>
                            </Tooltip>
                            <Tooltip title="忽略/取消：标记为拒绝，若绑定了暂停中的任务会取消任务并释放队列">
                              <Button
                                size="small"
                                danger
                                onClick={async () => {
                                  await apiJson(`/api/confirmations/${row.id}/resolve`, {
                                    method: 'POST',
                                    body: JSON.stringify({ status: 'rejected' }),
                                  });
                                  void message.success('已拒绝/清理');
                                  void refreshAll();
                                }}
                              >
                                {row.taskId ? '拒绝取消' : '忽略清理'}
                              </Button>
                            </Tooltip>
                          </Space>
                        ) : (
                          <Text type="secondary">{row.resolutionNote || '已处理'}</Text>
                        ),
                    },
                  ]}
                />
              </Card>
              <Card title="最近运行事件日志">
                <Table
                  rowKey={(_, i) => String(i)}
                  dataSource={diagnostics.logs}
                  size="small"
                  columns={[
                    { title: '时间', dataIndex: 'at', width: 200 },
                    { title: '事件类型', dataIndex: 'type', width: 160 },
                    { title: '详细信息', dataIndex: 'summary', ellipsis: true },
                  ]}
                />
              </Card>
            </Space>
          )}

          {nav === 'settings' && (
            <Card title="系统设置与周边服务连通性">
              <Space direction="vertical" size="middle" style={{ width: '100%' }}>
                <Space size="large">
                  <Tooltip title="开启后不再接收新任务（HTTP 503 INTAKE_PAUSED），正在执行的任务会跑完">
                    <Space>
                      <Text>暂停接收新任务：</Text>
                      <Switch
                        checked={Boolean(settingsData?.settings?.intakePaused)}
                        onChange={async (checked) => {
                          await apiJson('/api/settings', {
                            method: 'PATCH',
                            body: JSON.stringify({ intakePaused: checked }),
                          });
                          void message.success(checked ? '已暂停接收新任务' : '已恢复接收新任务');
                          void refreshAll();
                        }}
                      />
                    </Space>
                  </Tooltip>
                  <Tooltip title="开启后进入维护模式（HTTP 503 MAINTENANCE_MODE），守护进程也会暂停自动重启">
                    <Space>
                      <Text>维护模式：</Text>
                      <Switch
                        checked={Boolean(settingsData?.settings?.maintenanceMode)}
                        onChange={async (checked) => {
                          await apiJson('/api/settings', {
                            method: 'PATCH',
                            body: JSON.stringify({ maintenanceMode: checked }),
                          });
                          void message.success(checked ? '已进入维护模式' : '已退出维护模式');
                          void refreshAll();
                        }}
                      />
                    </Space>
                  </Tooltip>
                </Space>
                <Descriptions bordered size="small" column={2}>
                  <Descriptions.Item label="OpenMausBot 数据库兼容性">
                    <Tag color={compat?.compatible ? 'green' : 'red'}>
                      {compat?.compatible ? '结构兼容' : '不兼容'}
                    </Tag>
                  </Descriptions.Item>
                  <Descriptions.Item label="WxMemSync 记忆服务">
                    <Tag color={settingsData?.wxMemSync?.ok ? 'green' : 'red'}>
                      {settingsData?.wxMemSync?.ok
                        ? '在线正常'
                        : `未连通 (${settingsData?.wxMemSync?.error ?? '未知'})`}
                    </Tag>
                  </Descriptions.Item>
                  <Descriptions.Item label="已托管本机密钥键名（仅显示名称）" span={2}>
                    {(settingsData?.secretKeys ?? []).join(', ') || '无'}
                  </Descriptions.Item>
                </Descriptions>
              </Space>
            </Card>
          )}
        </Content>
      </Layout>
    </Layout>
  );
}
