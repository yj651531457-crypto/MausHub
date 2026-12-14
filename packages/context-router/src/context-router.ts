import {
  OMB_HEADER_NAMES,
  type OmbRuntimeHeaders,
  type OmbSessionIdentity,
  type OpenAiChatCompletionRequest,
  type OpenAiMessage,
  type TaskAttachment,
  type TaskSourceType,
} from '@maushub/contracts';

export interface OmbAuthoritativeMessage {
  id: string;
  at: number;
  role: string;
  kind: string;
  text: string | null;
  roomRequestId?: string | null;
  roomRequestPhase?: string | null;
  hasImages?: boolean;
  hasFiles?: boolean;
  attachments?: TaskAttachment[];
  rawJson?: Record<string, unknown>;
}

export interface OmbAssignmentContext {
  id: string;
  status: string;
  requesterThreadId: string | null;
  assigneeBotId: string;
  assigneeThreadId: string;
  brief: string | null;
  roomRequestId?: string | null;
  turnId?: string | null;
  createdAt?: number;
  finishedAt?: number | null;
}

export interface OmbThreadContext {
  threadId: string;
  ownerKind: 'bot' | 'group';
  ownerId: string;
  latestUserMessages: OmbAuthoritativeMessage[];
  activeAssignment?: OmbAssignmentContext | null;
}

export interface OmbThreadContextOptions {
  botId?: string;
  turnId?: string;
  roomRequestId?: string;
}

export interface OmbContextReader {
  getThreadContext(threadId: string, opts?: OmbThreadContextOptions): OmbThreadContext | null;
}

export type RouteDecision =
  | {
      kind: 'local_reply';
      reason: string;
      content: string;
      isHousekeeping: true;
    }
  | {
      kind: 'command';
      command: 'new' | 'status' | 'checkin';
      identity: OmbSessionIdentity;
    }
  | {
      kind: 'ignore_unaddressed';
      reason: string;
    }
  | {
      kind: 'needs_confirmation';
      reason: string;
      category: 'CONFIRMATION_REQUIRED';
      rawSummary: string;
    }
  | {
      kind: 'execute';
      identity: OmbSessionIdentity;
      promptText: string;
      attachments: TaskAttachment[];
      idempotencyKey: string;
      sourceType: TaskSourceType;
    };

export interface RouteInboundInput {
  headers: Record<string, string | string[] | undefined>;
  body: OpenAiChatCompletionRequest;
  platformId: string;
  ombReader?: OmbContextReader | null;
  allowDirectUnverifiedTestMode?: boolean;
}

function readHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      if (Array.isArray(v)) return v[0]?.trim() || undefined;
      return v?.trim() || undefined;
    }
  }
  return undefined;
}

export function extractOmbRuntimeHeaders(
  headers: Record<string, string | string[] | undefined>,
): OmbRuntimeHeaders {
  return {
    threadId: readHeader(headers, OMB_HEADER_NAMES.threadId),
    botId: readHeader(headers, OMB_HEADER_NAMES.botId),
    turnId: readHeader(headers, OMB_HEADER_NAMES.turnId),
    providerInstanceId: readHeader(headers, OMB_HEADER_NAMES.providerInstanceId),
  };
}

function extractTextAndAttachmentsFromMessage(msg: OpenAiMessage): {
  text: string;
  attachments: TaskAttachment[];
} {
  if (typeof msg.content === 'string') {
    return { text: msg.content, attachments: [] };
  }
  if (!Array.isArray(msg.content)) {
    return { text: '', attachments: [] };
  }
  const textParts: string[] = [];
  const attachments: TaskAttachment[] = [];
  let idx = 0;
  for (const part of msg.content) {
    if (part && typeof part === 'object') {
      if (part.type === 'text' && typeof part.text === 'string') {
        textParts.push(part.text);
      } else if (
        part.type === 'image_url' &&
        part.image_url &&
        typeof part.image_url === 'object' &&
        typeof (part.image_url as { url?: unknown }).url === 'string'
      ) {
        idx += 1;
        const url = (part.image_url as { url: string }).url;
        attachments.push({
          id: `inline_img_${idx}`,
          name: `image_${idx}.png`,
          mimeType: url.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png',
          localPath: url.startsWith('data:') ? undefined : url,
        });
      }
    }
  }
  return {
    text: textParts.join('\n'),
    attachments,
  };
}

function getLastUserMessage(messages: OpenAiMessage[]): OpenAiMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user') {
      return m;
    }
  }
  return null;
}

