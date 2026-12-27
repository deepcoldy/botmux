import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { evaluateExpression, isTruthy } from './helpers/github-expression.js';

const ROOT = resolve(import.meta.dirname, '..');
const workflow = parseYaml(readFileSync(resolve(ROOT, '.github/workflows/release.yml'), 'utf8')) as {
  on: {
    workflow_dispatch: {
      inputs: {
        release_tag: { required: boolean; type: string };
        macos_runner: { required: boolean; type: string; default: string; options: string[] };
      };
    };
  };
  jobs: Record<string, {
    if?: string;
    needs?: string[];
    'runs-on'?: string;
    environment?: string;
    permissions?: Record<string, string>;
    outputs?: Record<string, string>;
    steps?: Array<{
      id?: string;
      name?: string;
      uses?: string;
      run?: string;
      with?: Record<string, unknown>;
    }>;
  }>;
};

const jobs = workflow.jobs;
const unwrap = (value: string) => value.replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, '$1');
const contains = (value: unknown, needle: unknown) => String(value ?? '').toLowerCase().includes(String(needle).toLowerCase());
const statusFunction = /\b(?:always|cancelled|failure|success)\s*\(/;

function jobRuns(
  name: string,
  {
    tag = 'v3.94.0',
    event = 'push',
    actor = 'deepcoldy',
    triggeringActor = actor,
    results = {},
    outputs = {},
    runCancelled = false,
  }: {
    tag?: string;
    event?: string;
    actor?: string;
    triggeringActor?: string;
    results?: Record<string, string>;
    outputs?: Record<string, Record<string, string>>;
    runCancelled?: boolean;
  } = {},
): boolean {
  const job = jobs[name];
  expect(job, `missing job ${name}`).toBeDefined();
  if (!job.if) return true;
  const gateOutput = outputs['desktop-retry-gate']?.zero_step_cancelled
    ?? (results.desktop === 'cancelled' ? 'true' : 'false');
  const needs = Object.fromEntries((job.needs ?? []).map((need) => [need, {
    result: results[need] ?? 'skipped',
    outputs: {
      ...(need === 'preflight' ? { tag: tag.includes('-') ? 'canary' : 'latest' } : {}),
      ...(need === 'desktop-retry-gate' ? { zero_step_cancelled: gateOutput } : {}),
      ...(outputs[need] ?? {}),
    },
  }]));
  const expression = unwrap(job.if);
  // GitHub inserts success() when no status function is present. For job-level
  // conditions that also means all direct needs must have succeeded.
  if (!statusFunction.test(expression) && Object.values(needs).some((need) => need.result !== 'success')) {
    return false;
  }
  return isTruthy(evaluateExpression(expression, {
    github: {
      event_name: event,
      actor,
      triggering_actor: triggeringActor,
      ref_name: tag,
    },
    inputs: event === 'workflow_dispatch' ? { release_tag: tag, macos_runner: 'macos-15' } : {},
    needs,
  }, {
    cancelled: () => runCancelled,
    contains,
  }));
}

function step(name: string, stepName: string) {
  const found = (jobs[name]?.steps ?? []).find((candidate) => candidate.name === stepName);
  expect(found, `${name}: missing step ${stepName}`).toBeDefined();
  return found!;
}

function ancestors(name: string, seen = new Set<string>()): Set<string> {
  for (const need of jobs[name]?.needs ?? []) {
    if (!seen.has(need)) {
      seen.add(need);
      ancestors(need, seen);
    }
  }
  return seen;
}

describe('release macOS queue compression', () => {
  it('a normal stable release acquires macos-15 exactly twice: build+sign, then desktop', () => {
    const results = {
      preflight: 'success',
      'sign-darwin-binaries': 'success',
      desktop: 'success',
      release: 'success',
      'publish-github-release': 'success',
    };
    expect(jobRuns('bun-binaries-darwin', { results })).toBe(false);
    expect(jobRuns('sign-darwin-binaries', { results })).toBe(true);
    expect(jobRuns('desktop', { results })).toBe(true);
    expect(jobRuns('desktop-retry', { results })).toBe(false);

    const stableMacos15 = [
      jobs['sign-darwin-binaries']['runs-on'],
      jobs.desktop['runs-on'],
    ];
    expect(stableMacos15).toHaveLength(2);
    expect(jobs['sign-darwin-binaries']['runs-on']).toBe('macos-15');
    expect(jobs.desktop['runs-on']).toContain("|| 'macos-15'");
    expect(jobs['sign-darwin-binaries'].needs).toEqual(['preflight']);
    expect(jobs['sign-darwin-binaries'].steps?.some((s) => s.uses === 'actions/download-artifact@v4')).toBe(false);
  });

  it('builds, validates, Developer-ID signs, and post-sign smokes in the same stable job', () => {
    const steps = jobs['sign-darwin-binaries'].steps ?? [];
    const build = steps.findIndex((s) => s.uses === './.github/actions/build-darwin-binaries');
    const sign = steps.findIndex((s) => s.run === 'scripts/sign-macos-cli-binaries.sh dist-bin');
    const postSignSmoke = steps.findIndex((s) => s.name === 'Smoke-test the signed host-arch binary');
    const upload = steps.findIndex((s) => s.uses === 'actions/upload-artifact@v4');
    expect(build).toBeGreaterThanOrEqual(0);
    expect(sign).toBeGreaterThan(build);
    expect(postSignSmoke).toBeGreaterThan(sign);
    expect(upload).toBeGreaterThan(postSignSmoke);
    expect(jobs['sign-darwin-binaries'].environment).toBe('macos-signing');
  });

  it('keeps prereleases on a separate ad-hoc runner without the signing environment or secrets', () => {
    const tag = 'v3.94.0-canary.0';
    const results = { preflight: 'success' };
    expect(jobRuns('bun-binaries-darwin', { tag, results })).toBe(true);
    expect(jobRuns('sign-darwin-binaries', { tag, results })).toBe(false);
    expect(jobRuns('desktop', { tag, results: { ...results, 'sign-darwin-binaries': 'skipped' } })).toBe(false);
    expect(jobs['bun-binaries-darwin']['runs-on']).toBe('macos-15');
    expect(jobs['bun-binaries-darwin'].environment).toBeUndefined();
    expect(JSON.stringify(jobs['bun-binaries-darwin'])).not.toMatch(/secrets\.|MAC_CSC|APPLE_API/);
  });

  it('requires the correct darwin producer for each release channel at both npm gates', () => {
    for (const gate of ['publish-gate', 'binary-subpackages']) {
      const common = {
        preflight: 'success',
        'publish-gate': 'success',
        'bun-binaries': 'success',
        'bun-binaries-musl': 'success',
        'bun-binaries-darwin': 'skipped',
        'sign-darwin-binaries': 'success',
      };
      expect(jobRuns(gate, { results: common })).toBe(true);
      expect(jobRuns(gate, { results: { ...common, 'sign-darwin-binaries': 'cancelled', 'bun-binaries-darwin': 'success' } })).toBe(false);

      const prerelease = {
        ...common,
        'bun-binaries-darwin': 'success',
        'sign-darwin-binaries': 'skipped',
      };
      expect(jobRuns(gate, { tag: 'v3.94.0-canary.0', results: prerelease })).toBe(true);
      expect(jobRuns(gate, { tag: 'v3.94.0-canary.0', results: { ...prerelease, 'bun-binaries-darwin': 'failed', 'sign-darwin-binaries': 'success' } })).toBe(false);
    }
  });

  it('fails closed if the tag moved before any darwin build or desktop retry', () => {
    for (const name of ['bun-binaries-darwin', 'sign-darwin-binaries', 'desktop', 'desktop-retry']) {
      const checkout = (jobs[name].steps ?? []).find((s) => s.uses === 'actions/checkout@v6');
      expect(checkout?.with?.ref, name).toContain('github.sha');
      const verify = step(name, 'Verify HEAD is the tagged commit');
      expect(verify.run).toContain('TAG_SHA=$(git rev-parse');
      expect(verify.run).toContain('if [ "$TAG_SHA" != "$HEAD_SHA" ]; then');
      expect(verify.run).toContain('exit 1');
      expect(verify.run).not.toContain('|| true');
    }
  });
  it('fails closed when the tag refetch fails instead of trusting a stale local tag', () => {
    const dir = mkdtempSync(join(tmpdir(), 'release-tag-refetch-'));
    try {
      writeFileSync(join(dir, 'git'), `#!/bin/sh
case "$1" in
  fetch) [ "$FETCH_RESULT" = fail ] && exit 1; exit 0 ;;
  rev-parse)
    if [ "$2" = HEAD ]; then printf '%s\\n' "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    else printf '%s\\n' "$REMOTE_TAG_SHA"; fi ;;
esac
`, { mode: 0o755 });
      const baseEnv = {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        RELEASE_TAG: 'v3.94.0',
        REMOTE_TAG_SHA: 'a'.repeat(40),
      };
      for (const name of ['bun-binaries-darwin', 'sign-darwin-binaries', 'desktop', 'desktop-retry']) {
        const result = spawnSync('bash', ['-euc', step(name, 'Verify HEAD is the tagged commit').run!], {
          cwd: dir,
          env: { ...baseEnv, FETCH_RESULT: 'fail' },
          encoding: 'utf8',
        });
        expect(result.status, name).not.toBe(0);
      }
      const verify = step('sign-darwin-binaries', 'Verify HEAD is the tagged commit').run!;
      expect(spawnSync('bash', ['-euc', verify], { cwd: dir, env: { ...baseEnv, FETCH_RESULT: 'ok' } }).status).toBe(0);
      expect(spawnSync('bash', ['-euc', verify], {
        cwd: dir,
        env: { ...baseEnv, FETCH_RESULT: 'ok', REMOTE_TAG_SHA: 'b'.repeat(40) },
      }).status).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('desktop capacity recovery is bounded and non-destructive', () => {
  const cancelled = {
    preflight: 'success',
    'sign-darwin-binaries': 'success',
    desktop: 'cancelled',
    'desktop-retry-gate': 'success',
    release: 'success',
    'publish-github-release': 'success',
  };

  it('runs exactly one fallback only for desktop cancelled after a successful npm/CLI release', () => {
    expect(jobRuns('desktop-retry', { results: cancelled })).toBe(true);
    // `!cancelled()` opts out of the implicit success() check and blocks a
    // run-level cancellation. The cancelled desktop job must not be a direct
    // need: GitHub's dependency gate suppresses a downstream job after a
    // cancelled need before that condition can distinguish the capacity shape.
    expect(jobs['desktop-retry-gate'].needs).not.toContain('desktop');
    expect(jobs['desktop-retry'].needs).not.toContain('desktop');
    expect(jobs['desktop-retry-gate'].if).toContain('!cancelled()');
    expect(jobs['desktop-retry'].if).toContain('!cancelled()');
    expect(jobs['desktop-retry'].if).toContain("needs.desktop-retry-gate.outputs.zero_step_cancelled == 'true'");
    expect(jobRuns('desktop-retry-gate', { results: cancelled })).toBe(true);
    expect(jobRuns('desktop-retry-gate', { results: cancelled, runCancelled: true })).toBe(false);
    expect(jobRuns('desktop-retry', { results: cancelled, runCancelled: true })).toBe(false);
    expect(jobs['desktop-retry-gate'].environment).toBeUndefined();
    expect(jobs['desktop-retry-gate'].permissions).toEqual({ actions: 'read', contents: 'read' });
    expect(JSON.stringify(jobs['desktop-retry-gate'])).not.toMatch(/secrets\.|MAC_CSC|APPLE_API/);
    expect(jobs['desktop-retry']['runs-on']).toBe('macos-26');
    expect(jobs['desktop-retry'].environment).toBe('macos-signing');
    expect(JSON.stringify(jobs['desktop-retry'].steps)).not.toContain('prepare-macos-desktop-binaries.sh');
    const signedCli = (jobs['desktop-retry'].steps ?? []).find((s) => s.name === 'Download signed darwin CLI binaries');
    expect(signedCli?.with?.name).toBe('bun-binaries-darwin');
    for (const desktopResult of ['success', 'failure', 'skipped']) {
      // The gate still waits for and inspects a terminal desktop job, but its
      // output is false; the retry condition therefore stays closed.
      expect(jobRuns('desktop-retry-gate', { results: { ...cancelled, desktop: desktopResult } })).toBe(true);
      expect(jobRuns('desktop-retry', { results: { ...cancelled, desktop: desktopResult } })).toBe(false);
    }
    expect(jobRuns('desktop-retry', { results: { ...cancelled, release: 'failure' } })).toBe(false);
    expect(jobRuns('desktop-retry-gate', { results: { ...cancelled, release: 'failure' } })).toBe(false);
    expect(jobRuns('desktop-retry', { results: { ...cancelled, 'publish-github-release': 'failure' } })).toBe(false);
    expect(jobRuns('desktop-retry-gate', { results: { ...cancelled, 'publish-github-release': 'failure' } })).toBe(false);
    expect(jobRuns('desktop-retry', { results: { ...cancelled, 'publish-github-release': 'skipped' } })).toBe(false);
    expect(jobRuns('desktop-retry-gate', { results: { ...cancelled, 'sign-darwin-binaries': 'failure' } })).toBe(false);
    expect(jobRuns('desktop-retry', {
      results: cancelled,
      outputs: { 'desktop-retry-gate': { zero_step_cancelled: 'false' } },
    })).toBe(false);
    for (const gateResult of ['failure', 'cancelled', 'skipped']) {
      expect(jobRuns('desktop-retry', { results: { ...cancelled, 'desktop-retry-gate': gateResult } })).toBe(false);
    }
  });

  it('cannot be entered by a prerelease or a non-owner actor', () => {
    for (const name of ['desktop-retry-gate', 'desktop-retry']) {
      expect(jobRuns(name, { tag: 'v3.94.0-canary.0', results: cancelled })).toBe(false);
      expect(jobRuns(name, { actor: 'someone-else', results: cancelled })).toBe(false);
      expect(jobRuns(name, { triggeringActor: 'someone-else', results: cancelled })).toBe(false);
    }
    expect(jobRuns('desktop', { event: 'workflow_dispatch', actor: 'someone-else', results: cancelled })).toBe(false);
    expect(jobRuns('desktop', { event: 'workflow_dispatch', triggeringActor: 'someone-else', results: cancelled })).toBe(false);
  });

  it('inspects the current attempt and admits only zero executed desktop steps', () => {
    const inspect = (jobs['desktop-retry-gate'].steps ?? []).find((candidate) => candidate.id === 'inspect');
    expect(inspect?.run).toBeDefined();
    const dir = mkdtempSync(join(tmpdir(), 'release-desktop-retry-gate-'));
    try {
      const runnerTemp = join(dir, 'runner-temp');
      const output = join(dir, 'github-output.txt');
      const log = join(dir, 'gh.log');
      const callCount = join(dir, 'gh-calls');
      const sequenceFile = join(dir, 'jobs-sequence.jsonl');
      mkdirSync(runnerTemp, { recursive: true });
      writeFileSync(join(dir, 'gh'), `#!/bin/sh
printf '%s\\n' "$*" >> "$GH_LOG"
if [ "$FAIL_GH" = 1 ]; then exit 1; fi
if [ -n "$FAKE_JOBS_SEQUENCE" ]; then
  n=$(cat "$GH_CALL_COUNT" 2>/dev/null || echo 0)
  n=$((n + 1))
  echo "$n" > "$GH_CALL_COUNT"
  sed -n "\${n}p" "$FAKE_JOBS_SEQUENCE"
else
  printf '%s' "$FAKE_JOBS_JSON"
fi
`, { mode: 0o755 });
      const baseEnv = {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        GH_REPO: 'owner/repo',
        RUN_ID: '12345',
        RUN_ATTEMPT: '2',
        RUNNER_TEMP: runnerTemp,
        GITHUB_OUTPUT: output,
        GH_LOG: log,
        GH_CALL_COUNT: callCount,
        DESKTOP_POLL_INTERVAL: '0',
      };
      const runGate = (
        jobsPayload: unknown | unknown[],
        { failGh = false, waitSeconds = '30', sequence = false, rawPayload }: {
          failGh?: boolean;
          waitSeconds?: string;
          sequence?: boolean;
          rawPayload?: unknown;
        } = {},
      ) => {
        const payloads = sequence ? jobsPayload as unknown[] : [jobsPayload];
        writeFileSync(output, '');
        writeFileSync(callCount, '0');
        writeFileSync(sequenceFile, payloads.map((payload) => JSON.stringify({ jobs: payload })).join('\n'));
        const result = spawnSync('bash', ['-euc', inspect!.run!], {
          cwd: dir,
          env: {
            ...baseEnv,
            FAKE_JOBS_JSON: JSON.stringify(rawPayload ?? { jobs: payloads[0] }),
            FAKE_JOBS_SEQUENCE: sequence ? sequenceFile : '',
            FAIL_GH: failGh ? '1' : '0',
            DESKTOP_WAIT_SECONDS: waitSeconds,
          },
          encoding: 'utf8',
        });
        return { result, output: readFileSync(output, 'utf8') };
      };
      // GitHub populates job-level started_at when the job is queued/created,
      // before the first step exists. This is the exact zero-step cancellation
      // shape: non-null started_at, empty steps, no runner name.
      const cancelledDesktop = {
        name: 'desktop',
        status: 'completed',
        conclusion: 'cancelled',
        created_at: '2026-12-27T12:38:21Z',
        started_at: '2026-12-27T12:38:21Z',
        completed_at: '2026-12-27T13:13:26Z',
      };
      for (const steps of [
        [],
        [{ name: 'Set up job', status: 'queued', conclusion: null, started_at: null, completed_at: null }],
      ]) {
        const { result, output } = runGate([{ ...cancelledDesktop, steps }]);
        expect(result.status, result.stderr).toBe(0);
        expect(output).toContain('zero_step_cancelled=true');
      }
      const started = runGate([{
        ...cancelledDesktop,
        steps: [{ name: 'Build, sign, and notarize', status: 'in_progress', started_at: '2026-12-27T00:00:00Z' }],
      }]);
      expect(started.result.status, started.result.stderr).toBe(0);
      expect(started.output).toContain('zero_step_cancelled=false');

      for (const [label, job] of [
        ['completed step without started_at', {
          ...cancelledDesktop,
          steps: [{ name: 'Build', status: 'completed', conclusion: 'success', completed_at: '2026-12-27T00:01:00Z' }],
        }],
        ['completed_at with null started_at', {
          ...cancelledDesktop,
          steps: [{ name: 'Build', status: 'queued', conclusion: null, started_at: null, completed_at: '2026-12-27T00:01:00Z' }],
        }],
        ['queued step without started_at', {
          ...cancelledDesktop,
          steps: [{ name: 'Build', status: 'queued', conclusion: null, completed_at: null }],
        }],
        ['completed status with otherwise-null metadata', {
          ...cancelledDesktop,
          steps: [{ name: 'Build', status: 'completed', conclusion: null, started_at: null, completed_at: null }],
        }],
        ['successful conclusion with otherwise-null metadata', {
          ...cancelledDesktop,
          steps: [{ name: 'Build', status: 'queued', conclusion: 'success', started_at: null, completed_at: null }],
        }],
      ] as const) {
        const { result, output } = runGate([job]);
        expect(result.status, `${label}: ${result.stderr}`).toBe(0);
        expect(output, label).toContain('zero_step_cancelled=false');
      }
      for (const steps of [undefined, null, {}, 'not-an-array', [null], ['not-an-object']]) {
        expect(runGate([{ ...cancelledDesktop, steps }]).result.status).not.toBe(0);
      }
      const malformedJobsPayload = runGate([], { rawPayload: { jobs: 'not-an-array' } });
      expect(malformedJobsPayload.result.status).not.toBe(0);

      const nonCancelled = runGate([{ name: 'desktop', status: 'completed', conclusion: 'success', steps: [] }]);
      expect(nonCancelled.result.status, nonCancelled.result.stderr).toBe(0);
      expect(nonCancelled.output).toContain('zero_step_cancelled=false');
      const duplicate = runGate([cancelledDesktop, cancelledDesktop]);
      expect(duplicate.result.status).not.toBe(0);
      const apiFailure = runGate([{ ...cancelledDesktop, steps: [] }], { failGh: true });
      expect(apiFailure.result.status).not.toBe(0);

      const waited = runGate([
        [],
        [{ ...cancelledDesktop, status: 'queued' }],
        [{ ...cancelledDesktop, steps: [] }],
      ], { sequence: true });
      expect(waited.result.status, waited.result.stderr).toBe(0);
      expect(waited.output).toContain('zero_step_cancelled=true');
      const timedOut = runGate([{ ...cancelledDesktop, status: 'queued' }], { waitSeconds: '0' });
      expect(timedOut.result.status).not.toBe(0);

      const calls = readFileSync(log, 'utf8').trim().split('\n');
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        expect(call).toContain('repos/owner/repo/actions/runs/12345/attempts/2/jobs?per_page=100');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not dispatch/rerun workflows, so a retry cannot create a recursive loop', () => {
    const retry = jobs['desktop-retry'];
    expect(retry.needs).not.toContain('desktop-retry');
    for (const name of ['desktop-retry-gate', 'desktop-retry']) {
      expect(JSON.stringify(jobs[name].steps)).not.toMatch(/gh\s+(?:workflow\s+run|run\s+rerun)|\/dispatches|rerun-failed-jobs/);
    }
    const automaticRetries = Object.entries(jobs).filter(([, job]) => job.if?.includes("needs.desktop-retry-gate.outputs.zero_step_cancelled == 'true'"));
    expect(automaticRetries.map(([name]) => name)).toEqual(['desktop-retry']);
  });

  it('uploads only missing assets without --clobber and verifies the bytes afterwards', () => {
    const attach = step('desktop-retry', 'Attach only missing macOS assets (never overwrite)');
    const verify = step('desktop-retry', 'Verify uploaded release assets');
    expect(attach.run).toContain("gh release view \"$RELEASE_TAG\"");
    expect(attach.run).toContain('grep -Fqx "$name" "$EXISTING"');
    expect(attach.run).toContain('upload+=("$file")');
    expect(attach.run).toContain('gh release upload "$RELEASE_TAG" "${upload[@]}"');
    expect(attach.run).not.toMatch(/^\s*gh release upload.*--clobber/m);
    expect(verify.run).toContain('gh release download "$RELEASE_TAG"');
    expect(verify.run).toContain('test -s "$asset"');
    expect(verify.run).toContain('if grep -Fqx "$name" "$RUNNER_TEMP/uploaded-desktop-assets.txt"; then');
    expect(verify.run).toContain('cmp "dist/native-desktop/${name}" "$asset"');
    expect(verify.run).toContain('codesign --verify --strict --verbose=2 "$asset"');
    expect(verify.run).toContain('spctl --assess --verbose --type open --context context:primary-signature "$asset"');
    expect(verify.run).toContain('ditto -x -k "$asset" "$unpack"');
    expect(verify.run).toContain('verify_downloaded_app "$unpack/Botmux.app" "$arch"');
    expect(verify.run).toContain('hdiutil attach "$asset" -readonly -nobrowse -mountpoint "$mounted_dmg"');
    expect(verify.run).toContain('verify_downloaded_app "$mounted_dmg/Botmux.app" "$arch"');
    expect(verify.run).toContain('plutil -extract CFBundleVersion raw -o - "$plist"');
    expect(verify.run).toContain('verify_binary_arch "$app_binary" "$expected_macho" "Swift shell"');
    expect(verify.run).toContain('verify_binary_arch "$cli_binary" "$expected_macho" "embedded CLI"');
    expect(verify.run).toContain('codesign --verify --deep --strict --verbose=2 "$app_path"');
    const steps = jobs['desktop-retry'].steps ?? [];
    expect(steps.indexOf(verify)).toBeGreaterThan(steps.indexOf(attach));
  });

  it('recovers half-uploads and rejects corrupt, stale, or wrong-architecture preserved assets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'release-desktop-retry-'));
    try {
      const runnerTemp = join(dir, 'runner-temp');
      const assets = join(dir, 'dist', 'native-desktop');
      const remote = join(dir, 'remote');
      mkdirSync(runnerTemp, { recursive: true });
      mkdirSync(assets, { recursive: true });
      mkdirSync(remote);
      const names = [
        'Botmux-3.94.0-mac-arm64.dmg',
        'Botmux-3.94.0-mac-arm64.zip',
        'Botmux-3.94.0-mac-x64.dmg',
        'Botmux-3.94.0-mac-x64.zip',
      ];
      for (const name of names) writeFileSync(join(assets, name), `rebuilt:${name}`);
      const preserved = [names[0]!, names[3]!];
      const uploaded = [names[1]!, names[2]!];
      const log = join(dir, 'gh.log');
      const fakeGh = join(dir, 'gh');
      writeFileSync(fakeGh, `#!/bin/sh
printf '%s\\n' "$*" >> "$GH_LOG"
case "$2" in
  view) printf '%s\\n' $FAKE_EXISTING ;;
  download) cp "$FAKE_REMOTE"/* downloaded-assets/ ;;
esac
`, { mode: 0o755 });
      writeFileSync(join(dir, 'codesign'), `#!/bin/sh
if [ "$1" = -dv ]; then printf 'Identifier=com.botmux.cli\\n'; exit 0; fi
for arg do
  case "$arg" in
    *.dmg) if [ -f "$arg" ] && grep -q '^corrupt-but-nonempty' "$arg"; then exit 1; fi ;;
  esac
done
exit 0
`, { mode: 0o755 });
      writeFileSync(join(dir, 'spctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      writeFileSync(join(dir, 'xcrun'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      writeFileSync(join(dir, 'make-app'), `#!/bin/sh
app="$1"
asset="$2"
case "$asset" in
  *arm64*) arch=arm64 ;;
  *) arch=x86_64 ;;
esac
app_arch="$arch"
cli_arch="$arch"
if [ -n "$FAKE_APP_ARCH" ]; then app_arch="$FAKE_APP_ARCH"; fi
if [ -n "$FAKE_CLI_ARCH" ]; then cli_arch="$FAKE_CLI_ARCH"; fi
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources/bin"
printf 'CFBundleVersion=%s\\n' "$FAKE_APP_VERSION" > "$app/Contents/Info.plist"
printf 'ARCH=%s\\n' "$app_arch" > "$app/Contents/MacOS/Botmux"
printf 'ARCH=%s\\n' "$cli_arch" > "$app/Contents/Resources/bin/botmux"
`, { mode: 0o755 });
      writeFileSync(join(dir, 'plutil'), `#!/bin/sh
for last do :; done
sed -n 's/^CFBundleVersion=//p' "$last"
`, { mode: 0o755 });
      writeFileSync(join(dir, 'lipo'), `#!/bin/sh
sed -n 's/^ARCH=//p' "$2"
`, { mode: 0o755 });
      writeFileSync(join(dir, 'ditto'), `#!/bin/sh
for last do :; done
make-app "$last/Botmux.app" "$3"
`, { mode: 0o755 });
      writeFileSync(join(dir, 'hdiutil'), `#!/bin/sh
if [ "$1" = attach ]; then
  asset="$2"
  shift 2
  mount=""
  while [ "$#" -gt 0 ]; do
    if [ "$1" = -mountpoint ]; then mount="$2"; shift 2; else shift; fi
  done
  mkdir -p "$mount"
  make-app "$mount/Botmux.app" "$asset"
  exit 0
fi
if [ "$1" = detach ]; then exit 0; fi
exit 1
`, { mode: 0o755 });
      const env = {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        RELEASE_TAG: 'v3.94.0',
        GITHUB_REPOSITORY: 'owner/repo',
        RUNNER_TEMP: runnerTemp,
        GITHUB_STEP_SUMMARY: join(dir, 'summary.md'),
        GH_LOG: log,
        GH_TOKEN: 'test-token',
        FAKE_EXISTING: preserved.join('\n'),
        FAKE_REMOTE: remote,
        FAKE_APP_VERSION: '3.94.0',
        FAKE_APP_ARCH: '',
        FAKE_CLI_ARCH: '',
      };
      execFileSync('bash', ['-euc', step('desktop-retry', 'Attach only missing macOS assets (never overwrite)').run!], {
        cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const uploadLine = readFileSync(log, 'utf8').split('\n').find((line) => line.startsWith('release upload '));
      expect(uploadLine).toBeDefined();
      expect(uploadLine).not.toContain('--clobber');
      for (const name of uploaded) expect(uploadLine).toContain(name);
      for (const name of preserved) expect(uploadLine).not.toContain(name);

      // New uploads match this build; preserved uploads deliberately do not.
      for (const name of uploaded) writeFileSync(join(remote, name), `rebuilt:${name}`);
      for (const name of preserved) writeFileSync(join(remote, name), `previously-uploaded:${name}`);
      const verifyRun = (extraEnv: Record<string, string> = {}) => {
        rmSync(join(dir, 'downloaded-assets'), { recursive: true, force: true });
        for (const arch of ['arm64', 'x64']) {
          for (const ext of ['dmg', 'zip']) {
            rmSync(join(runnerTemp, `preserved-${arch}-${ext}`), { recursive: true, force: true });
          }
        }
        return spawnSync('bash', ['-euc', step('desktop-retry', 'Verify uploaded release assets').run!], {
          cwd: dir,
          env: { ...env, ...extraEnv },
          encoding: 'utf8',
        });
      };
      const initial = verifyRun();
      expect(initial.status, initial.stderr).toBe(0);
      for (const name of names) expect(readFileSync(join(dir, 'downloaded-assets', name), 'utf8')).toBeTruthy();

      // A same-name, non-empty but invalid preserved upload must NOT turn green.
      writeFileSync(join(remote, names[0]!), 'corrupt-but-nonempty');
      const corrupt = verifyRun();
      expect(corrupt.status).not.toBe(0);

      // Valid signature/notarization is insufficient: stale versions and wrong
      // Swift-shell or embedded-CLI architectures must all be rejected.
      writeFileSync(join(remote, names[0]!), `previously-uploaded:${names[0]}`);
      for (const [label, mismatch] of [
        ['stale DMG version', { FAKE_APP_VERSION: '3.93.0' }],
        ['wrong DMG Swift arch', { FAKE_APP_ARCH: 'x86_64' }],
        ['wrong DMG embedded CLI arch', { FAKE_CLI_ARCH: 'x86_64' }],
      ] as const) {
        const result = verifyRun(mismatch);
        expect(result.status, label).not.toBe(0);
        expect(`${result.stdout}\n${result.stderr}`, label).toContain('REFUSING');
      }

      // Repeat against the ZIP-only preserved path; the other three assets are
      // new uploads and therefore take the byte-comparison branch.
      writeFileSync(join(remote, names[0]!), `rebuilt:${names[0]}`);
      writeFileSync(join(runnerTemp, 'uploaded-desktop-assets.txt'), `${names.slice(0, 3).join('\n')}\n`);
      for (const [label, mismatch] of [
        ['stale ZIP version', { FAKE_APP_VERSION: '3.93.0' }],
        ['wrong ZIP Swift arch', { FAKE_APP_ARCH: 'arm64' }],
        ['wrong ZIP embedded CLI arch', { FAKE_CLI_ARCH: 'arm64' }],
      ] as const) {
        const result = verifyRun(mismatch);
        expect(result.status, label).not.toBe(0);
        expect(`${result.stdout}\n${result.stderr}`, label).toContain('REFUSING');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never makes npm or public CLI Release publication wait for desktop notarization/retry', () => {
    for (const publisher of ['binary-subpackages', 'release', 'publish-github-release']) {
      expect(ancestors(publisher), publisher).not.toContain('desktop');
      expect(ancestors(publisher), publisher).not.toContain('desktop-retry-gate');
      expect(ancestors(publisher), publisher).not.toContain('desktop-retry');
    }
    expect(ancestors('desktop-retry')).toContain('desktop-retry-gate');
    expect(ancestors('desktop-retry')).toContain('release');
    expect(ancestors('desktop-retry')).toContain('publish-github-release');
    expect(ancestors('desktop-retry')).not.toContain('desktop');
    expect(ancestors('desktop-retry-gate')).not.toContain('desktop');
  });
});

describe('desktop runner override remains constrained', () => {
  it('offers only current standard arm64 images and defaults to macos-15', () => {
    const input = workflow.on.workflow_dispatch.inputs.macos_runner;
    expect(input).toMatchObject({ required: true, type: 'choice', default: 'macos-15' });
    expect(input.options).toEqual(['macos-15', 'macos-26']);
  });

  it.each([
    ['macos-26', 'macos-26'],
    ['macos-15', 'macos-15'],
    ['macos-14', 'macos-15'],
    ['self-hosted', 'macos-15'],
    ['', 'macos-15'],
  ])('maps runner input %j to safe hosted label %j', (input, expected) => {
    const expression = unwrap(jobs.desktop['runs-on']!);
    expect(evaluateExpression(expression, { inputs: { macos_runner: input } })).toBe(expected);
  });
});
