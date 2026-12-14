import { useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  Col,
  Popconfirm,
  Row,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  CheckCircleOutlined,
  DeleteOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import {
  CONFIRMATION_KIND_INFO,
  TASK_STATUS_LABEL,
  apiJson,
  formatTime,
  statusColor,
  type NavKey,
} from '../api';
import { useFeedback, waitForServerHealth } from '../feedback';

const { Text } = Typography;

interface OverviewViewProps {
  overview: any;
  loading: boolean;
  onRefresh: () => Promise<void>;
  onNavigate: (key: NavKey) => void;
}

export function OverviewView({
  overview,
  loading,
  onRefresh,
  onNavigate,
}: OverviewViewProps) {
  const { runAction } = useFeedback();
  const [pauseLoading, setPauseLoading] = useState(false);
  const [restartLoading, setRestartLoading] = useState(false);
  const [probingPlatform, setProbingPlatform] = useState<string | null>(null);
  const [launchingPlatform, setLaunchingPlatform] = useState<string | null>(null);
  const [checkinLoading, setCheckinLoading] = useState(false);
  const [syncLoading, setSyncLoading] = useState(false);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [dismissAllLoading, setDismissAllLoading] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const openConfirmations: any[] = overview?.openConfirmations ?? [];
  const activeTasks: any[] = overview?.activeTasks ?? [];
  const platforms: any[] = overview?.platforms ?? [];
  const wechat = overview?.wechat ?? {};
  const wxMemSync = overview?.wxMemSync ?? {};
  const wxDetails = wxMemSync?.details ?? {};
  const supervisorOnline = Boolean(overview?.supervisor?.online);
  const intakePaused = Boolean(overview?.intakePaused);
  const maintenanceMode = Boolean(overview?.maintenanceMode);

  const handleTogglePause = async () => {
    setPauseLoading(true);
    try {
      const next = !intakePaused;
      await runAction({
        action: next ? '暂停接新任务' : '恢复接新任务',
        fn: async () => {
          await apiJson('/api/settings', {
            method: 'PATCH',
            body: JSON.stringify({ intakePaused: next }),
          });
          await onRefresh();
          return next;
        },
        onSuccess: (paused) => ({
          text: paused ? '已暂停接收新任务（在途任务会跑完）' : '已恢复接收新任务',
        }),
      });
    } finally {
      setPauseLoading(false);
    }
  };

  const handleRestartServer = async () => {
    setRestartLoading(true);
    try {
      await runAction({
        action: '重启核心服务',
        pendingText: '正在通知 Supervisor 重启服务，等待重新上线...',
        showPendingToast: true,
        errorHint: '可进入「高级与诊断 → 服务进程」或查看 server.log 排查',
        fn: async () => {
          await apiJson('/api/services/maushub-server/restart', { method: 'POST' });
          await waitForServerHealth(20_000);
          await onRefresh();
        },
        onSuccess: () => ({
          text: '核心服务已重启并恢复在线',
        }),
      });
    } finally {
      setRestartLoading(false);
    }
  };

  const handleRefreshOverview = async () => {
    await runAction({
      action: '刷新首页状态',
      fn: () => onRefresh(),
      onSuccess: () => ({
        text: '首页状态已同步最新数据',
      }),
    });
  };

  const handleProbe = async (platformId: string) => {
    setProbingPlatform(platformId);
    const label = platformId.toUpperCase();
    try {
      await runAction({
        action: `探测 ${label}`,
        pendingText:
          platformId === 'workbuddy'
            ? '正在检测 WorkBuddy CDP 聊天窗口...'
            : `正在实测 ${label} 登录态（首次拉起浏览器约需 5~15 秒）...`,
        showPendingToast: true,
        errorHint:
          platformId === 'workbuddy'
            ? '请确认 WorkBuddy 桌面端已打开并启用 9223 CDP 端口'
            : '请确认网络/代理正常或浏览器登录未过期',
        fn: async () => {
          const res = await apiJson<{ health: any }>(`/api/agents/${platformId}/health`, {
            method: 'POST',
          });
          await onRefresh();
          return res.health;
        },
        onSuccess: (h) => ({
          status: h?.ok ? 'success' : 'warning',
          text: h?.ok
            ? `${label} 实测在线：${h.reason || '登录态正常'}`
            : `${label} 未就绪：${h?.reason || '未知原因'}`,
        }),
      });
    } finally {
      setProbingPlatform(null);
    }
  };

  const handleLaunchWindow = async (platformId: string) => {
    setLaunchingPlatform(platformId);
    const label = platformId.toUpperCase();
    const isWb = platformId === 'workbuddy';
    try {
      await runAction({
        action: isWb ? '拉起 WorkBuddy 客户端' : `拉起 ${label} 浏览器`,
        pendingText: isWb
          ? '正在唤起 WorkBuddy 桌面客户端...'
          : `正在拉起 ${label} 可视化浏览器窗口...`,
        showPendingToast: true,
        fn: async () => {
          const res = await apiJson<{ ok: boolean; message: string }>(
            `/api/agents/${platformId}/launch`,
            { method: 'POST' },
          );
          await onRefresh();
          return res;
        },
        onSuccess: (res) => ({
          text: res.message || `已拉起 ${label}`,
        }),
      });
    } finally {
      setLaunchingPlatform(null);
    }
  };

  const handleWorkbuddyCheckin = async () => {
    setCheckinLoading(true);
    try {
      await runAction({
        action: 'WorkBuddy 每日签到',
        pendingText: '正在连接 WorkBuddy 执行每日签到...',
        showPendingToast: true,
        fn: () => apiJson<any>('/api/agents/workbuddy/checkin', { method: 'POST' }),
        onSuccess: (res) => {
          if (!res.ok) {
            throw new Error(res.error || '签到未成功');
          }
          return {
            text: res.summary || 'WorkBuddy 签到完成',
          };
        },
      });
    } finally {
      setCheckinLoading(false);
    }
  };

  const handleWxMemSync = async () => {
    setSyncLoading(true);
    try {
      await runAction({
        action: '同步微信记忆 (8798)',
        pendingText: '正在触发 WxMemSync 8798 同步微信记录...',
        showPendingToast: true,
        errorHint: '请确认 WxMemSync (127.0.0.1:8798) 正在运行',
        fn: async () => {
          const res = await apiJson<any>('/api/wxmemsync/sync', { method: 'POST' });
          await onRefresh();
          return res;
        },
        onSuccess: () => ({
          text: '已触发 WxMemSync 微信记忆同步',
        }),
      });
    } finally {
      setSyncLoading(false);
    }
  };

  const handleResolveConfirmation = async (id: string, status: 'approved' | 'rejected') => {
    setResolvingId(id);
    try {
      await runAction({
        action: status === 'approved' ? '批准继续执行' : '拒绝/清理确认项',
        fn: async () => {
          await apiJson(`/api/confirmations/${id}/resolve`, {
            method: 'POST',
            body: JSON.stringify({ status }),
          });
          await onRefresh();
        },
        onSuccess: () => ({
          text: status === 'approved' ? '已批准并放行继续执行' : '已拒绝/清理该待办项',
        }),
      });
    } finally {
      setResolvingId(null);
    }
  };

  const handleDismissAll = async () => {
    setDismissAllLoading(true);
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
              ? `已一键清理 ${res.dismissed} 条无效待办`
              : '没有可清理的无效待办（绑定了任务的项需单独处理）',
        }),
      });
    } finally {
      setDismissAllLoading(false);
    }
  };

  return (
    <Space direction="vertical" size="large" style={{ width: '100%' }}>
      {/* 1. 顶部固定快捷操作条 */}
      <Card size="small">
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <Space size="middle" wrap>
            <Badge
              status={
                maintenanceMode
                  ? 'warning'
                  : intakePaused
                    ? 'warning'
                    : overview?.ok
                      ? 'success'
                      : 'processing'
              }
              text={
                <Text strong>
                  {maintenanceMode
                    ? '维护模式中（暂停接单）'
                    : intakePaused
                      ? '已暂停接新任务'
                      : overview?.ok
                        ? '核心服务运行正常'
                        : '部分平台待检测或未就绪'}
                </Text>
              }
            />
            <Tag color={supervisorOnline ? 'green' : 'default'}>
              {supervisorOnline ? '守护进程在线' : '独立运行模式'}
            </Tag>
            <Text type="secondary">
              进行中任务：<Text strong>{overview?.activeTaskCount ?? 0}</Text> / 累计{' '}
              {overview?.totalTaskCount ?? 0}
            </Text>
          </Space>

          <Space wrap>
            <Button
              type={intakePaused ? 'primary' : 'default'}
              icon={intakePaused ? <PlayCircleOutlined /> : <PauseCircleOutlined />}
              loading={pauseLoading}
              onClick={() => void handleTogglePause()}
            >
              {pauseLoading
                ? '切换中...'
                : intakePaused
                  ? '恢复接新任务'
                  : '暂停接新任务'}
            </Button>

            <Popconfirm
              title="确认重启 MausHub 核心服务？"
              description={
                (overview?.activeTaskCount ?? 0) > 0
                  ? `当前仍有 ${overview.activeTaskCount} 个进行中任务，重启会中断在途请求。`
                  : '服务将在数秒内重启恢复，页面会自动重连。'
              }
              okText="确认重启"
              cancelText="取消"
              disabled={!supervisorOnline || restartLoading}
              onConfirm={() => void handleRestartServer()}
            >
              <Tooltip
                title={
                  supervisorOnline
                    ? '通过守护进程重启 maushub-server'
                    : 'Supervisor 未连接，无法远程重启'
                }
              >
                <Button
                  danger
                  icon={<ReloadOutlined />}
                  loading={restartLoading}
                  disabled={!supervisorOnline}
                >
                  {restartLoading ? '重启中...' : '一键重启服务'}
                </Button>
              </Tooltip>
            </Popconfirm>

            <Button
              icon={<SyncOutlined spin={loading} />}
              loading={loading}
              onClick={() => void handleRefreshOverview()}
            >
              {loading ? '刷新中...' : '刷新'}
            </Button>
          </Space>
        </div>
      </Card>

      {/* 2. 卡住待人工确认事项 */}
      {openConfirmations.length > 0 ? (
        <Card
          title={
            <Space>
              <Tag color="orange">需要你拍板</Tag>
              <span>待人工确认的卡住事项（{openConfirmations.length} 条）</span>
            </Space>
          }
          style={{ borderColor: '#ffa940' }}
          extra={
            <Space>
              <Button
                size="small"
                icon={<DeleteOutlined />}
                loading={dismissAllLoading}
                onClick={() => void handleDismissAll()}
              >
                {dismissAllLoading ? '清理中...' : '一键清理无效待办'}
              </Button>
              <Button size="small" type="link" onClick={() => onNavigate('adv-logs')}>
                查看历史记录
              </Button>
            </Space>
          }
        >
          <Table
            rowKey="id"
            dataSource={openConfirmations}
            size="small"
            pagination={false}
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
                title: '操作',
                width: 195,
                render: (_: unknown, row: any) => (
                  <Space>
                    <Button
                      size="small"
                      type="primary"
                      loading={resolvingId === row.id}
                      onClick={() => void handleResolveConfirmation(row.id, 'approved')}
                    >
                      {resolvingId === row.id ? '处理中...' : '批准继续'}
                    </Button>
                    <Button
                      size="small"
                      danger
                      loading={resolvingId === row.id}
                      onClick={() => void handleResolveConfirmation(row.id, 'rejected')}
                    >
                      {row.taskId ? '拒绝取消' : '忽略清理'}
                    </Button>
                  </Space>
                ),
              },
            ]}
          />
        </Card>
      ) : (
        <Alert
          type="success"
          showIcon
          icon={<CheckCircleOutlined />}
          message="当前没有卡住需要你人工确认的事项"
          action={
            <Button size="small" type="link" onClick={() => onNavigate('adv-logs')}>
              历史确认/日志
            </Button>
          }
        />
      )}

      {/* 3. 核心 AI 平台状态卡片 */}
      <Card
        title="直连 AI 平台在线状态（点击“立即探测”可实测浏览器/客户端登录态）"
        extra={
          <Button type="link" size="small" onClick={() => onNavigate('platforms')}>
            平台与定时任务 →
          </Button>
        }
      >
        <Row gutter={[16, 16]}>
          {platforms.map((p: any) => {
            const isLazy = typeof p.reason === 'string' && p.reason.includes('休眠待命');
            const tagColor = p.ok ? (isLazy ? 'blue' : 'green') : 'red';
            const tagText = p.ok ? (isLazy ? '休眠待命' : '在线就绪') : '未就绪';
            const isProbing = probingPlatform === p.platformId;
            return (
              <Col xs={24} md={8} key={p.platformId}>
                <Card
                  size="small"
                  title={p.platformId.toUpperCase()}
                  extra={<Tag color={tagColor}>{tagText}</Tag>}
                >
                  <Space direction="vertical" size="small" style={{ width: '100%' }}>
                    <Text type="secondary" style={{ fontSize: 13 }}>
                      {p.reason || '登录态与连接正常'}
                    </Text>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      最近检测：{formatTime(p.checkedAt)}
                    </Text>
                    <Space style={{ marginTop: 4 }} wrap>
                      <Button
                        size="small"
                        type="primary"
                        ghost
                        loading={isProbing}
                        onClick={() => void handleProbe(p.platformId)}
                      >
                        {isProbing ? '探测中...' : '立即探测'}
                      </Button>
                      <Button
                        size="small"
                        loading={launchingPlatform === p.platformId}
                        onClick={() => void handleLaunchWindow(p.platformId)}
                      >
                        {launchingPlatform === p.platformId
                          ? '拉起中...'
                          : p.platformId === 'workbuddy'
                            ? '拉起客户端'
                            : '拉起浏览器'}
                      </Button>
                      {p.platformId === 'workbuddy' && (
                        <Button
                          size="small"
                          loading={checkinLoading}
                          onClick={() => void handleWorkbuddyCheckin()}
                        >
                          {checkinLoading ? '签到中...' : '每日签到'}
                        </Button>
                      )}
                    </Space>
                  </Space>
                </Card>
              </Col>
            );
          })}
        </Row>
      </Card>

      {/* 4. 微信桥接 & WxMemSync (8798) 记忆同步状态卡片 */}
      <Row gutter={[16, 16]}>
        <Col xs={24} md={12}>
          <Card
            size="small"
            title="微信消息桥接"
            extra={
              <Tag color={wechat.connected ? 'green' : wechat.running ? 'orange' : 'default'}>
                {wechat.connected ? '在线已连接' : wechat.running ? '重连/未登录' : '未启用'}
              </Tag>
            }
            actions={[
              <Button type="link" size="small" key="wx" onClick={() => onNavigate('wechat')}>
                扫码登录 / 收发件箱 →
              </Button>,
            ]}
          >
            <Space direction="vertical" size={4} style={{ width: '100%' }}>
              <Text>
                当前对话代次：<Text strong>{wechat.threadGeneration ?? 1}</Text>
                {' · '}
                上下文令牌：{wechat.hasContextToken ? '已就绪' : '等待首条消息'}
              </Text>
              {wechat.lastError ? (
                <Text type="danger" style={{ fontSize: 12 }}>
                  最近错误：{wechat.lastError}
                </Text>
              ) : (
                <Text type="secondary" style={{ fontSize: 12 }}>
                  长轮询监听与防丢发件箱运行中
                </Text>
              )}
            </Space>
          </Card>
        </Col>

        <Col xs={24} md={12}>
          <Card
            size="small"
            title="微信聊天记忆同步（WxMemSync :8798）"
            extra={
              <Tag color={wxMemSync.ok ? 'green' : 'red'}>
                {wxMemSync.ok ? '服务在线' : '未连通'}
              </Tag>
            }
            actions={[
              <Button
                type="link"
                size="small"
                key="sync"
                loading={syncLoading}
                onClick={() => void handleWxMemSync()}
              >
                {syncLoading ? '同步中...' : '立即同步'}
              </Button>,
              <Button type="link" size="small" key="search" onClick={() => onNavigate('wechat')}>
                搜索聊天记忆 →
              </Button>,
              <Button
                type="link"
                size="small"
                key="native"
                href={wxMemSync.baseUrl || 'http://127.0.0.1:8798'}
                target="_blank"
                rel="noreferrer"
              >
                8798 原生控制台 ↗
              </Button>,
            ]}
          >
            {wxMemSync.ok ? (
              <Space direction="vertical" size={4} style={{ width: '100%' }}>
                <Text>
                  已同步消息：
                  <Text strong>
                    {typeof wxDetails.total_messages === 'number'
                      ? wxDetails.total_messages.toLocaleString()
                      : '-'}
                  </Text>{' '}
                  条
                  {wxDetails.weixin_online !== undefined && (
                    <Tag
                      color={wxDetails.weixin_online ? 'green' : 'orange'}
                      style={{ marginLeft: 8 }}
                    >
                      {wxDetails.weixin_online ? '微信客户端在线' : '微信客户端离线'}
                    </Tag>
                  )}
                </Text>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {String(wxDetails.summary || '同步状态正常')}
                  {wxDetails.latest_msg_label ? ` · 最新消息：${wxDetails.latest_msg_label}` : ''}
                </Text>
              </Space>
            ) : (
              <Text type="danger" style={{ fontSize: 12 }}>
                {wxMemSync.error || '8798 服务未响应'}
              </Text>
            )}
          </Card>
        </Col>
      </Row>

      {/* 5. 进行中的任务 */}
      {activeTasks.length > 0 && (
        <Card
          size="small"
          title={`正在执行的任务（${activeTasks.length}）`}
          extra={
            <Button type="link" size="small" onClick={() => onNavigate('tasks')}>
              查看全部任务 →
            </Button>
          }
        >
          <Table
            rowKey="id"
            dataSource={activeTasks}
            size="small"
            pagination={false}
            columns={[
              { title: '平台', dataIndex: 'platformId', width: 100 },
              { title: '模型', dataIndex: 'modelId', width: 140 },
              {
                title: '状态',
                dataIndex: 'status',
                width: 120,
                render: (v: string) => (
                  <Tag color={statusColor(v)}>{TASK_STATUS_LABEL[v] ?? v}</Tag>
                ),
              },
              { title: '提问内容摘要', dataIndex: 'promptText', ellipsis: true },
              {
                title: '操作',
                width: 110,
                render: (_: unknown, row: any) => (
                  <Button
                    size="small"
                    danger
                    loading={cancellingId === row.id}
                    onClick={async () => {
                      setCancellingId(row.id);
                      try {
                        await runAction({
                          action: '取消任务',
                          fn: async () => {
                            await apiJson(`/api/tasks/${row.id}/cancel`, { method: 'POST' });
                            await onRefresh();
                          },
                          onSuccess: () => ({
                            text: '已取消任务并释放平台队列',
                          }),
                        });
                      } finally {
                        setCancellingId(null);
                      }
                    }}
                  >
                    {cancellingId === row.id ? '取消中...' : '取消任务'}
                  </Button>
                ),
              },
            ]}
          />
        </Card>
      )}
    </Space>
  );
}
