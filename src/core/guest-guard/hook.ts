import { lookup } from 'node:dns/promises';
import { BlockList } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { GuestApprovalOutcome } from './approvals.js';
import { PRIVATE_V4, PRIVATE_V6 } from '../sandbox-network-policy.js';
import { ask, type GuestGuardDecision, type GuestGuardReason } from './decision.js';
import { possiblePaths, type GuestPathContext } from './path-policy.js';
import { guestToolDecision, shellCall, webAddress, type GuestToolCall } from './tool-policy.js';
import { guestToolView } from './tool-view.js';

/** Set by the worker for guarded sessions only; carries {@link GuestGuardLaunch}. */
export const GUEST_GUARD_ENV = 'BOTMUX_GUEST_GUARD';

/** What a guarded CLI process was started with. */
export interface GuestGuardLaunch {
  v: 1;
  workspace: string;
  dataDir: string;
  external: boolean;
  /** Sub-agent tool calls of this CLI reach the hook as well. */
  delegation: boolean;
  /** The hook can reach the daemon. A sandbox without the host network cannot
   * ask anyone, so what would need approval is refused at once. */
  approvals: boolean;
  /** Skill directories and other host-chosen material the CLI has to read. */
  readable: string[];
  /** How a hook written in JavaScript (Pi, OpenCode) runs the check. */
  hook: { cmd: string; args: string[] };
}

export function parseGuestGuardLaunch(raw: string | undefined): Omit<GuestGuardLaunch, 'hook'> | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<GuestGuardLaunch> | null;
    if (value?.v !== 1 || typeof value.workspace !== 'string' || !value.workspace || typeof value.dataDir !== 'string' || !value.dataDir) return undefined;
    return {
      v: 1, workspace: value.workspace, dataDir: value.dataDir,
      external: value.external !== false,
      delegation: value.delegation === true,
      approvals: value.approvals !== false,
      readable: Array.isArray(value.readable) ? value.readable.filter((item): item is string => typeof item === 'string' && item.startsWith('/')) : [],
    };
  } catch {
    return undefined;
  }
}

export interface GuestHookCall extends GuestToolCall {
  cwd?: string;
  /** Directory where the CLI parks tool output too long for its context. */
  resultsDir?: string;
  /** Tells the agents of one session apart. */
  agent?: string;
}

/** The pre-tool payloads of all supported CLIs. Undefined = not a tool call. */
export function parseGuestHookPayload(payload: unknown): GuestHookCall | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const p = payload as Record<string, unknown>;
  const nested = p.toolCall && typeof p.toolCall === 'object' ? p.toolCall as Record<string, unknown> : undefined;
  const name = p.tool_name ?? p.toolName ?? nested?.name;
  if (typeof name !== 'string' || !name) return undefined;
  const input = p.tool_input ?? p.toolInput ?? nested?.args ?? p.input ?? {};
  const transcript = typeof p.transcript_path === 'string' ? p.transcript_path : undefined;
  const session = typeof p.session_id === 'string' ? p.session_id : undefined;
  const agent = [p.session_id ?? p.sessionId ?? p.conversationId ?? p.conversation_id, p.agent_id].filter(id => typeof id === 'string' && id).join('/');
  // Antigravity names the directory of this conversation itself.
  const artifacts = nested && typeof p.artifactDirectoryPath === 'string' && isAbsolute(p.artifactDirectoryPath) ? p.artifactDirectoryPath : undefined;
  return {
    name,
    // A payload cut for size no longer shows what would run.
    input: input && typeof input === 'object' && !Array.isArray(input) && p.toolInputTruncated !== true ? input as Record<string, unknown> : { value: input },
    ...(typeof p.cwd === 'string' && p.cwd ? { cwd: p.cwd } : {}),
    ...(agent ? { agent } : {}),
    ...(transcript && session && /^[\w-]+$/.test(session) ? { resultsDir: join(dirname(transcript), session, 'tool-results') } : artifacts ? { resultsDir: artifacts } : {}),
  };
}

export type AskOwner = (request: {
  reason: GuestGuardReason; risk: 'normal' | 'high'; subject?: string; scope?: string; agent?: string; view: ReturnType<typeof guestToolView>;
}) => Promise<GuestApprovalOutcome | 'unreachable'>;

export interface GuestVerdict {
  allow: boolean;
  /** For the model: why the call did not run and what to do instead. */
  message?: string;
}

const REFUSAL: Record<Exclude<GuestApprovalOutcome, 'approved'> | 'unreachable' | 'offline', string> = {
  denied: 'The owner declined this call. Do not try it again in another form; continue without it or explain what is missing.',
  timed_out: 'The owner did not answer in time, so the call was not run. Tell the user it needs the owner and stop waiting.',
  no_owner: 'This bot has no owner who could approve the call, so it was not run. Continue with read-only tools.',
  undeliverable: 'The approval request could not be delivered to the owner, so the call was not run.',
  too_long: 'The call is too long for the owner to review, so it was not run. Split it into smaller steps.',
  too_many: 'Too many calls needed approval in this turn. Stop here, summarise what is left, and let the user continue in a new message.',
  stale: 'The conversation moved on while the owner was being asked, so the call was not run.',
  offline: 'This session runs in a sandbox without network access, where the owner cannot be asked, so the call was not run. Continue with read-only tools.',
  unreachable: 'The approval service could not be reached, so the call was not run.',
};