function detectHousekeeping(rawUserText: string, headers: OmbRuntimeHeaders): RouteDecision | null {
  const trimmed = rawUserText.trim();

  if (
    /^Name the conversation using the person's request/i.test(trimmed) ||
    /Reply with only a short title/i.test(trimmed)
  ) {
    const match = trimmed.match(/User:\s*([^\r\n]+)/i);
    const title = (match?.[1] ?? 'New Chat').trim().slice(0, 24) || 'New Chat';
    return {
      kind: 'local_reply',
      reason: 'omb_auto_title',
      content: title,
      isHousekeeping: true,
    };
  }

  if (
    /^You are the CAPTURE step of a memory system/i.test(trimmed) ||
    /^You are the (CONSOLIDAT|DISTILL|COMPACT|DIGEST|SUMMARY|TITLE)/i.test(trimmed) ||
    /\bYou are the CAPTURE step of a memory system\b/i.test(trimmed) ||
    /^Summarize (this|the) conversation\b/i.test(trimmed) ||
    /^Write a (short|brief|concise) (summary|digest|title)\b/i.test(trimmed)
  ) {
    return {
      kind: 'local_reply',
      reason: 'omb_memory_capture',
      content: '[]',
      isHousekeeping: true,
    };
  }

  if (/^\[From OpenMausBot\s*·\s*retry/i.test(trimmed)) {
    return {
      kind: 'local_reply',
      reason: 'omb_retry_notice',
      content: '（已拦截 OpenMausBot 自动重试系统提示，未转发至外部软件。）',
      isHousekeeping: true,
    };
  }

  const archiveMatch = trimmed.match(/^\[(MUSE|YUANBAO|WORKBUDDY)_PROACTIVE_ARCHIVE\]\s*([\s\S]*)$/u);
  if (archiveMatch) {
    return {
      kind: 'local_reply',
      reason: 'proactive_archive_echo',
      content: (archiveMatch[2] ?? '').trim(),
      isHousekeeping: true,
    };
  }

  // OMB generateText() helper calls include providerInstanceId (and maybe threadId)
  // but omit botId and turnId. Never forward helper calls to external platforms.
  if (headers.providerInstanceId && !headers.botId && !headers.turnId) {
    return {
      kind: 'local_reply',
      reason: 'omb_helper_generate_text',
      content: '[]',
      isHousekeeping: true,
    };
  }

  return null;
}

function stripOmbWrappers(text: string): string {
  let t = text.trim();
  t = t.replace(/^\[Resuming after a restart\]\s*/i, '').trim();

  const timeBannerRe = /Current time when this message was sent:[^\n]*(?:\r?\n)+/gi;
  let lastMatchEnd = -1;
  let m: RegExpExecArray | null;
  while ((m = timeBannerRe.exec(t)) !== null) {
    lastMatchEnd = m.index + m[0].length;
  }
  if (lastMatchEnd > 0) {
    t = t.slice(lastMatchEnd).trim();
  }

  if (/^Context from OpenMausBot/i.test(t)) {
    const teamLine = /Team availability:[^\n]*(?:\r?\n)+/i.exec(t);
    if (teamLine) {
      t = t.slice(teamLine.index + teamLine[0].length).trim();
    }
  }

  if (/^Recalled for this message\s*[—-]/i.test(t)) {
    const idx = t.search(/\r?\n\s*\r?\n/);
    if (idx !== -1) {
      t = t.slice(idx).trim();
    }
  }

  return t;
}

function detectCommand(text: string): 'new' | 'status' | 'checkin' | null {
  const trimmed = text.trim();
  if (/^\/(new|reset)$/i.test(trimmed)) return 'new';
  if (/^\/(wb-|yb-)?status$/i.test(trimmed)) return 'status';
  if (/^\/(wb-)?checkin$/i.test(trimmed)) return 'checkin';
  return null;
}

const TERMINAL_ASSIGNMENT_STATUSES = new Set([
  'completed',
  'done',
  'succeeded',
  'failed',
  'error',
  'cancelled',
  'canceled',
  'aborted',
  'expired',
  'closed',
  'rejected',
  'timeout',
]);

export function isActiveAssignmentStatus(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  if (!normalized) return false;
  return !TERMINAL_ASSIGNMENT_STATUSES.has(normalized);
}

function isGroupMessageAddressedToBot(
  latestMsg: OmbAuthoritativeMessage | undefined,
  botId: string,
): boolean {
  if (!latestMsg) return false;
  return (
    Boolean(latestMsg.roomRequestId) ||
    Boolean(
      latestMsg.rawJson &&
        (latestMsg.rawJson.peerAsk === true ||
          latestMsg.rawJson.mentionBotId === botId ||
          (Array.isArray(latestMsg.rawJson.mentions) &&
            latestMsg.rawJson.mentions.includes(botId))),
    )
  );
}

function isValidActiveDelegation(
  assignment: OmbAssignmentContext,
  opts: {
    botId: string;
    ownerKind: 'bot' | 'group';
    latestMsg?: OmbAuthoritativeMessage;
    turnId?: string;
  },
): boolean {
  if (!isActiveAssignmentStatus(assignment.status)) return false;
  if (assignment.finishedAt !== undefined && assignment.finishedAt !== null) return false;
  if (assignment.assigneeBotId !== opts.botId) return false;
  if (!assignment.requesterThreadId) return false;

  if (assignment.turnId && opts.turnId && assignment.turnId !== opts.turnId) {
    return false;
  }

  if (assignment.roomRequestId) {
    if (!opts.latestMsg?.roomRequestId || opts.latestMsg.roomRequestId !== assignment.roomRequestId) {
      return false;
    }
  }

  return true;
}

export function routeInboundRequest(input: RouteInboundInput): RouteDecision {
  const headers = extractOmbRuntimeHeaders(input.headers);
  const lastUserMsg = getLastUserMessage(input.body.messages);
  if (!lastUserMsg) {
    return {
      kind: 'needs_confirmation',
      reason: 'No user message found in request payload.',
      category: 'CONFIRMATION_REQUIRED',
      rawSummary: '(empty messages)',
    };
  }

  const { text: rawMsgText, attachments: inlineAttachments } =
    extractTextAndAttachmentsFromMessage(lastUserMsg);

  // 1. Intercept OMB internal housekeeping calls immediately (even without full headers).
  const housekeeping = detectHousekeeping(rawMsgText, headers);
  if (housekeeping) {
    return housekeeping;
  }

  // 2. Require runtime identity headers for any external execution.
  if (!headers.threadId || !headers.botId || !headers.turnId) {
    if (!input.allowDirectUnverifiedTestMode) {
      return {
        kind: 'needs_confirmation',
        reason:
          'Missing required OMB runtime identity headers (X-OMB-Thread, X-OMB-Bot, X-OMB-Turn). Refusing to forward unverified context.',
        category: 'CONFIRMATION_REQUIRED',
        rawSummary: rawMsgText.slice(0, 120),
      };
    }
  }

  const threadId = headers.threadId ?? 'unverified-thread';
  const botId = headers.botId ?? 'unverified-bot';
  const turnId = headers.turnId ?? `turn-${Date.now()}`;
  const instanceId = headers.providerInstanceId ?? input.platformId;

  // 3. If OmbContextReader is available, resolve authoritative context from OMB SQLite DBs.
  if (input.ombReader && headers.threadId) {
    const ctx = input.ombReader.getThreadContext(headers.threadId, {
      botId,
      turnId,
    });
    if (!ctx) {
      return {
        kind: 'needs_confirmation',
        reason: `Unable to locate authoritative OMB thread "${headers.threadId}" in registry.db.`,
        category: 'CONFIRMATION_REQUIRED',
        rawSummary: rawMsgText.slice(0, 120),
      };
    }

    const latestMsg = ctx.latestUserMessages[0];

    // 3a. Group chat isolation & mention gate MUST run BEFORE delegation or command execution.
    if (ctx.ownerKind === 'group') {
      if (!isGroupMessageAddressedToBot(latestMsg, botId)) {
        return {
          kind: 'ignore_unaddressed',
          reason: `Group message on thread ${threadId} did not explicitly address bot ${botId}.`,
        };
      }

      const authText = latestMsg?.text ?? '';
      const authAttachments = [...inlineAttachments, ...(latestMsg?.attachments ?? [])];
      const cmd = detectCommand(authText);
      const groupIdentity: OmbSessionIdentity = {
        botId,
        threadId,
        sessionType: 'group',
        groupId: ctx.ownerId,
        generation: 1,
      };

      if (cmd) {
        return { kind: 'command', command: cmd, identity: groupIdentity };
      }

      if (
        ctx.activeAssignment &&
        isValidActiveDelegation(ctx.activeAssignment, {
          botId,
          ownerKind: ctx.ownerKind,
          latestMsg,
          turnId,
        })
      ) {
        const brief = ctx.activeAssignment.brief?.trim() ?? '';
        const finalText = brief || authText.trim() || stripOmbWrappers(rawMsgText);

        if (!finalText && authAttachments.length === 0) {
          return {
            kind: 'needs_confirmation',
            reason: 'Delegated task has empty brief and no attachments.',
            category: 'CONFIRMATION_REQUIRED',
            rawSummary: rawMsgText.slice(0, 120),
          };
        }

        return {
          kind: 'execute',
          identity: {
            botId,
            threadId,
            sessionType: 'delegation',
            groupId: ctx.ownerId,
            delegationSource: ctx.activeAssignment.requesterThreadId ?? undefined,
            delegationTaskId: ctx.activeAssignment.id,
            generation: 1,
          },
          promptText: finalText,
          attachments: authAttachments,
          idempotencyKey: `${instanceId}:${threadId}:${turnId}`,
          sourceType: 'omb_delegation',
        };
      }

      return {
        kind: 'execute',
        identity: groupIdentity,
        promptText: authText,
        attachments: authAttachments,
        idempotencyKey: `${instanceId}:${threadId}:${turnId}`,
        sourceType: 'omb_group_mention',
      };
    }

    // 3b. Direct DM thread: check commands (/new, /status, /checkin) BEFORE delegation.
    const rawAuthText = latestMsg?.text ?? '';
    const authAttachments = [...inlineAttachments, ...(latestMsg?.attachments ?? [])];
    const dmCmd = detectCommand(rawAuthText || stripOmbWrappers(rawMsgText));
    const dmIdentity: OmbSessionIdentity = {
      botId,
      threadId,
      sessionType: 'dm',
      generation: 1,
    };

    if (dmCmd) {
      return { kind: 'command', command: dmCmd, identity: dmIdentity };
    }

    // 3c. Valid active delegation on DM/sub-thread (runs even if messages.db has no user row yet)
    if (
      ctx.activeAssignment &&
      isValidActiveDelegation(ctx.activeAssignment, {
        botId,
        ownerKind: ctx.ownerKind,
        latestMsg,
        turnId,
      })
    ) {
      const brief = ctx.activeAssignment.brief?.trim() ?? '';
      const finalText = brief || rawAuthText.trim() || stripOmbWrappers(rawMsgText);

      if (!finalText && authAttachments.length === 0) {
        return {
          kind: 'needs_confirmation',
          reason: 'Delegated task has empty brief and no attachments.',
          category: 'CONFIRMATION_REQUIRED',
          rawSummary: rawMsgText.slice(0, 120),
        };
      }

      return {
        kind: 'execute',
        identity: {
          botId,
          threadId,
          sessionType: 'delegation',
          delegationSource: ctx.activeAssignment.requesterThreadId ?? undefined,
          delegationTaskId: ctx.activeAssignment.id,
          generation: 1,
        },
        promptText: finalText,
        attachments: authAttachments,
        idempotencyKey: `${instanceId}:${threadId}:${turnId}`,
        sourceType: 'omb_delegation',
      };
    }

    if (!latestMsg) {
      return {
        kind: 'needs_confirmation',
        reason: `No authoritative user message found in messages.db for thread ${threadId}.`,
        category: 'CONFIRMATION_REQUIRED',
        rawSummary: rawMsgText.slice(0, 120),
      };
    }

    // Strict T11: if current message is image-only (empty text + attachments), never fall back to an older user message's text!
    const authText = rawAuthText;

    if (!authText.trim() && authAttachments.length === 0) {
      return {
        kind: 'needs_confirmation',
        reason: 'Latest user message has neither text nor attachments.',
        category: 'CONFIRMATION_REQUIRED',
        rawSummary: rawMsgText.slice(0, 120),
      };
    }

    const identity = dmIdentity;

    const cmd = detectCommand(authText);
    if (cmd) {
      return { kind: 'command', command: cmd, identity };
    }

    return {
      kind: 'execute',
      identity,
      promptText: authText,
      attachments: authAttachments,
      idempotencyKey: `${instanceId}:${threadId}:${turnId}`,
      sourceType: 'omb_dm',
    };
  }

  // 4. Fallback when no OmbContextReader is attached (e.g. unit/integration test mode with headers)
  const cleaned = stripOmbWrappers(rawMsgText);
  const cmd = detectCommand(cleaned);
  const identity: OmbSessionIdentity = {
    botId,
    threadId,
    sessionType: 'dm',
    generation: 1,
  };

  if (cmd) {
    return { kind: 'command', command: cmd, identity };
  }

  if (!cleaned && inlineAttachments.length === 0) {
    return {
      kind: 'needs_confirmation',
      reason: 'Cleaned user message is empty and has no attachments.',
      category: 'CONFIRMATION_REQUIRED',
      rawSummary: rawMsgText.slice(0, 120),
    };
  }

  return {
    kind: 'execute',
    identity,
    promptText: cleaned,
    attachments: inlineAttachments,
    idempotencyKey: `${instanceId}:${threadId}:${turnId}`,
    sourceType: 'omb_dm',
  };
}
