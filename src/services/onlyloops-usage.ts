import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { SessionUsageSnapshot } from '../core/cost-calculator.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import type { OnlyLoopsUsage } from './onlyloops-acp.js';

export function onlyloopsDefaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(home, '.onlyloops');
}

export function onlyloopsDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.ONLYLOOPS_HOME?.trim();
  return custom ? resolve(custom) : onlyloopsDefaultDataDir(env);
}

const summary = 'botmux-usage.json';
const validId = (id: string) => /^[\w-][\w.-]{0,127}$/.test(id);
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

// Keep card refresh independent of transcript size. Never follow a FIFO or symlink.
function tail(path: string, limit: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return '';
    const buf = Buffer.allocUnsafe(Math.min(limit, stat.size));
    const bytes = readSync(fd, buf, 0, buf.length, stat.size - buf.length);
    return buf.toString('utf8', 0, bytes);
  } finally { closeSync(fd); }
}

function readTotals(dir: string): (OnlyLoopsUsage & { turns: number }) | undefined {
  try {
    const v = JSON.parse(tail(join(dir, summary), 2048));
    if (count(v.turns) && count(v.inputTokens) && count(v.outputTokens)
      && count(v.cacheReadTokens) && count(v.cacheCreateTokens)) return v;
  } catch { /* new session or unavailable summary */ }
}

/** The persistent runner serializes prompts. ACP reports each completed prompt
 * once, including all its tool calls and steers. Store only the four counters. */
export function recordOnlyLoopsUsage(sessions: string, id: string, usage: OnlyLoopsUsage): void {
  if (!validId(id)) return;
  try {
    const dir = join(sessions, id);
    const prev = readTotals(dir);
    const totals = {
      turns: (prev?.turns ?? 0) + 1,
      inputTokens: (prev?.inputTokens ?? 0) + usage.inputTokens,
      outputTokens: (prev?.outputTokens ?? 0) + usage.outputTokens,
      cacheReadTokens: (prev?.cacheReadTokens ?? 0) + usage.cacheReadTokens,
      cacheCreateTokens: (prev?.cacheCreateTokens ?? 0) + usage.cacheCreateTokens,
    };
    atomicWriteFileSync(join(dir, summary), JSON.stringify(totals), { mode: 0o600, followTargetSymlink: false });
  } catch { /* optional metrics must never fail the prompt */ }
}

// ACP omits the context window. OnlyLoops's meter injects a developer message
// after a tool round. Match the structured message, never a quote in tool output.
function latestMeter(dir: string) {
  try {
    const text = tail(join(dir, 'transcript.json'), 128 * 1024);
    const records = text.matchAll(/\{\s*"type":\s*"message",\s*"role":\s*"developer",\s*"content":\s*"\[meter\] turn (\d+) \| ctx ([\d.]+k?)(?:\/([\d.]+k?))?(?: \| transcript [^|"\n]{1,32})? \| in ([\d.]+k?) \(cached (\d+)%\) \| out ([\d.]+k?)(?= \||")/g);
    let last;
    for (const record of records) last = record;
    if (!last) return;
    const parse = (v: string) => v.endsWith('k') ? Math.round(Number(v.slice(0, -1)) * 1000) : Number(v);
    const [, turn, ctx, window, input, hit, output] = last;
    const usedTokens = parse(ctx), windowTokens = window ? parse(window) : 0;
    const total = parse(input), outputTokens = parse(output), turns = Number(turn);
    if (![usedTokens, windowTokens, total, outputTokens, turns].every(count) || Number(hit) > 100) return;
    const cacheReadTokens = Math.round(total * (Number(hit) / 100));
    return {
      context: windowTokens ? { usedTokens, windowTokens, percentUsed: usedTokens * 100 / windowTokens } : { usedTokens },
      totals: { turns, inputTokens: total - cacheReadTokens, outputTokens, cacheReadTokens, cacheCreateTokens: 0 },
    };
  } catch { return undefined; }
}

/** Rounded meter values are a card-only fallback before the first ACP result.
 * Never feed these estimates into the usage/billing ledger. */
export function readOnlyLoopsCardUsage(id: string | undefined, env: NodeJS.ProcessEnv, exactOnly = false): SessionUsageSnapshot {
  const empty = { context: null, tokens: null, turnTokens: null };
  if (!id || !validId(id)) return empty;
  const dir = join(onlyloopsDataDir(env), 'sessions', id);
  const meter = exactOnly ? undefined : latestMeter(dir);
  const totals = readTotals(dir) ?? meter?.totals;
  if (!totals) return empty;
  const { inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens, turns } = totals;
  return {
    context: meter?.context ?? null, turnTokens: null,
    tokens: { inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens, turns, model: '',
      in: inputTokens + cacheReadTokens + cacheCreateTokens, out: outputTokens },
  };
}
