import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  createProjectWorkstreamAttachments,
  MAX_ATTACHMENT_RECORD_BYTES,
  projectAttachmentRecordPath,
  readProjectAttachmentRecord,
  type ProjectAttachmentActor,
  type ProjectAttachmentRecord,
  type ProjectAttachmentSource,
  type ProjectWorkstreamAttachmentDeps,
} from '../src/services/project-workstream-attachments.js';
import {
  ProjectCoordinator, type ProjectCoordinatorAction, type ProjectCoordinatorContext, type ProjectCoordinatorTransport,
} from '../src/services/project-coordinator.js';
import { mutateProjectGroup, readProjectGroup } from '../src/services/project-group-store.js';
import {
  readGroupCollaborationMode, writeGroupCollaborationMode,
} from '../src/services/group-collaboration-mode-store.js';
import { updateDispatchRegistry } from '../src/core/dispatch-registry.js';
import { verifyDispatchReportBinding } from '../src/core/dispatch-report-binding.js';

const SECRET = 'synthetic-hardening-test-secret';
const cleanupDirs: string[] = [];
const chmodRestore: { path: string; mode: number }[] = [];

afterEach(() => {
  for (const item of chmodRestore.splice(0).reverse()) {
    try { chmodSync(item.path, item.mode); } catch { /* ignore */ }
  }
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(process.env.SESSION_DATA_DIR!, prefix));
  cleanupDirs.push(dir);
  return dir;
}

function journalDirOf(dataDir: string): string {
  return join(dataDir, '.dashboard-secret.project-attachments');
}

function sha256File(rootMessageId: string): string {
  return `${createHash('sha256').update(rootMessageId).digest('hex')}.json`;
}

