import { readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import {
  countLines,
  isPathInsideRoot,
  readBoundedFileNoFollow,
  sanitizeSingleLine,
  sha256Hex,
  tryLstat,
} from './security.js';
import type {
  BusinessRepoConfig,
  BusinessRepoItem,
  BusinessRepoSnapshot,
  ExportedTraceRecord,
} from './types.js';
import { parseSafeFrontmatter } from './wiki-ops.js';

const MAX_REPO_FILE_BYTES = 1024 * 1024;
const BLOAT_BYTES_THRESHOLD = 6000;
const BLOAT_LINES_THRESHOLD = 180;
const STALE_AGE_MS = 90 * 86_400_000;

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(p: string): string {
  return p.split(sep).join('/');
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let regex = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
        } else {
          regex += '.*';
          i += 2;
        }
      } else {
        regex += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regex += '[^/]';
      i += 1;
    } else if ('\\^$+?.()|[]{}'.includes(ch)) {
      regex += `\\${ch}`;
      i += 1;
    } else {
      regex += ch;
      i += 1;
    }
  }
  regex += '$';
  return new RegExp(regex);
}

function matchesAnyGlob(relPosix: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((re) => re.test(relPosix));
}

export function matchesBusinessGlobPatterns(relPosix: string, globs: readonly string[]): boolean {
  if (globs.length === 0) return false;
  return globs.some((g) => globToRegExp(g).test(relPosix));
}

function walkRepoFilesReadOnly(canonicalRoot: string): string[] {
  const files: string[] = [];
  const visited = new Set<string>([canonicalRoot]);
  const MAX_FILES = 20_000;

  const visit = (dirAbs: string): void => {
    if (files.length >= MAX_FILES) return;
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= MAX_FILES) break;
      if (
        entry.name === '.git'
        || entry.name === 'node_modules'
        || entry.name === 'dist'
        || entry.name.startsWith('.')
      ) {
        continue;
      }
      if (entry.isSymbolicLink()) continue;
      const abs = join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        try {
          const real = realpathSync(abs);
          if (isPathInsideRoot(real, canonicalRoot) && !visited.has(real)) {
            visited.add(real);
            visit(real);
          }
        } catch {
          continue;
        }
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        files.push(toPosix(relative(canonicalRoot, abs)));
      }
    }
  };

  visit(canonicalRoot);
  return files;
}

function extractTitle(content: string, fallback: string): string {
  const parsed = parseSafeFrontmatter(content);
  if (typeof parsed.data.title === 'string' && parsed.data.title.trim()) {
    return sanitizeSingleLine(parsed.data.title, 120);
  }
  if (typeof parsed.data.name === 'string' && parsed.data.name.trim()) {
    return sanitizeSingleLine(parsed.data.name, 120);
  }
  for (const line of parsed.body.split(/\r?\n/)) {
    const m = /^#\s+(.+)$/.exec(line.trim());
    if (m?.[1]) return sanitizeSingleLine(m[1], 120);
  }
  return fallback;
}

export interface ScannedBusinessSkillContent {
  repoName: string;
  path: string;
  name: string;
  bytes: number;
  lines: number;
  content: string;
}

