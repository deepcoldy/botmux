import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexBridgeQueue, wholeInputHash, type CodexPendingTurn } from '../src/services/codex-bridge-queue.js';
import { DOUBAO_EXPORT_MAX_ROW_BYTES } from '../src/services/doubao-export-json.js';
import {
  DoubaoTurnTools,
  doubaoAssignmentHasInputSince,
  doubaoAssignmentPathForSession,
  doubaoExportFrontier,
  doubaoLiveUser,
  doubaoLogSize,
  doubaoSystemDirForSession,
  doubaoWorkspaceForSession,
  drainDoubaoTranscript,
  withDoubaoExportOnlyState,
  type DoubaoBridgeDrainState,
} from '../src/services/doubao-transcript.js';

const SID = '38450922917357570';
const AGENT = 'agent_main_001';
const TS1 = '2026-11-12T00:00:00.000Z';
const TS2 = '2026-11-12T00:01:00.000Z';
const TS3 = '2026-11-12T00:02:00.000Z';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSession(root: string, agentName = AGENT): {
  roots: string[];
  sessionsRoot: string;
  sessionDir: string;
  agentsDir: string;
  agentDir: string;
  systemDir: string;
  assignment: string;
  trajectory: string;
} {
  const sessionsRoot = join(root, 'agent_mode', '100', 'workspace', '.sessions');
  const sessionDir = join(sessionsRoot, SID);
  const agentsDir = join(sessionDir, 'agents');
  const agentDir = join(agentsDir, agentName);
  const systemDir = join(agentDir, 'system');
  mkdirSync(systemDir, { recursive: true });
  return {
    roots: [sessionsRoot],
    sessionsRoot,
    sessionDir,
    agentsDir,
    agentDir,
    systemDir,
    assignment: join(systemDir, 'assignment.md'),
    trajectory: join(systemDir, 'trajectory.jsonl'),
  };
}

function heading(ts: string, body: string): string {
  return `## [${ts}] 需求\n${body}\n`;
}

function makeProof(assignment: string, offset: number, text: string, ts: string) {
  return {
    uuid: `${assignment}:${offset}`,
    hash: createHash('sha256').update(text).digest('hex'),
    timestampMs: Date.parse(ts),
  };
}

function makeExportTurn(assignment: string, offset: number, text: string, ts: string): CodexPendingTurn {
  return {
    turnId: 'turn-export-1',
    userText: text,
    started: true,
    markTimeMs: Date.parse(ts),
    wholeInputHash: wholeInputHash(text),
    nativeUserProof: makeProof(assignment, offset, text, ts),
  } as CodexPendingTurn;
}

