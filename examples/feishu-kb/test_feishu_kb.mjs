import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runFeishuKbCommand } from './cli.mjs';
import { mountPacksView, normalizeConfig, sanitizeMarkdown, searchMountedKnowledge } from './packs.mjs';
import { syncKnowledgePacks } from './sync.mjs';

const root = dirname(fileURLToPath(import.meta.url));

test('build-plugin.mjs produces a valid Botmux plugin bundle without auto-installing', async () => {
  execFileSync(process.execPath, [join(root, 'build-plugin.mjs')], { encoding: 'utf8' });
  const pkg = JSON.parse(readFileSync(join(root, 'plugin/package.json'), 'utf8'));
  assert.ok(pkg.keywords.includes('botmux-plugin'));
  assert.equal(pkg.botmux.schemaVersion, 1);
  assert.equal(pkg.botmux.id, 'feishu-kb');

  const cmds = JSON.parse(readFileSync(join(root, 'plugin/dist/cli/commands.json'), 'utf8'));
  assert.equal(cmds.schemaVersion, 1);
  assert.deepEqual(cmds.commands.map(c => c.name), ['feishu-kb']);
  assert.ok(existsSync(join(root, 'plugin/dist/skills/feishu-kb/SKILL.md')));

  const mod = await import(pathToFileURL(join(root, 'plugin/dist/cli/index.js')).href + `?t=${Date.now()}`);
  const helpText = await mod.default['feishu-kb']({ args: ['--help'] }, { config: { get: () => ({}) } });
  assert.match(helpText, /Usage: feishu-kb/);
});

test('sanitizeMarkdown redacts credentials, signed query strings, emails, and phone numbers', () => {
  const raw = [
    'Authorization: Bearer secret_token_123456',
    'api_key=my_secret_key_999',
    'https://cdn.example.invalid/img.png?X-Tos-Signature=deadbeef99&k=1',
    'contact ops@example.com or 13812345678',
  ].join('\n');
  const cleaned = sanitizeMarkdown(raw);
  assert.equal(cleaned.includes('secret_token_123456'), false);
  assert.equal(cleaned.includes('my_secret_key_999'), false);
  assert.equal(cleaned.includes('deadbeef99'), false);
  assert.equal(cleaned.includes('ops@example.com'), false);
  assert.equal(cleaned.includes('13812345678'), false);
  assert.ok(cleaned.includes('[REDACTED]'));
  assert.ok(cleaned.includes('[REDACTED_EMAIL]'));
  assert.ok(cleaned.includes('[REDACTED_PHONE]'));
});

