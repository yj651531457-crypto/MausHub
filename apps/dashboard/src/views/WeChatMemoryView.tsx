import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Descriptions,
  Input,
  List,
  Modal,
  QRCode,
  Space,
  Table,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import { QrcodeOutlined, ReloadOutlined, SyncOutlined } from '@ant-design/icons';
import { apiJson, formatTime, statusColor } from '../api';
import { useFeedback } from '../feedback';

const { Text } = Typography;

interface WeChatMemoryViewProps {
  status: any;
  inbox: any[];
  outbox: any[];
  wxMemSync: any;
  loading: boolean;
  onRefresh: () => Promise<void>;
}

export function WeChatMemoryView({
  status,
  inbox,
  outbox,
  wxMemSync,
  loading,
  onRefresh,
}: WeChatMemoryViewProps) {
  const { runAction, recordEvent } = useFeedback();
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [syncLoading, setSyncLoading] = useState(false);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchResults, setSearchResults] = useState<any[] | null>(null);

  const [qrOpen, setQrOpen] = useState(false);
  const [qrLoading, setQrLoading] = useState(false);
  const [qrData, setQrData] = useState<{ qrcode: string; imgContent: string } | null>(null);
  const [qrStatus, setQrStatus] = useState<string>('');
  const pollRef = useRef<number | null>(null);

  const stopPolling = () => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  useEffect(() => () => stopPolling(), []);

  const startQrLogin = async () => {
    stopPolling();
    setQrOpen(true);
    setQrLoading(true);
    setQrData(null);
    setQrStatus('正在获取微信登录二维码...');
    try {
      const res = await runAction({
        action: '获取微信登录二维码',
        pendingText: '正在向 iLink 请求微信登录二维码...',
        showPendingToast: true,
        fn: () =>
          apiJson<{ ok: boolean; qrcode: string; qrcodeImgContent: string }>(
            '/api/wechat/login/start',
            { method: 'POST' },
          ),
        onSuccess: () => ({
          text: '二维码已生成，请使用手机微信扫码确认',
        }),
      });
      if (!res) {
        setQrStatus('获取二维码失败，请查看右上角错误详情');
        return;
      }
      setQrData({ qrcode: res.qrcode, imgContent: res.qrcodeImgContent });
      setQrStatus('请使用微信扫描二维码确认登录');
      pollRef.current = window.setInterval(async () => {
        try {
          const poll = await apiJson<{ ok: boolean; status: string }>(
            `/api/wechat/login/poll?qrcode=${encodeURIComponent(res.qrcode)}`,
          );
          if (poll.status === 'confirmed') {
            stopPolling();
            setQrStatus('登录成功，凭据已通过本机 DPAPI 加密保存');
            recordEvent({
              action: '微信扫码登录',
              status: 'success',
              text: '微信扫码登录成功，凭据已通过 DPAPI 加密保存',
            });
            setQrOpen(false);
            await onRefresh();
          } else if (poll.status === 'expired') {
            stopPolling();
            setQrStatus('二维码已过期，请点击下方重新生成');
            recordEvent({
              action: '微信扫码登录',
              status: 'warning',
              text: '微信登录二维码已过期，请重新生成',
            });
          } else if (poll.status === 'scanned') {
            setQrStatus('已扫码，请在手机微信上点击确认');
          }
        } catch {
          // keep polling on transient network glitch
        }
      }, 2000);
    } finally {
      setQrLoading(false);
    }
  };

  const handleTriggerSync = async () => {
    setSyncLoading(true);
    try {
      await runAction({
        action: '同步微信记忆 (8798)',
        pendingText: '正在触发 WxMemSync 8798 同步...',
        showPendingToast: true,
        errorHint: '请确认 WxMemSync (127.0.0.1:8798) 正在运行',
        fn: async () => {
          await apiJson('/api/wxmemsync/sync', { method: 'POST' });
          await onRefresh();
        },
        onSuccess: () => ({
          text: '已触发 WxMemSync 立即同步',
        }),
      });
    } finally {
      setSyncLoading(false);
    }
  };

  const handleSearch = async (query: string) => {
    const q = query.trim();
    if (!q) {
      setSearchResults(null);
      return;
    }
    setSearchLoading(true);
    try {
      await runAction({
        action: '搜索微信聊天记忆',
        fn: async () => {
          const res = await apiJson<{ ok: boolean; results: any }>(
            `/api/wxmemsync/search?q=${encodeURIComponent(q)}`,
          );
          const list = Array.isArray(res.results)
            ? res.results
            : Array.isArray(res.results?.results)
              ? res.results.results
              : Array.isArray(res.results?.items)
                ? res.results.items
                : [];
          setSearchResults(list);
          return list;
        },
        onSuccess: (list) => ({
          status: list.length > 0 ? 'success' : 'warning',
          text:
            list.length > 0
              ? `找到 ${list.length} 条匹配的聊天记忆`
              : `未找到包含「${q}」的聊天记忆`,
        }),
      });
    } finally {
      setSearchLoading(false);
    }
  };

  const details = wxMemSync?.details ?? {};

  return (
    <Space direction="vertical" size="large" style={{ width: '100%' }}>
      <Card
        title="微信桥接状态"
        extra={
          <Space>
            <Button
              icon={<QrcodeOutlined />}
              type="primary"
              loading={qrLoading}
              onClick={() => void startQrLogin()}
            >
              {qrLoading ? '获取二维码...' : '微信扫码登录 / 重绑'}
            </Button>
            <Button
              icon={<ReloadOutlined />}
              loading={loading}
              onClick={() =>
                void runAction({
                  action: '刷新微信与记忆状态',
                  fn: () => onRefresh(),
                  onSuccess: () => ({ text: '微信桥接与 WxMemSync 状态已刷新' }),
                })
              }
            >
              {loading ? '刷新中...' : '刷新'}
            </Button>
          </Space>
        }
      >
        {status?.lastError && (
          <Alert
            type="error"
            showIcon
            style={{ marginBottom: 16 }}
            message="微信长轮询连接异常"
            description={status.lastError}
          />
        )}
        <Descriptions size="small" column={3} bordered>
          <Descriptions.Item label="桥接服务">
            <Tag color={status?.running ? 'green' : 'default'}>
              {status?.running ? '运行中' : '未启用'}
            </Tag>
          </Descriptions.Item>
          <Descriptions.Item label="长轮询连接">
            <Tag color={status?.connected ? 'green' : 'orange'}>
              {status?.connected ? '已连接' : '未连接'}
            </Tag>
          </Descriptions.Item>
          <Descriptions.Item label="通道 ID">{status?.channelId ?? 'wx-main'}</Descriptions.Item>
          <Descriptions.Item label="当前对话代次">{status?.threadGeneration ?? 1}</Descriptions.Item>
          <Descriptions.Item label="上下文令牌">
            {status?.hasContextToken ? '已捕获' : '等待首条消息'}
          </Descriptions.Item>
          <Descriptions.Item label="同步游标 (Cursor)">
            <Text ellipsis style={{ maxWidth: 180 }}>
              {status?.cursor || '0'}
            </Text>
          </Descriptions.Item>
        </Descriptions>
      </Card>

      <Card
        title="微信聊天记忆同步（WxMemSync :8798）"
        extra={
          <Space>
            <Button
              type="link"
              href={wxMemSync?.baseUrl || 'http://127.0.0.1:8798'}
              target="_blank"
              rel="noreferrer"
            >
              打开 8798 原生控制台 ↗
            </Button>
            <Button
              icon={<SyncOutlined />}
              loading={syncLoading}
              onClick={() => void handleTriggerSync()}
            >
              {syncLoading ? '同步中...' : '立即同步'}
            </Button>
          </Space>
        }
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Descriptions size="small" column={3} bordered>
            <Descriptions.Item label="服务状态">
              <Tag color={wxMemSync?.ok ? 'green' : 'red'}>
                {wxMemSync?.ok ? '在线正常' : `未连通 (${wxMemSync?.error ?? '未知'})`}
              </Tag>
            </Descriptions.Item>
            <Descriptions.Item label="已同步消息数">
              {typeof details.total_messages === 'number'
                ? details.total_messages.toLocaleString()
                : '-'}
            </Descriptions.Item>
            <Descriptions.Item label="微信客户端">
              {details.weixin_online === undefined ? (
                '-'
              ) : (
                <Tag color={details.weixin_online ? 'green' : 'orange'}>
                  {details.weixin_online ? '在线' : '离线'}
                </Tag>
              )}
            </Descriptions.Item>
            <Descriptions.Item label="同步摘要">{details.summary ?? '-'}</Descriptions.Item>
            <Descriptions.Item label="最新消息时间">
              {details.latest_msg_label ?? '-'}
            </Descriptions.Item>
            <Descriptions.Item label="服务地址">{wxMemSync?.baseUrl ?? '-'}</Descriptions.Item>
          </Descriptions>

          <Input.Search
            placeholder="输入关键词搜索微信历史聊天记忆（调用 8798 /api/search）"
            enterButton={searchLoading ? '搜索中...' : '搜索记忆'}
            loading={searchLoading}
            onSearch={(val) => void handleSearch(val)}
          />

          {searchResults !== null && (
            <List
              size="small"
              bordered
              header={<Text strong>搜索结果（{searchResults.length} 条）</Text>}
              dataSource={searchResults}
              locale={{ emptyText: '未找到匹配的微信历史记录' }}
              renderItem={(item: any) => (
                <List.Item>
                  <List.Item.Meta
                    title={
                      <Space size="small" wrap>
                        {item.session_display && <Tag color="blue">{item.session_display}</Tag>}
                        <Text strong>{item.sender || item.talker || item.chat_name || '聊天记录'}</Text>
                      </Space>
                    }
                    description={
                      <Space direction="vertical" size={2}>
                        <Text>{item.text || item.content || item.summary || JSON.stringify(item)}</Text>
                        {item.file_name && <Tag>{item.file_name}</Tag>}
                      </Space>
                    }
                  />
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {item.time || item.time_label || item.created_at || ''}
                  </Text>
                </List.Item>
              )}
            />
          )}
        </Space>
      </Card>

      <Card title="微信收发记录">
        <Tabs
          items={[
            {
              key: 'outbox',
              label: `防丢发件箱 Outbox（${outbox.length}）`,
              children: (
                <Table
                  rowKey="id"
                  dataSource={outbox}
                  size="small"
                  columns={[
                    { title: '类型', dataIndex: 'kind', width: 80 },
                    {
                      title: '状态',
                      dataIndex: 'status',
                      width: 95,
                      render: (v: string) => <Tag color={statusColor(v)}>{v}</Tag>,
                    },
                    { title: '重试', dataIndex: 'attempts', width: 65 },
                    { title: '正文内容', dataIndex: 'text', ellipsis: true },
                    { title: '失败原因', dataIndex: 'lastError', ellipsis: true },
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
                                  action: '重试发送微信消息',
                                  fn: async () => {
                                    await apiJson(`/api/wechat/outbox/${row.id}/retry`, {
                                      method: 'POST',
                                    });
                                    await onRefresh();
                                  },
                                  onSuccess: () => ({
                                    text: '已重新加入微信发件箱队列',
                                  }),
                                });
                              } finally {
                                setRetryingId(null);
                              }
                            }}
                          >
                            {retryingId === row.id ? '重试中...' : '重试发送'}
                          </Button>
                        ) : null,
                    },
                  ]}
                />
              ),
            },
            {
              key: 'inbox',
              label: `收件箱 Inbox（${inbox.length}）`,
              children: (
                <Table
                  rowKey="id"
                  dataSource={inbox}
                  size="small"
                  columns={[
                    { title: '发送者', dataIndex: 'senderId', width: 180, ellipsis: true },
                    {
                      title: '状态',
                      dataIndex: 'status',
                      width: 95,
                      render: (v: string) => <Tag color={statusColor(v)}>{v}</Tag>,
                    },
                    { title: '代次', dataIndex: 'threadGeneration', width: 65 },
                    {
                      title: '消息内容',
                      dataIndex: 'payloadJson',
                      ellipsis: true,
                      render: (raw: string) => {
                        try {
                          const p = JSON.parse(raw);
                          return p.text || '（图片/附件）';
                        } catch {
                          return raw;
                        }
                      },
                    },
                    { title: '关联任务', dataIndex: 'taskId', width: 180, ellipsis: true },
                    {
                      title: '接收时间',
                      dataIndex: 'createdAt',
                      width: 165,
                      render: (v: string) => formatTime(v),
                    },
                  ]}
                />
              ),
            },
          ]}
        />
      </Card>

      <Modal
        title="微信扫码登录"
        open={qrOpen}
        footer={[
          <Button key="regen" onClick={() => void startQrLogin()} loading={qrLoading}>
            {qrLoading ? '获取中...' : '重新生成二维码'}
          </Button>,
          <Button
            key="close"
            onClick={() => {
              stopPolling();
              setQrOpen(false);
            }}
          >
            关闭
          </Button>,
        ]}
        onCancel={() => {
          stopPolling();
          setQrOpen(false);
        }}
      >
        <Space direction="vertical" align="center" style={{ width: '100%', padding: '12px 0' }}>
          {qrData?.imgContent && <QRCode value={qrData.imgContent} size={220} />}
          <Text>{qrStatus}</Text>
        </Space>
      </Modal>
    </Space>
  );
}