function createFifo(path: string): boolean {
  if (process.platform === 'win32') return false;
  const res = spawnSync('mkfifo', [path], { encoding: 'utf8' });
  return res.status === 0;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('doubao-transcript symlink & FIFO hardening', () => {
  it('rejects symlinked assignment.md and trajectory.jsonl across all read entry points', () => {
    const root = makeTempDir('doubao-symlink-files-');
    const externalDir = makeTempDir('doubao-external-secret-');
    const { roots, assignment, trajectory } = makeSession(root);

    const externalAssignment = join(externalDir, 'secret-assignment.md');
    const externalTrajectory = join(externalDir, 'secret-trajectory.jsonl');
    const secretPrompt = 'CONFIDENTIAL_PROMPT_DATA';
    const secretAnswer = 'CONFIDENTIAL_ANSWER_DATA';
    const askRow = {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'ask-sym', function: { name: 'interaction.ask', arguments: '{}' } }],
    };

    writeFileSync(externalAssignment, `# Assignment\n- Role: main\n\n${heading(TS1, secretPrompt)}`);
    writeFileSync(externalTrajectory, `${JSON.stringify(askRow)}\n${JSON.stringify({ role: 'assistant', content: secretAnswer })}\n`);

    symlinkSync(externalAssignment, assignment);
    symlinkSync(externalTrajectory, trajectory);

    const drained = drainDoubaoTranscript(trajectory, 0);
    expect(drained.events).toEqual([]);
    expect(drained.state.assignmentOffset).toBe(0);
    expect(drained.state.trajectoryOffset).toBe(0);

    expect(doubaoLogSize(assignment)).toBeUndefined();
    expect(doubaoLogSize(trajectory)).toBeUndefined();
    expect(doubaoAssignmentHasInputSince(assignment, 0, secretPrompt)).toBe(false);

    const promptOffset = Buffer.byteLength('# Assignment\n- Role: main\n\n');
    expect(doubaoLiveUser(trajectory, makeProof(assignment, promptOffset, secretPrompt, TS1))).toBeUndefined();
    expect(doubaoExportFrontier(trajectory, makeExportTurn(assignment, promptOffset, secretPrompt, TS1))).toBeUndefined();

    expect(doubaoSystemDirForSession(SID, roots)).toBeUndefined();
    expect(doubaoAssignmentPathForSession(SID, roots)).toBeUndefined();

    const tools = new DoubaoTurnTools();
    const turn = { turnId: 'sym-q', started: true } as CodexPendingTurn;
    tools.restoreQuestions(turn, trajectory, 0, statSync(externalTrajectory).size);
    expect(tools.waiting(turn)).toBe(false);
    expect(tools.totalCount(turn)).toBe(0);
  });

  it('rejects symlinked journalPath in DoubaoTurnTools.restoreQuestions', () => {
    const root = makeTempDir('doubao-symlink-journal-');
    const externalDir = makeTempDir('doubao-external-journal-');
    const { trajectory } = makeSession(root);

    const askRow = {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'ask-j1', function: { name: 'interaction.ask', arguments: '{}' } }],
    };
    const content = `${JSON.stringify(askRow)}\n`;
    writeFileSync(trajectory, content);
    const recent = new Date(Date.now() - 1_000);
    utimesSync(trajectory, recent, recent);

    const realJournal = join(externalDir, 'real-journal.json');
    writeFileSync(realJournal, '{}');
    utimesSync(realJournal, recent, recent);

    const symlinkJournal = join(root, 'journal-symlink.json');
    symlinkSync(realJournal, symlinkJournal);

    const toolsWithSymlink = new DoubaoTurnTools();
    const turnSym = { turnId: 'sym-journal', started: true } as CodexPendingTurn;
    toolsWithSymlink.restoreQuestions(turnSym, trajectory, 0, Buffer.byteLength(content), symlinkJournal);
    expect(toolsWithSymlink.waiting(turnSym)).toBe(false);
    expect(toolsWithSymlink.totalCount(turnSym)).toBe(0);

    // Control: regular journal file restores normally.
    const toolsRegular = new DoubaoTurnTools();
    const turnReg = { turnId: 'reg-journal', started: true } as CodexPendingTurn;
    toolsRegular.restoreQuestions(turnReg, trajectory, 0, Buffer.byteLength(content), realJournal);
    expect(toolsRegular.waiting(turnReg)).toBe(true);
    expect(toolsRegular.totalCount(turnReg)).toBe(1);
  });

  it('rejects symlinked session, agent, and system directories during discovery and workspace lookup', () => {
    const root = makeTempDir('doubao-symlink-dirs-');
    const externalDir = makeTempDir('doubao-external-session-');

    // Create a valid target session tree outside the sessions root.
    const extSystem = join(externalDir, 'agents', AGENT, 'system');
    mkdirSync(extSystem, { recursive: true });
    writeFileSync(join(extSystem, 'assignment.md'), '# Assignment\n- Role: main\n');
    writeFileSync(join(extSystem, 'trajectory.jsonl'), '{}\n');

    // 1) Symlinked <sessionId> directory.
    const sessionsRoot1 = join(root, 'acc1', 'workspace', '.sessions');
    mkdirSync(sessionsRoot1, { recursive: true });
    symlinkSync(externalDir, join(sessionsRoot1, SID));
    expect(doubaoWorkspaceForSession(SID, [sessionsRoot1])).toBeUndefined();
    expect(doubaoSystemDirForSession(SID, [sessionsRoot1])).toBeUndefined();
    expect(doubaoAssignmentPathForSession(SID, [sessionsRoot1])).toBeUndefined();

    // 2) Symlinked agents/<agent> directory.
    const sessionsRoot2 = join(root, 'acc2', 'workspace', '.sessions');
    const agentsDir2 = join(sessionsRoot2, SID, 'agents');
    mkdirSync(agentsDir2, { recursive: true });
    symlinkSync(join(externalDir, 'agents', AGENT), join(agentsDir2, AGENT));
    expect(doubaoSystemDirForSession(SID, [sessionsRoot2])).toBeUndefined();
    expect(doubaoAssignmentPathForSession(SID, [sessionsRoot2])).toBeUndefined();

    // 3) Symlinked system directory.
    const sessionsRoot3 = join(root, 'acc3', 'workspace', '.sessions');
    const agentDir3 = join(sessionsRoot3, SID, 'agents', AGENT);
    mkdirSync(agentDir3, { recursive: true });
    symlinkSync(extSystem, join(agentDir3, 'system'));
    expect(doubaoSystemDirForSession(SID, [sessionsRoot3])).toBeUndefined();
    expect(doubaoAssignmentPathForSession(SID, [sessionsRoot3])).toBeUndefined();
  });

  it('fails closed without blocking when files are POSIX FIFOs', () => {
    const root = makeTempDir('doubao-fifo-');
    const { roots, assignment, trajectory } = makeSession(root);
    const journalFifo = join(root, 'journal.fifo');

    if (!createFifo(assignment) || !createFifo(trajectory) || !createFifo(journalFifo)) {
      return;
    }

    const startMs = Date.now();
    const drained = drainDoubaoTranscript(trajectory, 0);
    expect(drained.events).toEqual([]);
    expect(doubaoLogSize(assignment)).toBeUndefined();
    expect(doubaoLogSize(trajectory)).toBeUndefined();
    expect(doubaoAssignmentHasInputSince(assignment, 0, 'hello')).toBe(false);
    expect(doubaoLiveUser(trajectory, makeProof(assignment, 0, 'hello', TS1))).toBeUndefined();
    expect(doubaoExportFrontier(trajectory, makeExportTurn(assignment, 0, 'hello', TS1))).toBeUndefined();
    expect(doubaoSystemDirForSession(SID, roots)).toBeUndefined();
    expect(doubaoAssignmentPathForSession(SID, roots)).toBeUndefined();

    const tools = new DoubaoTurnTools();
    const turn = { turnId: 'fifo-q', started: true } as CodexPendingTurn;
    tools.restoreQuestions(turn, trajectory, 0, 128);
    expect(tools.waiting(turn)).toBe(false);

    // Multi-agent discovery must not block when a peer agent has a FIFO assignment.md.
    const root2 = makeTempDir('doubao-fifo-multi-');
    const peerA = makeSession(root2, 'agent_a');
    const peerB = makeSession(root2, 'agent_b');
    writeFileSync(peerA.trajectory, '{}\n');
    writeFileSync(peerB.trajectory, '{}\n');
    createFifo(peerA.assignment);
    writeFileSync(peerB.assignment, '# Assignment\n- Role: main\n');
    expect(doubaoSystemDirForSession(SID, peerA.roots)).toBe(peerB.systemDir);

    // Non-blocking execution must finish well within 2 seconds.
    expect(Date.now() - startMs).toBeLessThan(2_000);
  });
});

