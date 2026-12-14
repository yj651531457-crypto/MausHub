import { useCallback, useEffect, useState } from 'react';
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
  Row,
  Space,
  Statistic,
  Switch,
  Table,
  Tag,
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
  MessageOutlined,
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

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'content-type': 'application/json' },
    ...init,
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

function statusColor(status: string): string {
  if (status === 'Completed' || status === 'delivered' || status === 'ok') return 'green';
  if (status === 'Running' || status === 'WaitingExternal' || status === 'Verifying') return 'blue';
  if (status === 'WaitingApproval' || status === 'Suspended' || status === 'needs_manual') return 'orange';
  if (status === 'Failed' || status === 'failed' || status === 'error') return 'red';
  return 'default';
}

export default function App() {
  const [nav, setNav] = useState<NavKey>(() => {
    const hash = window.location.hash.replace('#', '') as NavKey;
    return hash || 'overview';
  });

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
    } catch {
      // ignore transient refresh failure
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

  const menuItems = [
    { key: 'overview', icon: <DashboardOutlined />, label: '总览' },
    { key: 'tasks', icon: <UnorderedListOutlined />, label: '任务中心' },
    { key: 'agents', icon: <RobotOutlined />, label: 'Agent 中心' },
    { key: 'models', icon: <AppstoreOutlined />, label: '模型中心' },
    { key: 'sessions', icon: <ClusterOutlined />, label: '会话管理' },
    { key: 'wechat', icon: <MessageOutlined />, label: '微信中心' },
    { key: 'services', icon: <ApiOutlined />, label: '服务管理' },
    { key: 'automations', icon: <ClockCircleOutlined />, label: '自动化' },
    { key: 'backup', icon: <DatabaseOutlined />, label: '数据与备份' },
    { key: 'diagnostics', icon: <BugOutlined />, label: '日志诊断' },
    { key: 'settings', icon: <SettingOutlined />, label: '系统设置' },
  ];

  const onMenuClick = (key: NavKey) => {
    setNav(key);
    window.location.hash = key;
  };

  return (
    <Layout style={{ minHeight: '100vh' }}>
      <Sider width={210} theme="dark">
        <div style={{ padding: '16px 20px', color: '#fff', fontWeight: 700, fontSize: 18 }}>
          MausHub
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
              status={overview?.ok ? 'success' : 'warning'}
              text={overview?.ok ? '系统正常' : '需关注'}
            />
            <Text>运行任务：{overview?.activeTaskCount ?? 0}</Text>
            <Text>待确认异常：{overview?.openConfirmationCount ?? 0}</Text>
          </Space>
          <Button icon={<ReloadOutlined />} onClick={() => void refreshAll()}>
            刷新
          </Button>
        </Header>

        <Content style={{ padding: 24 }}>
          {nav === 'overview' && (
            <Space direction="vertical" size="large" style={{ width: '100%' }}>
              <Row gutter={16}>
                <Col span={6}>
                  <Card>
                    <Statistic title="活动任务" value={overview?.activeTaskCount ?? 0} />
                  </Card>
                </Col>
                <Col span={6}>
                  <Card>
                    <Statistic title="历史任务总数" value={overview?.totalTaskCount ?? 0} />
                  </Card>
                </Col>
                <Col span={6}>
                  <Card>
                    <Statistic title="待处理确认" value={overview?.openConfirmationCount ?? 0} />
                  </Card>
                </Col>
                <Col span={6}>
                  <Card>
                    <Statistic
                      title="微信连接"
                      value={overview?.wechat?.connected ? '在线' : '未连接'}
                    />
                  </Card>
                </Col>
              </Row>

              <Card title="直连执行平台状态">
                <Row gutter={16}>
                  {(overview?.platforms ?? []).map((p: any) => (
                    <Col span={8} key={p.platformId}>
                      <Card size="small" title={p.platformId.toUpperCase()}>
                        <Space direction="vertical">
                          <Tag color={p.ok ? 'green' : 'red'}>{p.ok ? '就绪' : '异常'}</Tag>
                          <Text type="secondary">{p.reason || '连接正常'}</Text>
                        </Space>
                      </Card>
                    </Col>
                  ))}
                </Row>
              </Card>
            </Space>
          )}

          {nav === 'tasks' && (
            <Card title="任务中心">
              <Table
                rowKey="id"
                dataSource={tasks}
                size="small"
                columns={[
                  { title: '任务 ID', dataIndex: 'id', width: 220 },
                  { title: '平台', dataIndex: 'platformId', width: 100 },
                  { title: '模型', dataIndex: 'modelId', width: 140 },
                  {
                    title: '状态',
                    dataIndex: 'status',
                    width: 130,
                    render: (v: string) => <Tag color={statusColor(v)}>{v}</Tag>,
                  },
                  { title: '提示词摘要', dataIndex: 'promptText', ellipsis: true },
                  {
                    title: '操作',
                    width: 100,
                    render: (_: unknown, row: any) => (
                      <Button
                        size="small"
                        danger
                        disabled={['Completed', 'Failed', 'Cancelled'].includes(row.status)}
                        onClick={async () => {
                          await apiJson(`/api/tasks/${row.id}/cancel`, { method: 'POST' });
                          void message.success('已取消任务');
                          void refreshAll();
                        }}
                      >
                        取消
                      </Button>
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
                      <Tag color={ok ? 'green' : 'red'}>{ok ? '在线' : '未就绪'}</Tag>
                    ),
                  },
                  { title: '详情', dataIndex: 'reason' },
                  {
                    title: '检查',
                    render: (_: unknown, row: any) => (
                      <Button
                        size="small"
                        onClick={async () => {
                          await apiJson(`/api/agents/${row.platformId}/health`, {
                            method: 'POST',
                          });
                          void refreshAll();
                        }}
                      >
                        立即探测
                      </Button>
                    ),
                  },
                ]}
              />
            </Card>
          )}

          {nav === 'models' && (
            <Card title="模型中心（已注册 15 个直连模型）">
              <Table
                rowKey="modelId"
                dataSource={models}
                size="small"
                columns={[
                  { title: '模型 ID', dataIndex: 'modelId' },
                  { title: '所属隔离平台', dataIndex: 'platformId' },
                  {
                    title: '流式',
                    dataIndex: 'supportsStreaming',
                    render: (v: boolean) => (v ? '支持' : '否'),
                  },
                  {
                    title: '附件',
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
                  { title: 'Binding Key', dataIndex: 'bindingKey', ellipsis: true },
                  { title: '类型', dataIndex: 'sessionType', width: 100 },
                  { title: '代次', dataIndex: 'generation', width: 70 },
                  {
                    title: '状态',
                    dataIndex: 'isActive',
                    width: 80,
                    render: (v: boolean) => <Tag color={v ? 'green' : 'default'}>{v ? '当前' : '历史'}</Tag>,
                  },
                  {
                    title: '操作',
                    width: 100,
                    render: (_: unknown, row: any) =>
                      row.isActive ? (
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
                          重置 (/new)
                        </Button>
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
                  <Descriptions.Item label="运行状态">
                    {wechat.status?.running ? '运行中' : '未启用'}
                  </Descriptions.Item>
                  <Descriptions.Item label="连接">
                    {wechat.status?.connected ? '已连接' : '未连接'}
                  </Descriptions.Item>
                  <Descriptions.Item label="对话代次">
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
                    { title: '类型', dataIndex: 'kind', width: 90 },
                    {
                      title: '状态',
                      dataIndex: 'status',
                      width: 100,
                      render: (v: string) => <Tag color={statusColor(v)}>{v}</Tag>,
                    },
                    { title: '正文', dataIndex: 'text', ellipsis: true },
                    { title: '错误', dataIndex: 'lastError', ellipsis: true },
                    {
                      title: '重试',
                      width: 90,
                      render: (_: unknown, row: any) =>
                        row.status !== 'delivered' ? (
                          <Button
                            size="small"
                            onClick={async () => {
                              await apiJson(`/api/wechat/outbox/${row.id}/retry`, {
                                method: 'POST',
                              });
                              void refreshAll();
                            }}
                          >
                            重试
                          </Button>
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
                    ? 'Supervisor 在线（独立守护中）'
                    : 'Supervisor 未连接（当前以独立 Server 模式运行）'
                }
                style={{ marginBottom: 16 }}
              />
              <Table
                rowKey="name"
                dataSource={services?.services ?? []}
                columns={[
                  { title: '服务', dataIndex: 'name' },
                  { title: '状态', dataIndex: 'state' },
                  { title: 'PID', dataIndex: 'pid' },
                  {
                    title: '控制',
                    render: (_: unknown, row: any) => (
                      <Button
                        size="small"
                        onClick={async () => {
                          await apiJson(`/api/services/${row.name}/restart`, { method: 'POST' });
                          void message.success('已发送重启请求');
                        }}
                      >
                        重启
                      </Button>
                    ),
                  },
                ]}
              />
            </Card>
          )}

          {nav === 'automations' && (
            <Card title="自动化与巡检任务">
              <Table
                rowKey="id"
                dataSource={automations}
                columns={[
                  { title: '名称', dataIndex: 'name' },
                  { title: '上次状态', dataIndex: 'lastStatus' },
                  { title: '上次执行', dataIndex: 'lastRunAt' },
                  { title: '摘要', dataIndex: 'lastSummary', ellipsis: true },
                  {
                    title: '操作',
                    render: (_: unknown, row: any) => (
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
                    ),
                  },
                ]}
              />
            </Card>
          )}

          {nav === 'backup' && (
            <Card
              title="数据与在线热备"
              extra={
                <Button
                  type="primary"
                  onClick={async () => {
                    const res = await apiJson<any>('/api/backup/run', { method: 'POST' });
                    void message.success(`热备完成：${res.dest}`);
                    void refreshAll();
                  }}
                >
                  立即 SQLite 热备
                </Button>
              }
            >
              <Descriptions size="small" column={2} style={{ marginBottom: 16 }}>
                <Descriptions.Item label="数据库路径">
                  {backup.status?.dbPath}
                </Descriptions.Item>
                <Descriptions.Item label="完整性检查">
                  <Tag color={backup.integrity?.ok ? 'green' : 'red'}>
                    {backup.integrity?.result}
                  </Tag>
                </Descriptions.Item>
              </Descriptions>
              <Title level={5}>最近备份文件</Title>
              {(backup.status?.backups ?? []).map((f: string) => (
                <div key={f}>{f}</div>
              ))}
            </Card>
          )}

          {nav === 'diagnostics' && (
            <Space direction="vertical" size="large" style={{ width: '100%' }}>
              <Card title="待人工确认事项">
                <Table
                  rowKey="id"
                  dataSource={diagnostics.confirmations}
                  size="small"
                  columns={[
                    { title: '类型', dataIndex: 'kind', width: 150 },
                    { title: '原因', dataIndex: 'reason' },
                    { title: '状态', dataIndex: 'status', width: 90 },
                    {
                      title: '处理',
                      width: 150,
                      render: (_: unknown, row: any) =>
                        row.status === 'open' ? (
                          <Space>
                            <Button
                              size="small"
                              type="primary"
                              onClick={async () => {
                                await apiJson(`/api/confirmations/${row.id}/resolve`, {
                                  method: 'POST',
                                  body: JSON.stringify({ status: 'approved' }),
                                });
                                void refreshAll();
                              }}
                            >
                              批准
                            </Button>
                            <Button
                              size="small"
                              danger
                              onClick={async () => {
                                await apiJson(`/api/confirmations/${row.id}/resolve`, {
                                  method: 'POST',
                                  body: JSON.stringify({ status: 'rejected' }),
                                });
                                void refreshAll();
                              }}
                            >
                              拒绝
                            </Button>
                          </Space>
                        ) : null,
                    },
                  ]}
                />
              </Card>
              <Card title="最近事件与诊断日志">
                <Table
                  rowKey={(_, i) => String(i)}
                  dataSource={diagnostics.logs}
                  size="small"
                  columns={[
                    { title: '时间', dataIndex: 'at', width: 200 },
                    { title: '事件', dataIndex: 'type', width: 160 },
                    { title: '内容', dataIndex: 'summary', ellipsis: true },
                  ]}
                />
              </Card>
            </Space>
          )}

          {nav === 'settings' && (
            <Card title="系统设置与 OMB 兼容性">
              <Space direction="vertical" size="middle" style={{ width: '100%' }}>
                <Space>
                  <Text>暂停接收新任务：</Text>
                  <Switch
                    checked={Boolean(settingsData?.settings?.intakePaused)}
                    onChange={async (checked) => {
                      await apiJson('/api/settings', {
                        method: 'PATCH',
                        body: JSON.stringify({ intakePaused: checked }),
                      });
                      void refreshAll();
                    }}
                  />
                  <Text>维护模式：</Text>
                  <Switch
                    checked={Boolean(settingsData?.settings?.maintenanceMode)}
                    onChange={async (checked) => {
                      await apiJson('/api/settings', {
                        method: 'PATCH',
                        body: JSON.stringify({ maintenanceMode: checked }),
                      });
                      void refreshAll();
                    }}
                  />
                </Space>
                <Descriptions bordered size="small" column={2}>
                  <Descriptions.Item label="OMB 兼容性">
                    <Tag color={compat?.compatible ? 'green' : 'red'}>
                      {compat?.compatible ? '兼容' : '不兼容'}
                    </Tag>
                  </Descriptions.Item>
                  <Descriptions.Item label="已托管密钥键名（脱敏）">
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
