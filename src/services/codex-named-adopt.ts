import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { Session } from '../types.js';
import type { CodexAppThreadSummary } from './codex-app-threads.js';

export interface NamedAdopt {
  project: string;
  cwd: string;
  title: string;
}

function normalize(text: string): string {
  return text.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

// Project labels live in the desktop app. Do not guess by basename: unrelated
// workspaces on the same host can have the same last path component.
export function parseNamedAdopt(
  args: string,
  file = join(homedir(), '.botmux', 'codex-projects.json'),
): NamedAdopt | undefined {
  const match = /^(?:"([^"]+)"|“([^”]+)”|'([^']+)'|([^\s"'“]+))\s+(.+)$/u.exec(args.trim());
  if (!match) return;
  const project = normalize(match[1] ?? match[2] ?? match[3] ?? match[4]);
  const title = normalize(match[5].replace(/^(?:"(.*)"|“(.*)”|'(.*)')$/u, '$1$2$3'));
  if (!project || !title) return;
  try {
    const projects: { name: string; path: string }[] = JSON.parse(readFileSync(file, 'utf8'));
    const matches = projects.filter(p => normalize(p.name) === project);
    if (matches.length !== 1 || !isAbsolute(matches[0].path)) return;
    return { project: matches[0].name, cwd: realpathSync(matches[0].path), title };
  } catch {
    return;
  }
}

export function matchNamedThreads(query: NamedAdopt, threads: CodexAppThreadSummary[]): CodexAppThreadSummary[] {
  const exact: CodexAppThreadSummary[] = [];
  const partial: CodexAppThreadSummary[] = [];
  for (const thread of threads) {
    if (!thread.name || thread.cwd !== query.cwd) continue;
    const title = normalize(thread.name);
    if (title === query.title) exact.push(thread);
    else if (title.includes(query.title)) partial.push(thread);
  }
  return exact.length ? exact : partial;
}

interface Picker {
  id: string;
  routeRevision: number;
  operator: string;
  query: NamedAdopt;
  titles: Map<string, string | undefined>;
}

// Store only the latest picker per session. Feishu receives an opaque key,
// never the absolute project path. A stale card must not switch a newer session.
type PickerSession = Pick<Session, 'projectRouteRevision'>;
const pickers = new WeakMap<PickerSession, Picker>();

export function rememberNamedPicker(
  session: PickerSession, operator: string, query: NamedAdopt, choices: CodexAppThreadSummary[],
): string {
  const id = randomUUID();
  pickers.set(session, {
    id, operator, query,
    routeRevision: session.projectRouteRevision ?? 0,
    titles: new Map(choices.map(c => [c.threadId, c.name])),
  });
  return id;
}

export function takeNamedPicker(session: PickerSession, operator: string, id: string, threadId: string): Picker | undefined {
  const picker = pickers.get(session);
  if (!picker || picker.id !== id || picker.operator !== operator || !picker.titles.has(threadId)) return;
  pickers.delete(session);
  return picker.routeRevision === (session.projectRouteRevision ?? 0) ? picker : undefined;
}
