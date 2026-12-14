import { useState } from 'react';
import { Button, Card, Space, Table, Tag, Tooltip } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { apiJson, formatTime } from '../api';
import { useFeedback } from '../feedback';

interface PlatformsViewProps {
  platforms: any[];
  automations: any[];
  loading: boolean;
  onRefresh: () => Promise<void>;
}

function formatInterval(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '-';
  if (ms < 60_000) return `每 ${Math.round(ms / 1000)} 秒`;
  if (ms < 3_600_000) return `每 ${Math.round(ms / 60_000)} 分钟`;
  return `每 ${(ms / 3_600_000).toFixed(1).replace(/\.0$/, '')} 小时`;
}

export function PlatformsView({
  platforms,
  automations,
  loading,
  onRefresh,
}: PlatformsViewProps) {
  const { runAction } = useFeedback();
  const [probingId, setProbingId] = useState<string | null>(null);
  const [launchingId, setLaunchingId] = useState<string | null>(null);
  const [checkinLoading, setCheckinLoading] = useState(false);
  const [runningJobId, setRunningJobId] = useState<string | null>(null);

  return (
    <Space direction="vertical" size="large" style={{ width: '100%' }}>
      <Card
        title="AI 平台实时探测与签到"
        extra={
          <Space>
            <Button
              type="primary"
              loading={checkinLoading}
              onClick={async () => {
                setCheckinLoading(true);
                try {
                  await runAction({
                    action: 'WorkBuddy 每日签到',
                    pendingText: '正在连接 WorkBuddy 执行每日签到...',
                    showPendingToast: true,
                    fn: () => apiJson<any>('/api/agents/workbuddy/checkin', { method: 'POST' }),
                    onSuccess: (res) => {
                      if (!res.ok) {
                        throw new Error(res.error || 'WorkBuddy 签到失败');
                      }
                      return {
                        text: res.summary || 'WorkBuddy 签到完成',
                      };
                    },
                  });
                } finally {
                  setCheckinLoading(false);
                }
              }}
            >
              {checkinLoading ? '签到中...' : '立即 WorkBuddy 签到'}
            </Button>
            <Button
              icon={<ReloadOutlined />}
              loading={loading}
              onClick={() =>
                void runAction({
                  action: '刷新平台与自动化',
                  fn: () => onRefresh(),
                  onSuccess: () => ({ text: '平台状态与定时任务已刷新' }),
                })
              }
            >
              {loading ? '刷新中...' : '刷新'}
            </Button>
          </Space>
        }
      >
        <Table
          rowKey="platformId"
          dataSource={platforms}
          pagination={false}
          columns={[
            { title: '平台', dataIndex: 'platformId', width: 120 },
            {
              title: '在线状态',
              dataIndex: 'ok',
              width: 110,
              render: (ok: boolean, row: any) => {
                const isLazy = typeof row.reason === 'string' && row.reason.includes('休眠待命');
                return (
                  <Tag color={ok ? (isLazy ? 'blue' : 'green') : 'red'}>
                    {ok ? (isLazy ? '休眠待命' : '在线就绪') : '未就绪'}
                  </Tag>
                );
              },
            },
            {
              title: '已登录',
              dataIndex: 'authenticated',
              width: 90,
              render: (v: boolean) => (v ? '是' : '否'),
            },
            { title: '状态说明', dataIndex: 'reason' },
            {
              title: '最近检测',
              dataIndex: 'checkedAt',
              width: 165,
              render: (v: string) => formatTime(v),
            },
            {
              title: '操作',
              width: 230,
              render: (_: unknown, row: any) => {
                const isProbing = probingId === row.platformId;
                const isLaunching = launchingId === row.platformId;
                const isWb = row.platformId === 'workbuddy';
                const label = String(row.platformId).toUpperCase();
                return (
                  <Space size="small">
                    <Tooltip title="实测连接该平台浏览器/客户端并检查真实登录态">
                      <Button
                        size="small"
                        type="primary"
                        ghost
                        loading={isProbing}
                        onClick={async () => {
                          setProbingId(row.platformId);
                          try {
                            await runAction({
                              action: `探测 ${label}`,
                              pendingText: isWb
                                ? '正在检测 WorkBuddy CDP 聊天窗口...'
                                : `正在实测 ${label} 登录态（首次拉起浏览器约需 5~15 秒）...`,
                              showPendingToast: true,
                              fn: async () => {
                                const res = await apiJson<{ health: any }>(
                                  `/api/agents/${row.platformId}/health`,
                                  { method: 'POST' },
                                );
                                await onRefresh();
                                return res.health;
                              },
                              onSuccess: (h) => ({
                                status: h?.ok ? 'success' : 'warning',
                                text: h?.ok
                                  ? `${label} 实测在线：${h.reason || '正常'}`
                                  : `${label} 未就绪：${h?.reason || '未知原因'}`,
                              }),
                            });
                          } finally {
                            setProbingId(null);
                          }
                        }}
                      >
                        {isProbing ? '探测中...' : '立即探测'}
                      </Button>
                    </Tooltip>
                    <Tooltip
                      title={
                        isWb
                          ? '拉起或前置显示 WorkBuddy 桌面客户端（自动带 CDP 端口）'
                          : '拉起可见的 Edge 浏览器窗口（复用当前登录配置，方便你查看状态或扫码登录）'
                      }
                    >
                      <Button
                        size="small"
                        loading={isLaunching}
                        onClick={async () => {
                          setLaunchingId(row.platformId);
                          try {
                            await runAction({
                              action: isWb ? '拉起 WorkBuddy 客户端' : `拉起 ${label} 浏览器`,
                              pendingText: isWb
                                ? '正在唤起 WorkBuddy 桌面客户端...'
                                : `正在拉起 ${label} 可视化浏览器窗口...`,
                              showPendingToast: true,
                              fn: async () => {
                                const res = await apiJson<{ ok: boolean; message: string }>(
                                  `/api/agents/${row.platformId}/launch`,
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
                            setLaunchingId(null);
                          }
                        }}
                      >
                        {isLaunching ? '拉起中...' : isWb ? '拉起客户端' : '拉起浏览器'}
                      </Button>
                    </Tooltip>
                  </Space>
                );
              },
            },
          ]}
        />
      </Card>

      <Card title="后台定时自动化任务">
        <Table
          rowKey="id"
          dataSource={automations}
          pagination={false}
          columns={[
            { title: '任务名称', dataIndex: 'name', width: 220 },
            {
              title: '开关',
              dataIndex: 'enabled',
              width: 85,
              render: (v: boolean) => (
                <Tag color={v ? 'green' : 'default'}>{v ? '已启用' : '未启用'}</Tag>
              ),
            },
            {
              title: '执行周期',
              dataIndex: 'intervalMs',
              width: 110,
              render: (v: number) => formatInterval(v),
            },
            {
              title: '上次状态',
              dataIndex: 'lastStatus',
              width: 100,
              render: (v: string) => v || '-',
            },
            {
              title: '上次执行',
              dataIndex: 'lastRunAt',
              width: 165,
              render: (v: string) => formatTime(v),
            },
            { title: '执行摘要', dataIndex: 'lastSummary', ellipsis: true },
            {
              title: '操作',
              width: 115,
              render: (_: unknown, row: any) => (
                <Button
                  size="small"
                  loading={runningJobId === row.id}
                  onClick={async () => {
                    setRunningJobId(row.id);
                    try {
                      await runAction({
                        action: `运行定时任务 ${row.name}`,
                        pendingText: `正在执行 ${row.name}...`,
                        showPendingToast: true,
                        fn: async () => {
                          const res = await apiJson<{ job: any }>(
                            `/api/automations/${row.id}/run`,
                            { method: 'POST' },
                          );
                          await onRefresh();
                          return res.job;
                        },
                        onSuccess: (job) => ({
                          text: job?.lastSummary
                            ? `执行完成：${job.lastSummary}`
                            : '定时任务执行完成',
                        }),
                      });
                    } finally {
                      setRunningJobId(null);
                    }
                  }}
                >
                  {runningJobId === row.id ? '运行中...' : '立即运行'}
                </Button>
              ),
            },
          ]}
        />
      </Card>
    </Space>
  );
}
