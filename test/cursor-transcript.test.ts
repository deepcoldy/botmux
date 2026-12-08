import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { isBridgeNothingToSendFinal, bridgePostText, shouldSuppressBridgeEmit } from '../src/services/bridge-fallback-gate.js';
import { closeSync, openSync, mkdtempSync, writeFileSync, appendFileSync, rmSync, statSync, mkdirSync, unlinkSync, readFileSync, truncateSync, existsSync, symlinkSync, utimesSync, renameSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  appendCursorInputMarker,
  applyCursorOpeningPromptMarker,
  createCursorInputMarker,
  createCursorOpeningPromptMarker,
  cursorBridgeSpec,
  cursorOpeningBridgeMarkInput,
  prepareCursorManagedWrite,
} from '../src/adapters/cli/cursor.js';
import {
  baselineCursorTranscript,
  drainCursorTranscript,
  cursorChatIdFromStoreDbPath,
  cursorChatIdFromTranscriptPath,
  cursorProjectSlug,
  findCursorChatBySessionMarker,
  findCursorChatIdByPid,
  findCursorTranscriptByChatId,
  findCursorTranscriptByPid,
  unwrapCursorUserInput,
} from '../src/services/cursor-transcript.js';
import { readCursorInputMarker } from '../src/services/codex-transcript.js';
import { baselineJsonlCursor } from '../src/services/jsonl-cursor.js';
import { CodexBridgeQueue, CURSOR_BUSY_REFRESH_MAX_MS, STRUCTURED_SUBMIT_START_GRACE_MS } from '../src/services/codex-bridge-queue.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

let dir: string;
let path: string;

function line(obj: any): string {
  return JSON.stringify(obj) + '\n';
}

function userMsg(text: string) {
  return { role: 'user', message: { content: [{ type: 'text', text }] } };
}

/** An intermediate assistant step: narration text paired with a tool call. */
function assistantStep(text: string, tool = 'Shell') {
  return {
    role: 'assistant',
    message: { content: [{ type: 'text', text }, { type: 'tool_use', name: tool, input: {} }] },
  };
}

/** A terminal assistant turn: text only, no tool_use. */
function assistantFinal(text: string) {
  return { role: 'assistant', message: { content: [{ type: 'text', text }] } };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cursor-transcript-'));
  path = join(dir, 'chat.jsonl');
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('cursorChatIdFromStoreDbPath', () => {
  const chatId = 'c8c78608-0eef-4930-8007-c41ba71ba05d';

  it('extracts the chatId from a canonical store.db path', () => {
    expect(cursorChatIdFromStoreDbPath(
      `/home/u/.cursor/chats/410dba680c6b451fb276f0d01c358e81/${chatId}/store.db`,
    )).toBe(chatId);
  });

  it('matches the -wal / -shm sidecar files SQLite keeps open', () => {
    expect(cursorChatIdFromStoreDbPath(
      `/home/u/.cursor/chats/hash/${chatId}/store.db-wal`,
    )).toBe(chatId);
    expect(cursorChatIdFromStoreDbPath(
      `/home/u/.cursor/chats/hash/${chatId}/store.db-shm`,
    )).toBe(chatId);
  });

  it('returns undefined for unrelated paths', () => {
    expect(cursorChatIdFromStoreDbPath('/var/log/syslog')).toBeUndefined();
    expect(cursorChatIdFromStoreDbPath('/home/u/.cursor/projects/foo/repo.json')).toBeUndefined();
    // Right shape but not under .cursor/chats — reject to avoid false positives.
    expect(cursorChatIdFromStoreDbPath(`/tmp/chats/h/${chatId}/store.db`)).toBeUndefined();
  });
});

describe('Cursor opening spawn marker', () => {
  const base = { cliId: 'cursor', prompt: 'opening', promptInjection: 'all' };

  it('mints distinct nonces only for fresh botmux-owned Cursor opening prompts', () => {
    const first = createCursorOpeningPromptMarker(base);
    const second = createCursorOpeningPromptMarker(base);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect(readCursorInputMarker(`opening\n${first}`)).toBe(first);
    for (const override of [
      { cliId: 'codex' }, { prompt: undefined }, { promptInjection: 'none' },
      { adoptMode: true }, { resume: true }, { reattach: true },
    ]) expect(createCursorOpeningPromptMarker({ ...base, ...override })).toBeUndefined();
  });

  it('marks argv and queued transports identically without changing logical content', () => {
    const marker = createCursorInputMarker();
    const marked = applyCursorOpeningPromptMarker({
      argvPrompt: 'argv opening', queuedContent: 'queued opening', logicalContent: 'logical opening',
    }, marker);
    expect(readCursorInputMarker(marked.argvPrompt!)).toBe(marker);
    expect(readCursorInputMarker(marked.queuedContent!)).toBe(marker);
    expect(marked.logicalContent).toBe('logical opening');
  });

  it('reuses the opening nonce at the managed write edge without double-appending it', () => {
    const marker = createCursorInputMarker();
    const opening = appendCursorInputMarker('opening', marker);
    const reused = prepareCursorManagedWrite({ content: opening, eligible: true, currentSpawnMarker: marker });
    expect(reused).toEqual({ content: opening, marker });

    const followUp = prepareCursorManagedWrite({ content: 'follow up', eligible: true, currentSpawnMarker: marker });
    expect(followUp.marker).toBeDefined();
    expect(followUp.marker).not.toBe(marker);
    expect(readCursorInputMarker(followUp.content)).toBe(followUp.marker);
    expect(prepareCursorManagedWrite({ content: opening, eligible: false, currentSpawnMarker: marker }))
      .toEqual({ content: opening });
  });
});

describe('cursor chat discovery without a readable fd table', () => {
  const sessionId = '0abd9031-96ef-4cda-8095-1ea4e27df20e';
  const chatId = 'beee2392-461e-4fc1-b0ae-8a58c4f517fb';
  const otherChatId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const thirdChatId = 'cccccccc-dddd-4eee-8fff-000000000001';
  const spawnMarker = '<botmux_routing>botmux_input_id: 00000000000000000000000000000001</botmux_routing>';
  const previousSpawnMarker = '<botmux_routing>botmux_input_id: 00000000000000000000000000000002</botmux_routing>';
  const options = { spawnMarker };

  function opening(marker = spawnMarker, sid = sessionId): string {
    return line(userMsg(`hello\n<session_id>${sid}</session_id>\n${marker}`));
  }

  function fixture() {
    const projects = join(dir, 'projects');
    const cwd = join(dir, 'cwd');
    mkdirSync(cwd);
    return { projects, cwd };
  }

  it('reads the chat id from an agent-transcript path', () => {
    const transcript = `/home/u/.cursor/projects/slug/agent-transcripts/${chatId}/${chatId}.jsonl`;
    expect(cursorChatIdFromTranscriptPath(transcript)).toBe(chatId);
    expect(cursorChatIdFromTranscriptPath(`/tmp/${chatId}.jsonl`)).toBeUndefined();
    expect(cursorChatIdFromTranscriptPath(
      `/home/u/.cursor/projects/slug/agent-transcripts/${chatId}/other.jsonl`,
    )).toBeUndefined();
  });

  it('names the project slug from the real cwd', () => {
    const root = mkdtempSync(join(dir, 'slug-'));
    const real = join(root, 'real-cwd');
    mkdirSync(real);
    const link = join(root, 'link-cwd');
    symlinkSync(real, link);
    expect(cursorProjectSlug(link)).toBe(cursorProjectSlug(real));
    expect(cursorProjectSlug(real)).toBe(resolve(real).replace(/^\/+/, '').replaceAll('/', '-'));
  });

  it('applies Cursor full slug normalization to dots, underscores, spaces and non-ASCII', () => {
    // Independent oracle: the normalization shipped in cursor-agent's
    // workspace-paths (`s(e)`): every non-[a-zA-Z0-9] char -> '-', collapse
    // runs, trim leading/trailing '-', case preserved. Expected strings are
    // written literally, not derived from cursorProjectSlug.
    expect(cursorProjectSlug('/data00/home/boming.zhang/botmux-cursor'))
      .toBe('data00-home-boming-zhang-botmux-cursor');
    expect(cursorProjectSlug('/Users/Name/Application Support/Cursor Workspace'))
      .toBe('Users-Name-Application-Support-Cursor-Workspace');
    expect(cursorProjectSlug('/proj/my_project_v2')).toBe('proj-my-project-v2');
    expect(cursorProjectSlug('/A.B__C  D')).toBe('A-B-C-D');
    expect(cursorProjectSlug('/tmp/café-项目')).toBe('tmp-caf');
  });

  it('finds the opening transcript under the Cursor slug of a dot-containing cwd', () => {
    const projects = join(dir, 'projects');
    const cwd = '/data00/home/boming.zhang/botmux-cursor';
    // Directory name hardcoded from Cursor's own rule (the SUT must map cwd here).
    const slugDir = join(projects, 'data00-home-boming-zhang-botmux-cursor', 'agent-transcripts', chatId);
    mkdirSync(slugDir, { recursive: true });
    const transcript = join(slugDir, `${chatId}.jsonl`);
    writeFileSync(transcript, opening());
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, options)).toEqual({ chatId, path: transcript });
  });

  function writeTranscript(projects: string, cwd: string, id: string, body: string): string {
    const folder = join(projects, cursorProjectSlug(cwd), 'agent-transcripts', id);
    mkdirSync(folder, { recursive: true });
    const transcript = join(folder, `${id}.jsonl`);
    writeFileSync(transcript, body);
    return transcript;
  }

  it('matches the unique opening user record and requires a spawn credential', () => {
    const { projects, cwd } = fixture();
    const transcript = writeTranscript(projects, cwd, chatId, opening());
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, options)).toEqual({ chatId, path: transcript });
    expect(findCursorChatBySessionMarker(sessionId.toUpperCase(), cwd, projects, options)?.chatId).toBe(chatId);
    expect(findCursorChatBySessionMarker('not-a-uuid', cwd, projects, options)).toBeUndefined();
    expect(findCursorChatBySessionMarker('ffffffff-1111-4222-8333-444455556666', cwd, projects, options)).toBeUndefined();
    // Runtime callers cannot re-enable the old unfenced fallback by omitting options.
    expect((findCursorChatBySessionMarker as any)(sessionId, cwd, projects)).toBeUndefined();

    writeTranscript(projects, cwd, chatId, line(userMsg(`<session_id>${sessionId}</session_id>\\\n${spawnMarker}`)));
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, options)?.chatId).toBe(chatId);
  });

  it('rejects markers quoted by assistant text or appearing only after the first user record', () => {
    const { projects, cwd } = fixture();
    writeTranscript(projects, cwd, chatId, line({ role: 'assistant', message: { content: [{ type: 'text', text: `<session_id>${sessionId}</session_id>\n${spawnMarker}` }] } }));
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, options)).toBeUndefined();

    writeTranscript(projects, cwd, chatId, `${line(userMsg('unrelated first input'))}\n${opening()}`);
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, options)).toBeUndefined();
  });

  it('refuses two transcripts that carry the same current spawn marker', () => {
    const { projects, cwd } = fixture();
    writeTranscript(projects, cwd, chatId, opening());
    writeTranscript(projects, cwd, otherChatId, opening());
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, options)).toBeUndefined();
  });

  it('ignores an opening marker past the first 256KB', () => {
    const { projects, cwd } = fixture();
    const body = line(userMsg(`<session_id>${sessionId}</session_id>\n${'x'.repeat(256 * 1024)}\n${spawnMarker}`));
    writeTranscript(projects, cwd, chatId, body);
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, options)).toBeUndefined();
  });

  it('rejects a previous spawn nonce even inside the former two-second margin', () => {
    const { projects, cwd } = fixture();
    const transcript = writeTranscript(projects, cwd, chatId, opening(previousSpawnMarker));
    const when = new Date(Date.now() - 100);
    utimesSync(transcript, when, when);
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, options)).toBeUndefined();
  });

  it('accepts the current spawn nonce regardless of a late async observer arm', () => {
    const { projects, cwd } = fixture();
    const transcript = writeTranscript(projects, cwd, chatId, opening());
    const when = new Date(Date.now() - 2_500);
    utimesSync(transcript, when, when);
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, options)).toEqual({ chatId, path: transcript });
  });

  it('binds only the current nonce when old and new opening transcripts coexist', () => {
    const { projects, cwd } = fixture();
    writeTranscript(projects, cwd, chatId, opening(previousSpawnMarker));
    const freshPath = writeTranscript(projects, cwd, otherChatId, opening());
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, options)).toEqual({ chatId: otherChatId, path: freshPath });
  });

  it('re-reads inside the coarse-timestamp grace before trusting cached metadata', () => {
    const { projects, cwd } = fixture();
    const transcript = writeTranscript(projects, cwd, chatId, opening(previousSpawnMarker));
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const when = new Date(now);
    utimesSync(transcript, when, when);
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, { spawnMarker: previousSpawnMarker })?.chatId).toBe(chatId);

    writeFileSync(transcript, opening());
    utimesSync(transcript, when, when);
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, options)).toEqual({ chatId, path: transcript });
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, { spawnMarker: previousSpawnMarker })).toBeUndefined();
  });

  it('detects a same-inode, same-size, same-mtime rewrite through ctime', async () => {
    const { projects, cwd } = fixture();
    const transcript = writeTranscript(projects, cwd, chatId, opening(previousSpawnMarker));
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const initialWhen = new Date(now);
    utimesSync(transcript, initialWhen, initialWhen);
    const original = statSync(transcript);
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, { spawnMarker: previousSpawnMarker })?.chatId).toBe(chatId);

    clock.mockReturnValue(now + 3_000);
    // Advance the REAL filesystem clock too; mocking Date.now only expires the
    // cache grace and cannot manufacture a different ctime for this identity test.
    for (let attempt = 0; attempt < 20; attempt++) {
      writeFileSync(transcript, opening());
      utimesSync(transcript, new Date(original.atimeMs), new Date(original.mtimeMs));
      if (statSync(transcript).ctimeMs !== original.ctimeMs) break;
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    expect(statSync(transcript).ctimeMs).not.toBe(original.ctimeMs);
    expect(statSync(transcript).ino).toBe(original.ino);
    expect(statSync(transcript).size).toBe(original.size);
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, options)).toEqual({ chatId, path: transcript });
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, { spawnMarker: previousSpawnMarker })).toBeUndefined();
  });

  it('detects a same-size, same-mtime replacement with a different inode', () => {
    const { projects, cwd } = fixture();
    const transcript = writeTranscript(projects, cwd, chatId, opening(previousSpawnMarker));
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const initialWhen = new Date(now);
    utimesSync(transcript, initialWhen, initialWhen);
    const original = statSync(transcript);
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, { spawnMarker: previousSpawnMarker })?.chatId).toBe(chatId);

    clock.mockReturnValue(now + 3_000);
    const replacement = `${transcript}.replacement`;
    writeFileSync(replacement, opening());
    utimesSync(replacement, new Date(original.atimeMs), new Date(original.mtimeMs));
    renameSync(replacement, transcript);
    expect(statSync(transcript).ino).not.toBe(original.ino);
    expect(statSync(transcript).size).toBe(original.size);
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, options)).toEqual({ chatId, path: transcript });
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, { spawnMarker: previousSpawnMarker })).toBeUndefined();
  });

  it('refuses two current-generation marker matches even when a stale third exists', () => {
    const { projects, cwd } = fixture();
    writeTranscript(projects, cwd, chatId, opening(previousSpawnMarker));
    writeTranscript(projects, cwd, otherChatId, opening());
    writeTranscript(projects, cwd, thirdChatId, opening());
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, options)).toBeUndefined();
  });

  it('recovers from a read error after a same-size, same-mtime path replacement', () => {
    const { projects, cwd } = fixture();
    const folder = join(projects, cursorProjectSlug(cwd), 'agent-transcripts', chatId);
    mkdirSync(folder, { recursive: true });
    const transcript = join(folder, `${chatId}.jsonl`);
    mkdirSync(transcript);
    const body = opening();
    let padding = 0;
    while (statSync(transcript).size < Buffer.byteLength(body)) {
      writeFileSync(join(transcript, `pad-${padding++}`), 'x');
    }
    const when = new Date(Date.now());
    utimesSync(transcript, when, when);
    const old = statSync(transcript);
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, options)).toBeUndefined();

    rmSync(transcript, { recursive: true });
    writeFileSync(transcript, body.padEnd(old.size, ' '));
    utimesSync(transcript, when, when);
    expect(statSync(transcript).size).toBe(old.size);
    expect(statSync(transcript).mtimeMs).toBe(old.mtimeMs);
    expect(findCursorChatBySessionMarker(sessionId, cwd, projects, options)).toEqual({ chatId, path: transcript });
  });
});

