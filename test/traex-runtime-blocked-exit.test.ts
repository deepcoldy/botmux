import { describe, expect, it } from 'vitest';

import {
  WORKER_EXIT_RUNTIME_RETIRED,
  WORKER_EXIT_TRAEX_RUNTIME_BLOCKED,
} from '../src/core/retired-runtime-exit.js';
import { classifyTraexRuntimeExit, traexRuntimeDeferredNoticeKey } from '../src/core/traex-runtime-exit.js';

describe('TRAE runtime blocked exit', () => {
  it('never auto-starts a successor for a bounded gate timeout', () => {
    expect(classifyTraexRuntimeExit(WORKER_EXIT_TRAEX_RUNTIME_BLOCKED)).toEqual({
      deliberate: true,
      blocked: true,
      autoSuccessor: false,
    });
  });

  it('keeps runtime retirement as the only auto-successor exit', () => {
    expect(classifyTraexRuntimeExit(WORKER_EXIT_RUNTIME_RETIRED)).toEqual({
      deliberate: true,
      blocked: false,
      autoSuccessor: true,
    });
    expect(classifyTraexRuntimeExit(1)).toEqual({
      deliberate: false,
      blocked: false,
      autoSuccessor: false,
    });
  });

  it('dedupes the terminal notice across worker generations', () => {
    const detail = 'requested content bbbbbbbbbbbb; content aaaaaaaaaaaa (running, pid 1, session s)';
    // No worker generation in the key: a respawn hitting the same blocker
    // reuses the same key and therefore sends no second notice.
    expect(traexRuntimeDeferredNoticeKey(detail)).toBe(traexRuntimeDeferredNoticeKey(detail));
    expect(traexRuntimeDeferredNoticeKey(detail)).not.toBe(traexRuntimeDeferredNoticeKey(`${detail} (released)`));
  });
});
