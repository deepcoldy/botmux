import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import {
  allocateArchitectAttempt,
  buildArchitectGoal,
  renderArchitectGoal,
  runArchitect,
} from '../src/workflows/v3/architect.js';
import {
  ASK_HUMAN_ERROR_CODE,
  GOAL_ASK_FILE,
  GOAL_ENV,
  SPEC_SCHEMA_VERSION,
  type BotSnapshot,
  type Manifest,
  type RunNode,
  type RunNodeRequest,
} from '../src/workflows/v3/contract.js';
import { validateManifest } from '../src/workflows/v3/manifest.js';
import { createEphemeralPool } from '../src/workflows/v3/ephemeral-pool.js';
import { hostApproveSpec, hostArchitect, hostNew, hostSpecFinalize, type ArchitectDeps } from '../src/workflows/v3/host.js';
import { DagValidationError } from '../src/workflows/v3/dag.js';
import { loadDag } from '../src/workflows/v3/dag-loader.js';
import { TmuxBackend } from '../src/adapters/backend/tmux-backend.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import type { WorkerHandle, WorkerProcessFactory, WorkerSpawnOptions } from '../src/workflows/shared/worker-process.js';
import { readV3AttemptWorkerFence } from '../src/workflows/v3/worker-fence.js';

const BOT: BotSnapshot = {
  larkAppId: 'cli_architect',
  cliId: 'claude-code',
  workingDir: '/tmp',
};