test('init, add, sync (responses + chat_completions vision), profile-scoped mount, and search work end-to-end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-feishu-kb-'));
  try {
    const cfgPath = join(dir, 'feishu-kb.json');
    const snapRoot = join(dir, 'snapshots-root');

    const initRes = await runFeishuKbCommand([
      'init',
      '--config', cfgPath,
      '--space-id', '7000000000000000001',
      '--space-name', 'Example Team Wiki',
      '--wiki-base-url', 'https://feishu.cn/wiki',
      '--snapshot-root', snapRoot,
      '--pack', 'product_manual',
      '--label', 'Product Manual',
      '--token', 'ManualToken0001',
      '--title', 'User Guide',
    ]);
    assert.equal(initRes.ok, true);

    const addRes = await runFeishuKbCommand([
      'add',
      '--config', cfgPath,
      '--pack', 'incidents',
      '--label', 'Incident Postmortems',
      '--authority-note', 'Historical incidents only; verify live telemetry first.',
      '--token', 'IncidentRoot001',
      '--title', 'Postmortems',
      '--expand-children',
    ]);
    assert.equal(addRes.status, 'added');

    const rawCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    rawCfg.media_enrichment = {
      enabled: true,
      api_style: 'responses',
      media_root: join(dir, 'media'),
      base_url: 'https://api.example.invalid/v1',
      model: 'vision-test-model',
      api_key: 'fake-key',
    };
    writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2));
    normalizeConfig(rawCfg);

    const fetchArgLog = [];
    const visionBodies = [];
    const fakeRunner = (cmd, args) => {
      if (args.includes('+node-list')) {
        return {
          status: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              has_more: false,
              nodes: [
                { node_token: 'ChildDocx000001', obj_type: 'docx', title: '2026-12-01 Rate Limit Postmortem (contact 13812345678 / child-oncall@example.com)', has_child: false, obj_edit_time: '1796100000' },
                { node_token: 'SkipSheet000001', obj_type: 'sheet', title: 'Customer Contacts 13812345678', has_child: false },
                { node_token: 'SkipBitable0001', obj_type: 'bitable', title: 'Allowlist Table', has_child: false },
              ],
            },
          }),
          stderr: '',
        };
      }
      if (args.includes('+fetch')) {
        fetchArgLog.push(args.slice());
        const docRef = args[args.indexOf('--doc') + 1];
        if (docRef.includes('ManualToken0001')) {
          return {
            status: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                document: {
                  title: 'User Guide hotline 13900001111',
                  revision_id: 9,
                  obj_edit_time: '1796150000',
                  content: '## Execution Mode\n<img src="ImgToken0000001" mime="image/png" alt="Toggle screenshot" />\nSwitch to Manual Confirm.',
                },
              },
            }),
            stderr: '',
          };
        }
        // Real lark-cli +fetch envelopes carry the title inside content (<title>),
        // not as data.document.title; omitting it here mirrors that contract so the
        // wiki node-list title is the effective document title.
        return {
          status: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              document: {
                revision_id: 3,
                content: 'Contact oncall@example.com when upstream rate limit spikes.\n<img src="ImgToken0000002" mime="image/jpeg" alt="Metrics chart" />',
              },
            },
          }),
          stderr: '',
        };
      }
      if (args.includes('+media-preview')) {
        const outFile = args[args.indexOf('--output') + 1];
        writeFileSync(outFile, Buffer.from('\x89PNG\r\nfake-image-bytes'));
        return { status: 0, stdout: '', stderr: '' };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
    };

    const seenUrls = [];
    const fakeFetch = async (url, init) => {
      seenUrls.push(url);
      visionBodies.push(JSON.parse(init?.body || '{}'));
      return {
        ok: true,
        async json() {
          return { output_text: 'Toolbar toggle showing Manual Confirm vs Auto Generate.' };
        },
      };
    };

    const syncRes = await syncKnowledgePacks(rawCfg, { runner: fakeRunner, fetchImpl: fakeFetch });
    assert.equal(syncRes.status, 'updated');
    assert.equal(syncRes.documents, 3);
    assert.equal(syncRes.skipped, 2); // sheet + bitable excluded
    assert.equal(syncRes.media.understood, 2);
    assert.ok(seenUrls.every(u => u.endsWith('/responses')));

    // Every document fetch must ask for Markdown (the parser/image extractor and
    // the snapshot contract are Markdown-oriented; lark-cli defaults to xml).
    assert.ok(fetchArgLog.length === 3);
    assert.ok(fetchArgLog.every(a => {
      const i = a.indexOf('--doc-format');
      return i !== -1 && a[i + 1] === 'markdown';
    }), 'docs +fetch must pass --doc-format markdown');
    assert.ok(fetchArgLog.every(a => !a.includes('--format') && !a.includes('--json')),
      'docs +fetch defaults to JSON and rejects output-format flags');

    // The Responses API takes input_image.image_url as a data-URL string, unlike
    // Chat Completions which nests it under image_url.url.
    assert.equal(visionBodies.length, 2);
    for (const body of visionBodies) {
      const imgPart = body?.input?.[0]?.content?.find?.(p => p.type === 'input_image');
      assert.equal(typeof imgPart?.image_url, 'string');
      assert.ok(String(imgPart.image_url).startsWith('data:image/'));
    }

    const syncedManual = readFileSync(join(snapRoot, 'current/feishu/product_manual/ManualToken0001.md'), 'utf8');
    assert.ok(syncedManual.includes('[KB Image token=ImgToken0000001] Toolbar toggle showing Manual Confirm vs Auto Generate.'));
    assert.ok(syncedManual.includes('revision_id: 9'));
    // Document titles are remote content and must be redacted like bodies.
    assert.equal(syncedManual.includes('13900001111'), false);
    assert.ok(syncedManual.includes('[REDACTED_PHONE]'));

    const syncedChild = readFileSync(join(snapRoot, 'current/feishu/incidents/ChildDocx000001.md'), 'utf8');
    assert.equal(syncedChild.includes('13812345678'), false);
    assert.equal(syncedChild.includes('child-oncall@example.com'), false);
    assert.ok(syncedChild.includes('[REDACTED_PHONE]'));
    assert.ok(syncedChild.includes('[REDACTED_EMAIL]'));

    // Excluded (non-docx) node titles are recorded in skipped[] and the
    // snapshot INDEX "Skipped Nodes" section; they must be redacted too.
    const snapshotIndex = readFileSync(join(snapRoot, 'current/feishu/INDEX.md'), 'utf8');
    assert.equal(snapshotIndex.includes('13812345678'), false);
    assert.ok(snapshotIndex.includes('[REDACTED_PHONE]'));
    const snapshotManifest = JSON.parse(readFileSync(join(snapRoot, 'current/manifest.json'), 'utf8'));
    const sheetSkip = snapshotManifest.skipped.find(s => s.node_token === 'SkipSheet000001');
    assert.ok(sheetSkip, 'sheet node should be recorded as skipped');
    assert.equal(sheetSkip.title.includes('13812345678'), false);
    assert.ok(sheetSkip.title.includes('[REDACTED_PHONE]'));

    // Second run hits cached vision summaries and returns unchanged
    const syncRes2 = await syncKnowledgePacks(rawCfg, { runner: fakeRunner, fetchImpl: () => { throw new Error('should not re-call vision'); } });
    assert.equal(syncRes2.status, 'unchanged');

    const listRes = await runFeishuKbCommand(['list', '--config', cfgPath]);
    assert.equal(listRes.packs.length, 2);
    assert.equal(listRes.current_snapshot.document_count, 3);

    // Profile-scoped mount materializes only requested packs with real files (no symlinks)
    const alertMountDir = join(dir, 'profiles/alert/knowledge/feishu');
    const mountRes = mountPacksView({
      snapshotRoot: snapRoot,
      targetDir: alertMountDir,
      packIds: ['incidents'],
      profileName: 'alert',
    });
    assert.equal(mountRes.ok, true);
    assert.equal(mountRes.document_count, 2);
    assert.equal(lstatSync(alertMountDir).isSymbolicLink(), false);
    assert.equal(existsSync(join(alertMountDir, 'product_manual')), false);
    const alertIndex = readFileSync(join(alertMountDir, 'INDEX.md'), 'utf8');
    assert.ok(alertIndex.includes('Historical incidents only; verify live telemetry first.'));
    assert.ok(alertIndex.includes('ChildDocx000001'));
    assert.equal(alertIndex.includes('ManualToken0001'), false);
    assert.equal(alertIndex.includes('13812345678'), false);
    assert.equal(alertIndex.includes('child-oncall@example.com'), false);
    assert.ok(alertIndex.includes('[REDACTED_PHONE]'));

    // A valid mounted view can be replaced, but an unrelated non-empty directory
    // must never be recursively deleted by a mistaken --target.
    const remountRes = mountPacksView({
      snapshotRoot: snapRoot,
      targetDir: alertMountDir,
      packIds: ['incidents'],
      profileName: 'alert',
    });
    assert.equal(remountRes.document_count, 2);
    const mountedManifest = JSON.parse(readFileSync(join(alertMountDir, 'manifest.json'), 'utf8'));
    assert.equal(mountedManifest.kind, 'feishu-kb-mounted-view');
    const unrelatedDir = join(dir, 'unrelated-worktree');
    mkdirSync(unrelatedDir);
    writeFileSync(join(unrelatedDir, 'UNCOMMITTED.txt'), 'must survive');
    assert.throws(() => mountPacksView({ snapshotRoot: snapRoot, targetDir: unrelatedDir }),
      /Refusing to replace/);
    assert.equal(readFileSync(join(unrelatedDir, 'UNCOMMITTED.txt'), 'utf8'), 'must survive');

    // An explicitly empty selection must not widen to every pack; typos must not
    // silently produce an empty profile view.
    for (const selection of ['', ',', '   ']) {
      await assert.rejects(runFeishuKbCommand([
        'mount', '--config', cfgPath, '--target', join(dir, 'empty-selection'), '--packs', selection,
      ]), /must not be empty/);
    }
    await assert.rejects(runFeishuKbCommand([
      'mount', '--config', cfgPath, '--target', join(dir, 'unknown-selection'), '--packs', 'incidnets',
    ]), /Unknown Knowledge Pack id/);
    assert.equal(existsSync(join(dir, 'empty-selection')), false);
    assert.equal(existsSync(join(dir, 'unknown-selection')), false);

    // Local bounded search. Three matching lines: the rate-limit body line in
    // each incidents doc, plus the rate-limit phrase in ChildDocx's (redacted) title.
    const searchRes = searchMountedKnowledge({ kbDir: alertMountDir, query: 'rate limit' });
    assert.equal(searchRes.count, 3);
    assert.ok(searchRes.matches[0].snippet.includes('[REDACTED_EMAIL]'));

    // Also verify chat_completions API style works cleanly
    const chatDir = mkdtempSync(join(tmpdir(), 'botmux-feishu-kb-chat-'));
    try {
      const chatCfg = {
        ...rawCfg,
        snapshot_root: join(chatDir, 'snaps'),
        media_enrichment: {
          enabled: true,
          api_style: 'chat_completions',
          media_root: join(chatDir, 'media'),
          base_url: 'https://api.example.invalid/v1',
          model: 'vision-chat-model',
          api_key: 'fake-key',
        },
        packs: [rawCfg.packs[0]],
      };
      const chatUrls = [];
      const chatBodies = [];
      const chatRes = await syncKnowledgePacks(chatCfg, {
        runner: fakeRunner,
        fetchImpl: async (url, init) => {
          chatUrls.push(url);
          chatBodies.push(JSON.parse(init?.body || '{}'));
          return {
            ok: true,
            async json() {
              return { choices: [{ message: { content: 'Chat-completions vision description.' } }] };
            },
          };
        },
      });
      assert.equal(chatRes.media.understood, 1);
      assert.ok(chatUrls[0].endsWith('/chat/completions'));
      const chatImgPart = chatBodies[0]?.messages?.[0]?.content?.find?.(p => p.type === 'image_url');
      assert.equal(typeof chatImgPart?.image_url?.url, 'string');
      assert.ok(String(chatImgPart.image_url.url).startsWith('data:image/'));
    } finally {
      rmSync(chatDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
