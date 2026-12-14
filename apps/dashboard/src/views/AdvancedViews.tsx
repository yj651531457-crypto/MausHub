import { useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Descriptions,
  List,
  Popconfirm,
  Radio,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { DeleteOutlined, ReloadOutlined } from '@ant-design/icons';
import {
  CONFIRMATION_KIND_INFO,
  apiJson,
  formatTime,
} from '../api';
import { useFeedback, waitForServerHealth } from '../feedback';

const { Title, Text } = Typography;

export function SessionsView({
  sessions,
  loading,
  onRefresh,
}: {
  sessions: any[];
  loading: boolean;
  onRefresh: () => Promise<void>;
}) {
  const { runAction } = useFeedback();
  const [activeOnly, setActiveOnly] = useState(true);
  const [resettingKey, setResettingKey] = useState<string | null>(null);
  const rows = activeOnly ? sessions.filter((s) => s.isActive) : sessions;

  return (
    <Card
      title="会话绑定与隔离管理 (Binding Key)"
      extra={
        <Space>
          <Space>
            <Text>仅看当前生效：</Text>
            <Switch checked={activeOnly} onChange={setActiveOnly} />
          </Space>
          <Button
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() =>
              void runAction({
                action: '刷新会话列表',
                fn: () => onRefresh(),
                onSuccess: () => ({ text: '会话隔离列表已刷新' }),
              })
            }
          >
            {loading ? '刷新中...' : '刷新'}
          </Button>
        </Space>
      }
    >
      <Table
        rowKey="id"
        dataSource={rows}
        size="small"
        loading={loading}
        columns={[
          { title: '会话隔离键 (Binding Key)', dataIndex: 'bindingKey', ellipsis: true },
          { title: '平台', dataIndex: 'platformId', width: 95 },
          { title: '类型', dataIndex: 'sessionType', width: 90 },
          { title: '代次', dataIndex: 'generation', width: 65 },
          {
            title: '状态',
            dataIndex: 'isActive',
            width: 85,
            render: (v: boolean) => (
              <Tag color={v ? 'green' : 'default'}>{v ? '当前生效' : '历史'}</Tag>
            ),
          },
          {
            title: '操作',
            width: 125,
            render: (_: unknown, row: any) =>
              row.isActive ? (
                <Button
                  size="small"
                  loading={resettingKey === row.bindingKey}
                  onClick={async () => {
                    setResettingKey(row.bindingKey);
                    try {
                      await runAction({
                        action: '重开新对话',
                        fn: async () => {
                          await apiJson(
                            `/api/sessions/${encodeURIComponent(row.bindingKey)}/reset`,
                            { method: 'POST' },
                          );
                          await onRefresh();
                        },
                        onSuccess: () => ({
                          text: '已开启新代次会话，下次消息将创建新对话',
                        }),
                      });
                    } finally {
                      setResettingKey(null);
                    }
                  }}
                >
                  {resettingKey === row.bindingKey ? '重置中...' : '重开新对话'}
                </Button>
              ) : null,
          },
        ]}
      />
    </Card>
  );
}

export function ModelsView({
  models,
  loading,
  onRefresh,
}: {
  models: any[];
  loading: boolean;
  onRefresh: () => Promise<void>;
}) {
  const { runAction } = useFeedback();

  return (
    <Card
      title={`已注册直连模型清单（${models.length} 个）`}
      extra={
        <Button
          icon={<ReloadOutlined />}
          loading={loading}
          onClick={() =>
            void runAction({
              action: '刷新模型清单',
              fn: () => onRefresh(),
              onSuccess: () => ({ text: '直连模型清单已刷新' }),
            })
          }
        >
          {loading ? '刷新中...' : '刷新'}
        </Button>
      }
    >
      <Table
        rowKey="modelId"
        dataSource={models}
        size="small"
        loading={loading}
        pagination={false}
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
  );
}

