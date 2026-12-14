import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  OpenAiChatCompletionRequestSchema,
  type TaskRecord,
} from '@maushub/contracts';
import {
  routeInboundRequest,
  type OmbContextReader,
} from '@maushub/context-router';
import { AdapterRegistry, TaskStateMachine } from '@maushub/core';
import { pendingConfirmations, type MausHubDb } from '@maushub/database';
import type { Logger, MausHubEventBus } from '@maushub/observability';
import { ResultCenter } from '@maushub/result-delivery';
import { PlatformScheduler } from '@maushub/scheduler';
import { buildBindingKey, SessionManager } from '@maushub/session-manager';

export interface OmbGatewayOptions {
  platformId: string;
  database: MausHubDb;
  registry: AdapterRegistry;
  scheduler: PlatformScheduler;
  sessionManager: SessionManager;
  resultCenter: ResultCenter;
  stateMachine: TaskStateMachine;
  ombReader?: OmbContextReader | null;
  eventBus?: MausHubEventBus;
  logger: Logger;
  heartbeatIntervalMs?: number;
  allowDirectUnverifiedTestMode?: boolean;
  getSettings?: () => { intakePaused: boolean; maintenanceMode: boolean };
}

function sendImmediateOpenAiReply(
  replyText: string,
  model: string,
  stream: boolean,
  reply: import('fastify').FastifyReply,
): void {
  const id = `chatcmpl-mh-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);

  if (stream) {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const c1 = {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }],
    };
    const c2 = {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    };
    reply.raw.write(`data: ${JSON.stringify(c1)}\n\n`);
    reply.raw.write(`data: ${JSON.stringify(c2)}\n\n`);
    reply.raw.write('data: [DONE]\n\n');
    reply.raw.end();
    return;
  }

  void reply.code(200).send({
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: replyText },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  });
}

export function createOmbGatewayServer(options: OmbGatewayOptions): FastifyInstance {
  const app = Fastify({ logger: false });
  const heartbeatMs = options.heartbeatIntervalMs ?? 15_000;

  app.get('/health', async () => {
    const adapter = options.registry.getAdapter(options.platformId);
    const health = adapter ? await adapter.health() : null;
    return {
      ok: Boolean(health?.ok),
      platformId: options.platformId,
      adapterHealth: health,
      models: options.registry.listModelsForPlatform(options.platformId),
    };
  });

  app.get('/v1/models', async () => {
    const models = options.registry.listModelsForPlatform(options.platformId);
    return {
      object: 'list',
      data: models.map((id) => ({
        id,
        object: 'model',
        created: 0,
        owned_by: `maushub-${options.platformId}`,
      })),
    };
  });

  app.post('/v1/chat/completions', async (request, reply) => {
    const parsedBody = OpenAiChatCompletionRequestSchema.safeParse(request.body);
    if (!parsedBody.success) {
      return reply.code(400).send({
        error: {
          message: 'Invalid OpenAI chat completion request body',
          type: 'invalid_request_error',
          code: 'INVALID_REQUEST',
        },
      });
    }

    const body = parsedBody.data;
    const stream = Boolean(body.stream);

    // 1. Validate model belongs to this gateway's platform
    try {
      options.registry.resolveModel(body.model, options.platformId);
    } catch (err) {
      return reply.code(404).send({
        error: {
          message: err instanceof Error ? err.message : `Model ${body.model} unavailable`,
          type: 'MODEL_UNAVAILABLE',
          code: 'MODEL_UNAVAILABLE',
        },
      });
    }

    const runtimeSettings = options.getSettings?.();
    if (runtimeSettings?.maintenanceMode) {
      return reply.code(503).send({
        error: {
          message: 'MausHub is in maintenance mode and not accepting new tasks.',
          type: 'MAINTENANCE_MODE',
          code: 'MAINTENANCE_MODE',
        },
      });
    }
    if (runtimeSettings?.intakePaused) {
      return reply.code(503).send({
        error: {
          message: 'MausHub task intake is paused.',
          type: 'INTAKE_PAUSED',
          code: 'INTAKE_PAUSED',
        },
      });
    }

    // 2. Route request through ContextRouter
    const decision = routeInboundRequest({
      headers: request.headers as Record<string, string | string[] | undefined>,
      body,
      platformId: options.platformId,
      ombReader: options.ombReader,
      allowDirectUnverifiedTestMode: options.allowDirectUnverifiedTestMode,
    });

    if (decision.kind === 'local_reply') {
      sendImmediateOpenAiReply(decision.content, body.model, stream, reply);
      return;
    }

    if (decision.kind === 'command') {
      if (decision.command === 'new') {
        const bindingKey = buildBindingKey({
          platformId: options.platformId,
          botId: decision.identity.botId,
          threadId: decision.identity.threadId,
          sessionType: decision.identity.sessionType,
          groupId: decision.identity.groupId,
          delegationTaskId: decision.identity.delegationTaskId,
        });
        const existing = options.sessionManager.getActiveBinding(bindingKey);
        if (existing) {
          const next = options.sessionManager.resetSession(bindingKey);
          sendImmediateOpenAiReply(
            `已重置会话（新代次：${next.generation}），下一条消息将在全新原生会话中执行。`,
            body.model,
            stream,
            reply,
          );
          return;
        }
        sendImmediateOpenAiReply('当前尚未建立原生会话，下一条消息将创建全新会话。', body.model, stream, reply);
        return;
      }

      if (decision.command === 'status') {
        const adapter = options.registry.getAdapter(options.platformId);
        const health = adapter ? await adapter.health() : null;
        sendImmediateOpenAiReply(
          `平台 ${options.platformId}：${health?.ok ? '在线' : '异常'} | 模型：${body.model}`,
          body.model,
          stream,
          reply,
        );
        return;
      }

      sendImmediateOpenAiReply('已收到指令，请通过控制中心或执行器触发。', body.model, stream, reply);
      return;
    }

    if (decision.kind === 'ignore_unaddressed') {
      return reply.code(422).send({
        error: {
          message: decision.reason,
          type: 'IGNORED_UNADDRESSED_GROUP_MESSAGE',
          code: 'IGNORED_UNADDRESSED_GROUP_MESSAGE',
        },
      });
    }

    if (decision.kind === 'needs_confirmation') {
      const confId = `conf_${randomUUID()}`;
      const now = new Date().toISOString();
      options.database.db
        .insert(pendingConfirmations)
        .values({
          id: confId,
          taskId: null,
          kind: 'missing_identity',
          reason: decision.reason,
          payloadJson: JSON.stringify({ rawSummary: decision.rawSummary }),
          status: 'open',
          resolutionNote: null,
          createdAt: now,
          resolvedAt: null,
        })
        .run();

      options.eventBus?.emit({
        type: 'confirmation.created',
        confirmationId: confId,
        taskId: null,
        kind: 'missing_identity',
        reason: decision.reason,
        at: now,
      });

      return reply.code(409).send({
        error: {
          message: decision.reason,
          type: 'CONFIRMATION_REQUIRED',
          code: 'CONFIRMATION_REQUIRED',
        },
      });
    }

    // 3. Enqueue or attach to existing idempotent task
    const { task, waitForSettlement } = await options.scheduler.enqueueOrAttach({
      idempotencyKey: decision.idempotencyKey,
      platformId: options.platformId,
      modelId: body.model,
      identity: decision.identity,
      sourceType: decision.sourceType,
      promptText: decision.promptText,
      attachments: decision.attachments,
    });

    if (stream) {
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });

      let clientClosed = false;
      const onClose = () => {
        clientClosed = true;
        clearInterval(heartbeatTimer);
      };
      request.raw.on('close', onClose);

      const heartbeatTimer = setInterval(() => {
        if (clientClosed || reply.raw.writableEnded) return;
        const cur = options.stateMachine.getTask(task.id);
        reply.raw.write(`: heartbeat ${task.id} ${cur?.status ?? 'Running'}\n\n`);
      }, heartbeatMs);

      try {
        const settled: TaskRecord = await waitForSettlement();
        clearInterval(heartbeatTimer);

        if (clientClosed || reply.raw.writableEnded) {
          // Client disconnected before result arrived; mark omb_origin delivery as needs_manual
          const summary = options.resultCenter.getTaskDeliverySummary(settled.id);
          const ombDel = summary.deliveries.find((d) => d.target === 'omb_origin');
          if (ombDel && ombDel.status === 'pending') {
            options.resultCenter.markDeliveryAttempt(ombDel.id, {
              status: 'needs_manual',
              error: 'OMB HTTP stream disconnected before completion',
              errorCategory: 'NETWORK_ERROR',
            });
          }
          return;
        }

        if (settled.status === 'Completed') {
          const result = options.resultCenter.getResult(settled.id);
          const finalText = result?.finalText ?? '';
          const id = `chatcmpl-${settled.id}`;
          const created = Math.floor(Date.now() / 1000);

          const c1 = {
            id,
            object: 'chat.completion.chunk',
            created,
            model: body.model,
            choices: [
              { index: 0, delta: { role: 'assistant', content: finalText }, finish_reason: null },
            ],
          };
          const c2 = {
            id,
            object: 'chat.completion.chunk',
            created,
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          };
          reply.raw.write(`data: ${JSON.stringify(c1)}\n\n`);
          reply.raw.write(`data: ${JSON.stringify(c2)}\n\n`);
          reply.raw.write('data: [DONE]\n\n');
          reply.raw.end();

          const summary = options.resultCenter.getTaskDeliverySummary(settled.id);
          const ombDel = summary.deliveries.find((d) => d.target === 'omb_origin');
          if (ombDel) {
            options.resultCenter.markDeliveryAttempt(ombDel.id, { status: 'delivered' });
          }
          return;
        }

        // Non-Completed (Failed / Cancelled / Suspended / WaitingApproval):
        // NEVER emit finish_reason: 'stop' or [DONE]!
        const errPayload = {
          error: {
            message: settled.errorMessage ?? `Task ended in state ${settled.status}`,
            type: settled.errorCategory ?? settled.status,
            code: settled.errorCategory ?? settled.status,
          },
        };
        reply.raw.write(`data: ${JSON.stringify(errPayload)}\n\n`);
        reply.raw.end();
        return;
      } finally {
        clearInterval(heartbeatTimer);
        request.raw.off('close', onClose);
      }
    }

    // Non-streaming path
    const settled = await waitForSettlement();
    if (settled.status === 'Completed') {
      const result = options.resultCenter.getResult(settled.id);
      const summary = options.resultCenter.getTaskDeliverySummary(settled.id);
      const ombDel = summary.deliveries.find((d) => d.target === 'omb_origin');
      if (ombDel) {
        options.resultCenter.markDeliveryAttempt(ombDel.id, { status: 'delivered' });
      }
      return reply.code(200).send({
        id: `chatcmpl-${settled.id}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: body.model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: result?.finalText ?? '' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
    }

    const statusCode =
      settled.errorCategory === 'AUTH_EXPIRED'
        ? 401
        : settled.errorCategory === 'MODEL_UNAVAILABLE'
          ? 404
          : settled.status === 'WaitingApproval'
            ? 409
            : 502;

    return reply.code(statusCode).send({
      error: {
        message: settled.errorMessage ?? `Task ended in state ${settled.status}`,
        type: settled.errorCategory ?? settled.status,
        code: settled.errorCategory ?? settled.status,
      },
    });
  });

  return app;
}
