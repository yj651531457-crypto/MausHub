import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
import {
  App as AntdApp,
  Button,
  Card,
  Drawer,
  List,
  Space,
  Tag,
  Typography,
} from 'antd';
import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  ExclamationCircleOutlined,
  HistoryOutlined,
  LoadingOutlined,
} from '@ant-design/icons';
import { HttpError, formatError, formatTime } from './api';

const { Text } = Typography;

export type FeedbackStatus = 'running' | 'success' | 'warning' | 'error';

export interface ActionFeedbackItem {
  id: string;
  action: string;
  status: FeedbackStatus;
  text: string;
  detail?: string;
  durationMs?: number;
  startedAt: string;
  finishedAt?: string;
}

export interface RunActionOptions<T> {
  action: string;
  pendingText?: string;
  showPendingToast?: boolean;
  errorHint?: string;
  fn: () => Promise<T>;
  onSuccess: (
    result: T,
    durationMs: number,
  ) => {
    status?: 'success' | 'warning';
    text: string;
    detail?: string;
  };
}

interface FeedbackContextValue {
  history: ActionFeedbackItem[];
  latest: ActionFeedbackItem | null;
  runAction: <T>(opts: RunActionOptions<T>) => Promise<T | undefined>;
  recordEvent: (item: Omit<ActionFeedbackItem, 'id' | 'startedAt'> & { startedAt?: string }) => void;
  clearHistory: () => void;
  openHistory: () => void;
}

const FeedbackContext = createContext<FeedbackContextValue | null>(null);

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function deriveErrorHint(err: unknown, customHint?: string): string | undefined {
  if (err instanceof HttpError && err.status === 401) {
    return '请从系统托盘或桌面快捷方式重新打开管理后台刷新本机认证';
  }
  if (err instanceof HttpError && err.status === 503) {
    return '守护进程或服务暂不可达，请确认 Supervisor 正在运行';
  }
  return customHint;
}

export async function waitForServerHealth(timeoutMs = 20_000): Promise<void> {
  await new Promise((r) => setTimeout(r, 1200));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch('/api/health', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      if (res.ok) return;
    } catch {
      // keep polling until server comes back up
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`等待服务恢复超时 (${Math.round(timeoutMs / 1000)}s)`);
}