function hash(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function writeProduct(outputDir: string, path: string, content: string): Manifest['files'][number] {
  writeFileSync(join(outputDir, path), content);
  return {
    name: path,
    path,
    kind: path.endsWith('.json') ? 'json' : 'markdown',
    bytes: Buffer.byteLength(content),
    sha256: hash(content),
    mime: path.endsWith('.json') ? 'application/json' : 'text/markdown',
  };
}

function writeManifest(req: Parameters<RunNode>[0], manifest: Manifest): string {
  const p = req.env[GOAL_ENV.MANIFEST_PATH]!;
  writeFileSync(p, JSON.stringify(manifest));
  return p;
}

describe('buildArchitectGoal', () => {
  it('pins architect to spec inputs, dag output, and no runtime start', () => {
    const goal = buildArchitectGoal('/r/spec.md', '/r/spec.json');
    expect(goal).toContain('/r/spec.json');
    expect(goal).toContain('/r/spec.md');
    expect(goal).toContain('dag.json');
    expect(goal).toContain('architect-notes.md');
    expect(goal).toContain('$BOTMUX_GOAL_OUTPUT_DIR');
    expect(goal).toContain('$BOTMUX_GOAL_MANIFEST_PATH');
    expect(goal).toMatch(/relative to.*BOTMUX_GOAL_OUTPUT_DIR/i);
    expect(goal).toContain('Do not start or run the workflow');
    expect(goal).toContain('The host will validate dag.json');
  });

  it('teaches edge activation: conditional edges, judge enum, triggerRule, sink coverage', () => {
    const goal = buildArchitectGoal('/r/spec.md', '/r/spec.json');
    // 条件边语法 + 与 loop 的分工（向前分叉 vs 返工）
    expect(goal).toContain('Conditional branching (edge activation)');
    expect(goal).toContain('"when": { "path": "result.<key>"');
    expect(goal).toContain('NOT a loop');
    // judge 模式：enum 决策词典
    expect(goal).toContain('"enum": ["pass", "fail"]');
    // 源节点约束 + loop 后接 verifier 的替代方案
    expect(goal).toContain('verifier goal node AFTER the loop');
    // triggerRule 三种语义 + 部分输入容忍
    expect(goal).toContain('one_success');
    expect(goal).toContain('"quorum": N');
    // sink 覆盖规则（防 allSinksSkipped 授权错误）
    expect(goal).toContain('allSinksSkipped');
    // notes 要求覆盖分支审查
    expect(goal).toContain('every value reaches some sink');
  });

  it('teaches per-node capability override while fixing permission posture to bypass', () => {
    const goal = buildArchitectGoal('/r/spec.md', '/r/spec.json');
    expect(goal).toContain('Per-node capability override');
    expect(goal).toContain('every workflow worker requires CLI bypass permissions');
    expect(goal).toContain('never emit `permissionMode`');
    expect(goal).toContain('systemPromptAppend');
  });

  it('只生成 schemaVersion 2，并用稳定 output key 编排公开产物', () => {
    const goal = buildArchitectGoal('/r/spec.md', '/r/spec.json');
    expect(goal).toContain('"schemaVersion": 2');
    expect(goal).toContain('"outputs"');
    expect(goal).toContain('"output": "<stable-output-key>"');
    expect(goal).toContain('Do not emit legacy `select.name` or `select.path`');
    expect(goal).toContain('artifact contract table');
  });

  it('显式要求两个产物的非空 mime，并区分 manifest 与 DAG 的 schemaVersion', () => {
    const goal = buildArchitectGoal('/r/spec.md', '/r/spec.json');
    // 根因：旧提示只说把 manifest 写到某个路径，没提 files[].mime 必填，
    // 模型漏掉 mime 后整条 manifest 被拒、ok 状态又因 0 个有效文件失败。
    expect(goal).toMatch(/non-empty `mime`/i);
    expect(goal).toContain('application/json');
    expect(goal).toContain('text/markdown');
    expect(goal).toContain('"kind": "json"');
    expect(goal).toContain('"kind": "markdown"');
    // manifest 契约版本是 1；dag.json 的 DAG schema 才是 2，避免模型照抄。
    expect(goal).toContain('The manifest `schemaVersion` is `1`');
    expect(goal).toContain('"schemaVersion": 2');
  });
});

describe('runArchitect', () => {
  it('runs a single architect goal worker and returns dag + notes paths', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v3-architect-ok-'));
    try {
      const specPath = join(dir, 'spec.md');
      const specJsonPath = join(dir, 'spec.json');
      writeFileSync(specPath, '# Spec');
      writeFileSync(specJsonPath, JSON.stringify({ title: 'x' }));

      let seenGoal = '';
      let seenInputs = '';
      let seenAttemptId = '';
      const runNode: RunNode = async (req) => {
        seenGoal = req.node.goal;
        seenInputs = req.inputsPath;
        seenAttemptId = req.attemptId;
        const dag = writeProduct(req.outputDir, 'dag.json', JSON.stringify({ runId: 'x', nodes: [] }));
        const notes = writeProduct(req.outputDir, 'architect-notes.md', '# Notes');
        const manifestPath = writeManifest(req, {
          schemaVersion: 1,
          status: 'ok',
          summary: 'architect ok',
          files: [dag, notes],
        });
        return { status: 'ok', manifestPath, sessionInfo: { sessionId: 's1' } };
      };

      const res = await runArchitect({
        runId: 'r1',
        runDir: dir,
        attempt: allocateArchitectAttempt(dir),
        specPath,
        specJsonPath,
        botSnapshot: BOT,
        runNode,
      });

      expect(res.status).toBe('ok');
      expect(res.dagPath).toBe(join(dir, 'architect', 'attempts', '001', 'work', 'dag.json'));
      expect(res.notesPath).toBe(join(dir, 'architect', 'attempts', '001', 'work', 'architect-notes.md'));
      expect(res.sessionInfo?.sessionId).toBe('s1');
      expect(seenGoal).toContain(specJsonPath);
      expect(seenGoal).toContain('Do not start or run the workflow');
      expect(seenInputs).toBe(join(dir, 'architect', 'attempts', '001', 'inputs.json'));
      expect(seenAttemptId).toBe('architect/attempts/001');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails when architect omits architect-notes.md', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v3-architect-miss-'));
    try {
      const specPath = join(dir, 'spec.md');
      const specJsonPath = join(dir, 'spec.json');
      writeFileSync(specPath, '# Spec');
      writeFileSync(specJsonPath, '{}');

      const runNode: RunNode = async (req) => {
        const dag = writeProduct(req.outputDir, 'dag.json', JSON.stringify({ runId: 'x', nodes: [] }));
        return {
          status: 'ok',
          manifestPath: writeManifest(req, {
            schemaVersion: 1,
            status: 'ok',
            summary: 'missing notes',
            files: [dag],
          }),
        };
      };

      const res = await runArchitect({ runId: 'r1', runDir: dir, attempt: allocateArchitectAttempt(dir), specPath, specJsonPath, botSnapshot: BOT, runNode });
      expect(res.status).toBe('fail');
      expect(res.problems).toContain('architect manifest must include architect-notes.md');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails on invalid manifest paths before exposing dagPath', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v3-architect-bad-'));
    try {
      const specPath = join(dir, 'spec.md');
      const specJsonPath = join(dir, 'spec.json');
      writeFileSync(specPath, '# Spec');
      writeFileSync(specJsonPath, '{}');

      const runNode: RunNode = async (req) => ({
        status: 'ok',
        manifestPath: writeManifest(req, {
          schemaVersion: 1,
          status: 'ok',
          summary: 'bad path',
          files: [
            { name: 'dag.json', path: '../dag.json', kind: 'json', bytes: 1, sha256: 'x', mime: 'application/json' },
            { name: 'architect-notes.md', path: 'architect-notes.md', kind: 'markdown', bytes: 1, sha256: 'x', mime: 'text/markdown' },
          ],
        }),
      });

      const res = await runArchitect({ runId: 'r1', runDir: dir, attempt: allocateArchitectAttempt(dir), specPath, specJsonPath, botSnapshot: BOT, runNode });
      expect(res.status).toBe('fail');
      expect(res.dagPath).toBeUndefined();
      expect(res.problems?.join('\n')).toMatch(/must stay inside outputDir|does not exist|bytes mismatch/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Run the real architect runner over a fake worker and capture the
   *  request plus the two products the worker writes. */
  async function runCapturingGoal() {
    const dir = mkdtempSync(join(tmpdir(), 'v3-architect-contract-'));
    const specPath = join(dir, 'spec.md');
    const specJsonPath = join(dir, 'spec.json');
    writeFileSync(specPath, '# Spec');
    writeFileSync(specJsonPath, '{}');
    const attempt = allocateArchitectAttempt(dir);
    let req: RunNodeRequest | undefined;
    const products: Manifest['files'] = [];
    const runNode: RunNode = async (request) => {
      req = request;
      products.push(
        writeProduct(request.outputDir, 'dag.json', JSON.stringify({ schemaVersion: 2, runId: 'x', nodes: [] })),
        writeProduct(request.outputDir, 'architect-notes.md', '# Notes'),
      );
      writeManifest(request, {
        schemaVersion: 1,
        status: 'ok',
        summary: 'architect ok',
        files: products,
      });
      return { status: 'ok', manifestPath: request.env[GOAL_ENV.MANIFEST_PATH]! };
    };
    const result = await runArchitect({
      runId: 'r1',
      runDir: dir,
      attempt,
      specPath,
      specJsonPath,
      botSnapshot: BOT,
      runNode,
    });
    return { dir, attempt, req: req!, products, result };
  }

  it('renders the complete manifest contract into goal.txt and req.node.goal', async () => {
    const { dir, attempt, req, result } = await runCapturingGoal();
    try {
      expect(result.status).toBe('ok');
      const goalFile = readFileSync(join(attempt.attemptDir, 'goal.txt'), 'utf8');
      // 与 manifest.ts 校验项一一对应的必填字段，以及两个产物的具体 mime。
      for (const fragment of [
        '"schemaVersion": 1',
        '"status": "ok" | "fail"',
        '"files"',
        '"name"',
        '"path"',
        '"kind"',
        '"bytes"',
        '"sha256"',
        '"mime"',
        'application/json',
        'text/markdown',
        '"kind": "json"',
        '"kind": "markdown"',
      ]) {
        expect(goalFile, fragment).toContain(fragment);
      }
      // manifest schemaVersion 恒为 1；dag.json 的 DAG schema 才是 2。
      expect(goalFile).toContain('"schemaVersion": 2');
      expect(req.node.goal).toBe(goalFile);
      // Architect 宿主没有 ask.json 提问卡与答案注入链路，不能把 DAG 节点的
      // human-ask 协议带进来，否则 worker 提问后只会退回 spec_approved 并在
      // 下一轮重复提问。
      expect(goalFile).not.toContain('## Asking a human');
      expect(goalFile).not.toContain(GOAL_ASK_FILE);
      expect(goalFile).not.toContain(ASK_HUMAN_ERROR_CODE);
      expect(goalFile).not.toContain('human-ask escape hatch');
      expect(goalFile).toContain('record assumptions and open questions');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renderArchitectGoal omits the human-ask rail while keeping the manifest contract', () => {
    const goal = renderArchitectGoal(buildArchitectGoal('/r/spec.md', '/r/spec.json'));
    expect(goal).toContain('"mime"');
    expect(goal).not.toContain('## Asking a human');
    expect(goal).not.toContain(GOAL_ASK_FILE);
    expect(goal).not.toContain(ASK_HUMAN_ERROR_CODE);
  });

  it('the manifest shape the goal mandates validates, while missing mime is rejected', async () => {
    const { dir, req, products } = await runCapturingGoal();
    try {
      const accepted = await validateManifest(
        { schemaVersion: 1, status: 'ok', summary: 'ok', files: products },
        req.outputDir,
      );
      expect(accepted.status).toBe('ok');
      expect(accepted.files.map((file) => [file.path, file.mime])).toEqual([
        ['dag.json', 'application/json'],
        ['architect-notes.md', 'text/markdown'],
      ]);

      // 回归：旧提示未要求 mime，模型写出的这种 manifest 必须被严格拒绝，
      // 同时还会连带报 status "ok" requires at least one file。
      const withoutMime = products.map(({ name, path, kind, bytes, sha256 }) => ({
        name,
        path,
        kind,
        bytes,
        sha256,
      }));
      await expect(validateManifest(
        { schemaVersion: 1, status: 'ok', summary: 'bad', files: withoutMime },
        req.outputDir,
      )).rejects.toThrow(/files\[0\]\.mime must be a non-empty string/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('allocateArchitectAttempt', () => {
  const attemptsOf = (dir: string) => join(dir, 'architect', 'attempts');

  it('hands out 001, 002, 003 as fresh directories', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v3-architect-alloc-'));
    try {
      const ids = [1, 2, 3].map(() => allocateArchitectAttempt(dir));
      expect(ids.map((a) => a.attemptId)).toEqual([
        'architect/attempts/001',
        'architect/attempts/002',
        'architect/attempts/003',
      ]);
      for (const a of ids) {
        expect(a.attemptDir).toBe(join(dir, a.attemptId));
        expect(readdirSync(a.attemptDir)).toEqual([]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives a run that only has 001 the attempt 002 and leaves 001 as it was', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v3-architect-alloc-old-'));
    try {
      const old = join(attemptsOf(dir), '001');
      mkdirSync(join(old, 'work'), { recursive: true });
      writeFileSync(join(old, 'manifest.json'), '{"status":"ok"}');
      writeFileSync(join(old, 'work', 'dag.json'), '{"nodes":[]}');

      const next = allocateArchitectAttempt(dir);

      expect(next.attemptId).toBe('architect/attempts/002');
      expect(readFileSync(join(old, 'manifest.json'), 'utf8')).toBe('{"status":"ok"}');
      expect(readFileSync(join(old, 'work', 'dag.json'), 'utf8')).toBe('{"nodes":[]}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts past the highest number on disk and ignores names that are not attempts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v3-architect-alloc-gap-'));
    try {
      for (const name of ['001', '007', 'tmp', '12', '.003']) mkdirSync(join(attemptsOf(dir), name), { recursive: true });
      expect(allocateArchitectAttempt(dir).attemptId).toBe('architect/attempts/008');
      expect(existsSync(join(attemptsOf(dir), '002'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps counting past 999', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v3-architect-alloc-wide-'));
    try {
      mkdirSync(join(attemptsOf(dir), '999'), { recursive: true });
      expect(allocateArchitectAttempt(dir).attemptId).toBe('architect/attempts/1000');
      expect(allocateArchitectAttempt(dir).attemptId).toBe('architect/attempts/1001');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores numeric names beyond MAX_SAFE_INTEGER instead of looping or emitting exponent names', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v3-architect-alloc-huge-'));
    try {
      // 16 nines parses to 1e16 (not a safe integer); 255 nines to 1e255.
      mkdirSync(join(attemptsOf(dir), '9'.repeat(16)), { recursive: true });
      mkdirSync(join(attemptsOf(dir), '9'.repeat(255)), { recursive: true });

      const next = allocateArchitectAttempt(dir);
      expect(next.attemptId).toBe('architect/attempts/001');
      expect(existsSync(join(attemptsOf(dir), '10000000000000000'))).toBe(false);
      expect(existsSync(join(attemptsOf(dir), '1e+255'))).toBe(false);

      // The junk names stay ignored, so ordinary counting continues beside them.
      expect(allocateArchitectAttempt(dir).attemptId).toBe('architect/attempts/002');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws instead of spinning when the next number is past MAX_SAFE_INTEGER', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v3-architect-alloc-boundary-'));
    try {
      // MAX_SAFE_INTEGER parses to a safe integer, so the readdir filter lets
      // it through; the next n would be 2^53 — the in-loop guard must fail
      // closed instead of entering the stuck EEXIST retry loop.
      const boundary = String(Number.MAX_SAFE_INTEGER);
      mkdirSync(join(attemptsOf(dir), boundary), { recursive: true });

      expect(() => allocateArchitectAttempt(dir)).toThrow(/安全整数/);
      // It throws before mkdir, so no unsafe-numbered directory is left behind.
      expect(readdirSync(attemptsOf(dir))).toEqual([boundary]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * A terminal server where sessions never end, behind workers that create
 * their session the way the real worker does: named `bmx-<sessionId 8>`,
 * refused with tmux's own error when the name is taken.
 */
class LingeringTmux {
  readonly sessions = new Map<string, string>();
  readonly refused: string[] = [];

  factory(): WorkerProcessFactory {
    return { spawn: (opts) => new TmuxWorker(this, opts) };
  }
}

class TmuxWorker extends EventEmitter implements WorkerHandle {
  readonly pid = process.pid;
  private exited = false;
  private contractScope?: WorkerSessionEventScope;
  private pendingSession?: { name: string; persistId: string; sessionId: string };
  private ackTimeout?: NodeJS.Timeout;

  constructor(private readonly tmux: LingeringTmux, private readonly opts: WorkerSpawnOptions) {
    super();
  }

  send(msg: unknown): void {
    const m = msg as { type?: string; sessionId?: string; sessionContract?: any; bindingId?: string; runtime?: any; persistId?: string };
    if (m.type === 'init') {
      const name = TmuxBackend.sessionName(m.sessionId!);
      const persistId = `architect-${m.sessionId}`;
      this.pendingSession = { name, persistId, sessionId: m.sessionId! };
      if (m.sessionContract) {
        this.contractScope = new WorkerSessionEventScope(m.sessionContract.session, m.sessionContract.worker);
        const binding = this.contractScope.beginRuntime();
        this.contractScope.enterRuntime(binding);
        this.emitMessage({ type: 'runtime_binding_started', bindingId: binding.bindingId });
      }
      // Match the real worker: no tmux session, runtime_binding, or ready may be
      // produced until the pool durably records this exact target and ACKs it.
      this.ackTimeout = setTimeout(() => {
        this.emitMessage({ type: 'error', message: 'daemon 未在 15000ms 内确认后端与 target 已落盘' });
        this.exit(1);
      }, 15_000);
      this.emitMessage({
        type: 'persistent_backend_target', persistId,
        target: { backendType: 'tmux', sessionName: name, socketName: 'v3-architect-test' },
      });
    } else if (m.type === 'persistent_backend_target_ack' && this.pendingSession?.persistId === m.persistId) {
      this.completePersistentSpawn();
    } else if (m.type === 'runtime_contract_assigned') {
      this.contractScope?.assign(m.bindingId!, m.runtime);
    } else if (m.type === 'raw_input') {
      this.writeProducts();
    } else if (m.type === 'close') {
      setImmediate(() => this.exit(0));
    }
  }

  private completePersistentSpawn(): void {
    const pending = this.pendingSession;
    if (!pending || this.exited) return;
    this.pendingSession = undefined;
    if (this.ackTimeout) clearTimeout(this.ackTimeout);
    const { name } = pending;
    if (this.tmux.sessions.has(name)) {
      this.tmux.refused.push(name);
      setImmediate(() => {
        this.emitMessage({ type: 'error', message: `tmux 创建会话失败：duplicate session: ${name}` });
        this.exit(1);
      });
      return;
    }
    this.tmux.sessions.set(name, pending.sessionId);
    const binding = this.contractScope?.currentBinding();
    if (binding) this.emitMessage({ type: 'runtime_binding', bindingId: binding.bindingId, identity: { backend: 'tmux', physicalId: name, proof: 'opaque' } });
    setImmediate(() => {
      this.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
      this.emitMessage({ type: 'prompt_ready' });
    });
  }

  kill(): void {
    setImmediate(() => this.exit(0));
  }

  private writeProducts(): void {
    const outputDir = this.opts.env[GOAL_ENV.OUTPUT_DIR]!;
    const files = [
      writeProduct(outputDir, 'dag.json', JSON.stringify({
        schemaVersion: 2, runId: 'r',
        nodes: [{ id: 'research', type: 'goal', goal: 'write report' }],
      })),
      writeProduct(outputDir, 'architect-notes.md', `# Notes ${this.opts.env[GOAL_ENV.ATTEMPT_DIR]}`),
    ];
    writeFileSync(this.opts.env[GOAL_ENV.MANIFEST_PATH]!, JSON.stringify({ schemaVersion: 1, status: 'ok', summary: 'ok', files }));
  }

  private emitMessage(msg: Record<string, unknown>): void {
    const binding = this.contractScope?.currentBinding();
    this.emit('message', binding && this.contractScope ? { ...msg, sessionContract: this.contractScope.envelope({ bindingId: binding.bindingId, runtime: binding.runtime }) } : msg);
  }

  private exit(code: number): void {
    if (this.exited) return;
    this.exited = true;
    if (this.ackTimeout) clearTimeout(this.ackTimeout);
    this.emit('exit', code);
    this.emit('close', code);
  }
}

function toApprovedSpec(baseDir: string): { runDir: string; runId: string } {
  const { runDir, runId } = hostNew({ goal: 'g', baseDir, runId: 'r' });
  const spec = {
    schemaVersion: SPEC_SCHEMA_VERSION,
    runId,
    title: 'demo',
    requirement: 'list files, then summarize',
    nodes: [
      { sketchId: 'list', goal: 'list files', input_needs: [], expected_outputs: ['files.md'], acceptance: 'non-empty', risk_gate: false, unknowns: [] },
    ],
  };
  writeFileSync(join(runDir, 'spec.md'), `# Spec\n\n## 草图\n\`\`\`json\n${JSON.stringify(spec, null, 2)}\n\`\`\`\n`);
  hostSpecFinalize(runDir);
  hostApproveSpec(runDir);
  return { runDir, runId };
}

describe('Architect persistent backend handshake (#6675)', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('completes a tmux-target architect run instead of timing out before CLI spawn', async () => {
    const base = mkdtempSync(join(tmpdir(), 'v3-architect-target-ack-'));
    const bot: BotSnapshot = { ...BOT, cliId: 'traex' };
    vi.stubEnv('SESSION_DATA_DIR', join(base, 'data'));
    writeFileSync(join(base, 'bots.json'), JSON.stringify([{ larkAppId: bot.larkAppId, larkAppSecret: 'secret', cliId: bot.cliId }]));
    vi.stubEnv('BOTS_CONFIG', join(base, 'bots.json'));
    try {
      const { runDir, runId } = toApprovedSpec(base);
      const tmux = new LingeringTmux();
      const pool = createEphemeralPool({
        factory: tmux.factory(), workerPath: '/tmp/worker.js', quiesceMs: 1,
        cancelGraceMs: 2_000, manifestPollMs: 5, manifestSettleMs: 15,
        resolveLarkAppSecret: () => 'secret',
      });
      const result = await hostArchitect(runDir, {
        runArchitect: input => runArchitect({ ...input, runNode: pool.runNode }),
        loadDag,
        botSnapshot: bot,
        resolveLarkAppSecret: () => 'secret',
        timeoutMs: 60_000,
      });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result).toMatchObject({ state: { status: 'dag_ready' } });
      expect(tmux.refused).toEqual([]);
      expect(tmux.sessions.size).toBe(1);
      expect(readV3AttemptWorkerFence(result.attemptDir!, { runId, attemptId: 'architect/attempts/001' })).toMatchObject({
        phase: 'closed',
        persistentBackendTarget: {
          backendType: 'tmux', sessionName: expect.stringMatching(/^bmx-/), socketName: 'v3-architect-test',
        },
      });
      expect(readFileSync(join(result.attemptDir!, 'stderr.log'), 'utf8')).not.toContain('15000ms');
    } finally {
      rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 20_000);
});

describe('Architect rerun in one run (#3129)', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('starts the next round while the previous round\'s terminal session is still alive, and leaves that round\'s attempt as it was', async () => {
    const base = mkdtempSync(join(tmpdir(), 'v3-architect-rerun-'));
    vi.stubEnv('SESSION_DATA_DIR', join(base, 'data'));
    // The default pool path requires the node bot in the live bots.json.
    writeFileSync(join(base, 'bots.json'), JSON.stringify([{ larkAppId: BOT.larkAppId, larkAppSecret: 'secret', cliId: BOT.cliId }]));
    vi.stubEnv('BOTS_CONFIG', join(base, 'bots.json'));
    try {
      const { runDir } = toApprovedSpec(base);
      const tmux = new LingeringTmux();
      const pool = createEphemeralPool({
        factory: tmux.factory(),
        workerPath: '/tmp/worker.js',
        quiesceMs: 1,
        cancelGraceMs: 2_000,
        manifestPollMs: 5,
        manifestSettleMs: 15,
        resolveLarkAppSecret: () => 'secret',
      });
      let validations = 0;
      const refusal = '节点 summarize：检查点后面没有节点';
      const deps: ArchitectDeps = {
        runArchitect: (input) => runArchitect({ ...input, runNode: pool.runNode }),
        // The first round's DAG is turned down by the host, as in run C.
        loadDag: () => {
          validations += 1;
          if (validations === 1) throw new DagValidationError([refusal]);
          return { schemaVersion: 2, runId: 'r', nodes: [] };
        },
        botSnapshot: BOT,
        resolveLarkAppSecret: () => 'secret',
        timeoutMs: 60_000,
      };
      const attempts = join(runDir, 'architect', 'attempts');

      const first = await hostArchitect(runDir, deps);
      expect(first).toMatchObject({ ok: false, problems: [refusal], state: { status: 'spec_approved' } });
      expect(first.attemptDir).toBe(join(attempts, '001'));
      expect(tmux.sessions.size).toBe(1);
      const firstRound = ['manifest.json', 'work/dag.json', 'work/architect-notes.md', 'goal.txt']
        .map((file) => [file, readFileSync(join(attempts, '001', file), 'utf8')] as const);

      const second = await hostArchitect(runDir, deps);

      expect(tmux.refused).toEqual([]);
      expect(second).toMatchObject({ ok: true, state: { status: 'dag_ready' } });
      expect(second.attemptDir).toBe(join(attempts, '002'));
      expect(second.state.dagPath).toBe(join(attempts, '002', 'work', 'dag.json'));
      expect(second.state.notesPath).toBe(join(attempts, '002', 'work', 'architect-notes.md'));
      expect(second.state.architectManifestPath).toBe(join(attempts, '002', 'manifest.json'));
      // Both rounds' sessions exist side by side under different names.
      expect(tmux.sessions.size).toBe(2);
      expect(readFileSync(join(attempts, '002', 'goal.txt'), 'utf8')).toContain(refusal);
      for (const [file, content] of firstRound) {
        expect(readFileSync(join(attempts, '001', file), 'utf8'), file).toBe(content);
      }
    } finally {
      rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('Architect human-ask rail is not offered without an answer channel', () => {
  it('host retreats twice without injecting an answer, and the goal never advertises ask.json', async () => {
    const base = mkdtempSync(join(tmpdir(), 'v3-architect-ask-'));
    const question = 'Which deployment target is authoritative?';
    const seen: Array<{ goal: string; inputs: Array<{ from: string; name?: string }> }> = [];
    try {
      const { runDir } = toApprovedSpec(base);
      // Simulate a worker that follows the generic ask protocol even though
      // the Architect host has no ask card / answer injection.
      const runNode: RunNode = async (req) => {
        const inputs = JSON.parse(readFileSync(req.inputsPath, 'utf8')).inputs as Array<{
          from: string;
          name?: string;
        }>;
        seen.push({ goal: req.node.goal, inputs });
        writeFileSync(join(req.env[GOAL_ENV.ATTEMPT_DIR]!, GOAL_ASK_FILE), JSON.stringify({ question }));
        const manifestPath = writeManifest(req, {
          schemaVersion: 1,
          status: 'fail',
          summary: question,
          error: { code: ASK_HUMAN_ERROR_CODE, message: question, retryable: true },
          files: [],
        });
        return { status: 'ok', manifestPath };
      };
      const deps: ArchitectDeps = {
        runArchitect: (input) => runArchitect({ ...input, runNode }),
        loadDag: () => {
          throw new Error('dag validation must not run after a failed manifest');
        },
        botSnapshot: BOT,
        resolveLarkAppSecret: () => 'secret',
      };

      const first = await hostArchitect(runDir, deps);
      expect(first).toMatchObject({ ok: false, state: { status: 'spec_approved' } });
      expect(first.problems).toEqual([`${ASK_HUMAN_ERROR_CODE}: ${question}`]);
      expect(seen[0]!.goal).not.toContain('## Asking a human');
      expect(seen[0]!.goal).not.toContain(GOAL_ASK_FILE);

      // The host records the question as a previous problem and re-runs, but
      // there is still no human-answer input and the prompt still does not
      // offer the unsupported rail.
      const second = await hostArchitect(runDir, deps);
      expect(second).toMatchObject({ ok: false, state: { status: 'spec_approved' } });
      expect(seen).toHaveLength(2);
      expect(seen[1]!.inputs.map((entry) => entry.from)).toEqual(['grill', 'grill']);
      expect(seen[1]!.inputs.some((entry) => entry.from === 'human')).toBe(false);
      expect(seen[1]!.goal).toContain(question);
      expect(seen[1]!.goal).not.toContain('## Asking a human');
      expect(seen[1]!.goal).not.toContain(GOAL_ASK_FILE);
    } finally {
      rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
