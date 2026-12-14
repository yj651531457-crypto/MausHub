import { describe, expect, it } from 'vitest';
import { routeInboundRequest, type OmbContextReader } from '@maushub/context-router';

describe('ContextRouter (T08, T09, T10, T11, T23)', () => {
  it('T23: intercepts OMB auto-title, memory CAPTURE, retry prompt, and generateText helper calls locally', () => {
    const headers = { 'x-omb-instance': 'muse' };

    const titleRes = routeInboundRequest({
      headers,
      platformId: 'muse',
      body: {
        model: 'muse-ai',
        messages: [
          {
            role: 'user',
            content: "Name the conversation using the person's request.\nUser: 帮我查天气\nReply with only a short title.",
          },
        ],
      },
    });
    expect(titleRes.kind).toBe('local_reply');
    if (titleRes.kind === 'local_reply') {
      expect(titleRes.content).toBe('帮我查天气');
    }

    const captureRes = routeInboundRequest({
      headers,
      platformId: 'muse',
      body: {
        model: 'muse-ai',
        messages: [{ role: 'user', content: 'You are the CAPTURE step of a memory system...' }],
      },
    });
    expect(captureRes.kind).toBe('local_reply');
    if (captureRes.kind === 'local_reply') {
      expect(captureRes.content).toBe('[]');
    }

    const retryRes = routeInboundRequest({
      headers,
      platformId: 'muse',
      body: {
        model: 'muse-ai',
        messages: [{ role: 'user', content: '[From OpenMausBot · retry] Previous attempt failed' }],
      },
    });
    expect(retryRes.kind).toBe('local_reply');

    const helperRes = routeInboundRequest({
      headers: { 'x-omb-instance': 'muse', 'x-omb-thread': 't1' }, // missing botId & turnId
      platformId: 'muse',
      body: {
        model: 'muse-ai',
        messages: [{ role: 'user', content: 'Some internal helper text' }],
      },
    });
    expect(helperRes.kind).toBe('local_reply');
  });

  it('requires runtime identity headers and pauses for confirmation if missing', () => {
    const res = routeInboundRequest({
      headers: {},
      platformId: 'yuanbao',
      body: {
        model: 'yuanbao-auto',
        messages: [{ role: 'user', content: 'Hello without headers' }],
      },
    });
    expect(res.kind).toBe('needs_confirmation');
  });

  it('T08, T09, T10, T11: resolves authoritative OMB context for delegation, unaddressed group, multi-paragraph, and image-only', () => {
    const fakeReader: OmbContextReader = {
      getThreadContext(threadId) {
        if (threadId === 'thread-delegation') {
          return {
            threadId,
            ownerKind: 'bot',
            ownerId: 'bot-wb',
            activeAssignment: {
              id: 'assign-1',
              status: 'running',
              requesterThreadId: 'thread-boss',
              assigneeBotId: 'bot-wb',
              assigneeThreadId: threadId,
              brief: '分析 D:\\report.pdf 并总结关键数据',
            },
            latestUserMessages: [],
          };
        }
        if (threadId === 'thread-group-unaddressed') {
          return {
            threadId,
            ownerKind: 'group',
            ownerId: 'group-1',
            latestUserMessages: [
              {
                id: 'm1',
                at: 100,
                role: 'user',
                kind: 'text',
                text: '大家晚上吃什么',
                roomRequestId: null,
                rawJson: {},
              },
            ],
          };
        }
        if (threadId === 'thread-multipara') {
          return {
            threadId,
            ownerKind: 'bot',
            ownerId: 'bot-yb',
            latestUserMessages: [
              {
                id: 'm2',
                at: 200,
                role: 'user',
                kind: 'text',
                text: '第一段需求说明。\n\n第二段补充要求。',
              },
              {
                id: 'm1',
                at: 100,
                role: 'user',
                kind: 'text',
                text: '更早的消息',
              },
            ],
          };
        }
        if (threadId === 'thread-image-only') {
          return {
            threadId,
            ownerKind: 'bot',
            ownerId: 'bot-muse',
            latestUserMessages: [
              {
                id: 'm2',
                at: 200,
                role: 'user',
                kind: 'image',
                text: '',
                hasImages: true,
                attachments: [{ id: 'img1', name: 'photo.png', mimeType: 'image/png' }],
              },
              {
                id: 'm1',
                at: 100,
                role: 'user',
                kind: 'text',
                text: '上一轮旧文本，绝不能被误取',
              },
            ],
          };
        }
        return null;
      },
    };

    // T08: delegation extracts only assignment brief, stripping OMB wrappers
    const delRes = routeInboundRequest({
      headers: {
        'x-omb-thread': 'thread-delegation',
        'x-omb-bot': 'bot-wb',
        'x-omb-turn': 'turn-1',
        'x-omb-instance': 'workbuddy',
      },
      platformId: 'workbuddy',
      ombReader: fakeReader,
      body: {
        model: 'workbuddy-auto',
        messages: [
          {
            role: 'user',
            content: 'Context from OpenMausBot\nTeam availability: ...\n[Delegation] 分析 D:\\report.pdf 并总结关键数据',
          },
        ],
      },
    });
    expect(delRes.kind).toBe('execute');
    if (delRes.kind === 'execute') {
      expect(delRes.sourceType).toBe('omb_delegation');
      expect(delRes.promptText).toBe('分析 D:\\report.pdf 并总结关键数据');
    }

    // T09: unaddressed group message ignored
    const grpRes = routeInboundRequest({
      headers: {
        'x-omb-thread': 'thread-group-unaddressed',
        'x-omb-bot': 'bot-yb',
        'x-omb-turn': 'turn-2',
        'x-omb-instance': 'yuanbao',
      },
      platformId: 'yuanbao',
      ombReader: fakeReader,
      body: {
        model: 'yuanbao-auto',
        messages: [{ role: 'user', content: '大家晚上吃什么' }],
      },
    });
    expect(grpRes.kind).toBe('ignore_unaddressed');

    // T10: multi-paragraph preserved intact
    const mpRes = routeInboundRequest({
      headers: {
        'x-omb-thread': 'thread-multipara',
        'x-omb-bot': 'bot-yb',
        'x-omb-turn': 'turn-3',
        'x-omb-instance': 'yuanbao',
      },
      platformId: 'yuanbao',
      ombReader: fakeReader,
      body: {
        model: 'yuanbao-auto',
        messages: [
          {
            role: 'user',
            content: 'Recalled for this message — memory...\n\n第一段需求说明。\n\n第二段补充要求。',
          },
        ],
      },
    });
    expect(mpRes.kind).toBe('execute');
    if (mpRes.kind === 'execute') {
      expect(mpRes.promptText).toBe('第一段需求说明。\n\n第二段补充要求。');
    }

    // T11: image-only turn must NOT pull previous user text
    const imgRes = routeInboundRequest({
      headers: {
        'x-omb-thread': 'thread-image-only',
        'x-omb-bot': 'bot-muse',
        'x-omb-turn': 'turn-4',
        'x-omb-instance': 'muse',
      },
      platformId: 'muse',
      ombReader: fakeReader,
      body: {
        model: 'muse-ai',
        messages: [
          { role: 'user', content: '上一轮旧文本，绝不能被误取' },
          { role: 'assistant', content: '好的' },
          { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] },
        ],
      },
    });
    expect(imgRes.kind).toBe('execute');
    if (imgRes.kind === 'execute') {
      expect(imgRes.promptText).toBe('');
      expect(imgRes.attachments.length).toBeGreaterThanOrEqual(1);
    }
  });
});