function writeJournalRaw(dataDir: string, fileName: string, content: string): string {
  const dir = journalDirOf(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = join(dir, fileName);
  writeFileSync(filePath, content, { mode: 0o600 });
  return filePath;
}

function makeRecord(overrides: Partial<ProjectAttachmentRecord> = {}): ProjectAttachmentRecord {
  const rootMessageId = overrides.rootMessageId ?? 'om_topic';
  const chatId = overrides.chatId ?? 'oc_group';
  return {
    version: 1,
    operationId: 'op-1',
    projectGeneration: '2026-11-11T00:00:00.000Z',
    chatId,
    rootMessageId,
    coordinatorSessionId: 'main-one',
    coordinatorLarkAppId: 'cli_main',
    coordinatorOwnerKey: 'union:on_owner',
    source: {
      sessionId: 'source-one',
      larkAppId: 'cli_worker',
      chatId,
      rootMessageId,
      scope: 'thread',
      status: 'active',
      ownerKey: 'union:on_owner',
      routeRevision: 1,
      source: 'relay',
      ordinary: true,
      reportCapability: 'verified',
    },
    revision: 1,
    state: 'active',
    phase: 'active',
    title: '合成任务',
    purpose: '测试用途',
    createdAt: '2026-11-11T00:00:00.000Z',
    updatedAt: '2026-11-11T00:00:00.000Z',
    ...overrides,
  };
}

async function createFixture(options: {
  depsOverride?: Partial<ProjectWorkstreamAttachmentDeps>;
  initialNow?: string;
} = {}) {
  const dataDir = makeTempDir('ws-att-harden-');
  let clock = options.initialNow ?? '2026-11-11T00:00:00.000Z';
  const actor: ProjectAttachmentActor = {
    sessionId: 'main-one',
    larkAppId: 'cli_main',
    chatId: 'oc_group',
    scope: 'chat',
    ownerKey: 'union:on_owner',
    repostOnExpired: true,
  };
  const sources = new Map<string, ProjectAttachmentSource>();
  const defaultSource: ProjectAttachmentSource = {
    sessionId: 'source-one',
    larkAppId: 'cli_worker',
    chatId: 'oc_group',
    rootMessageId: 'om_topic',
    scope: 'thread',
    status: 'active',
    ownerKey: 'union:on_owner',
    routeRevision: 1,
    source: 'relay',
    ordinary: true,
    reportCapability: 'verified',
    title: '会话标题',
  };
  sources.set(`${defaultSource.larkAppId}:${defaultSource.sessionId}`, defaultSource);

  const transport: ProjectCoordinatorTransport = {
    sendCard: vi.fn(async () => 'om_card'),
    updateCard: vi.fn(async () => {}),
    pinMessage: vi.fn(async () => true),
    unpinMessage: vi.fn(async () => true),
    resolveThreadId: vi.fn(async () => null),
    isMessageWithdrawn: () => false,
    isMessageUpdateExpired: () => false,
    brand: () => 'feishu',
  };
  const coordinator = new ProjectCoordinator(transport);

  async function initChat(chatId: string, coordinatorSessionId = 'main-one', coordinatorAppId = 'cli_main') {
    await writeGroupCollaborationMode(dataDir, {
      chatId,
      mode: 'project',
      coordinatorAppId,
      workerAppIds: ['cli_worker'],
    });
    await coordinator.run(
      { dataDir, chatId, larkAppId: coordinatorAppId, coordinatorSessionId },
      { action: 'init', title: `项目-${chatId}`, goal: '加固测试' },
    );
  }

  await initChat('oc_group');

  const getSource = vi.fn(async (appId: string, sessionId: string) => {
    const found = sources.get(`${appId}:${sessionId}`);
    return found ? structuredClone(found) : undefined;
  });
  const projectRun = vi.fn((
    ctx: ProjectCoordinatorContext, action: ProjectCoordinatorAction, beforeApply?: () => void,
  ) => coordinator.run(ctx, action, beforeApply));

  const deps: ProjectWorkstreamAttachmentDeps = {
    dataDir,
    getSource,
    projectRun,
    getProject: (chatId: string) => readProjectGroup(dataDir, chatId),
    getMode: (chatId: string) => readGroupCollaborationMode(dataDir, chatId),
    reportSecret: () => SECRET,
    lookupRoot: async () => true,
    now: () => clock,
    ...options.depsOverride,
  };
  const service = createProjectWorkstreamAttachments(deps);
  const request = {
    sourceSessionId: 'source-one',
    sourceLarkAppId: 'cli_worker',
    rootMessageId: 'om_topic',
    title: '迁入任务',
  };
  const readRegistry = (): Record<string, any> => {
    const p = join(dataDir, 'orchestrate-dispatch.json');
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {};
  };

  return {
    dataDir,
    actor,
    request,
    sources,
    transport,
    coordinator,
    deps,
    service,
    getSource,
    projectRun,
    initChat,
    readRegistry,
    setNow: (next: string) => { clock = next; },
    setSource: (src: ProjectAttachmentSource) => {
      sources.set(`${src.larkAppId}:${src.sessionId}`, src);
    },
    getStoredSource: (sessionId = 'source-one', appId = 'cli_worker') => sources.get(`${appId}:${sessionId}`)!,
  };
}

describe('project workstream attachments hardening', () => {
  describe('directory symlink containment, permissions, dataDir validation & hash binding', () => {
    it('rejects a symlinked journal directory pointing to an external 0700 directory across read, attach, reconcile, and observe', async () => {
      const f = await createFixture();
      const externalDir = makeTempDir('ws-att-external-');
      chmodSync(externalDir, 0o700);
      const project = readProjectGroup(f.dataDir, 'oc_group')!;
      const forged = makeRecord({
        projectGeneration: project.createdAt,
        rootMessageId: 'om_topic',
        title: '外部伪造记录',
      });
      writeFileSync(join(externalDir, sha256File('om_topic')), JSON.stringify(forged), { mode: 0o600 });
      symlinkSync(externalDir, journalDirOf(f.dataDir));

      expect(() => readProjectAttachmentRecord(f.dataDir, 'oc_group', 'om_topic'))
        .toThrow('unsafe_attachment_directory');
      await expect(f.service.attach(f.actor, f.request))
        .rejects.toThrow('unsafe_attachment_directory');
      await expect(f.service.reconcile(f.actor))
        .rejects.toThrow('unsafe_attachment_directory');
      await expect(f.service.observe(f.getStoredSource()))
        .rejects.toThrow('unsafe_attachment_directory');
    });

    it('rejects dangling symlink and non-directory file at journal directory path without creating external targets', async () => {
      const f1 = await createFixture();
      const outsideParent = makeTempDir('ws-att-dangle-');
      const missingTarget = join(outsideParent, 'should-never-exist');
      symlinkSync(missingTarget, journalDirOf(f1.dataDir));

      expect(() => readProjectAttachmentRecord(f1.dataDir, 'om_topic'))
        .toThrow('unsafe_attachment_directory');
      await expect(f1.service.attach(f1.actor, f1.request))
        .rejects.toThrow('unsafe_attachment_directory');
      expect(existsSync(missingTarget)).toBe(false);

      const f2 = await createFixture();
      writeFileSync(journalDirOf(f2.dataDir), 'not-a-directory', { mode: 0o600 });
      expect(() => readProjectAttachmentRecord(f2.dataDir, 'om_topic'))
        .toThrow('unsafe_attachment_directory');
      await expect(f2.service.attach(f2.actor, f2.request))
        .rejects.toThrow('unsafe_attachment_directory');
    });

    it('rejects group/other-writable journal directories across read, attach, reconcile, and observe', async () => {
      const f = await createFixture();
      await f.service.attach(f.actor, f.request);
      const dir = journalDirOf(f.dataDir);
      chmodRestore.push({ path: dir, mode: 0o700 });
      chmodSync(dir, 0o777);

      expect(() => readProjectAttachmentRecord(f.dataDir, 'oc_group', 'om_topic'))
        .toThrow('unsafe_attachment_directory');
      await expect(f.service.attach(f.actor, f.request))
        .rejects.toThrow('unsafe_attachment_directory');
      await expect(f.service.reconcile(f.actor))
        .rejects.toThrow('unsafe_attachment_directory');
      await expect(f.service.observe(f.getStoredSource()))
        .rejects.toThrow('unsafe_attachment_directory');
    });

    it('rejects empty, whitespace-only, or control-character dataDir values', () => {
      for (const bad of ['', '   ', '/tmp/bad\0dir', '/tmp/bad\ndir', '/tmp/bad\x1fdir']) {
        expect(() => projectAttachmentRecordPath(bad, 'om_topic')).toThrow('unsafe_attachment_directory');
        expect(() => readProjectAttachmentRecord(bad, 'om_topic')).toThrow('unsafe_attachment_directory');
      }
    });

    it('rejects/isolates journal files whose 64-hex filename does not match sha256(record.rootMessageId)', async () => {
      const f = await createFixture();
      await f.service.attach(f.actor, f.request);
      const project = readProjectGroup(f.dataDir, 'oc_group')!;
      const spoofedRecord = makeRecord({
        operationId: 'op-spoofed',
        projectGeneration: project.createdAt,
        rootMessageId: 'om_spoofed',
        source: { ...f.getStoredSource(), rootMessageId: 'om_spoofed' },
      });
      // Stored under wrong 64-hex filename (hash of a different root).
      writeJournalRaw(f.dataDir, sha256File('om_other_hash'), JSON.stringify(spoofedRecord));

      const reconciled = await f.service.reconcile(f.actor);
      expect(reconciled.attachments.map(a => a.rootMessageId)).toEqual(['om_topic']);
      expect(f.readRegistry().om_spoofed).toBeUndefined();

      f.getStoredSource().status = 'closed';
      const chats = await f.service.observe(structuredClone(f.getStoredSource()));
      expect(chats).toEqual(['oc_group']);
      expect(f.readRegistry().om_spoofed).toBeUndefined();
      expect(readProjectAttachmentRecord(f.dataDir, 'om_topic')?.state).toBe('closed');
    });
  });

  describe('schema validation, whitelist persistence & bounded capacity governance', () => {
    it('persists only whitelisted source fields, stripping extra large runtime properties and display fields', async () => {
      const f = await createFixture();
      const noisySource = {
        ...f.getStoredSource(),
        title: '展示标题',
        recentSummary: '近期摘要',
        botName: 'BotAlpha',
        rawTranscript: 'SECRET_TRANSCRIPT_'.repeat(5_000),
        secretToken: 'should-never-hit-disk',
        extraNested: { credentials: 'top-secret' },
      } as ProjectAttachmentSource;
      f.getSource.mockImplementation(async () => structuredClone(noisySource));

      const res = await f.service.attach(f.actor, f.request);
      expect(res.registered).toBe(true);

      const rawText = readFileSync(projectAttachmentRecordPath(f.dataDir, 'om_topic'), 'utf8');
      expect(Buffer.byteLength(rawText, 'utf8')).toBeLessThan(MAX_ATTACHMENT_RECORD_BYTES);
      expect(rawText).not.toContain('SECRET_TRANSCRIPT_');
      expect(rawText).not.toContain('should-never-hit-disk');
      expect(rawText).not.toContain('extraNested');
      const parsed = JSON.parse(rawText) as ProjectAttachmentRecord;
      expect(parsed.source).not.toHaveProperty('rawTranscript');
      expect(parsed.source).not.toHaveProperty('secretToken');
      expect(parsed.source).not.toHaveProperty('title');
      expect(parsed.source).not.toHaveProperty('recentSummary');
      expect(parsed.source).not.toHaveProperty('botName');
    });

    it('rejects invalid source schema fields and malformed/out-of-bounds journal records', async () => {
      const f = await createFixture();
      for (const patch of [
        { scope: 'channel' as unknown as 'thread' },
        { ordinary: 'true' as unknown as boolean },
        { status: '' },
        { status: 's'.repeat(65) },
        { chatType: 'broadcast' as unknown as 'group' },
      ]) {
        f.setSource({ ...f.getStoredSource(), ...patch });
        await expect(f.service.attach(f.actor, f.request)).rejects.toThrow('source_session_unavailable');
      }

      const fileName = sha256File('om_corrupt');
      const badPayloads = [
        '{not-valid-json',
        'null',
        '[]',
        '42',
        JSON.stringify(makeRecord({
          rootMessageId: 'om_corrupt',
          source: { ...makeRecord().source, rootMessageId: 'om_corrupt', scope: 'invalid' as unknown as 'thread' },
        })),
        JSON.stringify(makeRecord({
          rootMessageId: 'om_corrupt',
          source: { ...makeRecord().source, rootMessageId: 'om_corrupt', ordinary: 1 as unknown as boolean },
        })),
        JSON.stringify(makeRecord({
          rootMessageId: 'om_corrupt',
          pendingReport: {
            sourceSessionId: 'source-one',
            revision: 1,
            routeRevision: 1,
            status: 'in_progress',
            content: 'ok',
            at: '2026-11-11T00:00:00.000Z',
            progress: 101,
          },
        })),
        JSON.stringify(makeRecord({
          rootMessageId: 'om_corrupt',
          pendingReport: {
            sourceSessionId: 'source-one',
            revision: 1,
            routeRevision: 1,
            status: 'in_progress',
            content: 'ok',
            at: '2026-11-11T00:00:00.000Z',
            progress: 50.5,
          },
        })),
        JSON.stringify(makeRecord({
          rootMessageId: 'om_corrupt',
          pendingReport: {
            sourceSessionId: 'source-one',
            revision: 1,
            routeRevision: 1,
            status: 'in_progress',
            content: 'ok',
            at: '2026-11-11T00:00:00.000Z',
            remaining: 'x'.repeat(301),
          },
        })),
      ];
      for (const payload of badPayloads) {
        writeJournalRaw(f.dataDir, fileName, payload);
        expect(() => readProjectAttachmentRecord(f.dataDir, 'om_corrupt'))
          .toThrow('invalid_project_attachment_record');
      }
    });

    it('enforces per-chat and global limits and auto-reclaims expired generations and aged pending orphans before rejecting', async () => {
      const f = await createFixture({
        depsOverride: {
          maxAttachmentsPerChat: 2,
          maxTotalAttachmentRecords: 3,
          pendingGraceMs: 60_000,
        },
        initialNow: '2026-11-11T00:00:00.000Z',
      });
      await f.initChat('oc_group_2');
      const actor2: ProjectAttachmentActor = { ...f.actor, chatId: 'oc_group_2' };

      const addSource = (chatId: string, idx: number): { source: ProjectAttachmentSource; req: typeof f.request } => {
        const root = `om_cap_${idx}`;
        const sessionId = `src-${idx}`;
        const src: ProjectAttachmentSource = {
          sessionId,
          larkAppId: 'cli_worker',
          chatId,
          rootMessageId: root,
          scope: 'thread',
          status: 'active',
          ownerKey: 'union:on_owner',
          routeRevision: 1,
          source: 'relay',
          ordinary: true,
          reportCapability: 'verified',
        };
        f.setSource(src);
        return { source: src, req: { sourceSessionId: sessionId, sourceLarkAppId: 'cli_worker', rootMessageId: root, title: `任务${idx}` } };
      };

      const item1 = addSource('oc_group', 1);
      const item2 = addSource('oc_group', 2);
      const item3 = addSource('oc_group', 3);
      expect((await f.service.attach(f.actor, item1.req)).registered).toBe(true);
      expect((await f.service.attach(f.actor, item2.req)).registered).toBe(true);
      // Per-chat cap reached (2/2): new root rejected, re-attach of existing root still allowed.
      await expect(f.service.attach(f.actor, item3.req)).rejects.toThrow('project_attachment_limit_exceeded');
      expect((await f.service.attach(f.actor, item1.req)).registered).toBe(true);

      // Global cap reached (3/3): chat 2 can add 1 (total=3), then next fails.
      const item4 = addSource('oc_group_2', 4);
      const item5 = addSource('oc_group_2', 5);
      expect((await f.service.attach(actor2, item4.req)).registered).toBe(true);
      await expect(f.service.attach(actor2, item5.req)).rejects.toThrow('project_attachment_limit_exceeded');

      // Recreating oc_group_2 makes item4 an expired generation; attaching item5 auto-reclaims item4 & its registry row.
      await mutateProjectGroup(f.dataDir, 'oc_group_2', current => ({
        ...current!,
        createdAt: '2026-11-11T00:05:00.000Z',
        workstreams: [],
      }));
      expect((await f.service.attach(actor2, item5.req)).registered).toBe(true);
      expect(readProjectAttachmentRecord(f.dataDir, 'om_cap_4')).toBeUndefined();
      expect(f.readRegistry().om_cap_4).toBeUndefined();

      // Now replace item5 with an aged orphan pending record and confirm reclamation unlocks a fresh attach.
      await mutateProjectGroup(f.dataDir, 'oc_group_2', current => ({
        ...current!,
        createdAt: '2026-11-11T00:10:00.000Z',
        workstreams: [],
      }));
      const item6 = addSource('oc_group_2', 6);
      f.projectRun.mockRejectedValueOnce(new Error('transient_write_err'));
      expect((await f.service.attach(actor2, item6.req)).registered).toBe(false);
      expect(readProjectAttachmentRecord(f.dataDir, 'om_cap_6')?.phase).toBe('pending');

      // Before grace period elapses, item7 still hits global cap (3/3: item1, item2, pending item6).
      const item7 = addSource('oc_group_2', 7);
      await expect(f.service.attach(actor2, item7.req)).rejects.toThrow('project_attachment_limit_exceeded');

      // Advance clock past pendingGraceMs (60s): item6 orphan pending is reclaimed and item7 succeeds.
      f.setNow('2026-11-11T00:12:00.000Z');
      expect((await f.service.attach(actor2, item7.req)).registered).toBe(true);
      expect(readProjectAttachmentRecord(f.dataDir, 'om_cap_6')).toBeUndefined();
      expect(f.readRegistry().om_cap_6).toBeUndefined();
    });

    it('scans beyond 512 records without silent truncation so observe still downgrades active bindings past index 512', async () => {
      const f = await createFixture();
      // Find a rootMessageId whose sha256 filename sorts strictly after 520 other valid journal files.
      const candidates = Array.from({ length: 525 }, (_, i) => {
        const root = `om_bulk_${i}`;
        return { root, file: sha256File(root) };
      }).sort((a, b) => a.file.localeCompare(b.file));
      const target = candidates[candidates.length - 1]!;
      const padding = candidates.slice(0, 520);

      for (const pad of padding) {
        const rec = makeRecord({
          operationId: `op-${pad.root}`,
          chatId: 'oc_other_bulk',
          rootMessageId: pad.root,
          source: {
            sessionId: `pad-src-${pad.root}`,
            larkAppId: 'cli_worker',
            chatId: 'oc_other_bulk',
            rootMessageId: pad.root,
            scope: 'thread',
            status: 'active',
            ownerKey: 'union:on_owner',
            routeRevision: 1,
            source: 'relay',
            ordinary: true,
            reportCapability: 'verified',
          },
        });
        writeJournalRaw(f.dataDir, pad.file, JSON.stringify(rec));
      }

      // Attach target via a service configured with high total cap to simulate pre-existing >512 directory.
      const bigService = createProjectWorkstreamAttachments({
        ...f.deps,
        maxTotalAttachmentRecords: 1000,
      });
      const targetSource: ProjectAttachmentSource = {
        ...f.getStoredSource(),
        sessionId: 'source-tail',
        rootMessageId: target.root,
      };
      f.setSource(targetSource);
      expect((await bigService.attach(f.actor, {
        sourceSessionId: 'source-tail',
        sourceLarkAppId: 'cli_worker',
        rootMessageId: target.root,
        title: '排在520后的任务',
      })).registered).toBe(true);

      // Observe source closing with the standard default service: must NOT silently drop past 512!
      targetSource.status = 'closed';
      const affected = await f.service.observe(structuredClone(targetSource));
      expect(affected).toEqual(['oc_group']);
      expect(readProjectAttachmentRecord(f.dataDir, 'oc_group', target.root)?.state).toBe('closed');
      expect(readProjectGroup(f.dataDir, 'oc_group')?.workstreams[0]?.attachment?.state).toBe('closed');
      const binding = verifyDispatchReportBinding(SECRET, target.root, f.readRegistry()[target.root]?.reportBinding);
      expect(binding?.attachment?.state).toBe('closed');
    });
  });

  describe('active re-attach preservation & concurrent-safe locked cleanup', () => {
    it('does not downgrade an already-active attachment to pending or bump persisted revision when re-attach fails before commit', async () => {
      const f = await createFixture();
      expect((await f.service.attach(f.actor, f.request)).registered).toBe(true);
      const beforeRecord = readProjectAttachmentRecord(f.dataDir, 'oc_group', 'om_topic')!;
      expect(beforeRecord).toMatchObject({ phase: 'active', state: 'active', revision: 1 });

      // Attempt re-attach with a new source session while projectRun fails before commit.
      f.setSource({ ...f.getStoredSource(), sessionId: 'source-two' });
      f.projectRun.mockRejectedValueOnce(new Error('project_write_failed'));
      await expect(f.service.attach(f.actor, {
        ...f.request,
        sourceSessionId: 'source-two',
        expectedRevision: 1,
      })).rejects.toThrow('project_write_failed');

      // Disk record and registry must remain intact as active revision 1 (original source).
      const afterFail = readProjectAttachmentRecord(f.dataDir, 'oc_group', 'om_topic')!;
      expect(afterFail).toMatchObject({
        phase: 'active',
        state: 'active',
        revision: 1,
        source: { sessionId: 'source-one' },
      });
      const binding = verifyDispatchReportBinding(SECRET, 'om_topic', f.readRegistry().om_topic?.reportBinding);
      expect(binding?.attachment).toMatchObject({
        state: 'active',
        revision: 1,
        sourceSessionId: 'source-one',
      });

      // Manual update must still succeed (not bricked in pending state).
      expect(await f.service.update(f.actor, {
        rootMessageId: 'om_topic',
        status: 'in_progress',
        content: '仍可正常推进',
      })).toMatchObject({ registered: true });

      // Retrying re-attach with expectedRevision: 1 now succeeds cleanly without revision conflict.
      expect(await f.service.attach(f.actor, {
        ...f.request,
        sourceSessionId: 'source-two',
        expectedRevision: 1,
      })).toMatchObject({
        registered: true,
        attachment: { sourceSessionId: 'source-two', revision: 2, state: 'active' },
      });
    });

    it('serializes concurrent attach and reconcile cleanup on an aged pending root without deleting a newly activated record', async () => {
      const f = await createFixture({
        depsOverride: { pendingGraceMs: 60_000 },
        initialNow: '2026-11-11T00:00:00.000Z',
      });

      // Seed an aged orphan pending record for om_topic (no workstream yet).
      f.projectRun.mockRejectedValueOnce(new Error('initial_fail'));
      expect((await f.service.attach(f.actor, f.request)).registered).toBe(false);
      expect(readProjectAttachmentRecord(f.dataDir, 'om_topic')?.phase).toBe('pending');

      // Advance clock past grace period so reconcile's cleanup sees om_topic as a stale candidate.
      f.setNow('2026-11-11T00:05:00.000Z');

      // Delay attach's projectRun slightly so reconcile enters cleanup concurrently while attach holds the lock.
      let releaseAttach!: () => void;
      const attachStarted = new Promise<void>(resolve => {
        f.projectRun.mockImplementationOnce(async (ctx, action, beforeApply) => {
          resolve();
          await new Promise<void>(r => { releaseAttach = r; });
          return f.coordinator.run(ctx, action, beforeApply);
        });
      });

      const attachPromise = f.service.attach(f.actor, f.request);
      await attachStarted;
      const reconcilePromise = f.service.reconcile(f.actor);
      // Let reconcile queue behind om_topic's record lock, then let attach finish activation.
      await new Promise(r => setTimeout(r, 30));
      releaseAttach();

      const [attachResult, reconcileResult] = await Promise.all([attachPromise, reconcilePromise]);
      expect(attachResult.registered).toBe(true);
      expect(reconcileResult.cardSynced).toBe(true);

      // The newly activated record must still exist on disk and remain active!
      const finalRecord = readProjectAttachmentRecord(f.dataDir, 'oc_group', 'om_topic');
      expect(finalRecord).toMatchObject({ phase: 'active', state: 'active' });
      expect(readProjectGroup(f.dataDir, 'oc_group')?.workstreams).toHaveLength(1);
      // No stale .lock files left behind.
      expect(readdirSync(journalDirOf(f.dataDir)).filter(name => name.endsWith('.lock'))).toEqual([]);
    });

    it('preserves unrelated orchestrate-dispatch.json entries when cleaning an expired-generation journal record', async () => {
      const f = await createFixture();
      const stale = makeRecord({
        operationId: 'op-stale-gen',
        projectGeneration: '2025-01-01T00:00:00.000Z',
        rootMessageId: 'om_foreign_reg',
      });
      writeJournalRaw(f.dataDir, sha256File('om_foreign_reg'), JSON.stringify(stale));
      await updateDispatchRegistry(join(f.dataDir, 'orchestrate-dispatch.json'), registry => {
        registry.om_foreign_reg = {
          kind: 'ordinary-dispatch',
          projectAttachmentOperationId: 'op-different-owner',
          keep: true,
        };
      });

      await f.service.reconcile(f.actor);
      expect(readProjectAttachmentRecord(f.dataDir, 'om_foreign_reg')).toBeUndefined();
      expect(f.readRegistry().om_foreign_reg).toEqual({
        kind: 'ordinary-dispatch',
        projectAttachmentOperationId: 'op-different-owner',
        keep: true,
      });
    });
  });

  describe('batch fault isolation & observe generation check before writeRegistry', () => {
    it('checks project generation before writeRegistry in observe and isolates corrupt files and deleted workstreams across groups', async () => {
      const f = await createFixture();
      await f.initChat('oc_group_deleted_ws');
      await f.initChat('oc_group_old_gen');

      const actorDeleted: ProjectAttachmentActor = { ...f.actor, chatId: 'oc_group_deleted_ws' };
      const actorOldGen: ProjectAttachmentActor = { ...f.actor, chatId: 'oc_group_old_gen' };

      // Attach healthy group, deleted-workstream group, and old-generation group.
      const attachGroup = async (chatId: string, actor: ProjectAttachmentActor, root: string) => {
        f.setSource({ ...f.getStoredSource(), chatId, rootMessageId: root });
        expect((await f.service.attach(actor, {
          sourceSessionId: 'source-one',
          sourceLarkAppId: 'cli_worker',
          rootMessageId: root,
          title: `群任务-${root}`,
        })).registered).toBe(true);
      };
      await attachGroup('oc_group', f.actor, 'om_healthy');
      await attachGroup('oc_group_deleted_ws', actorDeleted, 'om_deleted_ws');
      await attachGroup('oc_group_old_gen', actorOldGen, 'om_old_gen');

      // Delete workstream from oc_group_deleted_ws while keeping active journal.
      await mutateProjectGroup(f.dataDir, 'oc_group_deleted_ws', current => ({
        ...current!,
        workstreams: [],
      }));

      // Recreate oc_group_old_gen (new createdAt generation) and remove its old registry entry to prove observe won't resurrect it.
      await mutateProjectGroup(f.dataDir, 'oc_group_old_gen', current => ({
        ...current!,
        createdAt: '2026-12-01T00:00:00.000Z',
        workstreams: [],
      }));
      await updateDispatchRegistry(join(f.dataDir, 'orchestrate-dispatch.json'), registry => {
        delete registry.om_old_gen;
      });

      // Drop a corrupt JSON file into the shared journal directory.
      writeJournalRaw(f.dataDir, sha256File('om_corrupt_in_dir'), '{broken-json');

      // Observe source closing: must not throw, must not resurrect om_old_gen, and must downgrade healthy group.
      const closedSource: ProjectAttachmentSource = {
        ...f.getStoredSource(),
        chatId: 'oc_group',
        rootMessageId: 'om_healthy',
        status: 'closed',
      };
      f.setSource(closedSource);

      const affected = await f.service.observe(structuredClone(closedSource));
      expect(affected).toEqual(['oc_group']);

      // Healthy group downgraded across journal, registry, and project store.
      expect(readProjectAttachmentRecord(f.dataDir, 'oc_group', 'om_healthy')?.state).toBe('closed');
      expect(readProjectGroup(f.dataDir, 'oc_group')?.workstreams[0]?.attachment?.state).toBe('closed');
      expect(verifyDispatchReportBinding(SECRET, 'om_healthy', f.readRegistry().om_healthy?.reportBinding)?.attachment?.state).toBe('closed');

      // Deleted-workstream group still had its journal & registry binding downgraded safely.
      expect(readProjectAttachmentRecord(f.dataDir, 'oc_group_deleted_ws', 'om_deleted_ws')?.state).toBe('closed');
      expect(verifyDispatchReportBinding(SECRET, 'om_deleted_ws', f.readRegistry().om_deleted_ws?.reportBinding)?.attachment?.state).toBe('closed');

      // Obsolete-generation group did NOT resurrect its registry entry and cleaned up its stale journal file.
      expect(f.readRegistry().om_old_gen).toBeUndefined();
      expect(readProjectAttachmentRecord(f.dataDir, 'om_old_gen')).toBeUndefined();
    });

    it('isolates corrupt JSON and deleted-workstream records in batch reconcile while preserving single-root workstream_not_found', async () => {
      const f = await createFixture();
      const srcGood: ProjectAttachmentSource = {
        ...f.getStoredSource(),
        sessionId: 'src-good',
        rootMessageId: 'om_good',
      };
      const srcOrphan: ProjectAttachmentSource = {
        ...f.getStoredSource(),
        sessionId: 'src-orphan',
        rootMessageId: 'om_orphan_ws',
      };
      f.setSource(srcGood);
      f.setSource(srcOrphan);
      await f.service.attach(f.actor, {
        sourceSessionId: 'src-good',
        sourceLarkAppId: 'cli_worker',
        rootMessageId: 'om_good',
        title: '正常任务',
      });
      await f.service.attach(f.actor, {
        sourceSessionId: 'src-orphan',
        sourceLarkAppId: 'cli_worker',
        rootMessageId: 'om_orphan_ws',
        title: '被删行任务',
      });

      // Remove om_orphan_ws from project.workstreams and inject a corrupt journal file.
      await mutateProjectGroup(f.dataDir, 'oc_group', current => ({
        ...current!,
        workstreams: current!.workstreams.filter(item => item.dispatchRoot !== 'om_orphan_ws'),
      }));
      writeJournalRaw(f.dataDir, sha256File('om_corrupt_reconcile'), 'not-json');

      // Move srcGood so batch reconcile has a visible state transition to apply & refresh.
      srcGood.rootMessageId = 'om_elsewhere';
      srcGood.routeRevision = 2;

      const batch = await f.service.reconcile(f.actor);
      expect(batch.cardSynced).toBe(true);
      expect(batch.attachments).toEqual([
        expect.objectContaining({ rootMessageId: 'om_good', state: 'moved' }),
      ]);
      expect(readProjectGroup(f.dataDir, 'oc_group')?.workstreams[0]?.attachment?.state).toBe('moved');

      // Explicit single-root reconcile still surfaces workstream_not_found directly.
      await expect(f.service.reconcile(f.actor, { rootMessageId: 'om_orphan_ws' }))
        .rejects.toThrow('workstream_not_found');
    });
  });
});