export function scanBusinessReposReadOnly(
  repos: readonly BusinessRepoConfig[],
  traces: readonly ExportedTraceRecord[],
  now: Date = new Date(),
): {
  snapshots: BusinessRepoSnapshot[];
  skillContents: ScannedBusinessSkillContent[];
} {
  const nowMs = now.getTime();
  const traceTexts = traces.map((t) => ({
    traceId: t.traceId,
    skills: new Set(t.loadedSkills.map((s) => s.toLowerCase())),
    text: [
      t.summary ? JSON.stringify(t.summary) : '',
      t.origin ? JSON.stringify(t.origin) : '',
      t.loadedSkills.join(' '),
    ].join(' ').toLowerCase(),
  }));

  const snapshots: BusinessRepoSnapshot[] = [];
  const skillContents: ScannedBusinessSkillContent[] = [];

  for (const repo of repos) {
    const absRoot = resolve(repo.root);
    const rootStat = tryLstat(absRoot);
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      snapshots.push({
        name: repo.name,
        skillsCount: 0,
        knowledgeCount: 0,
        bloatItems: 0,
        coverage: 0,
        items: [],
      });
      continue;
    }

    let canonicalRoot: string;
    try {
      canonicalRoot = realpathSync(absRoot);
    } catch {
      snapshots.push({
        name: repo.name,
        skillsCount: 0,
        knowledgeCount: 0,
        bloatItems: 0,
        coverage: 0,
        items: [],
      });
      continue;
    }

    const skillRes = repo.skillGlobs.map(globToRegExp);
    const knowledgeRes = repo.knowledgeGlobs.map(globToRegExp);
    const allFiles = walkRepoFilesReadOnly(canonicalRoot);
    const items: BusinessRepoItem[] = [];
    const coveredTraceIds = new Set<string>();
    let skillsCount = 0;
    let knowledgeCount = 0;
    let bloatItems = 0;

    for (const relPath of allFiles) {
      const isSkill = matchesAnyGlob(relPath, skillRes) || basename(relPath) === 'SKILL.md';
      const isKnowledge = !isSkill && matchesAnyGlob(relPath, knowledgeRes);
      if (!isSkill && !isKnowledge) continue;

      const absPath = join(canonicalRoot, ...relPath.split('/'));
      const fstat = tryLstat(absPath);
      if (!fstat || fstat.isSymbolicLink() || !fstat.isFile()) continue;
      let buf: Buffer;
      try {
        buf = readBoundedFileNoFollow(absPath, MAX_REPO_FILE_BYTES);
      } catch {
        continue;
      }
      const content = buf.toString('utf8');
      const bytes = buf.byteLength;
      const lines = countLines(content);
      const digest = sha256Hex(buf);
      const fallbackName = isSkill
        ? basename(dirname(relPath)) === '.' ? basename(relPath, '.md') : basename(dirname(relPath))
        : basename(relPath, '.md');
      const title = extractTitle(content, fallbackName);

      const matchTokens = new Set<string>(
        [fallbackName, title, basename(relPath, '.md')]
          .map((s) => s.toLowerCase().trim())
          .filter((s) => s.length >= 2),
      );

      let traceHits = 0;
      for (const tt of traceTexts) {
        let hit = false;
        if (isSkill) {
          for (const tok of matchTokens) {
            if (tt.skills.has(tok) || [...tt.skills].some((s) => s.includes(tok))) {
              hit = true;
              break;
            }
          }
        }
        if (!hit) {
          for (const tok of matchTokens) {
            if (tok.length >= 3 && tt.text.includes(tok)) {
              hit = true;
              break;
            }
          }
        }
        if (hit) {
          traceHits += 1;
          coveredTraceIds.add(tt.traceId);
        }
      }

      const isBloated = isSkill && (bytes > BLOAT_BYTES_THRESHOLD || lines > BLOAT_LINES_THRESHOLD);
      const isStale = nowMs - fstat.mtimeMs > STALE_AGE_MS;
      const status: BusinessRepoItem['status'] = isBloated
        ? 'bloated'
        : traceHits > 0
          ? 'active'
          : isStale
            ? 'stale'
            : 'unused';

      if (isSkill) {
        skillsCount += 1;
        skillContents.push({
          repoName: repo.name,
          path: relPath,
          name: fallbackName,
          bytes,
          lines,
          content,
        });
      } else {
        knowledgeCount += 1;
      }
      if (isBloated) bloatItems += 1;

      items.push({
        path: relPath,
        kind: isSkill ? 'skill' : 'knowledge',
        title,
        lines,
        bytes,
        sha256: digest,
        traceHits,
        status,
      });
    }

    const coverage = traces.length === 0
      ? 0
      : Math.round((coveredTraceIds.size / traces.length) * 10000) / 10000;

    snapshots.push({
      name: repo.name,
      skillsCount,
      knowledgeCount,
      bloatItems,
      coverage,
      items: items.sort((a, b) => compareAscii(a.path, b.path)),
    });
  }

  return { snapshots, skillContents };
}

const NO_NEWLINE_MARKER = '\\ No newline at end of file';

interface DiffLine {
  text: string;
  hasNewline: boolean;
}

export function detectDominantEol(text: string): '\r\n' | '\n' {
  if (!text) return '\n';
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      if (i > 0 && text.charCodeAt(i - 1) === 13) crlf += 1;
      else lf += 1;
    }
  }
  return crlf > lf ? '\r\n' : '\n';
}

