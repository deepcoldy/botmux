// Static robustness gates for an agent-produced fix. These are checked by
// bugfix-bot itself, never by the agent: a patch only becomes a PR when it is
// small, confined to code + tests, adds a regression test, touches nothing
// that changes how the project is built, installed or released, and carries
// no secrets. Behavioural gates (red-before/green-after, typecheck) run in
// pipeline.ts.

export interface ChangedFile {
  path: string;
  status: 'A' | 'M' | 'D' | 'R' | 'other';
  added: number;
  deleted: number;
}

export interface GateLimits {
  maxFiles: number;
  maxChangedLines: number;
}

export const DEFAULT_GATE_LIMITS: GateLimits = { maxFiles: 8, maxChangedLines: 400 };

export interface GateResult {
  ok: boolean;
  failures: string[];
  testFiles: string[];
  sourceFiles: string[];
}

const ALLOWED = /^(src|test|docs)\//;
/** Build, dependency, CI and release surfaces never change autonomously. */
const FORBIDDEN = [
  /^package\.json$/, /(^|\/)bun\.lock$/, /(^|\/)package-lock\.json$/, /(^|\/)pnpm-lock\.yaml$/,
  /^\.github\//, /^scripts\//, /(^|\/)tsconfig[^/]*\.json$/, /^vitest[^/]*\.config\./, /^bunfig\.toml$/,
  /(^|\/)\.env/, /^src\/skills\//,
];
const TEST_FILE = /^test\/.+\.test\.ts$/;
const SOURCE_FILE = /^src\/.+\.(ts|tsx)$/;

/** Parse `git diff --numstat` + `--name-status` (both against the base). */
export function parseChangedFiles(numstat: string, nameStatus: string): ChangedFile[] {
  const statusByPath = new Map<string, ChangedFile['status']>();
  for (const line of nameStatus.split('\n').filter(Boolean)) {
    const [code, ...paths] = line.split('\t');
    const path = paths.at(-1)!;
    const letter = code![0];
    statusByPath.set(path, letter === 'A' || letter === 'M' || letter === 'D' || letter === 'R' ? letter : 'other');
  }
  return numstat.split('\n').filter(Boolean).map(line => {
    const [added, deleted, ...rest] = line.split('\t');
    const path = rest.join('\t').replace(/^.*=> /, '').replace(/[{}]/g, '');
    return {
      path,
      status: statusByPath.get(path) ?? 'other',
      // Binary files report "-": count them as oversized so they fail the gate.
      added: added === '-' ? Number.MAX_SAFE_INTEGER / 4 : Number(added),
      deleted: deleted === '-' ? Number.MAX_SAFE_INTEGER / 4 : Number(deleted),
    };
  });
}

const SECRET_PATTERNS = [
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /\b(sk|ghp|gho|ghs|xox[abp])[-_][A-Za-z0-9_-]{16,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(app_?secret|api_?key|password|access_?token)\s*[:=]\s*['"][^'"\s]{8,}['"]/i,
  /\b(ou|oc|on)_[a-f0-9]{24,}\b/,
];

export function findSecretLines(addedLines: readonly string[]): string[] {
  return addedLines.filter(line => SECRET_PATTERNS.some(pattern => pattern.test(line))).map(line => line.slice(0, 80));
}

/** Paths whose new mode is a symlink (120000) or submodule (160000), from
 *  `git diff --raw --no-renames`: both could point a gate outside the tree. */
export function parseUnsafeModes(raw: string): string[] {
  return raw.split('\n').filter(Boolean).flatMap(line => {
    const match = /^:\d{6} (\d{6}) \S+ \S+ \S+\t(.+)$/.exec(line);
    return match && (match[1] === '120000' || match[1] === '160000') ? [match[2]!] : [];
  });
}

export function checkStaticGates(
  files: readonly ChangedFile[],
  addedLines: readonly string[],
  limits: GateLimits = DEFAULT_GATE_LIMITS,
  unsafeModes: readonly string[] = [],
): GateResult {
  const failures: string[] = [];
  if (files.length === 0) failures.push('no_changes');
  for (const path of unsafeModes) failures.push(`unsafe_mode:${path}`);
  for (const file of files) {
    if (FORBIDDEN.some(pattern => pattern.test(file.path))) failures.push(`forbidden_path:${file.path}`);
    else if (file.path.split('/').some(part => part === '..' || part === '.git' || part === 'node_modules')) failures.push(`forbidden_path:${file.path}`);
    else if (!ALLOWED.test(file.path)) failures.push(`outside_allowed_paths:${file.path}`);
    if (file.status === 'D' && SOURCE_FILE.test(file.path)) failures.push(`deletes_source:${file.path}`);
  }
  if (files.length > limits.maxFiles) failures.push(`too_many_files:${files.length}>${limits.maxFiles}`);
  const changed = files.reduce((sum, file) => sum + file.added + file.deleted, 0);
  if (changed > limits.maxChangedLines) failures.push(`too_many_lines:${changed > 1e9 ? 'binary' : changed}>${limits.maxChangedLines}`);
  const testFiles = files.filter(file => file.status !== 'D' && TEST_FILE.test(file.path)).map(file => file.path);
  const sourceFiles = files.filter(file => file.status !== 'D' && SOURCE_FILE.test(file.path)).map(file => file.path);
  // A regression test must be NEW: editing an existing test could weaken it.
  const addsTest = files.some(file => file.status === 'A' && TEST_FILE.test(file.path))
    || addedLines.some(line => /^\s*(it|test)(\.each\([^)]*\))?\(\s*['"`]/.test(line));
  if (testFiles.length === 0 || !addsTest) failures.push('no_regression_test');
  if (sourceFiles.length === 0) failures.push('no_source_change');
  const secrets = findSecretLines(addedLines);
  if (secrets.length > 0) failures.push(`possible_secret:${secrets.length}`);
  return { ok: failures.length === 0, failures, testFiles, sourceFiles };
}

/** Added lines from a unified diff (without the leading '+'). */
export function addedLinesFromDiff(diff: string): string[] {
  return diff.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).map(line => line.slice(1));
}