describe('findCursorTranscriptByChatId', () => {
  it('locates <slug>/agent-transcripts/<chatId>/<chatId>.jsonl under projects root', () => {
    const chatId = 'c8c78608-0eef-4930-8007-c41ba71ba05d';
    const projectsRoot = join(dir, 'projects');
    const slugDir = join(projectsRoot, 'data00-home-u-code-proj', 'agent-transcripts', chatId);
    mkdirSync(slugDir, { recursive: true });
    const jsonl = join(slugDir, `${chatId}.jsonl`);
    writeFileSync(jsonl, '');
    expect(findCursorTranscriptByChatId(chatId, projectsRoot)).toBe(jsonl);
  });

  it('returns undefined when the chatId has no transcript', () => {
    const projectsRoot = join(dir, 'projects');
    mkdirSync(projectsRoot, { recursive: true });
    expect(findCursorTranscriptByChatId('00000000-0000-0000-0000-000000000000', projectsRoot)).toBeUndefined();
  });

  it('returns undefined when the projects root is missing', () => {
    expect(findCursorTranscriptByChatId('x', join(dir, 'nope'))).toBeUndefined();
  });
});

describe('findCursorChatIdByPid', () => {
  const chatA = 'c8c78608-0eef-4930-8007-c41ba71ba05d';
  const chatB = '331a727b-acab-4f8d-8f92-c5b925241747';

  function storePath(project: string, chatId: string): string {
    return join(dir, '.cursor', 'chats', project, chatId, 'store.db');
  }

  function withOpenFiles<T>(files: string[], probe: () => T): T {
    const fds: number[] = [];
    try {
      for (const file of files) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, '');
        fds.push(openSync(file, 'r'));
      }
      return probe();
    } finally {
      for (const fd of fds) closeSync(fd);
    }
  }

  function probeOpenFiles(...files: string[]): string | undefined {
    return withOpenFiles(files, () => findCursorChatIdByPid(process.pid));
  }

  it('counts a database and its SQLite sidecars as one store', () => {
    const store = storePath('project', chatA);
    expect(probeOpenFiles(store, `${store}-wal`, `${store}-shm`)).toBe(chatA);
    expect(probeOpenFiles(`${store}-wal`)).toBe(chatA);
  });

  it('leaves two different open chats unresolved in either descriptor order', () => {
    const first = storePath('first-project', chatA);
    const second = `${storePath('second-project', chatB)}-shm`;
    expect(probeOpenFiles(first, second)).toBeUndefined();
    expect(probeOpenFiles(second, first)).toBeUndefined();
  });

  it('leaves two open stores with the same chat ID unresolved', () => {
    expect(probeOpenFiles(storePath('first-project', chatA), storePath('second-project', chatA))).toBeUndefined();
  });

  it('preserves the unknown result if there is no matching descriptor', () => {
    expect(probeOpenFiles(path)).toBeUndefined();
    expect(findCursorChatIdByPid(0)).toBeUndefined();
  });

  it('only resolves a transcript for the single open store even when other transcripts exist', () => {
    const projectsRoot = join(dir, 'projects');
    const firstStore = storePath('first-project', chatA);
    const secondStore = storePath('second-project', chatB);
    const firstTranscript = join(projectsRoot, 'first-project', 'agent-transcripts', chatA, `${chatA}.jsonl`);
    const secondTranscript = join(projectsRoot, 'second-project', 'agent-transcripts', chatB, `${chatB}.jsonl`);
    for (const transcript of [firstTranscript, secondTranscript]) {
      mkdirSync(dirname(transcript), { recursive: true });
      writeFileSync(transcript, '');
    }
    const locate = () => findCursorTranscriptByPid(process.pid, projectsRoot);
    expect(withOpenFiles([firstStore], locate)).toEqual({ path: firstTranscript, chatId: chatA });
    expect(withOpenFiles([firstStore, secondStore], locate)).toBeUndefined();
    expect(locate()).toBeUndefined();
  });
});