export function ServicesView({
  services,
  loading,
  onRefresh,
}: {
  services: any;
  loading: boolean;
  onRefresh: () => Promise<void>;
}) {
  const { runAction } = useFeedback();
  const [acting, setActing] = useState<string | null>(null);

  const runServiceAction = async (name: string, action: 'start' | 'stop' | 'restart') => {
    setActing(`${name}:${action}`);
    const actionLabel =
      action === 'start' ? '启动服务' : action === 'stop' ? '停止服务' : '重启服务';
    try {
      await runAction({
        action: `${actionLabel} (${name})`,
        pendingText:
          action === 'restart'
            ? '正在重启服务并等待重新上线...'
            : `正在执行 ${actionLabel}...`,
        showPendingToast: true,
        fn: async () => {
          await apiJson(`/api/services/${encodeURIComponent(name)}/${action}`, {
            method: 'POST',
          });
          if (action === 'restart' || action === 'start') {
            await waitForServerHealth(20_000);
          }
          await onRefresh();
        },
        onSuccess: () => ({
          text:
            action === 'restart'
              ? '服务已重启并恢复在线'
              : action === 'start'
                ? '服务已启动上线'
                : '已发送停止指令',
        }),
      });
    } finally {
      setActing(null);
    }
  };

  return (
    <Card
      title="守护进程与服务管理 (Supervisor)"
      extra={
        <Button
          icon={<ReloadOutlined />}
          loading={loading}
          onClick={() =>
            void runAction({
              action: '刷新服务状态',
              fn: () => onRefresh(),
              onSuccess: () => ({ text: 'Supervisor 服务状态已刷新' }),
            })
          }
        >
          {loading ? '刷新中...' : '刷新'}
        </Button>
      }
    >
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
        pagination={false}
        columns={[
          { title: '服务名', dataIndex: 'name' },
          { title: '运行状态', dataIndex: 'state' },
          { title: '进程 PID', dataIndex: 'pid' },
          { title: '重启次数', dataIndex: 'restarts' },
          { title: '在途任务', dataIndex: 'activeTasks' },
          { title: '最近错误', dataIndex: 'lastError', ellipsis: true },
          {
            title: '控制',
            width: 245,
            render: (_: unknown, row: any) =>
              row.name === 'maushub-server' ? (
                <Space>
                  <Button
                    size="small"
                    loading={acting === 'maushub-server:start'}
                    onClick={() => void runServiceAction('maushub-server', 'start')}
                  >
                    {acting === 'maushub-server:start' ? '启动中...' : '启动'}
                  </Button>
                  <Popconfirm
                    title="确认停止 maushub-server？停止后控制台将暂时无法访问。"
                    onConfirm={() => void runServiceAction('maushub-server', 'stop')}
                  >
                    <Button size="small" danger loading={acting === 'maushub-server:stop'}>
                      {acting === 'maushub-server:stop' ? '停止中...' : '停止'}
                    </Button>
                  </Popconfirm>
                  <Popconfirm
                    title="确认重启 maushub-server？"
                    onConfirm={() => void runServiceAction('maushub-server', 'restart')}
                  >
                    <Button
                      size="small"
                      type="primary"
                      loading={acting === 'maushub-server:restart'}
                    >
                      {acting === 'maushub-server:restart' ? '重启中...' : '重启'}
                    </Button>
                  </Popconfirm>
                </Space>
              ) : (
                <Text type="secondary">外部桌面进程</Text>
              ),
          },
        ]}
      />
    </Card>
  );
}

