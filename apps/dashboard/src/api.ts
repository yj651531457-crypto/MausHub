export type NavKey =
  | 'overview'
  | 'tasks'
  | 'wechat'
  | 'platforms'
  | 'adv-sessions'
  | 'adv-models'
  | 'adv-services'
  | 'adv-logs'
  | 'adv-backup'
  | 'adv-settings';

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message?: string,
  ) {
    super(message || `HTTP ${status}`);
  }
}

export async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers,
  });
  if (!res.ok) {
    let errMsg = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { error?: string; message?: string };
      if (data?.error) errMsg = data.error;
      else if (data?.message) errMsg = data.message;
    } catch {
      // ignore non-json error body
    }
    throw new HttpError(res.status, errMsg);
  }
  return res.json() as Promise<T>;
}

export function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export function formatTime(iso?: string | null): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

export const TASK_STATUS_LABEL: Record<string, string> = {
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

export const CONFIRMATION_KIND_INFO: Record<string, { label: string; tip: string }> = {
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

export function statusColor(status: string): string {
  if (status === 'Completed' || status === 'delivered' || status === 'ok') return 'green';
  if (
    status === 'Running' ||
    status === 'WaitingExternal' ||
    status === 'Verifying' ||
    status === 'Queued' ||
    status === 'in_flight'
  ) {
    return 'blue';
  }
  if (
    status === 'WaitingApproval' ||
    status === 'Suspended' ||
    status === 'needs_manual' ||
    status === 'pending'
  ) {
    return 'orange';
  }
  if (status === 'Failed' || status === 'failed' || status === 'error') return 'red';
  return 'default';
}
