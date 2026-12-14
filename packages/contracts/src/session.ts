import { z } from 'zod';

export const SessionTypeSchema = z.enum(['dm', 'group', 'delegation']);
export type SessionType = z.infer<typeof SessionTypeSchema>;

export const OmbSessionIdentitySchema = z.object({
  botId: z.string().min(1),
  threadId: z.string().min(1),
  sessionType: SessionTypeSchema,
  groupId: z.string().optional(),
  delegationSource: z.string().optional(),
  delegationTaskId: z.string().optional(),
  generation: z.number().int().positive().default(1),
});
export type OmbSessionIdentity = z.infer<typeof OmbSessionIdentitySchema>;

export const NativeSessionSchema = z.object({
  platformId: z.string().min(1),
  accountId: z.string().min(1),
  nativeSessionId: z.string().min(1),
  pageOrWindowId: z.string().optional(),
  createdAt: z.string(),
  lastActiveAt: z.string(),
});
export type NativeSession = z.infer<typeof NativeSessionSchema>;

export const SessionBindingSchema = z.object({
  id: z.string(),
  bindingKey: z.string(),
  platformId: z.string(),
  botId: z.string(),
  threadId: z.string(),
  sessionType: SessionTypeSchema,
  groupId: z.string().nullable(),
  delegationSource: z.string().nullable(),
  generation: z.number().int().positive(),
  isActive: z.boolean(),
  nativeSession: NativeSessionSchema.nullable(),
  activeTaskId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SessionBinding = z.infer<typeof SessionBindingSchema>;