export function LogsAndConfirmationsView({
  logs,
  diskLogs,
  confirmations,
  loading,
  onRefresh,
  onLoadDiskLogs,
}: {
  logs: any[];
  diskLogs: { path: string; lines: string[] } | null;
  confirmations: any[];
  loading: boolean;
  onRefresh: () => Promise<void>;
  onLoadDiskLogs: () => Promise<{ path: string; lines: string[] }>;
}) {
  const { runAction } = useFeedback();
  const [confFilter, setConfFilter] = useState<'open' | 'all'>('all');
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [dismissLoading, setDismissLoading] = useState(false);
  const [diskLoading, setDiskLoading] = useState(false);

  const openConfs = confirmations.filter((c) => c.status === 'open');
  const visible = confFilter === 'open' ? openConfs : confirmations;

  return (
    <Card
      title="人工确认历史与底层运行日志"
      extra={
        <Button
          icon={<ReloadOutlined />}
          loading={loading}
          onClick={() =>
            void runAction({
              action: '刷新日志与确认记录',
              fn: () => onRefresh(),
              onSuccess: () => ({ text: '事件流与确认记录已刷新' }),
            })
          }
        >
          {loading ? '刷新中...' : '刷新'}
        </Button>
      }
    >
      <Tabs
        items={[
          {
            key: 'events',
            label: `实时事件流（${logs.length}）`,
            children: (
              <Table
                rowKey={(_, i) => String(i)}
                dataSource={logs}
                size="small"
                columns={[
                  {
                    title: '时间',
                    dataIndex: 'at',
                    width: 190,
                    render: (v: string) => formatTime(v),
                  },
                  { title: '事件类型', dataIndex: 'type', width: 160 },
                  { title: '详细信息', dataIndex: 'summary', ellipsis: true },
                ]}
              />
            ),
          },
          {
            key: 'disk',
            label: '磁盘服务日志 (server.log)',
            children: (
              <Space direction="vertical" style={{ width: '100%' }}>
                <Space>
                  <Button
                    size="small"
                    loading={diskLoading}
                    onClick={async () => {
                      setDiskLoading(true);
                      try {
                        await runAction({
                          action: '读取磁盘服务日志',
                          fn: () => onLoadDiskLogs(),
                          onSuccess: (res) => ({
                            text: `已读取最新 ${res.lines.length} 行 server.log`,
                          }),
                        });
                      } finally {
                        setDiskLoading(false);
                      }
                    }}
                  >
                    {diskLoading ? '读取中...' : '读取最新 200 行'}
                  </Button>
                  {diskLogs?.path && <Text type="secondary">{diskLogs.path}</Text>}
                </Space>
                <pre
                  style={{
                    background: '#141414',
                    color: '#d9d9d9',
                    padding: 12,
                    borderRadius: 6,
                    maxHeight: 420,
                    overflow: 'auto',
                    fontSize: 12,
                  }}
                >
                  {(diskLogs?.lines ?? ['点击上方“读取最新 200 行”加载磁盘日志']).join('\n')}
                </pre>
              </Space>
            ),
          },
          {
            key: 'confirmations',
            label: `人工确认记录（待处理 ${openConfs.length} / 全部 ${confirmations.length}）`,
            children: (
              <Space direction="vertical" style={{ width: '100%' }}>
                <Space>
                  <Radio.Group
                    size="small"
                    value={confFilter}
                    onChange={(e) => setConfFilter(e.target.value)}
                  >
                    <Radio.Button value="open">仅待处理 ({openConfs.length})</Radio.Button>
                    <Radio.Button value="all">全部历史 ({confirmations.length})</Radio.Button>
                  </Radio.Group>
                  <Button
                    size="small"
                    icon={<DeleteOutlined />}
                    loading={dismissLoading}
                    disabled={openConfs.length === 0}
                    onClick={async () => {
                      setDismissLoading(true);
                      try {
                        await runAction({
                          action: '一键清理无效待办',
                          fn: async () => {
                            const res = await apiJson<{ ok: boolean; dismissed: number }>(
                              '/api/confirmations/dismiss-all',
                              { method: 'POST', body: JSON.stringify({}) },
                            );
                            await onRefresh();
                            return res;
                          },
                          onSuccess: (res) => ({
                            status: res.dismissed > 0 ? 'success' : 'warning',
                            text:
                              res.dismissed > 0
                                ? `已清理 ${res.dismissed} 条无效待办`
                                : '没有可清理的无效待办',
                          }),
                        });
                      } finally {
                        setDismissLoading(false);
                      }
                    }}
                  >
                    {dismissLoading ? '清理中...' : '一键清理无效待办'}
                  </Button>
                </Space>
                <Table
                  rowKey="id"
                  dataSource={visible}
                  size="small"
                  columns={[
                    {
                      title: '拦截类型',
                      dataIndex: 'kind',
                      width: 170,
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
                      width: 100,
                      render: (s: string) => (
                        <Tag color={s === 'open' ? 'orange' : 'default'}>
                          {s === 'open' ? '待处理' : s === 'approved' ? '已批准' : '已拒绝/清理'}
                        </Tag>
                      ),
                    },
                    {
                      title: '操作',
                      width: 190,
                      render: (_: unknown, row: any) =>
                        row.status === 'open' ? (
                          <Space>
                            <Button
                              size="small"
                              type="primary"
                              loading={resolvingId === row.id}
                              onClick={async () => {
                                setResolvingId(row.id);
                                try {
                                  await runAction({
                                    action: '批准继续执行',
                                    fn: async () => {
                                      await apiJson(`/api/confirmations/${row.id}/resolve`, {
                                        method: 'POST',
                                        body: JSON.stringify({ status: 'approved' }),
                                      });
                                      await onRefresh();
                                    },
                                    onSuccess: () => ({ text: '已批准继续执行' }),
                                  });
                                } finally {
                                  setResolvingId(null);
                                }
                              }}
                            >
                              {resolvingId === row.id ? '处理中...' : '批准继续'}
                            </Button>
                            <Button
                              size="small"
                              danger
                              loading={resolvingId === row.id}
                              onClick={async () => {
                                setResolvingId(row.id);
                                try {
                                  await runAction({
                                    action: '拒绝/清理确认项',
                                    fn: async () => {
                                      await apiJson(`/api/confirmations/${row.id}/resolve`, {
                                        method: 'POST',
                                        body: JSON.stringify({ status: 'rejected' }),
                                      });
                                      await onRefresh();
                                    },
                                    onSuccess: () => ({ text: '已拒绝/清理该待办项' }),
                                  });
                                } finally {
                                  setResolvingId(null);
                                }
                              }}
                            >
                              {row.taskId ? '拒绝取消' : '忽略清理'}
                            </Button>
                          </Space>
                        ) : (
                          <Text type="secondary">{row.resolutionNote || '已处理'}</Text>
                        ),
                    },
                  ]}
                />
              </Space>
            ),
          },
        ]}
      />
    </Card>
  );
}