describe('drainCursorTranscript', () => {
  it('returns empty for a missing file', () => {
    const r = drainCursorTranscript(join(dir, 'missing.jsonl'), 0);
    expect(r.events).toEqual([]);
    expect(r.newOffset).toBe(0);
  });

  it('keeps the offset when an existing mirror briefly disappears', () => {
    writeFileSync(path, line(userMsg('first')));
    const r1 = drainCursorTranscript(path, 0);
    unlinkSync(path);
    const r2 = drainCursorTranscript(path, r1.newOffset);
    expect(r2.events).toEqual([]);
    expect(r2.newOffset).toBe(r1.newOffset);
  });

  it('extracts user prompt + text-only assistant final', () => {
    writeFileSync(path, line(userMsg('say hi')) + line(assistantFinal('Hi! 👋')));
    const r = drainCursorTranscript(path, 0);
    expect(r.events).toHaveLength(2);
    expect(r.events[0]).toMatchObject({ kind: 'user', text: 'say hi' });
    expect(r.events[1]).toMatchObject({ kind: 'assistant_final', text: 'Hi! 👋' });
  });

  it('skips intermediate assistant steps that carry a tool_use block', () => {
    writeFileSync(path,
      line(userMsg('do work')) +
      line(assistantStep('let me look', 'Grep')) +
      line(assistantStep('now read', 'Read')) +
      line(assistantFinal('done')));
    const r = drainCursorTranscript(path, 0);
    expect(r.events.map(e => e.kind)).toEqual(['user', 'assistant_final']);
    expect(r.events[1].text).toBe('done');
  });

  it('distills a multi-turn conversation to discrete user/assistant_final pairs', () => {
    // Two full turns, each: user → several tool steps → one text-only final.
    // The bridge must see exactly the Codex-shaped 2-events-per-turn sequence.
    writeFileSync(path,
      line(userMsg('turn one')) +
      line(assistantStep('looking', 'Grep')) +
      line(assistantStep('reading', 'Read')) +
      line(assistantFinal('answer one')) +
      line(userMsg('turn two')) +
      line(assistantStep('digging', 'Shell')) +
      line(assistantFinal('answer two')));
    const r = drainCursorTranscript(path, 0);
    expect(r.events.map(e => ({ kind: e.kind, text: e.text }))).toEqual([
      { kind: 'user', text: 'turn one' },
      { kind: 'assistant_final', text: 'answer one' },
      { kind: 'user', text: 'turn two' },
      { kind: 'assistant_final', text: 'answer two' },
    ]);
  });

  it('emits nothing for an interrupted turn that never reached a text-only final', () => {
    // User asked, model ran a tool, then the process died — no terminator.
    writeFileSync(path, line(userMsg('do it')) + line(assistantStep('working', 'Shell')));
    const r = drainCursorTranscript(path, 0);
    expect(r.events.map(e => e.kind)).toEqual(['user']);
  });

  it('joins multiple text blocks of a final reply', () => {
    writeFileSync(path, line({
      role: 'assistant',
      message: { content: [{ type: 'text', text: 'part one' }, { type: 'text', text: 'part two' }] },
    }));
    const r = drainCursorTranscript(path, 0);
    expect(r.events).toHaveLength(1);
    expect(r.events[0].text).toBe('part one\npart two');
  });

  it('strips Cursor reasoning text appended to a text-only final reply', () => {
    writeFileSync(path, line(assistantFinal([
      'Hi, received.',
      '',
      '**Considering user response**',
      '',
      'This paragraph is internal reasoning from the Cursor transcript mirror.',
    ].join('\n'))));
    const r = drainCursorTranscript(path, 0);
    expect(r.events).toHaveLength(1);
    expect(r.events[0].text).toBe('Hi, received.');
  });

  it('strips Gemini/Cursor reasoning summaries appended after BOTMUX_NOTHING_TO_SEND so silence still suppresses', () => {
    const leakedFinals = [
      [
        'BOTMUX_NOTHING_TO_SEND',
        '',
        '**Delivering Final Adaptation**',
        '',
        'My latest progress has successfully delivered the final poster.',
      ].join('\n'),
      [
        'BOTMUX_NOTHING_TO_SEND',
        '',
        '**Examining Sent Lark Card**',
        '',
        "I'm reviewing the footer of a Sent Lark card.",
      ].join('\n'),
      [
        'BOTMUX_NOTHING_TO_SEND',
        '',
        '**Processing Intentual Kills**',
        '',
        "I'm reflecting on the recent intentional termination of a background process.",
      ].join('\n'),
      [
        'BOTMUX_NOTHING_TO_SEND',
        '',
        '**Discovered Key Insight**',
        '',
        "I've unearthed a significant detail in the transcript.",
      ].join('\r\n'),
      [
        'BOTMUX_NO_REPLY',
        '',
        '**Final Check**',
        '',
        'My latest progress is complete.',
      ].join('\n'),
    ];
    for (const raw of leakedFinals) {
      writeFileSync(path, line(assistantFinal(raw)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(isBridgeNothingToSendFinal(r.events[0].text)).toBe(true);
    }
  });

  it('strips reasoning summary joined across 2 or 3 text blocks after BOTMUX_NOTHING_TO_SEND', () => {
    const multiBlockCases = [
      [
        { type: 'text', text: 'BOTMUX_NOTHING_TO_SEND' },
        { type: 'text', text: '**Delivering Final Adaptation**\n\nMy latest progress has delivered the summary.' },
      ],
      [
        { type: 'text', text: 'BOTMUX_NOTHING_TO_SEND' },
        { type: 'text', text: '**Final Check**' },
        { type: 'text', text: 'My latest progress is complete.' },
      ],
    ];
    for (const content of multiBlockCases) {
      writeFileSync(path, line({ role: 'assistant', message: { content } }));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe('BOTMUX_NOTHING_TO_SEND');
      expect(isBridgeNothingToSendFinal(r.events[0].text)).toBe(true);
    }
  });

  it('strips real-world Gemini observed-heading and protocol-monologue leaks appended after BOTMUX_NOTHING_TO_SEND', () => {
    const leakedFinals = [
      // Backticked XML tag inside ASCII observed heading
      [
        'BOTMUX_NOTHING_TO_SEND',
        '',
        '**Analyzing `<botmux_routing>` Rules**',
        "I'm currently examining the `<botmux_routing>` rules for shell command timeouts.",
      ].join('\n'),
      // Post-delivery explicit meta-monologue (R7 meta-only expanded contract).
      'BOTMUX_NOTHING_TO_SEND\n\n**Acknowledging Receipt and Success**\n\nMy internal monologue confirms the successful transmission of the final response.',
    ];
    for (const raw of leakedFinals) {
      writeFileSync(path, line(assistantFinal(raw)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe('BOTMUX_NOTHING_TO_SEND');
      expect(isBridgeNothingToSendFinal(r.events[0].text)).toBe(true);
    }

    // R5 convergence (review 6247293797): domain-word / processing /
    // protocol-identifier-only shapes are often the real technical answer; the
    // expanded heading tier now strips only explicit meta/self-silence
    // signatures. These observed samples are intentionally fail-open.
    const convergedPreserve = [
      [
        'BOTMUX_NOTHING_TO_SEND', '', '**Analyzing Notifications**',
        "I'm currently processing the latest system notifications, specifically focusing on the message delivery status.",
        '', '**Confirming Response Status**',
        "I'm analyzing the recent botmux communications to verify no duplicate sends are needed.",
      ].join('\n'),
      'BOTMUX_NOTHING_TO_SEND\n\n**Resolving Botmux Queue Logic**\n\nI\'ve identified the active message queue and confirmed no follow-up action is required.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Uncovering Session ID**\n\nI\'ve pinpointed the connection to the `BOTMUX_TURN_ID` environment variable.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Debugging Cursor\'s Shell Behavior**\n\nIt seems `AckNotification` is directly tied to `<botmux_routing>` behavior.',
      // R7 meta-only contraction: self-silence markers without explicit
      // meta-monologue are normal answer/verification sentences -> preserve.
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Task Completion**\n\nI\'ve confirmed the synthetic background task for `980538` has finished.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming User Query Handling**\n\nI\'ve identified the `<user_query>` wrapper and confirmed the appropriate `BOTMUX_NOTHING_TO_SEND` output.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'ve confirmed the `--response-kind final` transmission completed.',
    ];
    for (const raw of convergedPreserve) {
      writeFileSync(path, line(assistantFinal(raw)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe(raw);
      expect(isBridgeNothingToSendFinal(r.events[0].text)).toBe(false);
    }
  });

  it('keeps Rule 2 on its original conservative body gate and isolated from sentinel-only additions', () => {
    const rule2KeepCases = [
      // Post-reply rollout plan and debugging conclusion must not be truncated by Rule 2.
      'Here is the rollout plan.\n\n**Planning Deployment**\n\nMy focus is to deploy at noon, then monitor the error rate.',
      'The fix is ready.\n\n**Debugging Parser**\n\nI\'ve pinpointed the root cause and fixed it. All parser tests pass.',
      // Sentinel-only protocol-token gate must NOT apply under Rule 2 (after a real reply).
      '已完成交付。\n\n**Checking Status**\n\nI\'ve confirmed the `--response-kind final` transmission completed.',
    ];
    for (const raw of rule2KeepCases) {
      writeFileSync(path, line(assistantFinal(raw)));
      const kept = drainCursorTranscript(path, 0);
      expect(kept.events).toHaveLength(1);
      expect(kept.events[0].text).toBe(raw);
    }
  });

  it('R2 review 6241971885: expanded headings must not silence real reports or alerts', () => {
    // Independent R2 counterexamples reproduced through the real drain seam
    // and shouldSuppressBridgeEmit (non-adopt, no send markers). Every one
    // must survive stripping verbatim and the bridge gate must not suppress
    // the turn — otherwise a real answer / failure alert is lost.
    const realReplies = [
      // P2-1: a delivery-flavoured NEW heading + the generic legacy
      // "This task is ..." branch is a completion report, not mirror monologue.
      'BOTMUX_NOTHING_TO_SEND\n\n**Completing Deployment**\n\nThis task is complete. All checks passed.',
      // P2-2: generic result verbs are not sufficient internal-cognition evidence.
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'ve noted your feedback and updated the documentation.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'m currently processing the payment.\n\nThe payment succeeded and the receipt is attached.',
      // P2-3: a protocol identifier can be the subject of a real implementation report.
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'ve added `BOTMUX_TURN_ID` to the configuration example.',
      // P2-4: failure/negation alerts with contractions and plural inflections
      // must trip the fail-open guard even when the body matches a cognition gate.
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'m checking the final delivery.\n\nThe final response wasn\'t delivered.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'m reviewing the delivery status.\n\nDelivery errors affected 2 messages; retries are required.',
    ];
    for (const raw of realReplies) {
      writeFileSync(path, line(assistantFinal(raw)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe(raw);
      expect(isBridgeNothingToSendFinal(r.events[0].text)).toBe(false);
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: Date.now(), isLocal: false, finalText: r.events[0].text },
        undefined,
        [],
        false,
        'send',
      )).toBe(false);
    }

    // P3 fixes: typographic apostrophes in an English mirror heading and
    // error-TOPIC wording (heading or "error handling" subject) are debug
    // surfaces, not delivery alerts — the existing leak cleanup still strips.
    const stillLeaks = [
      'BOTMUX_NOTHING_TO_SEND\n\n**Debugging Cursor’s Shell Behavior**\n\nI\'m reviewing the shell control flow.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Debugging Error Handling**\n\nI\'m reviewing the parser control flow.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Debugging Error Handling**\n\nI\'m reviewing the parser error handling flow.',
      // The heading itself is never failure evidence: a bare topic noun in the
      // heading must not veto an otherwise-valid internal-narration body.
      'BOTMUX_NOTHING_TO_SEND\n\n**Debugging Errors**\n\nI\'m reviewing the parser control flow.',
    ];
    for (const raw of stillLeaks) {
      writeFileSync(path, line(assistantFinal(raw)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe('BOTMUX_NOTHING_TO_SEND');
      expect(isBridgeNothingToSendFinal(r.events[0].text)).toBe(true);
    }
  });

  it('R3 review 6243185074: strict conjunction closes same-root report/alert variants', () => {
    // Nine adversarial probes from the third independent review, reproduced
    // through the real drain + shouldSuppressBridgeEmit. Every negative must
    // stay verbatim and the gate must not suppress the turn.
    const realReplies = [
      // P2-1: generic ING/PAST verbs under expanded headings need an internal signal.
      'BOTMUX_NOTHING_TO_SEND\n\n**Completing Deployment**\n\nI\'m checking the deployment; all health checks passed.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Root Cause**\n\nI\'ve found the configuration issue and fixed it.',
      // Isolation for the expanded-tier signal conjunction: a clean generic
      // first-person status with no internal/protocol signal must stay open.
      'BOTMUX_NOTHING_TO_SEND\n\n**Completing Deployment**\n\nI\'m checking the rollout progress.',
      // P2-2: domain matching must be word-bounded and exclude generic task nouns.
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'m currently processing the return request for the customer.\n\nThe refund completed successfully.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'m currently parsing the application logs for the requested audit summary.',
      // P2-3: protocol tokens inside engineering/analysis reports are not monologue.
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'ve checked the `<user_query>` parsing logic and fixed the bug.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nMy analysis of `BOTMUX_TURN_ID` is complete; the requested documentation follows.',
      // P2-4: alert evidence must not be deleted by topic-compound neutralisation.
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'m checking the final delivery.\n\nThe API returned an error response.',
      // P2-5: common negation / rejection alert forms.
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'m checking the final delivery.\n\nNo final response was delivered.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'m checking the final delivery.\n\nThe final response was rejected.',
      // Guard cross-line coverage: a valid strict narration body followed by a
      // real failure alert on a later line must still fail open.
      'BOTMUX_NOTHING_TO_SEND\n\n**Resolving Botmux Queue Logic**\n\nI\'ve identified the active message queue.\n\nThe delivery failed with an error. Please retry.',
    ];
    for (const raw of realReplies) {
      writeFileSync(path, line(assistantFinal(raw)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe(raw);
      expect(isBridgeNothingToSendFinal(r.events[0].text)).toBe(false);
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: Date.now(), isLocal: false, finalText: r.events[0].text },
        undefined,
        [],
        false,
        'send',
      )).toBe(false);
    }

    // Recall guard under the R7 meta-only expanded contract: only the explicit
    // meta-monologue signature (first-person anchored) still strips here; the
    // self-silence-marker samples moved to convergedPreserve.
    const stillLeaks = [
      'BOTMUX_NOTHING_TO_SEND\n\n**Acknowledging Receipt and Success**\n\nMy internal monologue confirms the successful transmission of the final response.',
    ];
    for (const raw of stillLeaks) {
      writeFileSync(path, line(assistantFinal(raw)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe('BOTMUX_NOTHING_TO_SEND');
      expect(isBridgeNothingToSendFinal(r.events[0].text)).toBe(true);
    }
  });

  it('R4 review 6245269741: deletion-scope safety and converged expanded evidence', () => {
    // Fourth independent review probes, reproduced through the real drain +
    // shouldSuppressBridgeEmit. Every negative must stay verbatim and the gate
    // must not suppress the turn.
    const realReplies = [
      // P2-1: first-block evidence must not authorize deleting a later report paragraph.
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Session ID**\n\nI\'ve identified the session id.\n\nImplemented the requested feature and added tests.',
      // P2-2: protocol tokens / domain words can be the topic of a real answer.
      'BOTMUX_NOTHING_TO_SEND\n\n**Finalizing Configuration**\n\nMy final BOTMUX_TURN_ID configuration is below.\n\nUse BOTMUX_TURN_ID=turn-123.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'m reviewing the Cursor adapter; all 101 tests pass.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'ve verified BOTMUX_TURN_ID is present in the configuration.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'m checking the delivery status; the package arrived.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'ve checked the botmux service update; the fix is ready.',
      // P2-3: legacy additive processing path must share the tightened standard.
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'m currently processing the Botmux release candidate.',
      // P2-4: HTTP / English / Chinese failure signals and failure in the heading.
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'ve checked the delivery status.\n\nThe API returned HTTP 500.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'ve checked the delivery status.\n\nThe response was unsuccessful.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'m checking the botmux delivery status.\n\n最终回复发送失败，请重试。',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Failed**\n\nI\'m checking the delivery status.',
      // Span-scope engineering veto on the expanded protocol path (the coverage
      // gap noted in R4: the expanded engineering veto must be behaviorally pinned).
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'ve confirmed the `--response-kind final` transmission; the implementation fix and tests are done.',
    ];
    for (const raw of realReplies) {
      writeFileSync(path, line(assistantFinal(raw)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe(raw);
      expect(isBridgeNothingToSendFinal(r.events[0].text)).toBe(false);
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: Date.now(), isLocal: false, finalText: r.events[0].text },
        undefined,
        [],
        false,
        'send',
      )).toBe(false);
    }

    // P3: ordinary debug-topic wording ("error handling") is not an alert and
    // the legacy broad gate keeps stripping it. The domain/processing recall
    // samples were moved to fail-open expectations under the R5 convergence.
    const stillLeaks = [
      'BOTMUX_NOTHING_TO_SEND\n\n**Debugging Parser**\n\nI\'m reviewing the error handling flow.',
    ];
    for (const raw of stillLeaks) {
      writeFileSync(path, line(assistantFinal(raw)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe('BOTMUX_NOTHING_TO_SEND');
      expect(isBridgeNothingToSendFinal(r.events[0].text)).toBe(true);
    }
  });

  it('R5 review 6247293797: converged strict signatures, bounded scope, O(n) safety', () => {
    // Fifth independent review probes. Under the R5 convergence the 22 expanded
    // heading words strip only on explicit meta/self-silence signatures; the
    // legacy tier keeps the released broad gate. All message-loss probes below
    // must stay verbatim with gate suppress=false.
    const realReplies = [
      // P2-1: a clean answer value in a later paragraph must not be deleted.
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Session ID**\n\nI\'ve identified the session id.\n\nThe session id is abc-123.',
      // P2-2: direct technical answers via legacy / expanded / additive shapes.
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nJSONL stores one JSON object per line; each line is independent.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nHere is a `<user_query>` example:\n\n<user_query>hello world</user_query>',
      'BOTMUX_NOTHING_TO_SEND\n\n**Resolving Botmux Queue Logic**\n\nI\'ve analyzed the message queue; 12 entries remain.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'ve confirmed BOTMUX_TURN_ID is turn-123.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'m currently processing the message queue; 12 entries remain.',
      // P2-3: guard gaps (numeric status without HTTP literal; Chinese not-sent).
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'ve checked the delivery status.\n\nThe API returned status 500.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'m checking the delivery status.\n\n最终回复没有发送成功。',
    ];
    for (const raw of realReplies) {
      writeFileSync(path, line(assistantFinal(raw)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe(raw);
      expect(isBridgeNothingToSendFinal(r.events[0].text)).toBe(false);
      expect(shouldSuppressBridgeEmit(
        { markTimeMs: Date.now(), isLocal: false, finalText: r.events[0].text },
        undefined,
        [],
        false,
        'send',
      )).toBe(false);
    }

    // P3: a debug-topic body containing the bare noun "bug" still matches the
    // legacy broad gate and must keep stripping (engineering veto is not a
    // bare-noun denylist).
    const debugLeaks = [
      'BOTMUX_NOTHING_TO_SEND\n\n**Debugging Parser**\n\nI\'m reviewing the parser bug.',
    ];
    for (const raw of debugLeaks) {
      writeFileSync(path, line(assistantFinal(raw)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe('BOTMUX_NOTHING_TO_SEND');
      expect(isBridgeNothingToSendFinal(r.events[0].text)).toBe(true);
    }

    // Rule 2 span-safety wiring (R5 coverage gap): when the Rule 2 body gate
    // matches but the deleted reasoning span contains a real failure alert,
    // Rule 2 must fail open and preserve the whole text.
    const rule2Alert = 'Here is the answer.\n\n**Considering user response**\n\nThis paragraph is internal reasoning.\n\nBut the delivery failed with an error. Please retry.';
    writeFileSync(path, line(assistantFinal(rule2Alert)));
    const r2 = drainCursorTranscript(path, 0);
    expect(r2.events).toHaveLength(1);
    expect(r2.events[0].text).toBe(rule2Alert);
  });

  it('R6 review 6249264996: anchored signatures and block-scoped Rule 1 deletion', () => {
    // P2-1: a strict marker in an imperative CLI instruction or a definitional
    // sentence without first-person mirror narration is ordinary protocol
    // documentation and must stay verbatim.
    const documented = [
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nRun botmux send --response-kind final to deliver the answer.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Acknowledging Receipt**\n\nThe term "internal reasoning" describes the model\'s private analysis.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nBOTMUX_NOTHING_TO_SEND is a sentinel that tells the bridge to stay silent.',
    ];
    for (const raw of documented) {
      writeFileSync(path, line(assistantFinal(raw)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe(raw);
      expect(isBridgeNothingToSendFinal(r.events[0].text)).toBe(false);
    }

    // P2-2: a qualifying mirror block followed by a clean answer paragraph
    // deletes ONLY the mirror block; the later answer survives. The iterative
    // wrapper also drops the now-orphaned leading sentinel run (R7 main P3), so
    // the event/post text carries no protocol token.
    const mixed = 'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nMy internal monologue confirms the response.\n\nThe session id is abc-123.';
    writeFileSync(path, line(assistantFinal(mixed)));
    const rm = drainCursorTranscript(path, 0);
    expect(rm.events).toHaveLength(1);
    expect(rm.events[0].text).toBe('The session id is abc-123.');
    expect(bridgePostText(rm.events[0].text, false)).not.toContain('BOTMUX_');
    expect(isBridgeNothingToSendFinal(rm.events[0].text)).toBe(false);
    expect(shouldSuppressBridgeEmit(
      { markTimeMs: Date.now(), isLocal: false, finalText: rm.events[0].text },
      undefined,
      [],
      false,
      'send',
    )).toBe(false);

    // P2-3: cross-line signal constructs sit on later lines outside the
    // immediate evidence block and are retained untouched.
    const crossLine = [
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nBOTMUX_TURN_ID=\nturn-123',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nNo\nfinal response was delivered.',
    ];
    for (const raw of crossLine) {
      writeFileSync(path, line(assistantFinal(raw)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe(raw);
    }

    // v7 meta-only contraction: the synthetic/flag self-silence markers are no
    // longer sufficient expanded-tier signatures (R7 P2-1); they stay verbatim.
    const stillLeaks = [
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Task Completion**\n\nI\'ve confirmed the synthetic background task for `980538` has finished.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'ve confirmed the `--response-kind final` transmission completed.',
    ];
    for (const raw of stillLeaks) {
      writeFileSync(path, line(assistantFinal(raw)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe(raw);
      expect(isBridgeNothingToSendFinal(r.events[0].text)).toBe(false);
    }
  });

  it('R7 review 6250753346/6250829927: meta-only signatures, block extent, indent and iteration', () => {
    // Main R7 P2-1: first-person + a self-silence marker is still a normal
    // answer recommendation / flag verification, not meta-monologue -> keep.
    const directAnswers = [
      'BOTMUX_NOTHING_TO_SEND\n\n**Finalizing Response**\n\nMy answer is to use `botmux send --response-kind final`.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'ve confirmed `--response-kind final` is the correct flag.',
    ];
    for (const raw of directAnswers) {
      writeFileSync(path, line(assistantFinal(raw)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe(raw);
      expect(isBridgeNothingToSendFinal(r.events[0].text)).toBe(false);
    }

    // Main R7 P2-2: a cross-line alert inside a Rule 2 reasoning span is
    // caught by the adjacent-line O(n) check and preserves the whole text.
    const rule2CrossLineAlert = 'Here is the answer.\n\n**Considering user response**\n\nThis paragraph is internal reasoning.\n\nNo\nfinal response was delivered.';
    writeFileSync(path, line(assistantFinal(rule2CrossLineAlert)));
    const r2 = drainCursorTranscript(path, 0);
    expect(r2.events).toHaveLength(1);
    expect(r2.events[0].text).toBe(rule2CrossLineAlert);

    // Supplementary P2: a retained indented code block keeps both lines' 4
    // leading spaces (the block join must not trimStart the retained suffix).
    const indentedCode = [
      'BOTMUX_NOTHING_TO_SEND',
      '',
      '**Confirming Response Status**',
      'My internal monologue confirms the response.',
      '',
      "    console.log('hello')",
      "    console.log('again')",
    ].join('\n');
    writeFileSync(path, line(assistantFinal(indentedCode)));
    const rc = drainCursorTranscript(path, 0);
    expect(rc.events).toHaveLength(1);
    expect(rc.events[0].text).toBe("    console.log('hello')\n    console.log('again')");
    expect(bridgePostText(rc.events[0].text, false)).not.toContain('BOTMUX_');

    // Supplementary P3a soft-wrap: the contiguous non-empty body run includes
    // the wrapped continuation line, so the whole mirror paragraph is removed.
    const softWrap = 'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nMy internal monologue confirms the response.\nI should hide the next tool call.';
    writeFileSync(path, line(assistantFinal(softWrap)));
    const rs = drainCursorTranscript(path, 0);
    expect(rs.events).toHaveLength(1);
    expect(rs.events[0].text).toBe('BOTMUX_NOTHING_TO_SEND');

    // Supplementary P3a consecutive mirror blocks are all removed by iteration.
    const twoBlocks = [
      'BOTMUX_NOTHING_TO_SEND',
      '',
      '**Confirming Response Status**',
      'My internal monologue confirms the first response.',
      '',
      '**Acknowledging Receipt**',
      'My internal monologue confirms the second response.',
    ].join('\n');
    writeFileSync(path, line(assistantFinal(twoBlocks)));
    const rb = drainCursorTranscript(path, 0);
    expect(rb.events).toHaveLength(1);
    expect(rb.events[0].text).toBe('BOTMUX_NOTHING_TO_SEND');

    // Supplementary P3b: a later ordinary answer containing an engineering word
    // must not veto the earlier proven meta block; mirror removed, answer kept.
    const laterAnswer = 'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nMy internal monologue confirms the response.\n\nThe implementation is complete.';
    writeFileSync(path, line(assistantFinal(laterAnswer)));
    const ra = drainCursorTranscript(path, 0);
    expect(ra.events).toHaveLength(1);
    expect(ra.events[0].text).toBe('The implementation is complete.');
    expect(bridgePostText(ra.events[0].text, false)).not.toContain('BOTMUX_');

    // The explicit meta-monologue signature itself still strips (recall guard).
    const metaLeak = 'BOTMUX_NOTHING_TO_SEND\n\n**Acknowledging Receipt and Success**\n\nMy internal monologue confirms the successful transmission of the final response.';
    writeFileSync(path, line(assistantFinal(metaLeak)));
    const rm = drainCursorTranscript(path, 0);
    expect(rm.events).toHaveLength(1);
    expect(rm.events[0].text).toBe('BOTMUX_NOTHING_TO_SEND');
    expect(isBridgeNothingToSendFinal(rm.events[0].text)).toBe(true);
  });

  it('R8 supplemental 6251031999/6250995849: Markdown boundaries, exhaustive blocks, sentinel prefix', () => {
    // P2-1: an ATX heading immediately after the mirror body (no blank line)
    // starts a retained answer block; the run must stop at the boundary.
    const mdBoundary = [
      'BOTMUX_NOTHING_TO_SEND',
      '',
      '**Confirming Response Status**',
      'My internal monologue confirms the response.',
      '## Answer',
      '42',
    ].join('\n');
    writeFileSync(path, line(assistantFinal(mdBoundary)));
    const rm = drainCursorTranscript(path, 0);
    expect(rm.events).toHaveLength(1);
    expect(rm.events[0].text).toBe('## Answer\n42');
    expect(shouldSuppressBridgeEmit(
      { markTimeMs: Date.now(), isLocal: false, finalText: rm.events[0].text },
      undefined, [], false, 'send')).toBe(false);

    // P2-2: 9 consecutive qualifying meta blocks are all removed (no 8-round cap
    // residue); result is the bare silence sentinel.
    const nineBlocks = [
      'BOTMUX_NOTHING_TO_SEND',
      ...Array.from({ length: 9 }, (_, n) => [
        '',
        '**Confirming Response Status**',
        `My internal monologue confirms response ${n + 1}.`,
      ]).flat(),
    ].join('\n');
    writeFileSync(path, line(assistantFinal(nineBlocks)));
    const r9 = drainCursorTranscript(path, 0);
    expect(r9.events).toHaveLength(1);
    expect(r9.events[0].text).toBe('BOTMUX_NOTHING_TO_SEND');
    expect(isBridgeNothingToSendFinal(r9.events[0].text)).toBe(true);

    // Main R8 P3: blank-separated mixed sentinel prefixes are all dropped when
    // a real answer suffix remains; no protocol token reaches post text.
    const multiSentinel = 'BOTMUX_NOTHING_TO_SEND\n\nBOTMUX_NO_REPLY\n\n**Confirming Response Status**\n\nMy internal monologue confirms the response.\n\nThe session id is abc-123.';
    writeFileSync(path, line(assistantFinal(multiSentinel)));
    const rms = drainCursorTranscript(path, 0);
    expect(rms.events).toHaveLength(1);
    expect(rms.events[0].text).toBe('The session id is abc-123.');
    expect(bridgePostText(rms.events[0].text, false)).not.toContain('BOTMUX_');

    // Main R8 P2-2: a cross-BLANK-line alert inside Rule 2's span is caught by
    // the 3-line window and preserves the whole text.
    const rule2CrossBlank = 'Here is the answer.\n\n**Considering user response**\n\nThis paragraph is internal reasoning.\n\nNo\n\nfinal response was delivered.';
    writeFileSync(path, line(assistantFinal(rule2CrossBlank)));
    const r2 = drainCursorTranscript(path, 0);
    expect(r2.events).toHaveLength(1);
    expect(r2.events[0].text).toBe(rule2CrossBlank);
  });

  it('keeps sentinel-prefixed real delivery/status answers visible in non-adopt and adopt post text', () => {
    // R2/R3 review findings: a genuine delivery or status report that happens
    // to use a Title Case bold heading plus first-person outcome / ongoing
    // prose must not be classified as the Cursor/Gemini reasoning mirror and
    // silenced. Covers perfect-tense delivery verbs, confirmed/checked
    // synonyms, and present-continuous execution prose.
    const texts = [
      'BOTMUX_NOTHING_TO_SEND\n\n**Deployment Complete**\n\nI\'ve updated the service and verified the release.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Deployment Complete**\n\nI\'ve confirmed the service update and checked the release.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Deployment in Progress**\n\nI\'m updating the service now.',
      // Review cross-cases: bare product words ("botmux"/"Feishu"), non-observed
      // headings ("Deploying"/"Updating"/"Testing"), failure/negation alerts,
      // mixed-language headings, and space+tab indented code blocks must stay
      // fail-open even after a sentinel.
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'ve confirmed the botmux service update and checked the release.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Updating Documentation**\n\nI\'ll update the installation guide for Feishu users.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Deploying Service**\n\nI\'ve identified the root cause and fixed it.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'ve confirmed the final reply failed to send due to timeout.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nMy final reply has been sent, but delivery failed with an error. Please retry.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nMy final reply has been sent.\nBut delivery failed with an error. Please retry.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'ve noted the latest output.\nBut delivery failed with an error. Please retry.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'ve identified the latest output.\nBut delivery failed with an error. Please retry.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nI\'m checking whether the final reply should be sent after approval.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'ve noted that the final reply failed to send via botmux.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'ve confirmed the final reply should be sent after approval.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'ve confirmed the final reply should be sent after approval via botmux.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'ve confirmed the delivery of the final reply is pending approval.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nI\'ve confirmed the final reply is missing and needs to be regenerated.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Testing Established Baseline**\n\nI\'ve confirmed the successful execution of all 58 tests.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Reviewing 配置**\n\nI\'m reviewing the config now.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\n \tI\'ve confirmed the synthetic background task finished.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\n  \tI\'ve confirmed the synthetic background task finished.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\n   \tI\'ve confirmed the synthetic background task finished.',
      // R4 review (6137329690): generic task-status / next-step / key-finding
      // headings are ordinary replies and must stay fail-open on rule 1.
      'BOTMUX_NOTHING_TO_SEND\n\n**Task Summary**\n\nThis task is complete.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Next Steps**\n\nI\'ll check the deployment and report back.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Key Findings**\n\nI\'ve identified the root cause and fixed it.',
    ];
    for (const text of texts) {
      writeFileSync(path, line(assistantFinal(text)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe(text);
      expect(isBridgeNothingToSendFinal(r.events[0].text)).toBe(false);
      expect(bridgePostText(r.events[0].text, false)).toContain(text.split('\n\n').slice(2).join('\n\n'));
      expect(bridgePostText(r.events[0].text, true)).toContain(text.split('\n\n').slice(2).join('\n\n'));
    }
  });

  it('bypasses sentinel-prefix rule 1 under adoptMode but keeps rule 2 cleanup', () => {
    // Review correction (review 6138530846): in /adopt the CLI is
    // botmux-unaware and a leading sentinel is content, so rule 1 must not
    // delete the post-sentinel block. The same input on the default
    // (spawned/non-adopt) path still strips to the bare sentinel.
    const adoptPlan = 'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nMy plan is to deploy at noon.';
    writeFileSync(path, line(assistantFinal(adoptPlan)));
    const adopted = drainCursorTranscript(path, 0, { adoptMode: true });
    expect(adopted.events).toHaveLength(1);
    expect(adopted.events[0].text).toBe(adoptPlan);
    expect(isBridgeNothingToSendFinal(adopted.events[0].text)).toBe(false);
    expect(bridgePostText(adopted.events[0].text, true)).toContain('My plan is to deploy at noon.');

    const live = drainCursorTranscript(path, 0);
    expect(live.events[0].text).toBe('BOTMUX_NOTHING_TO_SEND');
    expect(isBridgeNothingToSendFinal(live.events[0].text)).toBe(true);

    // Gerund + sentinel-meta narration and 16-word Rule 2 headings after a
    // sentinel must NOT bypass adoptMode via Rule 2.
    const adoptMeta = 'BOTMUX_NOTHING_TO_SEND\n\n**Confirming Response Status**\n\nMy internal monologue confirms the successful transmission via `--response-kind final`.';
    writeFileSync(path, line(assistantFinal(adoptMeta)));
    expect(drainCursorTranscript(path, 0, { adoptMode: true }).events[0].text).toBe(adoptMeta);
    expect(drainCursorTranscript(path, 0).events[0].text).toBe('BOTMUX_NOTHING_TO_SEND');

    const adoptKnownHeading = 'BOTMUX_NOTHING_TO_SEND\n\n**Planning Deployment**\n\nMy plan is to deploy at noon.';
    writeFileSync(path, line(assistantFinal(adoptKnownHeading)));
    expect(drainCursorTranscript(path, 0, { adoptMode: true }).events[0].text).toBe(adoptKnownHeading);
    expect(drainCursorTranscript(path, 0).events[0].text).toBe('BOTMUX_NOTHING_TO_SEND');

    // Rule 2 (reasoning suffix after a real reply) still applies in adopt.
    const rule2 = '已完成交付。\n\n**Considering user response**\n\nThis paragraph is internal reasoning from the Cursor transcript mirror.';
    writeFileSync(path, line(assistantFinal(rule2)));
    const adoptedRule2 = drainCursorTranscript(path, 0, { adoptMode: true });
    expect(adoptedRule2.events[0].text).toBe('已完成交付。');
  });

  it('keeps open-ended -ing sections after a real reply (rule 2 stays on the fixed reasoning-heading vocabulary)', () => {
    // The broad open-ended gerund heading regex is only used on the
    // sentinel-prefixed path. In a normal reply, headings like
    // "**Acquiring New Assets**" / "**Verifying Delivery**" are ordinary
    // answer sections and must be preserved even when the body matches a
    // first-person narration pattern. The same shapes after a sentinel are
    // covered by the rule-1 strip tests above.
    const cases = [
      [
        '已完成交付。',
        '',
        '**Acquiring New Assets**',
        '',
        "I've just received the latest batch of image files.",
      ].join('\n'),
      [
        '已完成交付。',
        '',
        '**Acquiring New Assets**',
        '',
        'Okay,I should check the transcript offset before replying.',
      ].join('\n'),
      [
        '已完成交付。',
        '',
        '**Examining Sent Lark Card**',
        '',
        'I’m reviewing the footer of a Sent Lark card.',
      ].join('\n'),
      [
        '已完成交付。',
        '',
        '**Verifying Delivery**',
        '',
        'Wait, let me verify the footer line.',
      ].join('\n'),
      'Here is the rollout plan.\n\n**Updating the Configuration**\n\nI\'ll update the configuration file and restart the service.',
    ];
    for (const raw of cases) {
      writeFileSync(path, line(assistantFinal(raw)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe(raw);
    }
  });

  it('preserves ordinary prose/docs after sentinel, mixed-language headings, normal first-person prose, and fenced or indented code blocks', () => {
    const cases = [
      'BOTMUX_NOTHING_TO_SEND\n\nActually here is the real answer.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Getting Started**\n\nInstall the CLI with bun.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Reading the documentation**\n\nInstall the CLI with bun.',
      '操作手册：\n\n**Reviewing 配置**\n\n编辑配置后重启。',
      '操作手册：\n\n**Updating 配置**\n\n编辑配置后重启。',
      'Here is the guide:\n\n**Getting Started**\n\nI have just used bun for this guide.',
      'Example:\n\n```md\nHi\n\n**Considering options**\n\nThis paragraph is internal reasoning.\n```\n\nDone.',
      'Example:\n\n    **Reading input**\n\n    I\'m reviewing this code sample.\n\nDone.',
      'Transcript example:\n\n**Building a reply**\n\n    I\'m reviewing this code sample.\n\nThis is a literal example, not internal reasoning.',
      // 作用域边界（变异 M5 钉住）：非 sentinel 前缀的普通回复不得走规则 1 的
      // 宽标题路径；非 -ing 的纯英文 Title Case 粗体标题即使配内部叙述体也原样保留。
      'Done.\n\n**Discovered Key Insight**\n\nI\'ve unearthed a detail in the transcript.',
      '报告已完成：\n\n**Key Findings**\n\nI\'ve identified the root cause and fixed it.',
      // R2 复审反例（review 6136214081）：sentinel 后接真实交付答复、普通回复中的
      // 开放式 -ing 交付章节，都必须原样保留，不得从标题起截断或把整轮判静默。
      'BOTMUX_NOTHING_TO_SEND\n\n**Deployment Complete**\n\nI\'ve updated the service and verified the release.',
      'Here is the documentation update:\n\n**Writing Documentation**\n\nI\'ve reviewed the draft and updated the installation steps.',
      'The fix is ready.\n\n**Verifying the Fix**\n\nI\'ve verified the behavior with unit tests and a live session.',
      // R3 复审反例（review 6136491816）：confirmed/checked 完成时同义词、
      // 进行时执行句、I'll 计划句同样不得穿过正文门。
      'BOTMUX_NOTHING_TO_SEND\n\n**Deployment Complete**\n\nI\'ve confirmed the service update and checked the release.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Deployment in Progress**\n\nI\'m updating the service now.',
      'Here is the rollout plan.\n\n**Updating the Configuration**\n\nI\'ll update the configuration file and restart the service.',
      // R4 复审反例（review 6137329690）：规则 1 也不得吞掉常见任务状态/计划/
      // 根因结论答复；标题不在已观察镜像集合时一律 fail-open。
      'BOTMUX_NOTHING_TO_SEND\n\n**Task Summary**\n\nThis task is complete.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Next Steps**\n\nI\'ll check the deployment and report back.',
      'BOTMUX_NOTHING_TO_SEND\n\n**Key Findings**\n\nI\'ve identified the root cause and fixed it.',
    ];
    for (const text of cases) {
      writeFileSync(path, line(assistantFinal(text)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe(text);
    }
  });

  it('stays linear-time on adversarial long newline runs and thousands of fenced headings', () => {
    const manyNewlines = 'BOTMUX_NOTHING_TO_SEND' + '\n'.repeat(32_000) + 'tail';
    const manyFencedHeadings = [
      'Header',
      '',
      '```md',
      ...Array.from({ length: 4_000 }, (_, i) => `**Considering item ${i}**\n\nBody ${i}\n`),
      '```',
      '',
      'Done.',
    ].join('\n');
    const started = performance.now();
    for (const text of [manyNewlines, manyFencedHeadings]) {
      writeFileSync(path, line(assistantFinal(text)));
      const r = drainCursorTranscript(path, 0);
      expect(r.events).toHaveLength(1);
      expect(r.events[0].text).toBe(text);
    }
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('skips assistant lines with no visible text (tool_use only)', () => {
    writeFileSync(path, line({
      role: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'Shell', input: {} }] },
    }) + line(assistantFinal('reply')));
    const r = drainCursorTranscript(path, 0);
    expect(r.events).toHaveLength(1);
    expect(r.events[0].text).toBe('reply');
  });

  it('ignores malformed JSON lines', () => {
    writeFileSync(path, 'not json\n' + line(userMsg('after bad line')));
    const r = drainCursorTranscript(path, 0);
    expect(r.events).toHaveLength(1);
    expect(r.events[0].text).toBe('after bad line');
  });

  it('byte-offset stable: re-drain from newOffset returns no events', () => {
    writeFileSync(path, line(userMsg('first')) + line(assistantFinal('reply')));
    const first = drainCursorTranscript(path, 0);
    const second = drainCursorTranscript(path, first.newOffset);
    expect(second.events).toEqual([]);
    expect(second.newOffset).toBe(first.newOffset);
  });

  it('appended events drain incrementally', () => {
    writeFileSync(path, line(userMsg('first')));
    const r1 = drainCursorTranscript(path, 0);
    expect(r1.events).toHaveLength(1);
    appendFileSync(path, line(assistantFinal('reply')));
    const r2 = drainCursorTranscript(path, r1.newOffset);
    expect(r2.events).toHaveLength(1);
    expect(r2.events[0].kind).toBe('assistant_final');
  });

  it('holds back a partial trailing line as pendingTail', () => {
    writeFileSync(path, line(userMsg('complete')) + '{"role":"assistant","message":{"content"');
    const r = drainCursorTranscript(path, 0);
    expect(r.events).toHaveLength(1);
    expect(r.pendingTail).toContain('content');
    expect(r.newOffset).toBeLessThan(statSync(path).size);
  });

  it('parses a complete trailing JSON object without a newline', () => {
    writeFileSync(path, line(userMsg('complete')) + JSON.stringify(assistantFinal('reply without newline')));
    const r = drainCursorTranscript(path, 0);
    expect(r.events.map(e => ({ kind: e.kind, text: e.text }))).toEqual([
      { kind: 'user', text: 'complete' },
      { kind: 'assistant_final', text: 'reply without newline' },
    ]);
    expect(r.pendingTail).toBe('');
    expect(r.newOffset).toBe(statSync(path).size);
  });

  it('uuid encodes path:byteStart and is stable across re-drains', () => {
    writeFileSync(path, line(userMsg('uuid-one')) + line(userMsg('uuid-two')));
    const r = drainCursorTranscript(path, 0);
    expect(r.events).toHaveLength(2);
    expect(r.events[0].uuid).toMatch(/\.jsonl:0$/);
    expect(r.events[1].uuid).not.toBe(r.events[0].uuid);
    const r2 = drainCursorTranscript(path, 0);
    expect(r2.events.map(e => e.uuid)).toEqual(r.events.map(e => e.uuid));
  });

  it('keeps the offset when Cursor temporarily rewrites the mirror smaller', () => {
    writeFileSync(path,
      line(userMsg('original message long enough to advance the byte offset')) +
      line(assistantFinal('a reasonably long original answer to take up bytes')));
    const r1 = drainCursorTranscript(path, 0);
    writeFileSync(path, line(userMsg('s')));
    const r2 = drainCursorTranscript(path, r1.newOffset);
    expect(r2.events).toEqual([]);
    expect(r2.newOffset).toBe(r1.newOffset);
  });
});

// ---------------------------------------------------------------------------
// cursor-agent's `turn_ended` status footer is NOT append-only: every turn ends
// by appending it at EOF, and the next turn truncates it away and writes its
// lines from the footer's old byte position (the footer moves to the new EOF).
// Shapes below are the ones observed in real ~/.cursor agent-transcripts.
// ---------------------------------------------------------------------------

const FOOTER_OK = line({ type: 'turn_ended', status: 'success' });
const FOOTER_ERROR = line({
  type: 'turn_ended',
  status: 'error',
  error: '[aborted] Client network socket disconnected before secure TLS connection was established',
});
const FOOTER_ABORTED = line({ type: 'turn_ended', status: 'aborted', error: 'User aborted/interrupted the request' });

/** Real cursor user lines wrap the prompt in <user_query>. */
function cursorUser(text: string) {
  return userMsg(`<user_query>\n${text}\n</user_query>`);
}

/** Byte start of the file's trailing role-less footer line (with or without
 *  its newline), or the size when it does not end with one. */
function trailingFooterStart(p: string): number {
  if (!existsSync(p)) return 0;
  const buf = readFileSync(p);
  if (buf.length === 0) return 0;
  const end = buf[buf.length - 1] === 0x0a ? buf.length - 1 : buf.length;
  const start = buf.lastIndexOf(0x0a, end - 1) + 1;
  try {
    const obj = JSON.parse(buf.subarray(start, end).toString('utf8'));
    if (obj && typeof obj === 'object' && obj.role === undefined) return start;
  } catch { /* not a footer */ }
  return buf.length;
}

/** What cursor-agent does per turn: truncate the trailing footer, write the
 *  turn from its old byte position, re-append a footer at the new EOF.
 *  Returns the byte offset the turn's first line starts at. */
function writeCursorTurn(p: string, body: string, footer = FOOTER_OK): number {
  const at = trailingFooterStart(p);
  if (existsSync(p)) truncateSync(p, at);
  appendFileSync(p, body + footer);
  return at;
}

function turnBody(user: string, final: string): string {
  return line(cursorUser(user)) + line(assistantStep('先看一下仓库结构', 'Grep')) + line(assistantFinal(final));
}

function kinds(events: { kind: string; text: string }[]): string[] {
  return events.map(e => `${e.kind}:${e.text.replace(/<\/?user_query>/g, '').trim()}`);
}

describe('drainCursorTranscript — turn_ended footer truncate-rewrite', () => {
  it('parks newOffset at the trailing footer start; re-draining it yields nothing', () => {
    writeCursorTurn(path, turnBody('turn one', 'answer one'));
    const footerAt = trailingFooterStart(path);
    expect(footerAt).toBeLessThan(statSync(path).size);
    const r1 = drainCursorTranscript(path, 0);
    expect(kinds(r1.events)).toEqual(['user:turn one', 'assistant_final:answer one']);
    expect(r1.newOffset).toBe(footerAt);
    expect(r1.pendingTail).toBe('');
    const r2 = drainCursorTranscript(path, r1.newOffset);
    expect(r2.events).toEqual([]);
    expect(r2.newOffset).toBe(footerAt);
  });

  it('ingests every later turn after cursor truncates the footer and rewrites from its start', () => {
    // Regression: the offset used to sit past the footer, so turn 2+ user
    // lines began behind it and were only ever read as a mid-line fragment
    // (the turn never fingerprint-matched; the send-less fallback went silent).
    let offset = 0;
    const seen: string[] = [];
    const uuids = new Set<string>();
    const turns: Array<[string, string, string]> = [
      ['turn one', 'answer one', FOOTER_OK],
      ['第二轮：请总结一下这个仓库的结构', '仓库分为 daemon / worker / adapters 三层', FOOTER_ERROR],
      ['turn three after an error footer', 'answer three', FOOTER_ABORTED],
      ['第四轮', '好的', FOOTER_OK],
    ];
    for (const [user, final, footer] of turns) {
      const startedAt = writeCursorTurn(path, turnBody(user, final), footer);
      // The committed offset is exactly where cursor resumed writing.
      expect(offset).toBe(startedAt);
      const r = drainCursorTranscript(path, offset);
      expect(kinds(r.events)).toEqual([`user:${user}`, `assistant_final:${final}`]);
      for (const ev of r.events) {
        expect(uuids.has(ev.uuid)).toBe(false);
        uuids.add(ev.uuid);
      }
      seen.push(...kinds(r.events));
      offset = r.newOffset;
    }
    expect(seen).toHaveLength(8);
    // A from-scratch drain sees the same conversation (footers never emit).
    expect(kinds(drainCursorTranscript(path, 0).events)).toEqual(seen);
  });

  it('holds before a complete footer left at EOF without its newline', () => {
    writeFileSync(path, turnBody('q', 'a') + JSON.stringify({ type: 'turn_ended', status: 'success' }));
    const footerAt = Buffer.byteLength(turnBody('q', 'a'));
    const r = drainCursorTranscript(path, 0);
    expect(kinds(r.events)).toEqual(['user:q', 'assistant_final:a']);
    expect(r.newOffset).toBe(footerAt);
    expect(r.pendingTail).toBe('');
  });

  it('a half-written line after the footer is never committed past the footer', () => {
    writeFileSync(path, turnBody('q', 'a') + FOOTER_OK + '{"role":"user","message":{"cont');
    const footerAt = Buffer.byteLength(turnBody('q', 'a'));
    const r = drainCursorTranscript(path, 0);
    expect(r.newOffset).toBe(footerAt);
  });

  it('a message after the footer ends the run, so the frontier moves forward', () => {
    writeFileSync(path, turnBody('q', 'a') + FOOTER_OK + line(cursorUser('appended without truncation')));
    const r = drainCursorTranscript(path, 0);
    expect(kinds(r.events)).toEqual(['user:q', 'assistant_final:a', 'user:appended without truncation']);
    expect(r.newOffset).toBe(statSync(path).size);
  });

  it('a stale offset inside a multi-byte character cannot drift the frontier', () => {
    // A stale offset (e.g. an EOF baseline taken before cursor rewrote a long
    // error footer) can land inside a CJK character of the rewritten user
    // line. Re-encoding the decoded text there turns each orphaned
    // continuation byte into a 3-byte U+FFFD, pushing every later offset — and
    // the committed frontier — past the real line boundaries (even past EOF).
    const userLine = line(cursorUser('中文中文中文中文'));
    const body = userLine + line(assistantFinal('answer two'));
    writeFileSync(path, body + FOOTER_OK);
    const firstCjk = Buffer.from(userLine).indexOf(Buffer.from('中'));
    const stale = firstCjk + 1;
    expect(readFileSync(path)[stale] & 0xc0).toBe(0x80); // continuation byte
    const r = drainCursorTranscript(path, stale);
    expect(kinds(r.events)).toEqual(['assistant_final:answer two']);
    expect(r.newOffset).toBe(Buffer.byteLength(body));
    // Self-heals: the next turn rewrites from that exact footer start.
    writeCursorTurn(path, turnBody('第三轮', 'answer three'));
    const r2 = drainCursorTranscript(path, r.newOffset);
    expect(kinds(r2.events)).toEqual(['user:第三轮', 'assistant_final:answer three']);
  });
});

describe('baselineCursorTranscript', () => {
  it('returns undefined for a missing file and 0 for an empty one', () => {
    expect(baselineCursorTranscript(join(dir, 'missing.jsonl'))).toBeUndefined();
    writeFileSync(path, '');
    expect(baselineCursorTranscript(path)).toEqual({ newOffset: 0, pendingTail: '' });
    expect(baselineCursorTranscript(path, { skipTail: true })).toEqual({ newOffset: 0, pendingTail: '' });
  });

  it('rewinds before a trailing footer in both modes so the next turn is ingested whole', () => {
    // Regression: adopt (EOF baseline) and zero-prompt resume
    // (baselineJsonlCursor) both baselined past the footer.
    writeCursorTurn(path, turnBody('history', 'old answer'));
    writeCursorTurn(path, turnBody('更多历史', 'old answer 2'), FOOTER_ERROR);
    const footerAt = trailingFooterStart(path);
    expect(baselineJsonlCursor(path).newOffset).toBe(statSync(path).size); // the old, wrong baseline
    for (const skipTail of [true, false]) {
      expect(baselineCursorTranscript(path, { skipTail })).toEqual({ newOffset: footerAt, pendingTail: '' });
    }
    const base = baselineCursorTranscript(path, { skipTail: true })!.newOffset;
    expect(writeCursorTurn(path, turnBody('live turn', 'live answer'))).toBe(base);
    const r = drainCursorTranscript(path, base);
    expect(kinds(r.events)).toEqual(['user:live turn', 'assistant_final:live answer']);
  });

  it('stays exact when the 64 KiB tail probe starts inside a multi-byte character', () => {
    // Decoding the probe and re-encoding lines to count bytes drifts here:
    // the probe's leading orphaned continuation bytes each become a 3-byte
    // U+FFFD. Seen on real transcripts larger than 64 KiB.
    for (let pad = 0; pad < 3; pad++) {
      writeFileSync(path, line(cursorUser('x'.repeat(pad) + '中'.repeat(25_000))) + line(assistantFinal('done')));
      writeCursorTurn(path, turnBody('上一轮', 'previous answer'));
      const size = statSync(path).size;
      const probeStart = size - 64 * 1024;
      if ((readFileSync(path)[probeStart] & 0xc0) === 0x80) break;
    }
    const size = statSync(path).size;
    expect(size).toBeGreaterThan(64 * 1024);
    expect(readFileSync(path)[size - 64 * 1024] & 0xc0).toBe(0x80);
    const footerAt = trailingFooterStart(path);
    for (const skipTail of [true, false]) {
      expect(baselineCursorTranscript(path, { skipTail })?.newOffset).toBe(footerAt);
    }
    writeCursorTurn(path, turnBody('第二轮', 'answer two'));
    const r = drainCursorTranscript(path, footerAt);
    expect(kinds(r.events)).toEqual(['user:第二轮', 'assistant_final:answer two']);
  });

  it('stays exact when the probe start lands inside the trailing user line', () => {
    // Whole trailing turn bigger than the probe: the first probe segment is
    // the back half of a line and must not be mistaken for a line start.
    writeCursorTurn(path, line(cursorUser('长'.repeat(30_000))) + line(assistantFinal('ok')));
    expect(baselineCursorTranscript(path, { skipTail: true })?.newOffset).toBe(trailingFooterStart(path));
  });

  it('skipTail skips an in-flight message tail; without skipTail it stays pending (baselineJsonlCursor parity)', () => {
    const complete = turnBody('q', 'a');
    const partial = '{"role":"assistant","message":{"content":[{"type":"text","text":"half';
    writeFileSync(path, complete + partial);
    expect(baselineCursorTranscript(path, { skipTail: true })).toEqual({ newOffset: statSync(path).size, pendingTail: '' });
    expect(baselineCursorTranscript(path)).toEqual(baselineJsonlCursor(path));
    expect(baselineCursorTranscript(path)).toEqual({ newOffset: Buffer.byteLength(complete), pendingTail: partial });
  });

  it('treats a complete message tail without newline as history in both modes', () => {
    const complete = turnBody('q', 'a');
    writeFileSync(path, complete + JSON.stringify(assistantFinal('old final, no newline')));
    for (const skipTail of [true, false]) {
      expect(baselineCursorTranscript(path, { skipTail })).toEqual({ newOffset: statSync(path).size, pendingTail: '' });
    }
  });

  describe('zero-prompt resume over a transcript whose last record lacks its newline', () => {
    // Regression: the resume baseline (skipTail: false) used to leave a
    // complete last record pending — at offset 0 for a single-record file,
    // where baselineJsonlCursor gave EOF. The cursor drain consumes a
    // parseable EOF object, so that old prompt was re-emitted with a fresh
    // timestamp: a phantom local turn, or a bogus match for a queued
    // same-fingerprint retry, without any new input.
    function expectNoReplay(): number {
      const base = baselineCursorTranscript(path)!;
      expect(base).toEqual({ newOffset: statSync(path).size, pendingTail: '' });
      expect(drainCursorTranscript(path, base.newOffset).events).toEqual([]);
      return base.newOffset;
    }

    it('single user record without newline', () => {
      writeFileSync(path, JSON.stringify(cursorUser('唯一一条历史提问')));
      expect(baselineJsonlCursor(path).newOffset).toBe(statSync(path).size);
      const base = expectNoReplay();
      // The next live turn (cursor terminates the old line first) still lands.
      appendFileSync(path, '\n' + turnBody('new prompt', 'new answer') + FOOTER_OK);
      expect(kinds(drainCursorTranscript(path, base).events)).toEqual(['user:new prompt', 'assistant_final:new answer']);
    });

    it('several records, the last one without newline', () => {
      writeFileSync(path, turnBody('old', 'old answer') + JSON.stringify(cursorUser('最后一条无换行')));
      const pendingOnly = baselineJsonlCursor(path);
      expect(pendingOnly.newOffset).toBeLessThan(statSync(path).size); // plain baseline would replay it
      expectNoReplay();
    });

    it('single footer without newline still rewinds to its start', () => {
      writeFileSync(path, JSON.stringify({ type: 'turn_ended', status: 'success' }));
      for (const skipTail of [true, false]) {
        expect(baselineCursorTranscript(path, { skipTail })).toEqual({ newOffset: 0, pendingTail: '' });
      }
      writeCursorTurn(path, turnBody('第一轮', 'first answer'));
      expect(kinds(drainCursorTranscript(path, 0).events)).toEqual(['user:第一轮', 'assistant_final:first answer']);
    });

    it('a single unfinished fragment without any newline is skipped like baselineJsonlCursor', () => {
      writeFileSync(path, '{"role":"user","message":{"content":[{"type":"text","text":"half');
      expect(baselineCursorTranscript(path)).toEqual(baselineJsonlCursor(path));
      expect(baselineCursorTranscript(path)).toEqual({ newOffset: statSync(path).size, pendingTail: '' });
    });
  });

  it('does not skip a footer tail, complete or still being written', () => {
    const complete = turnBody('q', 'a');
    for (const tail of [
      JSON.stringify({ type: 'turn_ended', status: 'success' }),
      '{"type":"turn_ended","sta',
    ]) {
      writeFileSync(path, complete + tail);
      for (const skipTail of [true, false]) {
        expect(baselineCursorTranscript(path, { skipTail })).toEqual({ newOffset: Buffer.byteLength(complete), pendingTail: '' });
      }
    }
  });

  it('matches the plain baselines when the transcript has no footer', () => {
    writeFileSync(path, turnBody('q', 'a') + line(cursorUser('最后一行')));
    expect(baselineCursorTranscript(path)).toEqual(baselineJsonlCursor(path));
    expect(baselineCursorTranscript(path, { skipTail: true })).toEqual({ newOffset: statSync(path).size, pendingTail: '' });
  });
});

describe('cursor bridge attribution across footer rewrites (drain + CodexBridgeQueue)', () => {
  const rawPtyContext = { adoptMode: false, state: undefined, backendType: 'pty' } as const;

  function emittedFinals(q: CodexBridgeQueue): string[] {
    return q.drainEmittable().map(t => `${t.turnId}:${t.finalText}`);
  }

  function ingestRawPty(q: CodexBridgeQueue, cursorInputMarkers = false): () => void {
    let offset = 0;
    let state: unknown;
    return () => {
      const result = cursorBridgeSpec.drain(path, offset, { ...rawPtyContext, state, cursorInputMarkers });
      offset = result.newOffset;
      state = result.state;
      q.ingest(result.events);
    };
  }

  function markManagedCursor(q: CodexBridgeQueue, turnId: string, prompt: string, offsetAtMark = 0): string {
    const marker = createCursorInputMarker();
    q.mark(turnId, prompt, undefined, undefined, { jsonlPath: path, offsetAtMark },
      undefined, false, appendCursorInputMarker(prompt, marker), marker);
    return marker;
  }

  it.each(['pty', 'tmux'] as const)('attributes a marked argv opening with exact-input proof on %s', (backendType) => {
    const q = new CodexBridgeQueue();
    const prompt = 'An argv opening prompt long enough to have a stable transcript fingerprint.';
    const marker = createCursorInputMarker();
    const physical = appendCursorInputMarker(prompt, marker);
    const markInput = cursorOpeningBridgeMarkInput({
      logicalPrompt: prompt, physicalPrompt: physical, spawnMarker: marker, backendType,
    });
    expect(markInput.cursorInputMarker).toBe(backendType === 'pty' ? marker : undefined);
    q.mark('argv-opening', prompt, undefined, undefined, { jsonlPath: path, offsetAtMark: 0 },
      undefined, false, markInput.submittedMessage, markInput.cursorInputMarker);

    writeFileSync(path, turnBody(physical, 'opening answer'));
    const result = cursorBridgeSpec.drain(path, 0, {
      adoptMode: false, state: undefined, backendType, cursorInputMarkers: true,
    });
    q.ingest(result.events);
    expect(q.peek()[0]).toMatchObject({ started: true, exactUserInputMatch: true });
    expect(emittedFinals(q)).toEqual(['argv-opening:opening answer']);
  });

  it('correlates rewritten raw-PTY input without claiming exact input consumption', () => {
    const q = new CodexBridgeQueue();
    const ingest = ingestRawPty(q, true);
    const prompt = '<task>\nRead the example project and summarize the README.';
    const marker = markManagedCursor(q, 'first', prompt);
    const recorded = appendCursorInputMarker('<task>\\\nRead the example project and summarize the extracted attachment.', marker);

    writeFileSync(path, line(cursorUser(recorded)));
    ingest();
    expect(q.peek()[0]).toMatchObject({ started: true, exactUserInputMatch: false });
    expect(q.peek()[0]?.nativeUserProof).toBeUndefined();

    appendFileSync(path, line(assistantFinal('response to first')));
    ingest();
    expect(emittedFinals(q)).toEqual(['first:response to first']);

    const exactMarker = markManagedCursor(q, 'exact', prompt, statSync(path).size);
    appendFileSync(path, line(cursorUser(appendCursorInputMarker(prompt, exactMarker))));
    ingest();
    expect(q.peek()[0]?.exactUserInputMatch).toBe(true);
    expect(q.peek()[0]?.nativeUserProof).toBeDefined();
  });

  it('never assigns a matching text prefix to another marked turn', () => {
    const q = new CodexBridgeQueue();
    const ingest = ingestRawPty(q, true);
    const prefix = 'An identical managed prompt prefix long enough for a weak match.';
    const first = markManagedCursor(q, 'first', prefix + ' First request.');
    const second = markManagedCursor(q, 'second', prefix + ' Second request.');
    expect(second).not.toBe(first);

    writeFileSync(path, turnBody(prefix + ' A bare record with no marker.', 'unmarked reply'));
    ingest();
    appendFileSync(path, turnBody(appendCursorInputMarker(prefix + ' Second request.', second), 'real second reply'));
    ingest();
    expect(q.peek().map(turn => [turn.turnId, turn.started])).toEqual([['first', false], ['second', false]]);
    expect(emittedFinals(q)).toEqual([]);

    q.dropPendingTurn('first');
    expect(emittedFinals(q)).toEqual(['second:real second reply']);
  });

  it('rejects finals associated with an unknown or copied marker across multiple drains', () => {
    const q = new CodexBridgeQueue();
    const ingest = ingestRawPty(q, true);
    const prompt = 'A live marked turn.';
    const marker = markManagedCursor(q, 'live', prompt);
    writeFileSync(path, line(cursorUser(appendCursorInputMarker(prompt, marker))));
    ingest();
    expect(q.peek()[0]?.started).toBe(true);

    for (const unrelated of [createCursorInputMarker(), marker]) {
      appendFileSync(path, line(cursorUser(appendCursorInputMarker('A different record.', unrelated))));
      ingest();
      for (const text of ['unowned first assistant row', 'unowned second assistant row']) {
        appendFileSync(path, line(assistantFinal(text)));
        ingest();
      }
    }
    const offset = statSync(path).size;
    appendFileSync(path, line(assistantFinal('a final without a remembered user')));
    q.ingest(cursorBridgeSpec.drain(path, offset, { ...rawPtyContext, cursorInputMarkers: true }).events);
    expect(emittedFinals(q)).toEqual([]);
    expect(q.peek()[0]).toMatchObject({ turnId: 'live', started: true });
  });

  it('preserves the full marker on journal restore and rejects its stale physical row', () => {
    const q = new CodexBridgeQueue();
    const now = Date.now();
    const prompt = 'Mark a user bound to the current transcript.';
    const marker = createCursorInputMarker();
    const submitted = appendCursorInputMarker(prompt, marker);
    const oldRow = turnBody(submitted, 'stale answer');
    writeFileSync(path, oldRow);
    const offsetAtMark = Buffer.byteLength(oldRow);
    q.mark('restored', prompt, now, undefined, { jsonlPath: path, offsetAtMark }, undefined, false, submitted, marker);
    const stored = q.peek()[0]!;
    const resumed = new CodexBridgeQueue();
    resumed.restorePendingTurns([{
      turnId: stored.turnId, fingerprint: stored.contentFingerprint!, wholeInputHash: stored.wholeInputHash,
      markTimeMs: now, jsonlPath: path, offsetAtMark,
    }]);
    const ingest = ingestRawPty(resumed, true);
    ingest();
    expect(resumed.peek()[0]?.started).toBe(false);

    appendFileSync(path, turnBody(submitted, 'live answer'));
    ingest();
    expect(emittedFinals(resumed)).toEqual(['restored:live answer']);
  });

  it('leaves marker-shaped user text literal in an untagged raw PTY session', () => {
    const q = new CodexBridgeQueue();
    const text = appendCursorInputMarker('A literal example string.', createCursorInputMarker());
    q.mark('literal', text);
    writeFileSync(path, turnBody(text, 'literal answer'));
    ingestRawPty(q)();
    expect(emittedFinals(q)).toEqual(['literal:literal answer']);
  });

  it('reads the managed marker and preserves whole-input proof through the real timestamp/user_query envelope', () => {
    // Real cursor-agent transcripts (2026.08–2026.09 fleet artifacts): every
    // user record is `<timestamp>…</timestamp>\n<user_query>\n<submitted>\n</user_query>`,
    // so the marker is an inner line and the envelope must be normalised away
    // before whole-input proof matching (R2 #4390 P2).
    const marker = createCursorInputMarker();
    const inner = appendCursorInputMarker('plain prompt', marker);
    const enveloped = `<timestamp>Wednesday, Dec 2, 2026, 4:00 PM (UTC+8)</timestamp>\n<user_query>\n${inner}\n</user_query>`;
    expect(readCursorInputMarker(enveloped)).toBe(marker);
    expect(unwrapCursorUserInput(enveloped)).toBe(inner);

    const q = new CodexBridgeQueue();
    const ingest = ingestRawPty(q, true);
    const prompt = 'Read the example project and summarize the README.';
    const managedMarker = markManagedCursor(q, 'enveloped', prompt);
    const submitted = appendCursorInputMarker(prompt, managedMarker);
    const recorded = `<timestamp>Wednesday, Dec 2, 2026, 4:00 PM (UTC+8)</timestamp>\n<user_query>\n${submitted}\n</user_query>`;
    writeFileSync(path, line({ role: 'user', message: { content: [{ type: 'text', text: recorded }] } }));
    ingest();
    expect(q.peek()[0]).toMatchObject({
      turnId: 'enveloped', started: true, exactUserInputMatch: true,
    });
    expect(q.peek()[0]?.nativeUserProof).toBeDefined();

    appendFileSync(path, line(assistantFinal('enveloped reply')));
    ingest();
    expect(emittedFinals(q)).toEqual(['enveloped:enveloped reply']);
  });

  it('keeps marker routing but not exact proof when the enveloped record has soft-newline rewrite', () => {
    const q = new CodexBridgeQueue();
    const ingest = ingestRawPty(q, true);
    const prompt = '<task>\nRead the example project and summarize the README.';
    const managedMarker = markManagedCursor(q, 'rewritten', prompt);
    // Raw PTY soft-newline backslash residue plus altered trailing wording.
    const rewritten = appendCursorInputMarker(
      '<task>\\\nRead the example project and summarize the extracted attachment.',
      managedMarker,
    );
    const recorded = `<timestamp>Wednesday, Dec 2, 2026, 4:00 PM (UTC+8)</timestamp>\n<user_query>\n${rewritten}\n</user_query>`;
    writeFileSync(path, line({ role: 'user', message: { content: [{ type: 'text', text: recorded }] } }));
    ingest();
    expect(q.peek()[0]).toMatchObject({ turnId: 'rewritten', started: true, exactUserInputMatch: false });
    expect(q.peek()[0]?.nativeUserProof).toBeUndefined();

    appendFileSync(path, line(assistantFinal('rewritten reply')));
    ingest();
    expect(emittedFinals(q)).toEqual(['rewritten:rewritten reply']);
  });

  it('zero-prompt fresh spawn: every turn starts and closes, not just the first', () => {
    const q = new CodexBridgeQueue();
    let offset = 0; // fresh-empty attach
    const turns: Array<[string, string, string]> = [
      ['t1', '请帮我看一下 README', 'README 已阅'],
      ['t2', '第二个问题：worker 是做什么的', 'worker 管理 CLI 子进程'],
      ['t3', 'third question', 'third answer'],
    ];
    for (const [turnId, prompt, final] of turns) {
      q.mark(turnId, prompt);
      writeCursorTurn(path, turnBody(prompt, final));
      const r = drainCursorTranscript(path, offset);
      offset = r.newOffset;
      q.ingest(r.events);
      expect(emittedFinals(q)).toEqual([`${turnId}:${final}`]);
    }
  });

  it.each([
    { lineEnding: 'LF', newline: '\n' },
    { lineEnding: 'CRLF', newline: '\r\n' },
  ])('attributes fresh raw-PTY input with soft-newline residue before $lineEnding', ({ newline }) => {
    const q = new CodexBridgeQueue();
    const starts: Array<[string, boolean | undefined]> = [];
    q.setTurnStartObserver((turn, evidence) => starts.push([turn.turnId, evidence?.exactUserInputMatch]));

    const routing = ['<botmux_routing>', 'Use the example project.', '</botmux_routing>', 'Summarize the README.'];
    const command = ['Command:', 'printf example \\', '  more'];
    const runtimeFooter = '<runtime_context>Use the current workspace.</runtime_context>';
    const turns = [
      { id: 'first', logical: routing, recorded: [`${routing[0]}\\`, routing[1], `${routing[2]}\\`, routing[3]] },
      {
        id: 'follow-up',
        logical: command,
        submitted: [...command, runtimeFooter],
        recorded: [`${command[0]}\\`, `${command[1]}\\`, command[2], runtimeFooter],
      },
      { id: 'literal', logical: command, recorded: command },
    ];
    let offset = 0;
    for (const { id, logical, submitted, recorded } of turns) {
      const transcript = recorded.join(newline);
      const final = `answer to ${id}`;
      q.mark(id, logical.join('\n'), undefined, undefined, undefined, undefined, false, submitted?.join('\n'));
      writeCursorTurn(path, turnBody(transcript, final));
      const result = cursorBridgeSpec.drain(path, offset, rawPtyContext);
      offset = result.newOffset;
      expect(result.events[0]).toMatchObject({ kind: 'user', text: transcript });
      q.ingest(result.events);
      expect(emittedFinals(q)).toEqual([`${id}:${final}`]);
    }
    expect(starts).toEqual([['first', false], ['follow-up', false], ['literal', true]]);
  });

  it('attributes raw-PTY residue for literal pasted_content-shaped input through the real bridge', () => {
    const q = new CodexBridgeQueue();
    const logical = '<pasted_content id="literal">\nline one\nline two\n</pasted_content id="literal">';
    const recorded = '<pasted_content id="literal">\\\nline one\nline two\n</pasted_content id="literal">';
    q.mark('literal-wrapper', logical);
    writeCursorTurn(path, turnBody(recorded, 'wrapper answer'));
    q.ingest(cursorBridgeSpec.drain(path, 0, rawPtyContext).events);
    expect(emittedFinals(q)).toEqual(['literal-wrapper:wrapper answer']);
  });

  it('does not attribute a raw-PTY record that only shares the pending prompt prefix after removing residue', () => {
    const q = new CodexBridgeQueue();
    q.mark('pending', '<task>\nRead the example project and summarize the README.');
    writeCursorTurn(path, turnBody('<task>\\\nRead the example project and summarize the changelog.', 'other answer'));
    q.ingest(cursorBridgeSpec.drain(path, 0, rawPtyContext).events);
    expect(q.peek()).toEqual([expect.objectContaining({ turnId: 'pending', started: false })]);
    expect(emittedFinals(q)).toEqual([]);
  });

  it('does not replay an ambiguous raw-PTY record onto a later literal input after the head is dropped', () => {
    const q = new CodexBridgeQueue();
    const literal = '<task>\\\nRead the example project.';
    q.mark('clean', '<task>\nRead the example project.');
    q.mark('literal', literal);
    let offset = 0;
    let state: unknown;
    const ingest = () => {
      const result = cursorBridgeSpec.drain(path, offset, { ...rawPtyContext, state });
      offset = result.newOffset;
      state = result.state;
      q.ingest(result.events);
    };
    writeFileSync(path, line(cursorUser(literal)));
    ingest();
    expect(q.peek().find(turn => turn.turnId === 'clean')).toMatchObject({ started: false });

    expect(q.dropPendingTurn('clean')).toMatchObject({ turnId: 'clean' });
    expect(q.peek()).toEqual([expect.objectContaining({ turnId: 'literal', started: false })]);

    appendFileSync(path, line(assistantFinal('ambiguous answer')));
    ingest();
    appendFileSync(path, line(cursorUser(literal)));
    ingest();
    expect(q.peek()).toEqual([expect.objectContaining({ turnId: 'literal', started: true })]);
    q.mark('new', 'Another unrelated question.');
    expect(emittedFinals(q)).toEqual([]);

    appendFileSync(path, line(assistantFinal('literal answer')));
    ingest();
    expect(emittedFinals(q)).toEqual(['literal:literal answer']);
  });

  it('does not bind a late raw-PTY record for a cancelled literal input to the clean successor', () => {
    let now = Date.now();
    const q = new CodexBridgeQueue(() => now);
    const literal = '<task>\\\nRead the example project.';
    const clean = '<task>\nRead the example project.';
    q.mark('cancelled', literal);
    q.mark('successor', clean);
    expect(q.dropPendingTurn('cancelled')).toMatchObject({ turnId: 'cancelled' });
    now += STRUCTURED_SUBMIT_START_GRACE_MS + 1;
    q.refreshUnstartedHeadAttributionLease(now, CURSOR_BUSY_REFRESH_MAX_MS);
    expect(q.pruneExpiredPreStartHeads()).toEqual([]);

    writeCursorTurn(path, turnBody(literal, 'cancelled answer'));
    const first = cursorBridgeSpec.drain(path, 0, rawPtyContext);
    q.ingest(first.events);
    expect(q.peek()).toEqual([expect.objectContaining({ turnId: 'successor', started: false })]);
    expect(emittedFinals(q)).toEqual([]);

    writeCursorTurn(path, turnBody(clean, 'successor answer'));
    q.ingest(cursorBridgeSpec.drain(path, first.newOffset, rawPtyContext).events);
    expect(emittedFinals(q)).toEqual(['successor:successor answer']);
  });

  it('does not reassign a buffered literal turn after its drop evidence expires', () => {
    let now = Date.now();
    const startedAt = now;
    const q = new CodexBridgeQueue(() => now);
    const ingest = ingestRawPty(q);
    const literal = '<task>\\\nRead the example project.';
    const clean = '<task>\nRead the example project.';
    q.mark('unrelated', 'A completely unrelated head prompt.');
    q.mark('cancelled', literal);
    q.mark('successor', clean);
    expect(q.dropPendingTurn('cancelled')).toMatchObject({ turnId: 'cancelled' });

    now = startedAt + 1_000;
    writeCursorTurn(path, turnBody(literal, 'buffered literal answer'));
    ingest();
    expect(emittedFinals(q)).toEqual([]);
    expect(q.peek().map(turn => turn.turnId)).toEqual(['unrelated', 'successor']);

    for (let elapsed = 20_000; elapsed <= CURSOR_BUSY_REFRESH_MAX_MS; elapsed += 20_000) {
      now = startedAt + elapsed;
      q.refreshUnstartedHeadAttributionLease(now, CURSOR_BUSY_REFRESH_MAX_MS);
    }
    now = startedAt + CURSOR_BUSY_REFRESH_MAX_MS + STRUCTURED_SUBMIT_START_GRACE_MS + 1;
    const dropped = q.pruneExpiredPreStartHeads(now);
    expect(emittedFinals(q)).toEqual([]);
    expect(dropped.map(turn => turn.turnId)).toEqual(['unrelated', 'successor']);
    expect(dropped.every(turn => !turn.started && turn.finalText === undefined)).toBe(true);
    expect(q.peek()).toEqual([]);
  });

  it('does not reassign a buffered literal turn after its drop evidence is evicted', () => {
    let now = Date.now();
    const q = new CodexBridgeQueue(() => now);
    const ingest = ingestRawPty(q);
    const literal = '<task>\\\nRead the example project.';
    const clean = '<task>\nRead the example project.';
    q.mark('unrelated', 'A completely unrelated head prompt.');
    q.mark('cancelled', literal);
    q.mark('successor', clean);
    for (let i = 0; i < 20; i++) q.mark(`other-${i}`, `Other pending prompt ${i}.`);
    expect(q.dropPendingTurn('cancelled')).toMatchObject({ turnId: 'cancelled' });

    now += 1_000;
    writeCursorTurn(path, turnBody(literal, 'buffered literal answer'));
    ingest();
    expect(emittedFinals(q)).toEqual([]);
    for (let i = 0; i < 20; i++) {
      expect(q.dropPendingTurn(`other-${i}`)).toMatchObject({ turnId: `other-${i}` });
      expect(emittedFinals(q)).toEqual([]);
    }
    expect(q.dropPendingTurn('unrelated')).toMatchObject({ turnId: 'unrelated' });
    expect(emittedFinals(q)).toEqual([]);
    expect(q.peek()).toEqual([expect.objectContaining({ turnId: 'successor', started: false })]);

    writeCursorTurn(path, turnBody(clean, 'clean successor answer'));
    ingest();
    expect(emittedFinals(q)).toEqual(['successor:clean successor answer']);
  });

  it('allows a raw-exact literal retry after observing its cancelled predecessor conflict', () => {
    const q = new CodexBridgeQueue();
    const ingest = ingestRawPty(q);
    const literal = '<task>\\\nRead the example project.';
    q.mark('unrelated', 'A completely unrelated head prompt.');
    q.mark('cancelled', literal);
    expect(q.dropPendingTurn('cancelled')).toMatchObject({ turnId: 'cancelled' });
    q.mark('retry', literal);

    writeCursorTurn(path, turnBody(literal, 'literal retry answer'));
    ingest();
    expect(emittedFinals(q)).toEqual([]);
    expect(q.dropPendingTurn('unrelated')).toMatchObject({ turnId: 'unrelated' });
    expect(emittedFinals(q)).toEqual(['retry:literal retry answer']);
  });

  it.each([
    { mode: 'tmux', adoptMode: false, state: undefined, backendType: 'tmux' },
    { mode: 'adopted PTY', adoptMode: true, state: undefined, backendType: 'pty' },
  ] as const)('keeps trailing backslashes significant in $mode input attribution', (context) => {
    const q = new CodexBridgeQueue();
    q.setLocalTurns(context.adoptMode);
    q.mark('pending', '<task>\nRead the example project.');
    writeCursorTurn(path, turnBody('<task>\\\nRead the example project.', 'local answer'));
    q.ingest(cursorBridgeSpec.drain(path, 0, context).events);
    expect(q.drainEmittable().map(turn => turn.isLocal)).toEqual(context.adoptMode ? [true] : []);
    expect(q.peek()).toEqual([expect.objectContaining({ turnId: 'pending', started: false })]);
  });

  it('adopt baseline: history is not replayed and the first live turn is attributed', () => {
    writeCursorTurn(path, turnBody('历史问题', 'history answer'));
    const q = new CodexBridgeQueue();
    const base = baselineCursorTranscript(path, { skipTail: true })!;
    q.mark('live', '飞书里的新问题');
    writeCursorTurn(path, turnBody('飞书里的新问题', '新回答'));
    const r = drainCursorTranscript(path, base.newOffset);
    q.ingest(r.events);
    expect(emittedFinals(q)).toEqual(['live:新回答']);
  });
});

describe('cursorBridgeSpec.drain adopt-mode sentinel contract (review 6138530846)', () => {
  const adoptCase = 'BOTMUX_NOTHING_TO_SEND\n\n**Final Check**\n\nMy plan is to deploy at noon.';

  function specDrain(text: string, adoptMode: boolean) {
    writeFileSync(path, line(assistantFinal(text)));
    // The Cursor spec drain only reads ctx.adoptMode / ctx.backendType /
    // ctx.state on this path; a minimal context exercises the real adapter
    // wiring (cursor.ts passes ctx.adoptMode into drainCursorTranscript).
    return cursorBridgeSpec.drain(path, 0, { adoptMode, backendType: 'pty', state: {} } as any);
  }

  it('adopt: passes the sentinel-prefixed block through verbatim so the plan body is delivered', () => {
    const r = specDrain(adoptCase, true);
    const ev = r.events.find(e => e.kind === 'assistant_final');
    expect(ev).toBeDefined();
    expect(ev!.text).toBe(adoptCase);
    expect(isBridgeNothingToSendFinal(ev!.text)).toBe(false);
    expect(bridgePostText(ev!.text, true)).toContain('My plan is to deploy at noon.');
  });

  it('non-adopt: keeps rule-1 stripping to the bare sentinel (silence contract)', () => {
    const r = specDrain(adoptCase, false);
    const ev = r.events.find(e => e.kind === 'assistant_final');
    expect(ev).toBeDefined();
    expect(ev!.text).toBe('BOTMUX_NOTHING_TO_SEND');
    expect(isBridgeNothingToSendFinal(ev!.text)).toBe(true);
  });
});

describe('non-regular transcript paths never block the worker', () => {
  it('reports a directory as empty', () => {
    const sub = join(dir, 'not-a-file.jsonl');
    mkdirSync(sub);
    for (const skipTail of [true, false]) {
      expect(baselineCursorTranscript(sub, { skipTail })).toEqual({ newOffset: 0, pendingTail: '' });
    }
    expect(drainCursorTranscript(sub, 0)).toEqual({ events: [], newOffset: 0, pendingTail: '' });
    expect(drainCursorTranscript(sub, 7)).toEqual({ events: [], newOffset: 7, pendingTail: '' });
  });

  // A FIFO with no writer makes a blocking open(2) wait forever, freezing the
  // synchronous attach / drain. Probe it in a child so a regression fails on
  // the timeout instead of hanging the test runner.
  it.skipIf(process.platform === 'win32')('opens a FIFO without blocking and treats it as empty', () => {
    const fifo = join(dir, 'fifo.jsonl');
    const mk = spawnSync('mkfifo', [fifo]);
    expect(mk.status, String(mk.stderr)).toBe(0);
    const mod = pathToFileURL(resolve('src/services/cursor-transcript.ts')).href;
    const snippet = `
      const { baselineCursorTranscript, drainCursorTranscript } = await import(${JSON.stringify(mod)});
      const p = ${JSON.stringify(fifo)};
      console.log(JSON.stringify({
        adopt: baselineCursorTranscript(p, { skipTail: true }),
        resume: baselineCursorTranscript(p),
        drain0: drainCursorTranscript(p, 0),
        drain7: drainCursorTranscript(p, 7),
      }));
    `;
    const res = spawnSyncTsEvalWithRepoImports(snippet, { encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' });
    expect(res.signal, `child blocked on the FIFO; stderr=${res.stderr}`).toBeNull();
    expect(res.status, String(res.stderr)).toBe(0);
    const out = JSON.parse(String(res.stdout).trim().split('\n').pop()!);
    expect(out).toEqual({
      adopt: { newOffset: 0, pendingTail: '' },
      resume: { newOffset: 0, pendingTail: '' },
      drain0: { events: [], newOffset: 0, pendingTail: '' },
      drain7: { events: [], newOffset: 7, pendingTail: '' },
    });
  }, 90_000);
});
