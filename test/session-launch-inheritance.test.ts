import { describe, expect, it } from 'vitest';
import type { Session } from '../src/types.js';
import { protectedResultEgressPolicy, requiresResultIsolation } from '../src/core/plugins/mcp/result-egress-policy.js';
import { inheritSessionLaunchConfiguration } from '../src/core/session-launch-inheritance.js';

describe('inheritSessionLaunchConfiguration', () => {
  it('deeply snapshots protected tool lists independently for fork and recovery children', () => {
    const source = { sandbox: 'oncall', protectedResults: true,
      protectedResultTools: { 'data-plugin': ['query', 'export'], 'report-plugin': ['summarize'] } } as Session;
    const fork = {} as Session; const recovery = {} as Session;
    inheritSessionLaunchConfiguration(source, fork); inheritSessionLaunchConfiguration(source, recovery);
    const expected = structuredClone(source.protectedResultTools);
    source.protectedResultTools!['data-plugin'].push('new_live_tool');
    source.protectedResultTools!['other-plugin'] = ['other'];
    expect(fork.protectedResultTools).toEqual(expected);
    expect(recovery.protectedResultTools).toEqual(expected);
    fork.protectedResultTools!['data-plugin'].push('fork_only');
    expect(recovery.protectedResultTools).toEqual(expected);
    expect(source.protectedResultTools!['data-plugin']).not.toContain('fork_only');
  });
  it('freezes custom tool isolation through the real independent-child launch posture', async () => {
    const { cloneIndependentLaunchPosture } = await import('../src/daemon.js');
    const source = { sandbox: true, protectedResults: true,
      protectedResultTools: { 'report-plugin': ['report'] } } as Session;
    const child = {} as Session;
    cloneIndependentLaunchPosture(source, child);
    source.protectedResultTools!['report-plugin']!.push('later_live_tool');
    expect(child.protectedResultTools).toEqual({ 'report-plugin': ['report'] });
    const policy = protectedResultEgressPolicy(true, child.protectedResultTools)!;
    expect(requiresResultIsolation(policy, 'report-plugin', 'report')).toBe(true);
    expect(requiresResultIsolation(policy, 'report-plugin', 'later_live_tool')).toBe(false);
    expect(requiresResultIsolation(policy, 'data-mcp', 'run_query_for_user')).toBe(true);
  });

  it('carries the protected-results isolation flag into fork and recovery sessions', () => {
    const source = {
      sandbox: 'oncall',
      sandboxWithholdBotSecret: true,
      protectedResults: true,
    } as Session;
    const target = {} as Session;
    inheritSessionLaunchConfiguration(source, target);
    expect(target.sandbox).toBe('oncall');
    expect(target.sandboxWithholdBotSecret).toBe(true);
    expect(target.protectedResults).toBe(true);
  });

  it('carries strict cold-start proof into native fork and clean recovery children', () => {
    const source = {
      sandbox: 'oncall', bytecloudBrokerStrict: true, bytecloudBrokerColdStart: true,
    } as Session;
    const fork = { cliSessionId: 'native-source' } as Session;
    inheritSessionLaunchConfiguration(source, fork);
    expect(fork.bytecloudBrokerStrict).toBe(true);
    expect(fork.bytecloudBrokerColdStart).toBe(true);
    const coldStartGuardRejects = !fork.bytecloudBrokerColdStart
      && !!(fork.workerGeneration || fork.cliSessionId || fork.adoptedFrom);
    expect(coldStartGuardRejects).toBe(false);

    const recovery = {} as Session;
    inheritSessionLaunchConfiguration(source, recovery);
    expect(recovery.bytecloudBrokerStrict).toBe(true);
    expect(recovery.bytecloudBrokerColdStart).toBe(true);
  });

  it('does not synthesize protection on an ordinary session', () => {
    const target = {} as Session;
    inheritSessionLaunchConfiguration({ sandbox: 'oncall' } as Session, target);
    expect(target.protectedResults).toBeUndefined();
  });

  it('carries the per-session Advisor choice into fork/recovery children but not the runtime launch report', () => {
    const choice = { mode: 'off' as const, setAt: '2026-12-10T00:00:00.000Z', setBy: 'ou_a' };
    const source = { claudeAdvisor: choice, claudeAdvisorLaunch: 'off' } as unknown as Session;
    const fork = {} as Session;
    const recovery = {} as Session;
    inheritSessionLaunchConfiguration(source, fork);
    inheritSessionLaunchConfiguration(source, recovery);
    // Deep copy, not a shared reference.
    expect(fork.claudeAdvisor).toEqual(choice);
    expect(recovery.claudeAdvisor).toEqual(choice);
    expect(fork.claudeAdvisor).not.toBe(source.claudeAdvisor);
    (fork.claudeAdvisor as { setBy?: string }).setBy = 'mutated';
    expect(source.claudeAdvisor?.setBy).toBe('ou_a');
    // The report describes the source process and must be re-reported by the child.
    expect(fork.claudeAdvisorLaunch).toBeUndefined();
    expect(recovery.claudeAdvisorLaunch).toBeUndefined();
  });
});
