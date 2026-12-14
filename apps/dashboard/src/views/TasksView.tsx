import { useState } from 'react';
import {
  Button,
  Card,
  Descriptions,
  Drawer,
  Space,
  Spin,
  Table,
  Tabs,
  Tag,
  Timeline,
  Tooltip,
  Typography,
} from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import {
  TASK_STATUS_LABEL,
  apiJson,
  formatTime,
  statusColor,
} from '../api';
import { useFeedback } from '../feedback';

const { Text, Paragraph } = Typography;

interface TasksViewProps {
  tasks: any[];
  deliveries: any[];
  loading: boolean;
  onRefresh: () => Promise<void>;
}

export function TasksView({ tasks, deliveries, loading, onRefresh }: TasksViewProps) {
  const { runAction } = useFeedback();
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailData, setDetailData] = useState<{
    task: any;
    result: any;
    deliveries: any[];
    events: any[];
  } | null>(null);

  const openTaskDetail = async (taskId: string) => {
    setDetailOpen(true);
    setDetailLoading(true);
    setDetailData(null);
    try {
      await runAction({
        action: '加载任务详情',
        fn: async () => {
          const [detail, ev] = await Promise.all([
            apiJson<{ task: any; result: any; deliveries: any[] }>(`/api/tasks/${taskId}`),
            apiJson<{ events: any[] }>(`/api/tasks/${taskId}/events`),
          ]);
          const merged = { ...detail, events: ev.events ?? [] };
          setDetailData(merged);
          return merged;
        },
        onSuccess: (merged) => ({
          text: `已加载任务详情（${merged.events.length} 条状态流转）`,
        }),
      });
    } finally {
      setDetailLoading(false);
    }
  };

  return (
    <>
      <Card
        title="任务与结果投递中心"
        extra={
          <Button
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() =>
              void runAction({
                action: '刷新任务列表',
                fn: () => onRefresh(),
                onSuccess: () => ({ text: '任务与投递列表已刷新' }),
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
              key: 'tasks',
              label: `任务流水（${tasks.length}）`,
              children: (
                <Table
                  rowKey="id"
                  dataSource={tasks}
                  size="small"
                  loading={loading}
                  columns={[
                    { title: '平台', dataIndex: 'platformId', width: 95 },
                    { title: '模型', dataIndex: 'modelId', width: 135 },
                    {
                      title: '状态',
                      dataIndex: 'status',
                      width: 115,
                      render: (v: string) => (
                        <Tag color={statusColor(v)}>{TASK_STATUS_LABEL[v] ?? v}</Tag>
                      ),
                    },
                    { title: '提问内容摘要', dataIndex: 'promptText', ellipsis: true },
                    {
                      title: '创建时间',
                      dataIndex: 'createdAt',
                      width: 165,
                      render: (v: string) => formatTime(v),
                    },
                    {
                      title: '操作',
                      width: 170,
                      render: (_: unknown, row: any) => (
                        <Space>
                          <Button size="small" onClick={() => void openTaskDetail(row.id)}>
                            详情
                          </Button>
                          <Tooltip title="中止此任务并释放队列">
                            <Button
                              size="small"
                              danger
                              loading={cancellingId === row.id}
                              disabled={['Completed', 'Failed', 'Cancelled'].includes(row.status)}
                              onClick={async () => {
                                setCancellingId(row.id);
                                try {
                                  await runAction({
                                    action: '取消任务',
                                    fn: async () => {
                                      await apiJson(`/api/tasks/${row.id}/cancel`, {
                                        method: 'POST',
                                      });
                                      await onRefresh();
                                    },
                                    onSuccess: () => ({
                                      text: '已取消任务并释放队列',
                                    }),
                                  });
                                } finally {
                                  setCancellingId(null);
                                }
                              }}
                            >
                              {cancellingId === row.id ? '取消中...' : '取消'}
                            </Button>
                          </Tooltip>
                        </Space>
                      ),
                    },
                  ]}
                />
              ),
            },
            {
              key: 'deliveries',
              label: `结果投递追踪（${deliveries.length}）`,
              children: (
                <Table
                  rowKey="id"
                  dataSource={deliveries}
                  size="small"
                  loading={loading}
                  columns={[
                    { title: '任务 ID', dataIndex: 'taskId', width: 200, ellipsis: true },
                    {
                      title: '目标通道',
                      dataIndex: 'target',
                      width: 120,
                      render: (t: string) =>
                        t === 'owner_wechat' ? '微信主人' : t === 'omb_origin' ? 'OpenMausBot' : t,
                    },
                    {
                      title: '投递状态',
                      dataIndex: 'status',
                      width: 110,
                      render: (s: string) => <Tag color={statusColor(s)}>{s}</Tag>,
                    },
                    { title: '尝试次数', dataIndex: 'attempts', width: 80 },
                    { title: '最近错误', dataIndex: 'lastError', ellipsis: true },
                    {
                      title: '投递时间',
                      dataIndex: 'deliveredAt',
                      width: 165,
                      render: (v: string) => formatTime(v),
                    },
                    {
                      title: '操作',
                      width: 110,
                      render: (_: unknown, row: any) =>
                        row.status !== 'delivered' ? (
                          <Button
                            size="small"
                            loading={retryingId === row.id}
                            onClick={async () => {
                              setRetryingId(row.id);
                              try {
                                await runAction({
                                  action: '重试投递',
                                  fn: async () => {
                                    await apiJson(`/api/deliveries/${row.id}/retry`, {
                                      method: 'POST',
                                    });
                                    await onRefresh();
                                  },
                                  onSuccess: () => ({
                                    text: '已加入重试投递队列',
                                  }),
                                });
                              } finally {
                                setRetryingId(null);
                              }
                            }}
                          >
                            {retryingId === row.id ? '重试中...' : '重试投递'}
                          </Button>
                        ) : null,
                    },
                  ]}
                />
              ),
            },
          ]}
        />
      </Card>

      <Drawer
        title={detailData?.task ? `任务详情 · ${detailData.task.id}` : '任务详情'}
        open={detailOpen}
        width={680}
        onClose={() => setDetailOpen(false)}
      >
        {detailLoading ? (
          <Spin />
        ) : detailData?.task ? (
          <Space direction="vertical" size="large" style={{ width: '100%' }}>
            <Descriptions bordered size="small" column={2}>
              <Descriptions.Item label="平台">{detailData.task.platformId}</Descriptions.Item>
              <Descriptions.Item label="模型">{detailData.task.modelId}</Descriptions.Item>
              <Descriptions.Item label="状态">
                <Tag color={statusColor(detailData.task.status)}>
                  {TASK_STATUS_LABEL[detailData.task.status] ?? detailData.task.status}
                </Tag>
              </Descriptions.Item>
              <Descriptions.Item label="来源">{detailData.task.sourceType}</Descriptions.Item>
              <Descriptions.Item label="创建时间">
                {formatTime(detailData.task.createdAt)}
              </Descriptions.Item>
              <Descriptions.Item label="完成时间">
                {formatTime(detailData.task.completedAt)}
              </Descriptions.Item>
              {detailData.task.errorMessage && (
                <Descriptions.Item label="错误信息" span={2}>
                  <Text type="danger">{detailData.task.errorMessage}</Text>
                </Descriptions.Item>
              )}
            </Descriptions>

            <Card size="small" title="提问内容">
              <Paragraph style={{ whiteSpace: 'pre-wrap', marginBottom: 0 }}>
                {detailData.task.promptText}
              </Paragraph>
            </Card>

            {detailData.result && (
              <Card size="small" title="已持久化结果 (ResultCenter)">
                <Paragraph style={{ whiteSpace: 'pre-wrap' }}>
                  {detailData.result.finalText || '（无文本正文）'}
                </Paragraph>
                {(detailData.result.attachments ?? []).length > 0 && (
                  <Space wrap>
                    {detailData.result.attachments.map((att: any) => {
                      const fileName = att.localPath?.split(/[/\\]/).pop();
                      const href = fileName
                        ? `/media/${encodeURIComponent(detailData.task.platformId)}/${encodeURIComponent(fileName)}`
                        : undefined;
                      return (
                        <Tag key={att.id}>
                          {href ? (
                            <a href={href} target="_blank" rel="noreferrer">
                              {att.name || fileName}
                            </a>
                          ) : (
                            att.name
                          )}
                        </Tag>
                      );
                    })}
                  </Space>
                )}
              </Card>
            )}

            <Card size="small" title="状态流转历史">
              <Timeline
                items={detailData.events.map((ev: any) => ({
                  children: (
                    <div>
                      <Text strong>
                        {ev.fromStatus ? `${ev.fromStatus} → ${ev.toStatus}` : ev.toStatus}
                      </Text>
                      <Text type="secondary" style={{ marginLeft: 8, fontSize: 12 }}>
                        {formatTime(ev.createdAt)}
                      </Text>
                      {ev.reason && <div style={{ fontSize: 12 }}>{ev.reason}</div>}
                    </div>
                  ),
                }))}
              />
            </Card>
          </Space>
        ) : null}
      </Drawer>
    </>
  );
}