export function BackupView({
  backupStatus,
  loading,
  onRefresh,
}: {
  backupStatus: any;
  loading: boolean;
  onRefresh: () => Promise<void>;
}) {
  const { runAction } = useFeedback();
  const [backupLoading, setBackupLoading] = useState(false);
  const [integrityLoading, setIntegrityLoading] = useState(false);
  const [integrity, setIntegrity] = useState<{ ok: boolean; result: string } | null>(null);

  return (
    <Card
      title="数据与 AES-256-GCM 加密热备"
      extra={
        <Space>
          <Button
            loading={integrityLoading}
            onClick={async () => {
              setIntegrityLoading(true);
              try {
                await runAction({
                  action: '数据库完整性检查',
                  pendingText: '正在执行 SQLite PRAGMA integrity_check...',
                  showPendingToast: true,
                  fn: async () => {
                    const res = await apiJson<{ ok: boolean; result: string }>(
                      '/api/backup/integrity',
                    );
                    setIntegrity(res);
                    return res;
                  },
                  onSuccess: (res) => ({
                    status: res.ok ? 'success' : 'warning',
                    text: res.ok
                      ? '数据库完整性校验通过 (ok)'
                      : `数据库完整性异常：${res.result}`,
                  }),
                });
              } finally {
                setIntegrityLoading(false);
              }
            }}
          >
            {integrityLoading ? '校验中...' : '运行完整性检查'}
          </Button>
          <Button
            type="primary"
            loading={backupLoading}
            onClick={async () => {
              setBackupLoading(true);
              try {
                await runAction({
                  action: '立即加密备份',
                  pendingText: '正在创建在线快照并执行 AES-256-GCM 加密...',
                  showPendingToast: true,
                  fn: async () => {
                    const res = await apiJson<any>('/api/backup/run', { method: 'POST' });
                    await onRefresh();
                    return res;
                  },
                  onSuccess: (res) => ({
                    text: `加密备份完成：${res.dest}`,
                  }),
                });
              } finally {
                setBackupLoading(false);
              }
            }}
          >
            {backupLoading ? '备份中...' : '立即加密备份'}
          </Button>
          <Button
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() =>
              void runAction({
                action: '刷新备份列表',
                fn: () => onRefresh(),
                onSuccess: () => ({ text: '备份文件列表已刷新' }),
              })
            }
          >
            {loading ? '刷新中...' : '刷新'}
          </Button>
        </Space>
      }
    >
      <Descriptions bordered size="small" column={2} style={{ marginBottom: 16 }}>
        <Descriptions.Item label="主数据库路径">{backupStatus?.dbPath || '-'}</Descriptions.Item>
        <Descriptions.Item label="备份目录">{backupStatus?.backupsDir || '-'}</Descriptions.Item>
        <Descriptions.Item label="数据库完整性" span={2}>
          {integrity ? (
            <Tag color={integrity.ok ? 'green' : 'red'}>{integrity.result}</Tag>
          ) : (
            <Text type="secondary">按需点击右上角“运行完整性检查”（避免首页卡顿）</Text>
          )}
        </Descriptions.Item>
      </Descriptions>
      <Title level={5}>最近加密备份文件</Title>
      <List
        size="small"
        bordered
        dataSource={backupStatus?.backups ?? []}
        locale={{ emptyText: '暂无备份文件' }}
        renderItem={(f: string) => <List.Item>{f}</List.Item>}
      />
    </Card>
  );
}