describe('doubao-transcript bounded I/O and OOM protection', () => {
  it('selects main agent from bounded 64 KiB header and ignores spoofed Role: main past the head cap', () => {
    const root = makeTempDir('doubao-head-bounded-');
    const sub = makeSession(root, 'agent_01_sub');
    const main = makeSession(root, 'agent_02_main');

    // sub agent is listed first and has newer mtime, with a >128 KiB body containing
    // "- Role: main" well past the 64 KiB head probe boundary.
    writeFileSync(sub.assignment, `# Assignment\n- Role: sub\n\n${'x'.repeat(130 * 1024)}\n- Role: main\n`);
    writeFileSync(sub.trajectory, '{}\n');

    writeFileSync(main.assignment, `# Assignment\n- Role: main\n\n${'y'.repeat(130 * 1024)}\n`);
    writeFileSync(main.trajectory, '{}\n');

    const older = new Date(Date.now() - 10_000);
    const newer = new Date(Date.now() - 1_000);
    utimesSync(main.trajectory, older, older);
    utimesSync(main.assignment, older, older);
    utimesSync(sub.trajectory, newer, newer);
    utimesSync(sub.assignment, newer, newer);

    expect(doubaoSystemDirForSession(SID, sub.roots)).toBe(main.systemDir);
    expect(doubaoAssignmentPathForSession(SID, sub.roots)).toBe(main.assignment);
  });

  it('skips oversized (>16 MiB) trajectory and assignment lines without OOM and continues draining valid turns', () => {
    const root = makeTempDir('doubao-oversized-line-');
    const { assignment, trajectory } = makeSession(root);

    // 1) Oversized line in trajectory.jsonl between two valid turns.
    writeFileSync(assignment, heading(TS1, 'first valid prompt') + heading(TS2, 'second valid prompt'));
    const giantChunk = 'z'.repeat(1024 * 1024);
    writeFileSync(trajectory, `${JSON.stringify({ role: 'user', content: 'first valid prompt' })}\n`
      + `${JSON.stringify({ role: 'assistant', content: 'FIRST_OK' })}\n`);
    appendFileSync(trajectory, '{"role":"tool","tool_call_id":"big","content":"');
    for (let i = 0; i < 17; i++) appendFileSync(trajectory, giantChunk);
    appendFileSync(trajectory, '"}\n');
    appendFileSync(trajectory, `${JSON.stringify({ role: 'user', content: 'second valid prompt' })}\n`
      + `${JSON.stringify({ role: 'assistant', content: 'SECOND_OK' })}\n`);

    const trajectorySize = statSync(trajectory).size;
    expect(trajectorySize).toBeGreaterThan(DOUBAO_EXPORT_MAX_ROW_BYTES);

    // Drain 1 stops cleanly at the 8 MiB window cap after turn 1; drain 2 skips
    // the 17 MiB oversized line in constant memory and delivers turn 2.
    const d1 = drainDoubaoTranscript(trajectory, 0);
    const d2 = drainDoubaoTranscript(trajectory, d1.newOffset, { state: d1.state });
    const allEvents = [...d1.events, ...d2.events];
    expect(allEvents.filter(e => e.kind === 'user').map(e => e.text)).toEqual([
      'first valid prompt',
      'second valid prompt',
    ]);
    expect(allEvents.filter(e => e.kind === 'assistant_final').map(e => e.text)).toEqual([
      'FIRST_OK',
      'SECOND_OK',
    ]);
    expect(d2.state.trajectoryOffset).toBe(trajectorySize);

    // 2) Oversized line inside an assignment.md section followed by a valid turn.
    const root2 = makeTempDir('doubao-oversized-assignment-');
    const s2 = makeSession(root2);
    writeFileSync(s2.assignment, `## [${TS1}] 需求\n`);
    for (let i = 0; i < 17; i++) appendFileSync(s2.assignment, giantChunk);
    appendFileSync(s2.assignment, `\n${heading(TS2, 'after giant section')}`);
    writeFileSync(s2.trajectory, `${JSON.stringify({ role: 'user', content: 'after giant section' })}\n`
      + `${JSON.stringify({ role: 'assistant', content: 'RECOVERED_OK' })}\n`);

    const assignSize2 = statSync(s2.assignment).size;
    expect(assignSize2).toBeGreaterThan(DOUBAO_EXPORT_MAX_ROW_BYTES);

    const drained2 = drainDoubaoTranscript(s2.trajectory, 0);
    expect(drained2.events.map(e => [e.kind, e.text])).toEqual([
      ['user', 'after giant section'],
      ['assistant_final', 'RECOVERED_OK'],
    ]);
    expect(drained2.state.assignmentOffset).toBe(assignSize2);
  });

  it('drains a >8 MiB multi-turn backlog across bounded incremental windows with no loss or duplication', () => {
    const root = makeTempDir('doubao-bounded-window-');
    const { assignment, trajectory } = makeSession(root);

    const turnCount = 10;
    const payload = 'A'.repeat(1024 * 1024); // ~1 MiB per turn (~10 MiB total > 8 MiB window)
    writeFileSync(assignment, '');
    writeFileSync(trajectory, '');
    for (let i = 0; i < turnCount; i++) {
      const ts = new Date(Date.parse(TS1) + i * 1_000).toISOString();
      const prompt = `turn-${i}:${payload}`;
      appendFileSync(assignment, heading(ts, prompt));
      appendFileSync(trajectory, `${JSON.stringify({ role: 'assistant', content: `ANSWER_${i}` })}\n`);
    }

    const totalAssignmentSize = statSync(assignment).size;
    const totalTrajectorySize = statSync(trajectory).size;
    expect(totalAssignmentSize).toBeGreaterThan(8 * 1024 * 1024);

    let state: DoubaoBridgeDrainState | undefined;
    let offset = 0;
    const collectedUsers: string[] = [];
    const collectedFinals: string[] = [];
    let iterations = 0;
    let firstDrainUsers = 0;

    while (iterations < 10) {
      const res = drainDoubaoTranscript(trajectory, offset, { state, openTurns: 0 });
      iterations++;
      const users = res.events.filter(e => e.kind === 'user').map(e => e.text.slice(0, 8));
      const finals = res.events.filter(e => e.kind === 'assistant_final').map(e => e.text);
      if (iterations === 1) firstDrainUsers = users.length;
      collectedUsers.push(...users);
      collectedFinals.push(...finals);
      state = res.state;
      offset = res.newOffset;
      if (state.assignmentOffset === totalAssignmentSize && state.trajectoryOffset === totalTrajectorySize) {
        break;
      }
    }

    // First drain must stop at the 8 MiB window cap rather than loading all 10 MiB at once.
    expect(firstDrainUsers).toBeGreaterThan(0);
    expect(firstDrainUsers).toBeLessThan(turnCount);
    expect(iterations).toBeGreaterThan(1);
    expect(collectedUsers).toEqual(Array.from({ length: turnCount }, (_, i) => `turn-${i}:A`));
    expect(collectedFinals).toEqual(Array.from({ length: turnCount }, (_, i) => `ANSWER_${i}`));
    expect(state?.assignmentOffset).toBe(totalAssignmentSize);
    expect(state?.trajectoryOffset).toBe(totalTrajectorySize);
  });

  it('advances past an assignment line larger than the 64 MiB skip budget and reads the next section', () => {
    const root = makeTempDir('doubao-oversized-assignment-64m-');
    const { assignment, trajectory } = makeSession(root);
    writeFileSync(trajectory, '');

    const giantChunk = 'z'.repeat(1024 * 1024);
    writeFileSync(assignment, `## [${TS1}] 需求\n`);
    for (let i = 0; i < 65; i++) appendFileSync(assignment, giantChunk);
    appendFileSync(assignment, `\n${heading(TS2, 'after huge line')}`);

    const assignmentSize = statSync(assignment).size;
    const first = drainDoubaoTranscript(trajectory, 0);
    expect(first.state.assignmentOffset).toBeGreaterThan(0);
    expect(first.state.assignmentOffset).toBeLessThan(assignmentSize);

    appendFileSync(trajectory, `${JSON.stringify({ role: 'user', content: 'after huge line' })}\n`);
    const second = drainDoubaoTranscript(trajectory, first.newOffset, { state: first.state });
    expect(second.events.filter(e => e.kind === 'user').map(e => e.text)).toEqual(['after huge line']);
    expect(second.state.assignmentOffset).toBe(assignmentSize);
  });

  it('fails closed after an oversized assignment section and re-anchors only on a later native request row', () => {
    const root = makeTempDir('doubao-oversized-assignment-pairing-');
    const { assignment, trajectory } = makeSession(root);
    const giantChunk = 'a'.repeat(1024 * 1024);

    writeFileSync(assignment, `## [${TS1}] 需求\n`);
    for (let i = 0; i < 17; i++) appendFileSync(assignment, giantChunk);
    const reanchorStart = statSync(assignment).size + 1;
    appendFileSync(assignment, `\n${heading(TS2, 'PROMPT_B')}`);
    writeFileSync(trajectory,
      `${JSON.stringify({ role: 'assistant', content: 'ANSWER_A' })}\n`
      + `${JSON.stringify({ role: 'assistant', content: 'ANSWER_B' })}\n`);

    const first = drainDoubaoTranscript(trajectory, 0, { openTurns: 0 });
    expect(first.events.filter(event => event.kind === 'user' || event.kind === 'assistant_final')).toEqual([]);
    expect(first.state.pairingBlocked).toBe(true);
    expect(first.state.assignmentOffset).toBe(reanchorStart);
    expect(first.state.trajectoryOffset).toBe(statSync(trajectory).size);

    // A later exact native request row is positive occurrence evidence. It can
    // resume pairing without reviving either suppressed historical answer.
    appendFileSync(assignment, heading(TS3, 'REANCHOR_C'));
    appendFileSync(trajectory,
      `${JSON.stringify({ role: 'user', content: 'REANCHOR_C' })}\n`
      + `${JSON.stringify({ role: 'assistant', content: 'ANSWER_C' })}\n`);
    const second = drainDoubaoTranscript(trajectory, first.newOffset, {
      state: first.state,
      openTurns: 0,
    });
    expect(second.events.map(event => [event.kind, event.text])).toEqual([
      ['user', 'REANCHOR_C'],
      ['assistant_final', 'ANSWER_C'],
    ]);
    expect(second.state.pairingBlocked).toBeUndefined();
  });

  it('does not let a valid final after an oversized trajectory row close the preceding prompt', () => {
    const root = makeTempDir('doubao-oversized-trajectory-pairing-');
    const { assignment, trajectory } = makeSession(root);
    const giantChunk = 'a'.repeat(1024 * 1024);
    writeFileSync(assignment, heading(TS1, 'PROMPT_A') + heading(TS2, 'PROMPT_B'));
    writeFileSync(trajectory, '{"role":"assistant","content":"');
    for (let i = 0; i < 17; i++) appendFileSync(trajectory, giantChunk);
    appendFileSync(trajectory,
      `"}\n${JSON.stringify({ role: 'assistant', content: 'ANSWER_B' })}\n`);

    const first = drainDoubaoTranscript(trajectory, 0, { openTurns: 1 });
    expect(first.events.map(event => event.kind)).toEqual(['turn_aborted']);
    expect(first.state.pairingBlocked).toBe(true);
    expect(first.state.trajectoryOffset).toBe(statSync(trajectory).size);

    appendFileSync(assignment, heading(TS3, 'REANCHOR_C'));
    appendFileSync(trajectory,
      `${JSON.stringify({ role: 'user', content: 'REANCHOR_C' })}\n`
      + `${JSON.stringify({ role: 'assistant', content: 'ANSWER_C' })}\n`);
    const second = drainDoubaoTranscript(trajectory, first.newOffset, {
      state: first.state,
      openTurns: 0,
    });
    expect(second.events.map(event => [event.kind, event.text])).toEqual([
      ['user', 'REANCHOR_C'],
      ['assistant_final', 'ANSWER_C'],
    ]);
    expect(second.state.pairingBlocked).toBeUndefined();
  });

  it('retains a complete post-barrier section until its request row arrives on a later drain', () => {
    const root = makeTempDir('doubao-delayed-reanchor-row-');
    const { assignment, trajectory } = makeSession(root);
    const giantChunk = 'b'.repeat(1024 * 1024);
    writeFileSync(assignment, `## [${TS1}] 需求\n`);
    for (let i = 0; i < 17; i++) appendFileSync(assignment, giantChunk);
    const reanchorStart = statSync(assignment).size + 1;
    appendFileSync(assignment, `\n${heading(TS2, 'REANCHOR_C')}`);
    writeFileSync(trajectory, '');

    const first = drainDoubaoTranscript(trajectory, 0, {
      nowMs: 1_000,
      openTurns: 0,
    });
    expect(first.events).toEqual([]);
    expect(first.state.pairingBlocked).toBe(true);
    expect(first.state.assignmentOffset).toBe(reanchorStart);

    // The section preceded its native request row. Keeping the section at this
    // exact byte frontier lets the later row prove ownership directly; no
    // parked-row timeout or replay of the oversized prefix is involved.
    appendFileSync(trajectory,
      `${JSON.stringify({ role: 'user', content: 'REANCHOR_C' })}\n`
      + `${JSON.stringify({ role: 'assistant', content: 'ANSWER_C' })}\n`);
    const second = drainDoubaoTranscript(trajectory, first.newOffset, {
      nowMs: 2_000,
      state: first.state,
      openTurns: 0,
    });
    expect(second.events.map(event => [event.kind, event.text])).toEqual([
      ['user', 'REANCHOR_C'],
      ['assistant_final', 'ANSWER_C'],
    ]);
    expect(second.state.pairingBlocked).toBeUndefined();
    expect(second.state.parkedUserRow).toBeUndefined();
  });

  it('propagates a trajectory pairing barrier at the 64 MiB mid-line budget stop', () => {
    const root = makeTempDir('doubao-midline-trajectory-barrier-');
    const { assignment, trajectory } = makeSession(root);
    writeFileSync(assignment, '');
    writeFileSync(trajectory, 'x'.repeat(65 * 1024 * 1024));
    appendFileSync(trajectory,
      `\n${JSON.stringify({ role: 'assistant', content: 'AFTER_OVERSIZED' })}\n`);

    const first = drainDoubaoTranscript(trajectory, 0, { openTurns: 1 });
    expect(first.events.map(event => event.kind)).toEqual(['turn_aborted']);
    expect(first.state.trajectoryOffset).toBe(64 * 1024 * 1024);
    expect(first.state.skipTrajectoryTail).toBe(true);
    expect(first.state.pairingBlocked).toBe(true);

    const second = drainDoubaoTranscript(trajectory, first.newOffset, {
      state: first.state,
      openTurns: 1,
    });
    expect(second.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
    expect(second.state.trajectoryOffset).toBe(statSync(trajectory).size);
    expect(second.state.skipTrajectoryTail).toBeUndefined();
    expect(second.state.pairingBlocked).toBe(true);
  });

  it('propagates an assignment pairing barrier at the 64 MiB mid-line budget stop', () => {
    const root = makeTempDir('doubao-midline-assignment-barrier-');
    const { assignment, trajectory } = makeSession(root);
    writeFileSync(assignment, `## [${TS1}] 需求\n${'x'.repeat(65 * 1024 * 1024)}`);
    writeFileSync(trajectory,
      `${JSON.stringify({ role: 'assistant', content: 'AFTER_OVERSIZED' })}\n`);

    const drained = drainDoubaoTranscript(trajectory, 0, { openTurns: 1 });
    expect(drained.events.map(event => event.kind)).toEqual(['turn_aborted']);
    expect(drained.state.assignmentOffset).toBe(64 * 1024 * 1024);
    expect(drained.state.pairingBlocked).toBe(true);
  });

  it('clears an oversized pairing barrier when trajectory starts a new generation', () => {
    const root = makeTempDir('doubao-pairing-barrier-generation-reset-');
    const { assignment, trajectory } = makeSession(root);
    writeFileSync(assignment, heading(TS1, 'NEW_PROMPT'));
    const finalRow = `${JSON.stringify({ role: 'assistant', content: 'NEW_FINAL' })}\n`;
    writeFileSync(trajectory, finalRow);

    const drained = drainDoubaoTranscript(trajectory, 10_000, {
      openTurns: 0,
      state: {
        assignmentOffset: 0,
        trajectoryOffset: 10_000,
        pairingBlocked: true,
      },
    });
    expect(drained.events.map(event => [event.kind, event.text])).toEqual([
      ['user', 'NEW_PROMPT'],
      ['assistant_final', 'NEW_FINAL'],
    ]);
    expect(drained.state.pairingBlocked).toBeUndefined();
  });

  it('advances oversized skip-tail continuations and applies the 64 MiB budget on every drain', () => {
    const root = makeTempDir('doubao-skip-tail-continuation-bounds-');
    const { assignment, trajectory } = makeSession(root);
    writeFileSync(assignment, '');
    writeFileSync(trajectory, 'x'.repeat(17 * 1024 * 1024));

    const first = drainDoubaoTranscript(trajectory, 0, { openTurns: 0 });
    expect(first.state.trajectoryOffset).toBe(17 * 1024 * 1024);
    expect(first.state.skipTrajectoryTail).toBe(true);

    appendFileSync(trajectory, 'y'.repeat(1024 * 1024));
    const second = drainDoubaoTranscript(trajectory, first.newOffset, {
      state: first.state,
      openTurns: 0,
    });
    expect(second.state.trajectoryOffset).toBe(18 * 1024 * 1024);
    expect(second.state.skipTrajectoryTail).toBe(true);

    appendFileSync(trajectory,
      `${'z'.repeat(65 * 1024 * 1024)}\n${JSON.stringify({ role: 'assistant', content: 'AFTER_SKIP' })}\n`);
    const third = drainDoubaoTranscript(trajectory, second.newOffset, {
      state: second.state,
      openTurns: 0,
    });
    expect(third.state.trajectoryOffset - second.state.trajectoryOffset).toBe(64 * 1024 * 1024);
    expect(third.state.skipTrajectoryTail).toBe(true);

    const fourth = drainDoubaoTranscript(trajectory, third.newOffset, {
      state: third.state,
      openTurns: 0,
    });
    expect(fourth.state.trajectoryOffset).toBe(statSync(trajectory).size);
    expect(fourth.state.skipTrajectoryTail).toBeUndefined();
    expect(fourth.events.filter(event => event.kind === 'assistant_final')).toEqual([]);
  });

  it('enforces file/preamble bounds in doubaoExportFrontier and offset/scan bounds in doubaoAssignmentHasInputSince', () => {
    const root = makeTempDir('doubao-export-bounds-');
    const { assignment, trajectory } = makeSession(root);

    // 1) doubaoExportFrontier rejects >128 MiB sparse file immediately.
    writeFileSync(assignment, heading(TS1, 'hello'));
    truncateSync(assignment, 128 * 1024 * 1024 + 1);
    expect(doubaoExportFrontier(trajectory, makeExportTurn(assignment, 0, 'hello', TS1))).toBeUndefined();

    // 2) doubaoExportFrontier rejects >16 MiB leading preamble before first heading.
    const root2 = makeTempDir('doubao-export-preamble-');
    const s2 = makeSession(root2);
    const preambleLine = `${'p'.repeat(1024 * 1024)}\n`;
    writeFileSync(s2.assignment, '');
    for (let i = 0; i < 17; i++) appendFileSync(s2.assignment, preambleLine);
    const headingOffset = statSync(s2.assignment).size;
    appendFileSync(s2.assignment, heading(TS1, 'after preamble'));
    expect(doubaoExportFrontier(s2.trajectory, makeExportTurn(s2.assignment, headingOffset, 'after preamble', TS1))).toBeUndefined();

    // 3) doubaoAssignmentHasInputSince rejects invalid fromOffset and oversized scan deltas.
    const root3 = makeTempDir('doubao-receipt-bounds-');
    const s3 = makeSession(root3);
    writeFileSync(s3.assignment, heading(TS1, 'receipt ok'));
    expect(doubaoAssignmentHasInputSince(s3.assignment, -1, 'receipt ok')).toBe(false);
    expect(doubaoAssignmentHasInputSince(s3.assignment, Number.NaN, 'receipt ok')).toBe(false);
    expect(doubaoAssignmentHasInputSince(s3.assignment, 1.5, 'receipt ok')).toBe(false);
    expect(doubaoAssignmentHasInputSince(s3.assignment, 0, 'receipt ok')).toBe(true);

    truncateSync(s3.assignment, 16 * 1024 * 1024 + 1024);
    expect(doubaoAssignmentHasInputSince(s3.assignment, 0, 'receipt ok')).toBe(false);
  });
});

describe('doubao-transcript raw-byte offset stability under invalid UTF-8', () => {
  it('tracks exact raw byte offsets with invalid UTF-8 bytes and never enters a replay loop', () => {
    const root = makeTempDir('doubao-invalid-utf8-');
    const { assignment, trajectory } = makeSession(root);

    // Turn 1 contains raw invalid UTF-8 bytes (0x80, 0xff, truncated 0xe4 0xb8) in both files.
    const assignTurn1 = Buffer.concat([
      Buffer.from(`## [${TS1}] 需求\nraw-bytes-`),
      Buffer.from([0x80, 0xff, 0xe4, 0xb8]),
      Buffer.from('\n'),
    ]);
    const turn2Text = '第二轮合法中文请求';
    const assignTurn2 = Buffer.from(heading(TS2, turn2Text), 'utf8');
    writeFileSync(assignment, Buffer.concat([assignTurn1, assignTurn2]));

    const trajTurn1 = Buffer.concat([
      Buffer.from('{"role":"assistant","content":"bad-utf8-'),
      Buffer.from([0x80, 0xff, 0xe4, 0xb8]),
      Buffer.from('"}\n'),
    ]);
    const trajTurn2 = Buffer.from(`${JSON.stringify({ role: 'assistant', content: '第二轮中文回答' })}\n`, 'utf8');
    writeFileSync(trajectory, Buffer.concat([trajTurn1, trajTurn2]));

    const assignDiskSize = statSync(assignment).size;
    const trajDiskSize = statSync(trajectory).size;

    const r1 = drainDoubaoTranscript(trajectory, 0);
    expect(r1.state.assignmentOffset).toBe(assignDiskSize);
    expect(r1.state.trajectoryOffset).toBe(trajDiskSize);
    expect(r1.newOffset).toBe(trajDiskSize);

    const userEvents = r1.events.filter(e => e.kind === 'user');
    expect(userEvents).toHaveLength(2);
    expect(userEvents[1]!.text).toBe(turn2Text);
    // Exact raw byte offset of turn 2 heading must survive invalid UTF-8 in turn 1.
    expect(userEvents[1]!.uuid).toBe(`${assignment}:${assignTurn1.length}`);

    // doubaoLiveUser must validate turn 2 using that exact raw byte offset.
    const live = doubaoLiveUser(trajectory, makeProof(assignment, assignTurn1.length, turn2Text, TS2));
    expect(live).toMatchObject({ kind: 'user', text: turn2Text, assignmentOffset: assignDiskSize });

    // Repeated polls must yield zero events (no offset > size reset / infinite replay loop).
    let state = r1.state;
    let offset = r1.newOffset;
    for (let i = 0; i < 3; i++) {
      const idle = drainDoubaoTranscript(trajectory, offset, { state });
      expect(idle.events).toEqual([]);
      expect(idle.state.assignmentOffset).toBe(assignDiskSize);
      expect(idle.state.trajectoryOffset).toBe(trajDiskSize);
      state = idle.state;
      offset = idle.newOffset;
    }

    // Subsequent valid turn appended after invalid UTF-8 must parse cleanly from exact offset.
    appendFileSync(assignment, heading(TS3, '第三轮正常输入'));
    appendFileSync(trajectory, `${JSON.stringify({ role: 'assistant', content: '第三轮正常回答' })}\n`);
    const rNext = drainDoubaoTranscript(trajectory, offset, { state });
    expect(rNext.events.map(e => [e.kind, e.text])).toEqual([
      ['user', '第三轮正常输入'],
      ['assistant_final', '第三轮正常回答'],
    ]);
    expect(rNext.state.assignmentOffset).toBe(statSync(assignment).size);
    expect(rNext.state.trajectoryOffset).toBe(statSync(trajectory).size);
  });

  it('advances skipTrajectoryTail using exact raw bytes when skipped tail contains invalid UTF-8', () => {
    const root = makeTempDir('doubao-skip-tail-utf8-');
    const { assignment, trajectory } = makeSession(root);
    writeFileSync(assignment, '');
    const skippedTail = Buffer.concat([Buffer.from('partial-'), Buffer.from([0x80, 0xff, 0xe4, 0xb8]), Buffer.from('\n')]);
    const validRow = Buffer.from(`${JSON.stringify({ role: 'assistant', content: 'AFTER_SKIP' })}\n`, 'utf8');
    writeFileSync(trajectory, Buffer.concat([skippedTail, validRow]));

    const drained = drainDoubaoTranscript(trajectory, 0, {
      openTurns: 1,
      state: { assignmentOffset: 0, trajectoryOffset: 0, skipTrajectoryTail: true },
    });
    expect(drained.events.map(e => [e.kind, e.text])).toEqual([['assistant_final', 'AFTER_SKIP']]);
    expect(drained.state.skipTrajectoryTail).toBeUndefined();
    expect(drained.state.trajectoryOffset).toBe(statSync(trajectory).size);
  });
});

describe('doubao-transcript reset integrity, inode replacement & corrupted state recovery', () => {
  it('resets assignmentOffset to 0 when assignment.md is truncated to 0 bytes', () => {
    const root = makeTempDir('doubao-trunc-zero-');
    const { assignment, trajectory } = makeSession(root);

    writeFileSync(assignment, heading(TS1, 'initial long prompt '.padEnd(200, 'x')));
    writeFileSync(trajectory, `${JSON.stringify({ role: 'assistant', content: 'INIT_OK' })}\n`);
    const r1 = drainDoubaoTranscript(trajectory, 0);
    expect(r1.state.assignmentOffset).toBeGreaterThan(200);

    // Truncate assignment.md to 0 bytes: assignmentOffset MUST actually reset to 0.
    writeFileSync(assignment, '');
    const r2 = drainDoubaoTranscript(trajectory, r1.newOffset, { state: r1.state });
    expect(r2.state.assignmentOffset).toBe(0);

    // A shorter new prompt appended afterwards must be parsed immediately.
    writeFileSync(assignment, heading(TS2, 'short'));
    appendFileSync(trajectory, `${JSON.stringify({ role: 'assistant', content: 'SHORT_OK' })}\n`);
    const r3 = drainDoubaoTranscript(trajectory, r2.newOffset, { state: r2.state });
    expect(r3.events.map(e => [e.kind, e.text])).toEqual([
      ['user', 'short'],
      ['assistant_final', 'SHORT_OK'],
    ]);
  });

  it('detects atomic same-size/larger inode replacement and reads new generation from byte 0', () => {
    const root = makeTempDir('doubao-inode-replace-');
    const { assignment, trajectory } = makeSession(root);

    writeFileSync(assignment, heading(TS1, 'gen-1 prompt'));
    writeFileSync(trajectory, `${JSON.stringify({ role: 'assistant', content: 'GEN1_ANS' })}\n`);
    const r1 = drainDoubaoTranscript(trajectory, 0);
    expect(r1.events.map(e => [e.kind, e.text])).toEqual([
      ['user', 'gen-1 prompt'],
      ['assistant_final', 'GEN1_ANS'],
    ]);

    // Atomically replace both files with DIFFERENT inodes whose byte sizes are >= the old sizes.
    const tmpAssign = join(root, 'new-assignment.md');
    const tmpTraj = join(root, 'new-trajectory.jsonl');
    writeFileSync(tmpAssign, heading(TS2, 'gen-2 replacement prompt (larger)'));
    writeFileSync(tmpTraj, `${JSON.stringify({ role: 'assistant', content: 'GEN2_REPLACEMENT_ANS' })}\n`);
    expect(statSync(tmpAssign).size).toBeGreaterThanOrEqual(statSync(assignment).size);
    expect(statSync(tmpTraj).size).toBeGreaterThanOrEqual(statSync(trajectory).size);
    renameSync(tmpAssign, assignment);
    renameSync(tmpTraj, trajectory);

    const r2 = drainDoubaoTranscript(trajectory, r1.newOffset, { state: r1.state });
    expect(r2.events.map(e => [e.kind, e.text])).toEqual([
      ['user', 'gen-2 replacement prompt (larger)'],
      ['assistant_final', 'GEN2_REPLACEMENT_ANS'],
    ]);
    expect(r2.state.assignmentFileIdentity).not.toBe(r1.state.assignmentFileIdentity);
    expect(r2.state.trajectoryFileIdentity).not.toBe(r1.state.trajectoryFileIdentity);
  });

  it('preserves file identities when switching to export-only state and detects replacement', () => {
    const root = makeTempDir('doubao-export-only-identity-');
    const { assignment, trajectory } = makeSession(root);

    writeFileSync(assignment, heading(TS1, 'gen-1 prompt'));
    writeFileSync(trajectory, `${JSON.stringify({ role: 'assistant', content: 'GEN1_ANS' })}\n`);
    const r1 = drainDoubaoTranscript(trajectory, 0);

    // The worker enters export-only mode by spreading its driver state. The
    // identity fields are non-enumerable and must survive that transition.
    const exportOnlyState = withDoubaoExportOnlyState(r1.state);
    expect(exportOnlyState.exportOnly).toBe(true);
    expect(Object.keys(exportOnlyState)).not.toContain('assignmentFileIdentity');
    expect(exportOnlyState.assignmentFileIdentity).toBe(r1.state.assignmentFileIdentity);
    expect(exportOnlyState.trajectoryFileIdentity).toBe(r1.state.trajectoryFileIdentity);

    const tmpAssign = join(root, 'new-assignment.md');
    const tmpTraj = join(root, 'new-trajectory.jsonl');
    writeFileSync(tmpAssign, heading(TS2, 'gen-2 replacement prompt'));
    writeFileSync(tmpTraj, `${JSON.stringify({ role: 'assistant', content: 'GEN2_ANS' })}\n`);
    renameSync(tmpAssign, assignment);
    renameSync(tmpTraj, trajectory);

    const r2 = drainDoubaoTranscript(trajectory, r1.newOffset, { state: exportOnlyState });
    // Export-only mode suppresses terminal rows; the new assignment generation
    // must still be reset and parsed rather than skipped from the old offset.
    expect(r2.events.map(e => [e.kind, e.text])).toEqual([
      ['user', 'gen-2 replacement prompt'],
    ]);
  });

  it('clears cross-generation parkedUserRow, startedRequests & userRowsMatch on reset so same-text requests are never misattributed or swallowed', () => {
    const root = makeTempDir('doubao-cross-gen-reset-');
    const { assignment, trajectory } = makeSession(root);
    let now = Date.parse(TS1);
    const queue = new CodexBridgeQueue(() => now);

    // Scenario A: generation 1 records "继续" in startedRequests + userRowsMatch, then advances past 400 bytes.
    const padPrompt = 'padding '.padEnd(300, 'p');
    queue.mark('om_gen1', '继续', now);
    writeFileSync(assignment, `# gen-1\n${heading(TS1, '继续')}${heading(TS1, padPrompt)}`);
    writeFileSync(trajectory,
      `${JSON.stringify({ role: 'user', content: '继续' })}\n`
      + `${JSON.stringify({ role: 'assistant', content: 'GEN1_OK' })}\n`
      + `${JSON.stringify({ role: 'user', content: padPrompt })}\n`
      + `${JSON.stringify({ role: 'assistant', content: 'PADDING '.padEnd(300, 'q') })}\n`);

    const r1 = drainDoubaoTranscript(trajectory, 0, {
      nowMs: now,
      openTurns: 0,
      ownsNativeInput: text => queue.ownsTurnForNativeInput(text, now, true),
      nativeInputOwner: (text, complete) => queue.nativeInputOwner(text, now, complete),
    });
    queue.ingest(r1.events);
    expect(queue.drainEmittable().map(t => [t.turnId, t.finalText])).toEqual([['om_gen1', 'GEN1_OK']]);
    expect(r1.state.userRowsMatch).toBe(true);
    expect(r1.state.startedRequests?.length).toBeGreaterThan(0);

    // Case 1: without parkedUserRow, stale startedRequests + userRowsMatch from gen 1
    // would classify gen 2's "继续" as ambiguousOldRow and hold/swallow it.
    now = Date.parse(TS2);
    queue.mark('om_gen2', '继续', now);
    writeFileSync(assignment, heading(TS2, '继续'));
    writeFileSync(trajectory,
      `${JSON.stringify({ role: 'user', content: '继续  ' })}\n`
      + `${JSON.stringify({ role: 'assistant', content: 'GEN2_OK' })}\n`);
    const newTrajSize = statSync(trajectory).size;
    expect(newTrajSize).toBeLessThan(r1.newOffset);

    const r2 = drainDoubaoTranscript(trajectory, r1.newOffset, {
      state: r1.state,
      nowMs: now,
      openTurns: 0,
      ownsNativeInput: text => queue.ownsTurnForNativeInput(text, now, true),
      nativeInputOwner: (text, complete) => queue.nativeInputOwner(text, now, complete),
    });

    expect(r2.state.parkedUserRow).toBeUndefined();
    expect(r2.state.sectionRowWait).toBeUndefined();
    expect(r2.newOffset).toBe(newTrajSize);
    expect(r2.events.map(e => [e.kind, e.text])).toEqual([
      ['user', '继续'],
      ['assistant_final', 'GEN2_OK'],
    ]);
    queue.ingest(r2.events);
    expect(queue.drainEmittable().map(t => [t.turnId, t.finalText])).toEqual([['om_gen2', 'GEN2_OK']]);

    // Case 2: stale parkedUserRow at offset 0 with old turnId & old sinceMs must NOT
    // be inherited after trajectory truncation when a new unowned-by-id row lands at offset 0.
    const tOld = now;
    const tNew = now + 50_000;
    const preResetParked: DoubaoBridgeDrainState = {
      ...r1.state,
      assignmentFileIdentity: r1.state.assignmentFileIdentity,
      trajectoryFileIdentity: r1.state.trajectoryFileIdentity,
      parkedUserRow: { offset: 0, sinceMs: tOld, turnId: 'om_old_gen_parked', dispatchAttempt: 7 },
    };
    writeFileSync(assignment, '');
    writeFileSync(trajectory,
      `${JSON.stringify({ role: 'user', content: 'fresh-gen3' })}\n`
      + `${JSON.stringify({ role: 'assistant', content: 'GEN3_PENDING' })}\n`);
    const r3 = drainDoubaoTranscript(trajectory, r1.newOffset, {
      state: preResetParked,
      nowMs: tNew,
      openTurns: 0,
      ownsNativeInput: text => text === 'fresh-gen3',
    });
    expect(r3.state.parkedUserRow).toEqual({ offset: 0, sinceMs: tNew });
    expect(r3.state.parkedUserRow?.turnId).toBeUndefined();
  });

  it('clears startedRequests after trajectory reset so fingerprint-only ownership still parks a row', () => {
    const root = makeTempDir('doubao-started-reset-fingerprint-');
    const { assignment, trajectory } = makeSession(root);
    const now = Date.parse(TS1);

    writeFileSync(assignment, heading(TS1, '继续'));
    writeFileSync(trajectory,
      `${JSON.stringify({ role: 'user', content: '继续' })}\n`
      + `${JSON.stringify({ role: 'assistant', content: 'OLD_OK' })}\n`);
    const r1 = drainDoubaoTranscript(trajectory, 0, { nowMs: now });
    expect(r1.state.startedRequests?.length).toBeGreaterThan(0);

    // The trajectory generation is truncated before the new assignment section
    // is written. Complete ownership is unavailable; fingerprint ownership must
    // not be suppressed by the previous generation's request digest.
    writeFileSync(trajectory, `${JSON.stringify({ role: 'user', content: '继续' })}\n`);
    const r2 = drainDoubaoTranscript(trajectory, r1.newOffset, {
      nowMs: now + 1_000,
      state: r1.state,
      openTurns: 0,
      nativeInputOwner: (_text, requireCompleteInput) => requireCompleteInput
        ? undefined
        : { turnId: 'om_gen2', dispatchAttempt: 1 },
      ownsNativeInput: () => false,
      ownsNativeInputByFingerprint: () => true,
    });

    expect(r2.events).toEqual([]);
    expect(r2.state.trajectoryOffset).toBe(0);
    expect(r2.state.parkedUserRow).toEqual({
      offset: 0,
      sinceMs: now + 1_000,
      turnId: 'om_gen2',
      dispatchAttempt: 1,
    });
  });

  it('clears skipTrajectoryTail when trajectory generation is replaced', () => {
    const root = makeTempDir('doubao-skip-tail-reset-');
    const { trajectory } = makeSession(root);
    const finalRow = `${JSON.stringify({ role: 'assistant', content: 'NEW_GENERATION_FINAL' })}\n`;
    writeFileSync(trajectory, finalRow);

    const drained = drainDoubaoTranscript(trajectory, 10_000, {
      openTurns: 1,
      state: { trajectoryOffset: 10_000, skipTrajectoryTail: true },
    });

    expect(drained.events.map(e => [e.kind, e.text])).toEqual([
      ['assistant_final', 'NEW_GENERATION_FINAL'],
    ]);
    expect(drained.state.skipTrajectoryTail).toBeUndefined();
    expect(drained.state.trajectoryOffset).toBe(Buffer.byteLength(finalRow));
  });

  it('does not inherit sectionRowWait from a replaced assignment generation', () => {
    const root = makeTempDir('doubao-section-wait-reset-');
    const { assignment, trajectory } = makeSession(root);
    const now = Date.parse(TS1);
    const section1 = heading(TS1, 'first section');
    const section2 = heading(TS2, 'second section');
    writeFileSync(assignment, section1 + section2);
    writeFileSync(trajectory, `${JSON.stringify({ role: 'user', content: 'first section' })}\n`);
    const secondStart = Buffer.byteLength(section1);

    const drained = drainDoubaoTranscript(trajectory, 0, {
      nowMs: now,
      openTurns: 0,
      state: {
        assignmentOffset: 10_000,
        trajectoryOffset: 0,
        sectionRowWait: { assignmentOffset: secondStart, sinceMs: now - 1_000 },
      },
    });

    expect(drained.events.map(e => [e.kind, e.text])).toEqual([
      ['user', 'first section'],
    ]);
    expect(drained.state.sectionRowWait).toEqual({
      assignmentOffset: secondStart,
      sinceMs: now,
    });
  });

  it('self-heals corrupted state fields and clamps future/NaN sinceMs to prevent permanent deadlock', () => {
    const root = makeTempDir('doubao-corrupt-state-');
    const { assignment, trajectory } = makeSession(root);
    writeFileSync(assignment, heading(TS1, 'heal-me'));
    writeFileSync(trajectory, `${JSON.stringify({ role: 'assistant', content: 'HEALED_OK' })}\n`);

    const corruptState = {
      assignmentOffset: -42,
      trajectoryOffset: Number.NaN,
      parkedUserRow: { offset: -5, sinceMs: Number.NaN, turnId: 123 as unknown as string },
      sectionRowWait: { assignmentOffset: 0, sinceMs: Number.NaN },
      startedRequests: [...Array.from({ length: 50 }, (_, i) => `digest-${i}`), 999 as unknown as string],
    } as unknown as DoubaoBridgeDrainState;

    const r1 = drainDoubaoTranscript(trajectory, -99, { state: corruptState, nowMs: 1_000_000 });
    expect(r1.events.map(e => [e.kind, e.text])).toEqual([
      ['user', 'heal-me'],
      ['assistant_final', 'HEALED_OK'],
    ]);
    expect(r1.state.assignmentOffset).toBe(statSync(assignment).size);
    expect(r1.state.trajectoryOffset).toBe(statSync(trajectory).size);
    expect(r1.state.startedRequests!.length).toBeLessThanOrEqual(32);

    // Future sinceMs on sectionRowWait (clock rollback) must be clamped to nowMs and expire after 3s.
    const root2 = makeTempDir('doubao-clock-skew-wait-');
    const s2 = makeSession(root2);
    writeFileSync(s2.assignment, heading(TS1, 'wait-prompt'));
    writeFileSync(s2.trajectory, '');
    const t0 = 1_000_000;
    const wait1 = drainDoubaoTranscript(s2.trajectory, 0, {
      nowMs: t0,
      state: {
        assignmentOffset: 0,
        trajectoryOffset: 0,
        userRowsMatch: true,
        sectionRowWait: { assignmentOffset: 0, sinceMs: t0 + 60_000_000 },
      },
    });
    expect(wait1.state.sectionRowWait).toEqual({ assignmentOffset: 0, sinceMs: t0 });
    expect(wait1.events).toEqual([]);

    const wait2 = drainDoubaoTranscript(s2.trajectory, wait1.newOffset, {
      nowMs: t0 + 3_500,
      state: wait1.state,
    });
    expect(wait2.state.sectionRowWait).toBeUndefined();
    expect(wait2.events.map(e => [e.kind, e.text])).toEqual([['user', 'wait-prompt']]);

    // Future sinceMs on parkedUserRow (clock rollback) must be clamped to nowMs and expire after 120s.
    const root3 = makeTempDir('doubao-clock-skew-parked-');
    const s3 = makeSession(root3);
    writeFileSync(s3.assignment, '');
    writeFileSync(s3.trajectory, `${JSON.stringify({ role: 'user', content: 'parked-req' })}\n`
      + `${JSON.stringify({ role: 'assistant', content: 'AFTER_PARK' })}\n`);
    const p1 = drainDoubaoTranscript(s3.trajectory, 0, {
      nowMs: t0,
      ownsNativeInput: text => text === 'parked-req',
      state: {
        assignmentOffset: 0,
        trajectoryOffset: 0,
        parkedUserRow: { offset: 0, sinceMs: t0 + 60_000_000, turnId: 'om_parked' },
      },
    });
    expect(p1.state.parkedUserRow?.sinceMs).toBe(t0);

    const p2 = drainDoubaoTranscript(s3.trajectory, p1.newOffset, {
      nowMs: t0 + 121_000,
      ownsNativeInput: text => text === 'parked-req',
      state: p1.state,
    });
    expect(p2.state.parkedUserRow).toBeUndefined();
    expect(p2.state.trajectoryOffset).toBe(statSync(s3.trajectory).size);
  });
});
