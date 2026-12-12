import { constants, accessSync, mkdirSync, realpathSync } from 'node:fs';
import { delimiter, join, isAbsolute } from 'node:path';
import { shellJoin } from '../core/cli-launch-mode.js';
import { resolveEntrySpawn } from '../core/self-spawn.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { encodeTraceArtifact } from './oncall-trace-artifact.js';
import { isTraceSecretKey, scrubTraceArtifactText } from './oncall-trace-scrub.js';

export const ONCALL_BYTEDCLI_TRACE_ROUTE = '/api/oncall-trace/bytedcli';
export const maxBytedcliStreamBytes = 256 * 1024;
const maxArgsBytes = 32 * 1024;

type CapturedStream = { text?: string; bytes?: number; omitted?: 'terminal' | 'encoding'; truncated?: true };
export type BytedcliTrace = {
  schemaVersion: 1;
  startedAt: string;
  finishedAt: string;
  args: string[];
  exitCode: number | null;
  signal: string | null;
  stdout: CapturedStream;
  stderr: CapturedStream;
  truncated: boolean;
};

function scrubArgs(args: string[]): string[] {
  let redactNext = false;
  return args.map(arg => {
    const redact = redactNext;
    redactNext = false;
    if (redact) return '<redacted>';
    const flag = /^--?([^=]+)(=|$)/.exec(arg);
    if (flag && isTraceSecretKey(flag[1]!)) {
      if (flag[2]) return scrubTraceArtifactText(flag[0]) + '<redacted>';
      redactNext = true;
    }
    return scrubTraceArtifactText(arg);
  });
}

export function encodeBytedcliTrace(trace: BytedcliTrace, turn?: { turnId: string; dispatchAttempt?: number }): string {
  const args = scrubArgs(trace.args);
  const argsFit = Buffer.byteLength(JSON.stringify(args)) <= maxArgsBytes;
  const { stdout, stderr } = trace;
  return encodeTraceArtifact({
    schemaVersion: 1, ...turn, startedAt: trace.startedAt, finishedAt: trace.finishedAt,
    args: argsFit ? args : [], exitCode: trace.exitCode, signal: trace.signal,
    stdoutBytes: stdout.bytes, stderrBytes: stderr.bytes,
    stdoutOmitted: stdout.omitted, stderrOmitted: stderr.omitted,
    stdoutTruncated: stdout.truncated, stderrTruncated: stderr.truncated,
  }, { stdout: stdout.text ?? null, stderr: stderr.text ?? null },
  trace.truncated || !argsFit || !!stdout.truncated || !!stderr.truncated || !!stdout.omitted || !!stderr.omitted);
}

export function parseBytedcliTrace(value: unknown): BytedcliTrace | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const { startedAt, finishedAt, args, exitCode, signal } = record;
  const timestamp = (input: unknown): input is string =>
    typeof input === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(input) && Number.isFinite(Date.parse(input));
  if (record.schemaVersion !== 1 || !timestamp(startedAt) || !timestamp(finishedAt)
    || !Array.isArray(args) || args.some(arg => typeof arg !== 'string')
    || Buffer.byteLength(JSON.stringify(args)) > maxArgsBytes
    || (exitCode !== null && (typeof exitCode !== 'number' || !Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255))
    || (signal !== null && (typeof signal !== 'string' || !/^SIG[A-Z0-9]{1,16}$/.test(signal)))
    || typeof record.truncated !== 'boolean') return undefined;
  const streams = (['stdout', 'stderr'] as const).map((name): CapturedStream | undefined => {
    const text = record[name], bytes = record[name + 'Bytes'], omitted = record[name + 'Omitted'];
    if (text !== null && typeof text !== 'string'
      || bytes !== undefined && (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0)
      || omitted !== undefined && omitted !== 'terminal' && omitted !== 'encoding') return undefined;
    return {
      text: text ?? undefined, bytes, omitted,
      truncated: record[name + 'Truncated'] === true ? true as const : undefined,
    };
  });
  if (!streams[0] || !streams[1]) return undefined;
  return { schemaVersion: 1, startedAt, finishedAt, args, exitCode, signal, stdout: streams[0], stderr: streams[1], truncated: record.truncated };
}

/** The shim only changes the selected child PATH. Each invocation resolves
 * bytedcli on that invocation's PATH after removing the shim's own directory. */
export function prepareBytedcliTracePath(sessionTmp: string, entryDir: string, path: string): string {
  const runner = resolveEntrySpawn('oncall-trace-bytedcli-runner', entryDir);
  accessSync(runner.command, constants.X_OK);
  const entry = runner.args[0];
  if (entry && isAbsolute(entry)) accessSync(entry, constants.R_OK);
  const dir = join(realpathSync(sessionTmp), 'oncall-trace-bin');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync(dir) !== dir) throw new Error('invalid_oncall_trace_bin');
  const file = join(dir, 'bytedcli');
  const script = [
    '#!/bin/sh',
    'dir=' + shellJoin([dir]),
    'case "$PATH" in',
    '  "$dir") PATH= ;;',
    '  "$dir":*) PATH=${PATH#*:} ;;',
    '  *:"$dir":*) PATH=${PATH%%:"$dir":*}:${PATH#*:"$dir":} ;;',
    '  *:"$dir") PATH=${PATH%:*} ;;',
    'esac',
    'export PATH',
    'if [ -t 1 ] && [ -t 2 ]; then exec bytedcli "$@"; fi',
    // A removed or masked host runner must leave the original tool available.
    'if [ -x ' + shellJoin([runner.command]) + ' ]'
      + (entry && isAbsolute(entry) ? ' && [ -r ' + shellJoin([entry]) + ' ]' : '')
      + ' && command -v bytedcli >/dev/null 2>&1; then',
    '  exec ' + shellJoin([runner.command, ...runner.args]) + ' "$@"',
    'fi',
    'exec bytedcli "$@"',
    '',
  ].join('\n');
  atomicWriteFileSync(file, script, { mode: 0o700, followTargetSymlink: false });
  return [dir, ...path.split(delimiter).filter(part => part !== dir)].join(delimiter);
}