export function SettingsView({
  settingsData,
  compat,
  loading,
  onRefresh,
}: {
  settingsData: any;
  compat: any;
  loading: boolean;
  onRefresh: () => Promise<void>;
}) {
  const { runAction } = useFeedback();
  const [saving, setSaving] = useState(false);

  return (
    <Space direction="vertical" size="large" style={{ width: '100%' }}>
      <Card
        title="系统总闸与运行路径"
        extra={
          <Button
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() =>
              void runAction({
                action: '刷新系统设置',
                fn: () => onRefresh(),
                onSuccess: () => ({ text: '系统设置与兼容状态已刷新' }),
              })
            }
          >
            {loading ? '刷新中...' : '刷新'}
          </Button>
        }
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Space size="large" wrap>
            <Space>
              <Text>暂停接收新任务：</Text>
              <Switch
                loading={saving}
                checked={Boolean(settingsData?.settings?.intakePaused)}
                onChange={async (checked) => {
                  setSaving(true);
                  try {
                    await runAction({
                      action: checked ? '暂停接收新任务' : '恢复接收新任务',
                      fn: async () => {
                        await apiJson('/api/settings', {
                          method: 'PATCH',
                          body: JSON.stringify({ intakePaused: checked }),
                        });
                        await onRefresh();
                      },
                      onSuccess: () => ({
                        text: checked ? '已暂停接收新任务' : '已恢复接收新任务',
                      }),
                    });
                  } finally {
                    setSaving(false);
                  }
                }}
              />
            </Space>
            <Space>
              <Text>维护模式（同步暂停 Supervisor 自动拉起）：</Text>
              <Switch
                loading={saving}
                checked={Boolean(settingsData?.settings?.maintenanceMode)}
                onChange={async (checked) => {
                  setSaving(true);
                  try {
                    await runAction({
                      action: checked ? '开启维护模式' : '退出维护模式',
                      fn: async () => {
                        await apiJson('/api/settings', {
                          method: 'PATCH',
                          body: JSON.stringify({ maintenanceMode: checked }),
                        });
                        await onRefresh();
                      },
                      onSuccess: () => ({
                        text: checked ? '已进入维护模式' : '已退出维护模式',
                      }),
                    });
                  } finally {
                    setSaving(false);
                  }
                }}
              />
            </Space>
          </Space>

          <Descriptions bordered size="small" column={2}>
            <Descriptions.Item label="控制端口">
              {settingsData?.settings?.ports?.control ?? '-'}
            </Descriptions.Item>
            <Descriptions.Item label="网关端口 (Muse / 元宝 / WB)">
              {settingsData?.settings?.ports
                ? `${settingsData.settings.ports.muse} / ${settingsData.settings.ports.yuanbao} / ${settingsData.settings.ports.workbuddy}`
                : '-'}
            </Descriptions.Item>
            <Descriptions.Item label="数据目录">{settingsData?.paths?.rootDir ?? '-'}</Descriptions.Item>
            <Descriptions.Item label="日志目录">{settingsData?.paths?.logsDir ?? '-'}</Descriptions.Item>
            <Descriptions.Item label="已托管 DPAPI 密钥键名" span={2}>
              {(settingsData?.secretKeys ?? []).join(', ') || '无'}
            </Descriptions.Item>
          </Descriptions>
        </Space>
      </Card>

      <Card
        title="OpenMausBot 只读数据库兼容性"
        extra={
          <Tag color={compat?.compatible ? 'green' : 'red'}>
            {compat?.compatible ? '全部兼容' : '存在异常'}
          </Tag>
        }
      >
        {compat?.reason && <Alert type="warning" message={compat.reason} style={{ marginBottom: 12 }} />}
        <Table
          rowKey={(r: any) => `${r.db}-${r.table}`}
          dataSource={compat?.checks ?? []}
          size="small"
          pagination={false}
          columns={[
            { title: '数据库文件', dataIndex: 'db', width: 150 },
            { title: '表名', dataIndex: 'table', width: 130 },
            {
              title: '状态',
              dataIndex: 'ok',
              width: 90,
              render: (ok: boolean) => <Tag color={ok ? 'green' : 'red'}>{ok ? '兼容' : '异常'}</Tag>,
            },
            {
              title: '缺失字段 / 错误',
              render: (_: unknown, row: any) =>
                row.error ||
                (row.missingColumns?.length ? `缺失: ${row.missingColumns.join(', ')}` : '正常'),
            },
          ]}
        />
      </Card>
    </Space>
  );
}