function splitDiffLines(text: string): DiffLine[] {
  if (text === '') return [];
  const lines: DiffLine[] = [];
  let start = 0;
  while (start < text.length) {
    const lfIdx = text.indexOf('\n', start);
    if (lfIdx === -1) {
      lines.push({ text: text.slice(start), hasNewline: false });
      break;
    }
    // Preserve trailing '\r' (for CRLF files) inside line text so unified diff matches exact original bytes.
    lines.push({ text: text.slice(start, lfIdx), hasNewline: true });
    start = lfIdx + 1;
  }
  return lines;
}

export function buildUnifiedDiff(targetPath: string, before: string, after: string): string {
  const cleanPath = targetPath.replace(/^\/+/, '').replace(/\\/g, '/');
  // Preserve original CRLF line endings when the incoming `after` text only uses LF.
  let effectiveAfter = after;
  if (before !== '' && detectDominantEol(before) === '\r\n' && effectiveAfter.includes('\n') && !effectiveAfter.includes('\r\n')) {
    effectiveAfter = effectiveAfter.replace(/\r?\n/g, '\r\n');
  }
  const oldLines = splitDiffLines(before);
  const newLines = splitDiffLines(effectiveAfter);
  const m = oldLines.length;
  const n = newLines.length;
  const header = `--- ${m === 0 ? '/dev/null' : `a/${cleanPath}`}\n+++ ${n === 0 ? '/dev/null' : `b/${cleanPath}`}`;

  if (m === 0 && n === 0) {
    return `${header}\n`;
  }

  const body: string[] = [];
  const pushDel = (idx: number) => {
    const line = oldLines[idx]!;
    body.push(`-${line.text}`);
    if (!line.hasNewline) body.push(NO_NEWLINE_MARKER);
  };
  const pushAdd = (idx: number) => {
    const line = newLines[idx]!;
    body.push(`+${line.text}`);
    if (!line.hasNewline) body.push(NO_NEWLINE_MARKER);
  };
  const linesEqual = (a: DiffLine, b: DiffLine): boolean =>
    a.hasNewline === b.hasNewline && a.text === b.text;

  // Simple bounded LCS for concise readable hunks; fallback to full replace hunk if very large.
  if (m * n <= 250_000) {
    const dp = new Uint32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (linesEqual(oldLines[i]!, newLines[j]!)) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1;
        } else {
          dp[i * stride + j] = Math.max(dp[(i + 1) * stride + j]!, dp[i * stride + (j + 1)]!);
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (linesEqual(oldLines[i]!, newLines[j]!)) {
        const line = oldLines[i]!;
        body.push(` ${line.text}`);
        if (!line.hasNewline) body.push(NO_NEWLINE_MARKER);
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        pushDel(i);
        i += 1;
      } else {
        pushAdd(j);
        j += 1;
      }
    }
    while (i < m) {
      pushDel(i);
      i += 1;
    }
    while (j < n) {
      pushAdd(j);
      j += 1;
    }
    return `${header}\n@@ -${m === 0 ? 0 : 1},${m} +${n === 0 ? 0 : 1},${n} @@\n${body.join('\n')}\n`;
  }

  for (let i = 0; i < m; i += 1) pushDel(i);
  for (let j = 0; j < n; j += 1) pushAdd(j);
  return `${header}\n@@ -${m === 0 ? 0 : 1},${m} +${n === 0 ? 0 : 1},${n} @@\n${body.join('\n')}\n`;
}

export function computeBloatMetrics(beforeBytes: number, afterBytes: number): {
  deltaBytes: number;
  deltaPct: number;
  bloatRisk: 'low' | 'medium' | 'high';
} {
  const deltaBytes = afterBytes - beforeBytes;
  const deltaPct = beforeBytes === 0
    ? (afterBytes > 0 ? 100 : 0)
    : Math.round((deltaBytes / beforeBytes) * 10000) / 100;
  let bloatRisk: 'low' | 'medium' | 'high' = 'low';
  if (deltaBytes > 3000 || (beforeBytes > 0 && deltaPct > 40) || afterBytes > BLOAT_BYTES_THRESHOLD) {
    bloatRisk = 'high';
  } else if (deltaBytes > 1500 || (beforeBytes > 0 && deltaPct > 20)) {
    bloatRisk = 'medium';
  }
  return { deltaBytes, deltaPct, bloatRisk };
}
