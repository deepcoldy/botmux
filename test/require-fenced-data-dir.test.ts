/**
 * The data-dir fence guard must keep rejecting a SESSION_DATA_DIR outside the
 * published fence root, regardless of how a test arrived at that path. This is
 * the security boundary behind the Bun batch pollution failure: the guard is
 * evaluated at import time by every fs-mocking test.
 */
import { describe, expect, it } from 'vitest';
import {
  fencedTestDataDirProblem,
  isInsideDir,
} from './helpers/require-fenced-data-dir.js';

describe('require-fenced-data-dir boundary', () => {
  const fenceRoot = process.env.__TEST_DATA_DIR_FENCE;

  it('recognises paths strictly inside the fence root', () => {
    expect(fenceRoot).toBeTruthy();
    expect(isInsideDir(`${fenceRoot}/data`, fenceRoot)).toBe(true);
    expect(isInsideDir(`${fenceRoot}/tmp/botmux-x`, fenceRoot)).toBe(true);
    // The root itself is not "strictly inside".
    expect(isInsideDir(fenceRoot, fenceRoot)).toBe(false);
  });

  it('rejects a sibling directory of the fence root (the batch pollution shape)', () => {
    const sibling = `${fenceRoot}-adopt-guard`;
    const env = {
      __TEST_DATA_DIR_FENCE: fenceRoot,
      SESSION_DATA_DIR: sibling,
    };
    const problem = fencedTestDataDirProblem(env as NodeJS.ProcessEnv);
    expect(problem).toMatch(/refusing to run: data-dir fence not active/);
    expect(problem).toContain(fenceRoot!);
    expect(problem).toContain(sibling);
  });

  it('rejects when the fence was never installed', () => {
    const problem = fencedTestDataDirProblem({ SESSION_DATA_DIR: '/tmp/botmux-data' });
    expect(problem).toMatch(/__TEST_DATA_DIR_FENCE=<unset>/);
  });

  it('accepts the managed data dir published by the real fence', () => {
    const problem = fencedTestDataDirProblem(process.env);
    expect(problem).toBeUndefined();
  });
});
