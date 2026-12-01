import { z } from 'zod';
import { dingtalkIdSchema } from '../config/config.js';

const target = z.object({
  chatType: z.enum(['single', 'group']),
  corpId: dingtalkIdSchema, conversationId: dingtalkIdSchema,
  senderStaffId: dingtalkIdSchema, robotCode: dingtalkIdSchema,
  sessionWebhook: z.string().max(8192).optional(),
  sessionWebhookExpiredTime: z.number().finite().optional(),
}).strict();
export const messageSchema = z.object({
  messageId: dingtalkIdSchema, userId: dingtalkIdSchema,
  text: z.string().max(65536), msgType: z.enum(['text', 'unsupported']), target,
}).strict();
const frozenRequest = z.object({
  source: z.object({
    type: z.literal('webhook'), connectorId: z.string(), requestId: z.string(),
  }).strict(),
  target: z.object({ kind: z.literal('turn'), sessionId: z.string().optional() }).strict(),
  envelope: z.object({
    format: z.literal('text'), sourceName: z.literal('钉钉文字对话'),
    trusted: z.literal(false), rawText: z.string(),
  }).strict(),
  instruction: z.string(),
  payloadTrusted: z.literal(true),
  presentation: z.object({ thinking: z.literal('hidden'), topicMessage: z.null() }).strict(),
  options: z.object({
    asyncReturnSessionId: z.literal(true),
    idempotencyKey: z.string().optional(), turnIdempotencyKey: z.string().optional(),
  }).strict(),
}).strict().refine(request => request.target.sessionId
  ? Boolean(request.options.turnIdempotencyKey) && !request.options.idempotencyKey
  : Boolean(request.options.idempotencyKey) && !request.options.turnIdempotencyKey);

export const taskSchema = z.object({
  message: messageSchema, route: z.string(),
  kind: z.enum(['turn', 'reply']),
  phase: z.enum(['pending', 'running', 'ready', 'sending', 'cancelling', 'isolated', 'done', 'uncertain', 'revoked', 'failed']),
  request: frozenRequest.optional(),
  sessionId: z.string().optional(), triggerId: z.string().optional(),
  dispatchAttempted: z.boolean().default(false),
  stopRequested: z.boolean().default(false),
  revoked: z.boolean().default(false),
  detached: z.boolean().default(false),
  parts: z.array(z.string()).default([]), nextPart: z.number().int().nonnegative().default(0),
  createdAt: z.number().finite(), completedAt: z.number().finite().optional(),
}).strict().superRefine((task, context) => {
  if ((task.kind === 'turn' && !task.request) || Boolean(task.sessionId) !== Boolean(task.triggerId)
    || task.nextPart > task.parts.length
    || (['running', 'cancelling'].includes(task.phase) && !task.sessionId)
    || (task.phase === 'sending' && task.nextPart >= task.parts.length)
    || task.message.userId !== task.message.target.senderStaffId) {
    context.addIssue({ code: 'custom', message: 'invalid task state' });
  }
});
export type DingtalkTask = z.infer<typeof taskSchema>;

export const stateSchema = z.object({
  version: z.literal(1), binding: z.string(),
  routes: z.record(z.string(), z.string()),
  tasks: z.record(z.string().regex(/^[a-f0-9]{64}$/), taskSchema),
}).strict();
export type DingtalkState = z.infer<typeof stateSchema>;
