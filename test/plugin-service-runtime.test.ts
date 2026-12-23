import { describe, expect, it } from 'vitest';
import { parseServiceShebang } from '../src/core/plugins/service-runtime.js';

describe('plugin service direct-runtime shebang parsing', () => {
  it.each([
    { line: '#!/usr/bin/env bun', command: 'bun', args: [] },
    { line: '#!/usr/bin/env -S bun --bun', command: 'bun', args: ['--bun'] },
    { line: '#!/usr/bin/env --split-string=bun --bun', command: 'bun', args: ['--bun'] },
    { line: '#!/opt/bun/bin/bun --bun', command: '/opt/bun/bin/bun', args: ['--bun'] },
  ])('recognizes an unambiguous Bun launcher: $line', ({ line, command, args }) => {
    expect(parseServiceShebang(line)).toEqual({ kind: 'bun', command, args });
  });

  it.each([
    '#!/usr/bin/env FOO=bar bun',
    '#!/usr/bin/env -u FOO bun',
    '#!/usr/bin/env -S "bun --bun"',
    '#!/usr/bin/env bun --env-file=/synthetic/private',
    '#!',
  ])('fails closed when the runtime or dotenv semantics are ambiguous: %s', line => {
    expect(parseServiceShebang(line).kind).toBe('unknown');
  });

  it('leaves native entries and non-Bun interpreters on the direct-exec path', () => {
    expect(parseServiceShebang('\x7fELF').kind).toBe('other');
    expect(parseServiceShebang('#!/usr/bin/env python3').kind).toBe('other');
    expect(parseServiceShebang('#!/bin/sh').kind).toBe('other');
  });
});
