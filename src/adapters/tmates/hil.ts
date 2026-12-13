import { z } from 'zod';
import { digest, type Run } from './client.js';

// Messages have no approval flag or tunnel reference. A supported question
// instead has an explicit tool result. Bind it while the form is still open.
// Neither the form body nor its answers belong in the persisted lineage.
export const formProofSchema = z.object({
  tunnel: z.string().min(1), fields: z.string().length(64),
  userAt: z.number().int().positive(), openedAt: z.number().int().positive(),
  call: z.string().length(64).optional(),
});
type FormProof = z.infer<typeof formProofSchema>;

const form = z.object({
  component: z.literal('form'), from: z.tuple([z.literal('AskUserQuestion')]), content: z.string(),
});
const questionName = 'mcp:tmates-tools/AskUserQuestion';
const question = z.object({
  id: z.string().min(1), name: z.literal(questionName),
  from: z.tuple([z.literal('MAIN_AGENT')]), status: z.string(),
  createdAt: z.string(), updatedAt: z.string(), output: z.string().nullish(),
});

function time(raw?: string | null): number {
  return raw && /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : NaN;
}

function jsonObject(raw?: string | null): Record<string, unknown> | undefined {
  if (!raw) return;
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* Unknown payloads cannot prove completion. */ }
}

function fields(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const keys = Object.keys(value).sort();
  if (keys.length) return digest(JSON.stringify(keys));
}

// Missing projections can catch up. A contradictory projection invalidates the
// proof permanently, even if the next poll reverts to a shorter history.
function currentQuestion(run: Run, proof: FormProof) {
  let current: z.infer<typeof question> | undefined;
  for (const raw of run.data?.toolcalls ?? []) {
    if (!raw || typeof raw !== 'object' || !('name' in raw) || raw.name !== questionName) continue;
    const parsed = question.safeParse(raw);
    if (!parsed.success) return null;
    const createdAt = time(parsed.data.createdAt);
    if (createdAt < proof.userAt) continue;
    if (current || !(createdAt > proof.userAt && createdAt <= proof.openedAt)) return null;
    current = parsed.data;
  }
  if (!current) return;
  return { ...current, identity: digest(JSON.stringify([current.id, current.createdAt])) };
}

export function observeForm(
  run: Run, userCreatedAt: string | null | undefined, previous: FormProof | undefined, first: boolean,
): FormProof | undefined {
  const tunnels = run.data?.tunnels ?? [];
  if (tunnels.length !== 1 || tunnels[0].type !== 'HIL_TUNNEL') return;
  const tunnel = tunnels[0];
  const payload = form.safeParse(tunnel.hilTunnel);
  const names = payload.success && fields(jsonObject(payload.data.content));
  const openedAt = time(tunnel.createdAt);
  const userAt = time(userCreatedAt);
  if (!names || !tunnel.id || !(userAt < openedAt)) return;
  // Multiple forms, older sessions without evidence and inconsistent snapshots
  // require manual reconciliation. Never replace the original interaction.
  const proof = first ? { tunnel: tunnel.id, openedAt, userAt, fields: names } : previous;
  if (!proof || proof.tunnel !== tunnel.id || proof.fields !== names ||
      proof.userAt !== userAt || proof.openedAt !== openedAt) return;
  const call = currentQuestion(run, proof);
  if (call === null) return;
  if (!call) return proof;
  if (proof.call) return proof.call === call.identity ? proof : undefined;
  return call.status === 'RUNNING' ? { ...proof, call: call.identity } : proof;
}

// A closed tunnel, a RUNNING poll and a new message ID are each insufficient.
// Only a unique text between the bound answered call and the next input
// invitation is eligible, even if the tunnel projections arrive out of order.
export function provenFormAnswer<T extends { createdAt?: string | null; updatedAt?: string | null }>(
  run: Run, proof: FormProof | undefined, userCreatedAt: string | null | undefined, candidates: T[],
): T | null | undefined {
  if (!proof?.call) return;
  const call = currentQuestion(run, proof);
  if (call === null || (call && call.identity !== proof.call)) return null;
  if (!call || call.status !== 'SUCCESS') return;
  if (time(userCreatedAt) !== proof.userAt) return null;
  const result = jsonObject(call.output);
  if (!result) return;
  if (result.success !== true || result.outcome !== 'answered' || fields(result.answers) !== proof.fields) return null;
  const answeredAt = time(call.updatedAt);
  if (!(proof.openedAt < answeredAt)) return null;
  let reply: T | undefined;
  for (const candidate of candidates) {
    const created = time(candidate.createdAt);
    const updated = time(candidate.updatedAt);
    if (!(created <= updated)) return null;
    if (updated < answeredAt) continue;
    // A tie, an edited pre-answer message, or two possible answers cannot
    // establish which text the agent submitted after the human replied.
    if (created <= answeredAt || reply) return null;
    reply = candidate;
  }
  if (!reply || run.displayStatus !== 'WAITING' || run.data?.status !== 'WAITING') return;
  const tunnels = run.data.tunnels ?? [];
  const input = tunnels[0];
  if (tunnels.length !== 1 || input.type !== 'INPUT_TUNNEL' || !input.id || input.id === proof.tunnel) return;
  if (time(reply.updatedAt) <= time(input.createdAt)) return reply;
}
