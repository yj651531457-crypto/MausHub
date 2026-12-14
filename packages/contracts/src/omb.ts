import { z } from 'zod';

export const OMB_HEADER_NAMES = {
  threadId: 'x-omb-thread',
  botId: 'x-omb-bot',
  turnId: 'x-omb-turn',
  providerInstanceId: 'x-omb-instance',
} as const;

export const OmbRuntimeHeadersSchema = z.object({
  threadId: z.string().min(1).optional(),
  botId: z.string().min(1).optional(),
  turnId: z.string().min(1).optional(),
  providerInstanceId: z.string().min(1).optional(),
});
export type OmbRuntimeHeaders = z.infer<typeof OmbRuntimeHeadersSchema>;

export const OpenAiContentPartSchema = z.union([
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({
    type: z.literal('image_url'),
    image_url: z.object({ url: z.string(), detail: z.string().optional() }),
  }),
  z.record(z.unknown()),
]);

export const OpenAiMessageSchema = z.object({
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  content: z.union([z.string(), z.array(OpenAiContentPartSchema), z.null()]),
  name: z.string().optional(),
});
export type OpenAiMessage = z.infer<typeof OpenAiMessageSchema>;

export const OpenAiChatCompletionRequestSchema = z.object({
  model: z.string().min(1),
  messages: z.array(OpenAiMessageSchema).min(1),
  stream: z.boolean().optional(),
  temperature: z.number().optional(),
  max_tokens: z.number().optional(),
});
export type OpenAiChatCompletionRequest = z.infer<typeof OpenAiChatCompletionRequestSchema>;

export const PLATFORM_MODEL_CATALOGS: Record<string, readonly string[]> = {
  muse: ['muse-ai'],
  yuanbao: ['yuanbao-auto', 'yuanbao-fast', 'yuanbao-think', 'yuanbao-expert'],
  workbuddy: [
    'workbuddy-auto',
    'wb-hy4-flash',
    'wb-hy4',
    'wb-deepseek-v4-pro',
    'wb-glm-5.4',
    'wb-kimi-k3.1-pro',
    'wb-minimax-m4',
    'workbuddy-fast',
    'workbuddy-balanced',
    'workbuddy-max',
  ],
  example: ['example-echo', 'example-slow'],
};
