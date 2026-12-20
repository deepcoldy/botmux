import { describe, expect, it } from 'vitest';
import { e2eWorkerAdmissionEnv } from './e2e-browser/e2e-daemon-env.js';
import {
  WORKER_MEMORY_ADMISSION_ENABLED_ENV,
  WORKER_MIN_AVAILABLE_MEMORY_MIB_ENV,
  evaluateWorkerAdmission,
  parseWorkerAdmissionEnv,
  resolveWorkerAdmissionConfig,
  resolveWorkerPressurePolicy,
  type HostMemoryPressure,
} from '../src/core/worker-budget.js';

describe('E2E daemon memory-admission env', () => {
  it('disables the reserve gate by default for harness daemons', () => {
    expect(e2eWorkerAdmissionEnv({})).toEqual({
      [WORKER_MEMORY_ADMISSION_ENABLED_ENV]: 'false',
    });
  });

  it('respects an explicit outer enabled value instead of forcing false', () => {
    const env = { [WORKER_MEMORY_ADMISSION_ENABLED_ENV]: 'true' };
    expect(e2eWorkerAdmissionEnv(env)).toEqual({
      [WORKER_MEMORY_ADMISSION_ENABLED_ENV]: 'true',
    });
  });

  it('keeps an explicit reserve and turns admission on when only the reserve is set', () => {
    const env = { [WORKER_MIN_AVAILABLE_MEMORY_MIB_ENV]: '512' };
    expect(e2eWorkerAdmissionEnv(env)).toEqual({
      [WORKER_MEMORY_ADMISSION_ENABLED_ENV]: 'true',
      [WORKER_MIN_AVAILABLE_MEMORY_MIB_ENV]: '512',
    });
  });

  it('passes both knobs through when the operator sets them', () => {
    const env = {
      [WORKER_MEMORY_ADMISSION_ENABLED_ENV]: '1',
      [WORKER_MIN_AVAILABLE_MEMORY_MIB_ENV]: '256',
    };
    expect(e2eWorkerAdmissionEnv(env)).toEqual({
      [WORKER_MEMORY_ADMISSION_ENABLED_ENV]: '1',
      [WORKER_MIN_AVAILABLE_MEMORY_MIB_ENV]: '256',
    });
  });
});

describe('worker admission env overrides', () => {
  it('parses truthy/falsy spellings and MiB reserves', () => {
    expect(parseWorkerAdmissionEnv({ [WORKER_MEMORY_ADMISSION_ENABLED_ENV]: 'YES' })).toEqual({
      memoryAdmissionEnabled: true,
    });
    expect(parseWorkerAdmissionEnv({ [WORKER_MEMORY_ADMISSION_ENABLED_ENV]: 'off' })).toEqual({
      memoryAdmissionEnabled: false,
    });
    expect(parseWorkerAdmissionEnv({ [WORKER_MIN_AVAILABLE_MEMORY_MIB_ENV]: '1024' })).toEqual({
      minAvailableMemoryBytes: 1024 * 1024 * 1024,
    });
  });

  it('leaves config untouched when no env knobs are set (production default)', () => {
    const fileConfig = { minAvailableMemoryBytes: 2 * 1024 ** 3 };
    expect(resolveWorkerAdmissionConfig(fileConfig, {})).toBe(fileConfig);
    expect(resolveWorkerAdmissionConfig(undefined, {})).toBeUndefined();
    expect(resolveWorkerPressurePolicy(undefined, 16 * 1024 ** 3).minAvailableMemoryBytes)
      .toBe(4 * 1024 ** 3);
  });

  it('overlays env over file config per key without dropping other fields', () => {
    const merged = resolveWorkerAdmissionConfig(
      { maxMemoryFullAvg10: 7, minAvailableMemoryBytes: 4 * 1024 ** 3 },
      { [WORKER_MIN_AVAILABLE_MEMORY_MIB_ENV]: '256' },
    );
    expect(merged).toMatchObject({
      maxMemoryFullAvg10: 7,
      minAvailableMemoryBytes: 256 * 1024 * 1024,
    });
  });

  it('fixes the 16 GiB CI false-block: 1.8 GiB available is admitted with the harness override', () => {
    const GIB = 1024 ** 3;
    // ubuntu-latest reports ~15.6 GiB total; the default formula yields the
    // exact 3.9 GiB reserve from run 50034833484.
    const runnerTotal = Math.round(15.6 * GIB);
    const defaultPolicy = resolveWorkerPressurePolicy(undefined, runnerTotal);
    expect(defaultPolicy.minAvailableMemoryBytes).toBe(Math.ceil(runnerTotal * 0.25));
    expect(defaultPolicy.minAvailableMemoryBytes / GIB).toBeCloseTo(3.9, 1);

    const pressure: HostMemoryPressure = {
      totalMemoryBytes: runnerTotal,
      totalMemorySource: 'host',
      availableMemoryBytes: Math.round(1.8 * GIB),
      availableMemorySource: 'host',
      memoryFullAvg10Source: 'unavailable',
      warnings: [],
    };
    const blocked = evaluateWorkerAdmission(pressure, undefined);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reasons.join(' ')).toMatch(/below the reserved 3\.9 GiB/);

    const harnessConfig = resolveWorkerAdmissionConfig(undefined, {
      [WORKER_MEMORY_ADMISSION_ENABLED_ENV]: 'false',
    });
    expect(evaluateWorkerAdmission(pressure, harnessConfig).allowed).toBe(true);
  });

  it('rejects invalid env values instead of silently changing admission', () => {
    expect(() => parseWorkerAdmissionEnv({ [WORKER_MEMORY_ADMISSION_ENABLED_ENV]: 'maybe' }))
      .toThrow(/BOTMUX_WORKER_MEMORY_ADMISSION_ENABLED/);
    expect(() => parseWorkerAdmissionEnv({ [WORKER_MIN_AVAILABLE_MEMORY_MIB_ENV]: '0' }))
      .toThrow(/BOTMUX_WORKER_MIN_AVAILABLE_MEMORY_MIB/);
    expect(() => parseWorkerAdmissionEnv({ [WORKER_MIN_AVAILABLE_MEMORY_MIB_ENV]: '1.5' }))
      .toThrow(/BOTMUX_WORKER_MIN_AVAILABLE_MEMORY_MIB/);
  });

  it('rejects a MiB value whose byte product exceeds the safe-integer range', () => {
    // 8589934592 MiB * 1024^2 === 2^53, which is not a safe integer.
    expect(() => parseWorkerAdmissionEnv({ [WORKER_MIN_AVAILABLE_MEMORY_MIB_ENV]: '8589934592' }))
      .toThrow(/too large|safe integer/i);
    // A normal large-but-safe value still converts exactly.
    const parsed = parseWorkerAdmissionEnv({ [WORKER_MIN_AVAILABLE_MEMORY_MIB_ENV]: '1024' });
    expect(parsed.minAvailableMemoryBytes).toBe(1024 * 1024 * 1024);
  });
});