export function FeedbackProvider({ children }: { children: React.ReactNode }) {
  const { message, notification } = AntdApp.useApp();
  const [history, setHistory] = useState<ActionFeedbackItem[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const pushOrUpdate = useCallback((item: ActionFeedbackItem) => {
    setHistory((prev) => {
      const idx = prev.findIndex((p) => p.id === item.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = item;
        return next;
      }
      return [item, ...prev].slice(0, 20);
    });
  }, []);

  const recordEvent = useCallback(
    (item: Omit<ActionFeedbackItem, 'id' | 'startedAt'> & { startedAt?: string }) => {
      const now = new Date().toISOString();
      const id = `evt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      pushOrUpdate({
        id,
        startedAt: item.startedAt ?? now,
        finishedAt: item.finishedAt ?? now,
        ...item,
      });
      if (item.status === 'error') {
        notification.error({
          message: `${item.action}失败`,
          description: item.detail ? `${item.text}。${item.detail}` : item.text,
          duration: 8,
          placement: 'topRight',
        });
      } else if (item.status === 'warning') {
        void message.warning(item.text, 6);
      } else if (item.status === 'success') {
        void message.success(item.text, 3.5);
      }
    },
    [message, notification, pushOrUpdate],
  );

  const runAction = useCallback(
    async <T,>(opts: RunActionOptions<T>): Promise<T | undefined> => {
      const id = `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const t0 = performance.now();
      const startedAt = new Date().toISOString();
      const pendingLabel = opts.pendingText ?? `正在${opts.action}...`;

      pushOrUpdate({
        id,
        action: opts.action,
        status: 'running',
        text: pendingLabel,
        startedAt,
      });

      if (opts.showPendingToast) {
        void message.open({
          key: id,
          type: 'loading',
          content: pendingLabel,
          duration: 0,
        });
      }

      try {
        const result = await opts.fn();
        const durationMs = Math.max(1, Math.round(performance.now() - t0));
        const outcome = opts.onSuccess(result, durationMs);
        const status = outcome.status ?? 'success';
        const finishedAt = new Date().toISOString();

        pushOrUpdate({
          id,
          action: opts.action,
          status,
          text: outcome.text,
          detail: outcome.detail,
          durationMs,
          startedAt,
          finishedAt,
        });

        void message.open({
          key: id,
          type: status,
          content: `${outcome.text}（${formatDuration(durationMs)}）`,
          duration: status === 'warning' ? 6 : 3.5,
        });

        return result;
      } catch (err) {
        const durationMs = Math.max(1, Math.round(performance.now() - t0));
        const errMsg = formatError(err);
        const hint = deriveErrorHint(err, opts.errorHint);
        const finishedAt = new Date().toISOString();

        message.destroy(id);
        notification.error({
          message: `${opts.action}失败`,
          description: hint ? `${errMsg}。${hint}` : errMsg,
          duration: 8,
          placement: 'topRight',
        });

        pushOrUpdate({
          id,
          action: opts.action,
          status: 'error',
          text: errMsg,
          detail: hint,
          durationMs,
          startedAt,
          finishedAt,
        });

        return undefined;
      }
    },
    [message, notification, pushOrUpdate],
  );

  const value = useMemo<FeedbackContextValue>(
    () => ({
      history,
      latest: history[0] ?? null,
      runAction,
      recordEvent,
      clearHistory: () => setHistory([]),
      openHistory: () => setDrawerOpen(true),
    }),
    [history, recordEvent, runAction],
  );

  return (
    <FeedbackContext.Provider value={value}>
      {children}
      <Drawer
        title={`最近操作反馈记录（${history.length}）`}
        open={drawerOpen}
        width={480}
        onClose={() => setDrawerOpen(false)}
        extra={
          <Button size="small" onClick={() => setHistory([])} disabled={history.length === 0}>
            清空记录
          </Button>
        }
      >
        <List
          dataSource={history}
          locale={{ emptyText: '暂无操作记录，点击页面任意按钮即可在此追踪结果' }}
          renderItem={(item) => (
            <List.Item>
              <List.Item.Meta
                title={
                  <Space size="small" wrap>
                    <StatusTag status={item.status} />
                    <Text strong>{item.action}</Text>
                    {item.durationMs !== undefined && (
                      <Tag>{formatDuration(item.durationMs)}</Tag>
                    )}
                  </Space>
                }
                description={
                  <Space direction="vertical" size={2} style={{ width: '100%' }}>
                    <Text>{item.text}</Text>
                    {item.detail && (
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        {item.detail}
                      </Text>
                    )}
                    <Text type="secondary" style={{ fontSize: 11 }}>
                      {formatTime(item.finishedAt ?? item.startedAt)}
                    </Text>
                  </Space>
                }
              />
            </List.Item>
          )}
        />
      </Drawer>
    </FeedbackContext.Provider>
  );
}

export function useFeedback(): FeedbackContextValue {
  const ctx = useContext(FeedbackContext);
  if (!ctx) {
    throw new Error('useFeedback must be used within FeedbackProvider');
  }
  return ctx;
}

function StatusTag({ status }: { status: FeedbackStatus }) {
  if (status === 'running') {
    return (
      <Tag color="processing" icon={<LoadingOutlined spin />}>
        进行中
      </Tag>
    );
  }
  if (status === 'success') {
    return (
      <Tag color="success" icon={<CheckCircleOutlined />}>
        成功
      </Tag>
    );
  }
  if (status === 'warning') {
    return (
      <Tag color="warning" icon={<ExclamationCircleOutlined />}>
        注意
      </Tag>
    );
  }
  return (
    <Tag color="error" icon={<CloseCircleOutlined />}>
      失败
    </Tag>
  );
}

export function FeedbackStatusBar() {
  const { latest, history, openHistory } = useFeedback();

  return (
    <Card
      size="small"
      data-testid="feedback-status-bar"
      style={{ marginBottom: 16 }}
      bodyStyle={{ padding: '8px 14px' }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        {latest ? (
          <Space size="small" wrap>
            <StatusTag status={latest.status} />
            <Text type="secondary" style={{ fontSize: 12 }}>
              [{new Date(latest.finishedAt ?? latest.startedAt).toLocaleTimeString('zh-CN', {
                hour12: false,
              })}]
            </Text>
            <Text strong>{latest.action}</Text>
            <Text>— {latest.text}</Text>
            {latest.durationMs !== undefined && (
              <Tag color="default">{formatDuration(latest.durationMs)}</Tag>
            )}
          </Space>
        ) : (
          <Text type="secondary" style={{ fontSize: 13 }}>
            操作反馈栏：点击页面任意按钮后，执行进度、耗时与结果将实时显示在这里
          </Text>
        )}

        <Button
          size="small"
          icon={<HistoryOutlined />}
          onClick={openHistory}
        >
          操作记录 ({history.length})
        </Button>
      </div>
    </Card>
  );
}
