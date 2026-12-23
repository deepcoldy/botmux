import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyWorkerLaunchModel } from '../src/core/worker-launch-model.js';

// The terminal adapter derives its brain/log roots from os.homedir(); point
// HOME at a temp dir before importing it. The bun fence already does this, but
// an explicit HOME keeps the file self-contained under either runner.
const home = mkdtempSync(join(tmpdir(), 'agy-thinking-effort-home-'));
const previousHome = process.env.HOME;
process.env.HOME = home;

const { createAntigravityAdapter } = await import('../src/adapters/cli/antigravity.js');
const { createAntigravityAcpAdapter } = await import('../src/adapters/cli/antigravity-acp.js');

afterAll(() => {
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

const DISALLOWED_EFFORT_MODELS = [
  'gemini-3.1-pro-low-thinking',
  'claude-opus-4-6-thinking',
  'gemini-4-neon-high',
  'gemini-4-neon-xhigh',
  'claude-opus-5-5-medium',
  'gemini-pro-orchestrator',
  'gemini-pro-orchestrator-neon',
  'Gemini Orchestrator',
  'Native Orchestrator',
];

describe('Antigravity disallowed-effort argv guard', () => {
  it.each(DISALLOWED_EFFORT_MODELS)('terminal buildArgs never emits --effort for %s even with a stale level', model => {
    const args = createAntigravityAdapter('/usr/local/bin/agy').buildArgs({
      sessionId: 'thinking-terminal', model, reasoningEffort: 'medium',
    } as any);
    expect(args.indexOf('--model') + 1).toBeGreaterThan(0);
    expect(args[args.indexOf('--model') + 1]).toBe(model);
    expect(args).not.toContain('--effort');
  });

  it.each(DISALLOWED_EFFORT_MODELS)('ACP buildArgs never forwards --effort for %s even with a stale level', model => {
    const args = createAntigravityAcpAdapter('/bin/true').buildArgs({
      sessionId: 'thinking-acp', model, reasoningEffort: 'high',
    } as any);
    expect(args[args.indexOf('--model') + 1]).toBe(model);
    expect(args).not.toContain('--effort');
  });

  it('keeps --effort on both transports for unsuffixed effort-capable base models', () => {
    const model = 'gemini-4-neon';
    const terminalArgs = createAntigravityAdapter('/usr/local/bin/agy').buildArgs({
      sessionId: 'base-terminal', model, reasoningEffort: 'high',
    } as any);
    expect(terminalArgs.slice(terminalArgs.indexOf('--effort'), terminalArgs.indexOf('--effort') + 2)).toEqual(['--effort', 'high']);
    const acpArgs = createAntigravityAcpAdapter('/bin/true').buildArgs({
      sessionId: 'base-acp', model, reasoningEffort: 'high',
    } as any);
    expect(acpArgs.slice(acpArgs.indexOf('--effort'), acpArgs.indexOf('--effort') + 2)).toEqual(['--effort', 'high']);
  });

  it('the restart null tri-state clears the worker snapshot before argv is built', () => {
    // Full chain for the /restart retention bug: latestPinEffortForRespawn emits
    // reasoningEffort: null, applyWorkerLaunchModel maps null to undefined, and
    // the argv builder then has no level to emit.
    const snapshot: { model?: string; reasoningEffort?: string } = {
      model: 'gemini-3.1-pro-low-thinking', reasoningEffort: 'medium',
    };
    applyWorkerLaunchModel(snapshot, { model: 'gemini-3.1-pro-low-thinking', reasoningEffort: null });
    expect(snapshot.reasoningEffort).toBeUndefined();
    const terminalArgs = createAntigravityAdapter('/usr/local/bin/agy').buildArgs({
      sessionId: 'chain-terminal', model: snapshot.model, reasoningEffort: snapshot.reasoningEffort,
    } as any);
    expect(terminalArgs).not.toContain('--effort');
    const acpArgs = createAntigravityAcpAdapter('/bin/true').buildArgs({
      sessionId: 'chain-acp', model: snapshot.model, reasoningEffort: snapshot.reasoningEffort,
    } as any);
    expect(acpArgs).not.toContain('--effort');
  });

  it('never forwards an out-of-table legacy level (xhigh/max/ultra) on a base model', () => {
    // Antigravity's verified standalone set is low/medium/high; an old persisted
    // ultra must not reach the ACP runner's thought_level config validation.
    for (const effort of ['xhigh', 'max', 'ultra']) {
      const terminalArgs = createAntigravityAdapter('/usr/local/bin/agy').buildArgs({
        sessionId: 'bad-terminal', model: 'gemini-4-neon', reasoningEffort: effort,
      } as any);
      expect(terminalArgs).not.toContain('--effort');
      const acpArgs = createAntigravityAcpAdapter('/bin/true').buildArgs({
        sessionId: 'bad-acp', model: 'gemini-4-neon', reasoningEffort: effort,
      } as any);
      expect(acpArgs).not.toContain('--effort');
    }
  });
});