function denialMessage(decision: GuestGuardDecision): string {
  if (decision.reason === 'delegation') return 'Sub-agents are not available in this guest session. Do the work yourself with the regular tools.';
  return 'Botmux configuration, credentials and session records are never available in a guest session, not even with approval. Continue without them.';
}

export function guestPathContext(launch: Pick<GuestGuardLaunch, 'workspace' | 'dataDir' | 'readable'>, homes: GuestHomes, cwd = launch.workspace): GuestPathContext {
  return { ...homes, cwd, workspace: launch.workspace, dataDir: launch.dataDir, readableRoots: launch.readable };
}

/** Separate lists: a combined one would match IPv4 addresses against IPv6 ranges. */
function addressRanges(ranges: readonly string[], family: 'ipv4' | 'ipv6'): BlockList {
  const list = new BlockList();
  for (const range of ranges) {
    const [address, bits] = range.split('/');
    list.addSubnet(address!, Number(bits), family);
  }
  return list;
}
const PRIVATE_ADDRESSES = {
  // Proxies that answer DNS themselves hand out 198.18.0.0/15 for public names.
  ipv4: addressRanges(PRIVATE_V4.filter(range => range !== '198.18.0.0/15'), 'ipv4'),
  ipv6: addressRanges(PRIVATE_V6, 'ipv6'),
};

export type ResolveHost = (host: string) => Promise<Array<{ address: string; family: number }>>;
const DNS_TIMEOUT_MS = 3_000;

/** A public name may stand for a machine in the owner's network. An unknown name
 * is let through: the tool will not find it either. */
async function leadsInside(url: string, resolveHost: ResolveHost): Promise<boolean> {
  const { hostname } = new URL(url);
  const addresses = await Promise.race([
    resolveHost(hostname.replace(/^\[|\]$/g, '')).catch(() => []),
    new Promise<[]>(done => { setTimeout(() => done([]), DNS_TIMEOUT_MS).unref(); }),
  ]);
  return addresses.some(({ address, family }) => {
    const kind = family === 6 ? 'ipv6' : 'ipv4';
    return PRIVATE_ADDRESSES[kind].check(address, kind);
  });
}

export async function judgeGuestCall(
  call: GuestHookCall, launch: Omit<GuestGuardLaunch, 'hook'>, homes: GuestHomes, askOwner: AskOwner,
  resolveHost: ResolveHost = host => lookup(host, { all: true }),
): Promise<GuestVerdict> {
  const paths = guestPathContext(launch, homes, call.cwd);
  let decision = guestToolDecision(call, {
    ...paths, external: launch.external, delegation: launch.delegation,
    readableRoots: [...launch.readable, ...(call.resultsDir ? [call.resultsDir] : [])],
  });
  const url = decision.action === 'allow' ? webAddress(call) : undefined;
  if (url !== undefined && await leadsInside(url, resolveHost)) decision = ask('network', { subject: new URL(url).hostname });
  if (decision.action === 'allow') return { allow: true };
  if (decision.action === 'deny') return { allow: false, message: `[Botmux guest guard] ${denialMessage(decision)}` };
  const outcome = !launch.approvals ? 'offline' : await askOwner({
    reason: decision.reason ?? 'command', risk: decision.risk ?? 'normal',
    ...(decision.subject ? { subject: decision.subject } : {}), ...(decision.scope ? { scope: decision.scope } : {}),
    ...(call.agent ? { agent: call.agent } : {}),
    view: { ...guestToolView(call), cwd: possiblePaths(shellCall(call.input)?.directory ?? '.', paths).at(-1)! },
  });
  return outcome === 'approved' ? { allow: true } : { allow: false, message: `[Botmux guest guard] ${REFUSAL[outcome]}` };
}

/** How each hook contract spells "do not run this". An allowed call prints nothing. */
export type GuestHookFormat = 'pre-tool-use' | 'antigravity' | 'plain';

export function formatGuestVerdict(verdict: GuestVerdict, format: GuestHookFormat): string {
  if (verdict.allow) return '';
  const reason = verdict.message ?? '';
  if (format === 'plain') return JSON.stringify({ block: true, reason });
  if (format === 'antigravity') return JSON.stringify({ decision: 'deny', reason });
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  });
}

export type GuestHomes = Pick<GuestPathContext, 'home' | 'accountHome'>;

export function guestHookHomes(env: NodeJS.ProcessEnv = process.env): GuestHomes {
  let accountHome: string | undefined;
  try { accountHome = userInfo().homedir || undefined; } catch { /* an account without a passwd entry */ }
  return { home: env.HOME || homedir(), ...(accountHome ? { accountHome } : {}) };
}
