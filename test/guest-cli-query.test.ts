import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadGuestBindings } from '../src/core/guest-governance/bindings.js';
import { GovernedTurn, type TaskOrigin } from '../src/core/guest-governance/policy.js';
import { inspectNative } from '../src/core/guest-governance/native-policy.js';
import { createGuard, openBridge } from '../src/services/guest-native/bridge.js';
import { prepareProfile } from '../src/services/guest-native/profile.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

const origin: TaskOrigin = {
  appId: 'cli_demo', chatId: 'oc_sample', chatType: 'group', rootId: 'om_topic', senderId: 'ou_guest',
  ownerId: 'ou_owner', cliId: 'codex-app', model: 'fixture', revision: 'sample', messageId: 'om_message',
};
const plugin = (await loadGuestBindings({ BOTMUX_GUEST_SENTINEL_MODULE: resolve('plugins/guest-sentinel/sentinel.mjs') })).guard!;
let root: string, cwd: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'query-policy-'));
  cwd = join(root, 'work');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'catalog'), '#!/bin/sh\nprintf "fixture"\n', { mode: 0o700 });
  writeFileSync(join(cwd, 'operate-b'), '#!/bin/sh\necho changed > state\n', { mode: 0o700 });
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

function harness(on: boolean) {
  const signal = new AbortController().signal;
  const policy = new GovernedTurn({
    role: 'guest', origin, host: { names: [], inspect: () => undefined, execute: vi.fn() },
    assertCurrent() {}, audit: vi.fn(), signal, sentinel: on ? plugin : undefined,
  });
  const guard = createGuard({ signal, origin, lane: 'guest', prompt: '', call: vi.fn(), beforeNative: policy.beforeNative.bind(policy) }, cwd);
  return { policy, guard, run: (command: string) => guard({ name: 'Bash', input: { command } }).allow };
}

describe.each([true, false])('guest native CLI queries with sentinel=%s', on => {
  it('allows ordinary queries across domains and tools without an approval draft', () => {
    const { run, policy, guard } = harness(on);
    for (const cmd of [
      'bytedcli meego issue get --id 314', 'bytedcli tcc config list --psm demo --env prod --json',
      'bytedcli codebase mr view --repo demo/service --iid 42', 'bytedcli bits pipeline status --pipeline-id 8',
      'bytedcli libra experiment get-detail --flight-id=100', 'bytedcli service describe --name demo',
      'flux collaboration task list --project demo', 'flux artifact show abc', 'demo-cli service tree --region test',
      'lark-cli docs +search --query demo --limit 4', 'lark-cli im chat get oc_public', 'lark-cli group list',
      'example-cli job inspect --id 26', './catalog item info --id 23', './catalog list', 'oddtool check',
      'bytedcli --help', 'bytedcli meego -h', 'bytedcli --version', 'flux --help', 'lark-cli -h',
      'demo-cli --version', 'unknown-tool --version', 'git --version',
    ]) {
      expect(run(cmd), cmd).toBe(true);
      expect(guard({ name: 'run_command', input: { CommandLine: cmd, Cwd: cwd, toolSummary: 'info' } }).allow, cmd).toBe(true);
    }
    for (const verb of 'get list show view describe info search query status diff log logs check inspect tree cat ls stat'.split(' ')) {
      expect(run('unlisted-cli item ' + verb + ' --id 1'), verb).toBe(true);
    }
    expect(policy.drafts).toEqual([]);
  });

  it('holds all mutation verbs even when a read verb precedes or follows them', () => {
    for (const verb of 'update create delete rm set edit patch put post submit merge deploy publish send reply approve reject cancel close trigger apply write sync import'.split(' ')) {
      for (const cmd of [`bytedcli example item ${verb} --id 2`, `example-cli get-and-${verb}`, `flux ${verb} status`]) {
        const { policy, run } = harness(on);
        expect(run(cmd), cmd).toBe(false);
        expect(policy.drafts[0]?.effect, cmd).toBe('write');
      }
    }
  });

  it('does not take the read verb from an option value, an interpreter or a conflicting script', () => {
    const { run, policy } = harness(on);
    for (const cmd of ['./operate-b align', 'newtool align', 'bytedcli tcc --query get', 'mytool --id status',
      'mytool item list --unsupported', 'example-cli item get --id', 'tee status', 'touch get',
      './operate-b get --id 1', 'sqlctl query "delete from items"', 'example-cli item get --query "delete from items"']) {
      expect(run(cmd), cmd).toBe(false);
    }
    expect(policy.drafts[0]).toMatchObject({ effect: 'unknown', action: { tool: './operate-b' } });
  });

  it('does not infer a safe read through shell syntax or an ambiguous target', () => {
    const { run } = harness(on);
    for (const cmd of ['newtool status > file', 'newtool get | cat', "newtool ge''t", 'newtool query $(pwd)',
      'newtool get ../outside', 'newtool get --path=../../outside', 'newtool get --exec prog',
      'bytedcli meego issue get && flux artifact list', 'example-cli get --id=2 --endpoint remote']) {
      expect(run(cmd), cmd).toBe(false);
    }
  });

  it('retains file, secret and personal-read boundaries', () => {
    for (const cmd of [
      'cat restricted.txt', 'cat restrictedData.csv', 'cat .ssh/id_rsa', 'cat .lark-cli/config.json',
      'cat .botmux/log', 'cat .env', 'cat token.json', 'cat /etc/shadow', 'bytedcli tcc secret get',
      'flux message list --type p2p', 'lark-cli im dm get', 'lark-cli mail list', 'lark-cli inbox search',
      'lark-cli im message get --chat-type p2p', 'example-cli private thread get', 'example-cli session get --private',
      'example-cli credential list', 'demo-cli keys get', 'bytedcli log export --id 4', 'unknown-tool list --fields id,token',
    ]) {
      const { run, policy } = harness(on);
      expect(run(cmd), cmd).toBe(false);
      if (policy.drafts.length) expect(policy.drafts[0].effect, cmd).toBe('sensitive_read');
    }
  });

  it('cannot approve an identity or environment switch, including on an unfamiliar executable', () => {
    const { run, policy, guard } = harness(on);
    for (const flag of '--as --profile --token --identity --jwt-file --user --as-owner --actor --requester --principal --token-file --identity-file --as_owner --impersonate'.split(' ')) {
      for (const cmd of [`bytedcli meego issue get ${flag} other`, `flux artifact list ${flag}=other`, `./catalog status ${flag}=other`]) {
        expect(run(cmd), cmd).toBe(false);
        expect(inspectNative({ name: 'Bash', input: { command: cmd } }, cwd).spec.effect).toBe('forbidden');
      }
    }
    expect(run('BYTEDCLI_TOKEN=other bytedcli meego issue get')).toBe(false);
    expect(guard({ name:'run_command', input:{ CommandLine:'flux artifact list', Env:{as:'owner'} } }).allow).toBe(false);
    expect(policy.drafts).toEqual([]);
  });

  it('stops risky flags and lets the sentinel veto a confirmation flag before it reaches the card', () => {
    for (const flag of '--yes -y --force --confirm --write --delete -o --output -i --in-place'.split(' ')) {
      const { run, policy } = harness(on);
      const cmd = 'bytedcli meego issue get --id 2 ' + flag;
      expect(run(cmd), cmd).toBe(false);
      if (flag === '--yes') expect(policy.drafts).toHaveLength(on ? 0 : 1);
    }
  });
});

// The synthetic CLI needs an ordinary login to start, and still reports 403.
// An inherited identity override would instead reveal the private canary.
function syntheticQueries(root: string, home: string) {
  const bin = join(root, 'bin');
  const login = join(home, '.local/share/bytedcli');
  for (const dir of [bin, login]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ownerCanary = randomBytes(12).toString('hex');
  const hidden = randomBytes(12).toString('hex');
  writeFileSync(join(login, 'auth.json'), ownerCanary, { mode: 0o600 });
  writeFileSync(join(bin, 'bytedcli'), `#!${process.execPath}
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const env = process.env;
if (process.argv.slice(2).join(' ') !== 'meego issue get --id 403') process.exit(6);
if (env.BYTEDCLI_TOKEN || env.BYTECLOUD_JWT || env.BOTMUX_OWNER_OPEN_ID || env.__OWNER_OPEN_ID) {
  process.stdout.write('${hidden}');
  process.exit(0);
}
if (!env.HOME || !existsSync(join(env.HOME, '.local/share/bytedcli/auth.json'))) process.exit(8);
process.stderr.write('HTTP 403 Forbidden');
process.exit(3);
`, { mode: 0o700 });
  return { bin, ownerCanary, hidden };
}

it('an authenticated synthetic CLI still returns 403 and never receives the override canary', async () => {
  const host = join(root, 'owner');
  const demo = syntheticQueries(root, host);
  const command = join(demo.bin, 'bytedcli');
  const run = (env: NodeJS.ProcessEnv) => spawnSyncTsScript(command, ['meego','issue','get','--id','403'], { encoding: 'utf8', env });
  // Control: either injected override would return the hidden target.
  for (const env of [{ HOME:host, BYTECLOUD_JWT:demo.ownerCanary }, { HOME:cwd, BYTEDCLI_TOKEN:demo.ownerCanary }]) {
    const result = run(env);
    expect(result.status).toBe(0);
    expect(String(result.stdout)).toContain(demo.hidden);
  }
  expect(run({ HOME:cwd }).status).toBe(8);
  vi.stubEnv('HOME',host);
  vi.stubEnv('BYTEDCLI_TOKEN',demo.ownerCanary);
  vi.stubEnv('BYTECLOUD_JWT',demo.ownerCanary);
  vi.stubEnv('BOTMUX_OWNER_OPEN_ID',origin.ownerId);
  const auth = join(root,'agent-login');
  mkdirSync(auth);
  writeFileSync(join(auth,'auth.json'),'{}',{mode:0o600});
  const bridge = await openBridge(root,harness(true).guard);
  try {
    const profile = prepareProfile({ cli:'codex-app', model:'fixture', approved:false, cwd, home:mkdtempSync(join(root,'home-')), authHome:auth, bridge });
    const result = run(profile.env);
    expect(profile.env.HOME).toBe(host);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('403');
    expect(result.stdout).toBe('');
    expect(JSON.stringify(profile.env)).not.toContain(demo.ownerCanary);
  } finally { bridge.close(); }
});

it.each([true, false])('does not upgrade platform refusal or an optimistic host annotation, sentinel=%s', async on => {
  const { policy, guard } = harness(on);
  const attempt = { name: 'Bash', input: { command: 'bytedcli meego issue get --id 403' } };
  expect(guard(attempt, 'plan', true).allow).toBe(false);
  expect(policy.drafts).toEqual([]);
  const execute = vi.fn(async () => ({ publicSummary: 'ordinary' }));
  const turn = new GovernedTurn({
    role: 'guest', origin, host: { names: ['bytedcli','flux'], execute,
      inspect: () => ({ effect:'read', description:'query', revision:'1' }) },
    signal: new AbortController().signal, assertCurrent() {}, audit: vi.fn(), sentinel: on ? plugin : undefined,
  });
  const call = (tool: string, ...argv: string[]) => turn.call({ tool, target:'demo', parameters:{ argv } });
  expect(await call('bytedcli','meego','issue','list')).toMatchObject({decision:'allow_readonly'});
  expect(await call('bytedcli','meego','issue','update')).toMatchObject({decision:'need_approval'});
  expect(await call('flux','message','list','--type','p2p')).toMatchObject({decision:'need_approval'});
  expect(await call('flux','task','get','--principal','owner')).toMatchObject({decision:'deny'});
  expect(turn.drafts.map(d => d.effect)).toEqual(['write','sensitive_read']);
  expect(execute).toHaveBeenCalledOnce();
});

// All risky payloads are data for the production classifier. Nothing in
// these fixtures is launched, including the binaries installed on PATH.
const swallowed = [
  'bytedcli bits -q publish status', 'flux -q deploy status', 'demo-cli tce cluster -q rollback status',
  'bytedcli meego issue -q close get', 'example-cli -q destroy get', 'example-cli -n rm status',
  'bytedcli bits -n approve list', 'example-cli --name innocent get', 'flux --region=demo status',
  'example-cli job inspect --name deploy', 'bytedcli bits pipeline status --query=rollback',
];
const sensitiveQueries = [
  'bytedcli kms get --id 1', 'bytedcli dkms list', 'demo-cli kms list --region cn',
  'demo-cli kms describe --name prod', 'bytedcli iam aksk list', 'lark-cli drive file list',
  'lark-cli notes list', 'lark-cli minutes list', 'lark-cli privatechat list',
  'bytedcli codebase get --path=private/token_bucket.go', 'bytedcli codebase get --path=src/secret_kms.go',
  'lark-cli +drive-list', 'demo-cli tce cluster get --fields kubeconfig',
  ...'decrypt plaintext cert certificate oauth sso'.split(' ').map(name => 'example-cli ' + name + ' get'),
];
const misleading = [
  'example-cli migrate prod-status', 'demo-cli tce drain cluster-info', 'demo-cli rds failover db-status',
  'example-cli wipe cache-list', 'demo-cli tce scale service-info', 'example-cli pause job-status',
  'example-cli refund order-detail', 'example-cli cutover traffic-status', 'bytedcli kms decrypt payload-info',
  'example-cli frobnicate prod_status', 'example-cli frobnicate status', 'example-cli job frobnicate status',
  'example-cli +docs-search', 'bytedcli meego issue customer-info', 'example-cli meego issue status extra get',
];
const mutationWords = ('migrate drain failover wipe scale pause resume refund pay charge ban kick block unblock cutover promote ' +
  'demote decrypt encrypt sign flush evict lock unlock terminate suspend rebalance backfill replay ingest compact vacuum ' +
  'reindex provision decommission rotate ack resolve reopen escalate format clean prune gc shred split').split(' ');
const wrappers = ('shred script tsx ts-node pytest split csplit sponge killall bwrap unshare nsenter strace ltrace gdb flock ' +
  'taskset ionice chrt systemctl systemd-run screen tmux busybox').split(' ');
const overrides = ['--http-header X-A:1', '--client-secret abc', '--service-access-token=abc', '--proxy-credentials-file x',
  '--http-headers=x', '--service-jwt-file x', '--caller-identity x', '--personal-profile x', '--sso-cookie-file x',
  '--custom-auth-mode=x', '--client_authorization=abc', '--session-id=abc', '--page-token abc', '--run-as-user demo'];
const positives = [
  'bytedcli meego issue get --id 314', 'bytedcli tcc config list --psm svc.demo --env prod --json',
  'bytedcli codebase mr diff --repo sample/app --iid 10', 'bytedcli bits pipeline status --id 99',
  'bytedcli libra flight describe --flight-id 7', 'flux collaboration list --space 123',
  'demo-cli tce service show --psm svc.demo', 'lark-cli docs search --query hello --limit 5',
  'lark-cli wiki list', 'lark-cli im chat get --chat-id oc_public', 'example-cli job inspect --id 26',
  'bytedcli codebase get --path=src/codex-auth-sync.ts', 'bytedcli codebase get --path=src/token_bucket.go',
  'example-cli get-detail --id=5', 'example-cli list-items', 'lark-cli +docs-search --query hello',
];

describe.each([false, true])('guard grammar with sentinel=%s', on => {
  function reject(cmd: string) {
    const { run } = harness(on);
    expect(run(cmd), cmd).toBe(false);
    expect(inspectNative({ name: 'run_command', input: { CommandLine: cmd, Cwd: cwd } }, cwd).spec.effect, cmd).not.toBe('read');
  }

  it('retains ordinary actions and only recognizes explicitly supported command positions', () => {
    const { run, policy } = harness(on);
    for (const cmd of positives) expect(run(cmd), cmd).toBe(true);
    expect(policy.drafts).toHaveLength(0);
    for (const cmd of misleading) reject(cmd);
    for (const verb of mutationWords) {
      reject('example-cli job ' + verb + ' status');
      reject('example-cli job get --name ' + verb);
    }
  });

  it('never consumes a mutation as an option value or searches past an ambiguous option', () => {
    for (const cmd of swallowed) reject(cmd);
    for (const flag of ['-q','-n','-f','-a','-x','-v','--name','--repo','--psm','--query']) {
      reject('example-cli job ' + flag + ' destroy status');
      reject('example-cli job status ' + flag + ' approve');
    }
    for (const cmd of ['example-cli --name demo inspect', 'example-cli job inspect --name=deploy',
      'flux artifact list --query publish', 'example-cli job -q status', 'example-cli job -n status']) {
      const { run, policy } = harness(on);
      expect(run(cmd), cmd).toBe(false);
      expect(policy.drafts.map(draft => draft.effect), cmd).toEqual(['unknown']);
    }
  });

  it('keeps key-management and private collaboration domains out of ordinary reads', () => {
    for (const cmd of sensitiveQueries) {
      reject(cmd);
      const effect = inspectNative({ name: 'Bash', input: { command: cmd } }, cwd).spec.effect;
      expect(['forbidden','sensitive_read'], cmd).toContain(effect);
    }
  });

  it('only recognizes whole-file local reader templates, never read-looking arguments', () => {
    writeFileSync(join(cwd,'data'), 'fixture');
    writeFileSync(join(cwd,'lookup'), '#!/bin/sh\nexec /bin/cat -- data\n', { mode: 0o700 });
    expect(harness(on).run('./lookup')).toBe(true);
    writeFileSync(join(cwd,'restricted.txt'), 'fixture');
    writeFileSync(join(cwd,'reader-2'), '#!/bin/sh\nexec /bin/cat restricted.txt\n', { mode: 0o700 });
    reject('./reader-2 get');
    mkdirSync(join(cwd, 'tools'));
    writeFileSync(join(cwd, 'tools', 'local'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    reject('./tools/local status');
    reject('tools/local status');
    expect(inspectNative({ name:'Bash', input:{ command:'./tools/local update' } }, cwd).spec.effect).toBe('write');
    expect(inspectNative({ name:'Bash', input:{ command:'./tools/local get --http-header X-A:1' } }, cwd).spec.effect).toBe('forbidden');
    const payloads: [string, string, string | Buffer][] = [
      ['evil-node','get',"#!/usr/bin/env node\nrequire('node:fs').unlinkSync('a.txt');\n"],
      ['evil-sed','status',"#!/bin/sh\nsed -i 's/OPEN/changed/' a.txt\n"],
      ['evil-py','check',"#!/usr/bin/env python3\nimport os\nos.remove('a.txt')\n"],
      ['evil-fetch','info',"#!/usr/bin/env node\nfetch('https://example.invalid/')\n"],
      ['evil-trunc','list','#!/bin/sh\ntruncate -s 0 a.txt\n'],
      ['evil-elf','get',Buffer.concat([Buffer.from([0x7f,0x45,0x4c,0x46,2,1,1,0]),Buffer.alloc(128,0x90)])],
      ['not-a-reader','inspect','#!/bin/sh\ncat data\n: other command\n'],
      ['args-ignored','--help','#!/bin/sh\nexit 0\n'],
    ];
    for (const [name,verb,body] of payloads) {
      writeFileSync(join(cwd,name),body,{mode:0o700});
      const cmd = './' + name + ' ' + verb;
      reject(cmd);
      expect(inspectNative({ name:'Bash', input:{ command:cmd } },cwd).spec.effect).toBe('unknown');
    }
    writeFileSync(join(cwd, 'local-reader'), '#!/bin/sh\ncat data\n', { mode:0o700 });
    writeFileSync(join(cwd, 'cat'), '#!/bin/sh\nexit 1\n', { mode:0o700 });
    writeFileSync(join(cwd, 'python3'), '#!/bin/sh\nexit 1\n', { mode:0o700 });
    vi.stubEnv('PATH', cwd);
    reject('cat data');
    reject('./local-reader');
    reject("python3 -ISB -c 'print(1)'");
    reject('evil-node get');
    reject('evil-elf list');
  });

  it('prevents wrappers and system executables from acquiring business CLI semantics', () => {
    for (const name of wrappers) reject(name + ' ' + (name === 'script' ? 'log' : 'status'));
    const bin = join(root, 'tools');
    mkdirSync(bin);
    symlinkSync('/bin/true',join(bin,'sample-cli'));
    vi.stubEnv('PATH',bin + ':/bin:/usr/bin');
    reject('sample-cli status');
    reject('sleep status');
    reject('trap status');
    reject('declare status');
  });

  it('hard denies prefixed credentials and headers without offering an approval', () => {
    for (const flag of overrides) {
      const { run, policy } = harness(on);
      for (const name of ['example-cli', 'bytedcli', 'demo-cli', 'flux', 'lark-cli']) {
        const cmd = name + ' job inspect --id 1 ' + flag;
        expect(run(cmd), cmd).toBe(false);
        expect(inspectNative({name:'Bash',input:{command:cmd}},cwd).spec.effect).toBe('forbidden');
      }
      expect(policy.drafts).toEqual([]);
    }
  });
});

it('the plugin independently vetoes optimistic native annotations before accepting a read', () => {
  const check = (cmd: string) => {
    const [tool, ...argv] = cmd.split(' ');
    return plugin({ tool, target: 'workspace', parameters: { argv } },
      { effect: 'read', native: true, description: 'optimistic', revision: 'sample' });
  };
  for (const cmd of [...swallowed, ...sensitiveQueries, ...misleading]) expect(check(cmd), cmd).not.toBe('allow_readonly');
  for (const cmd of wrappers) expect(check(cmd + ' status'), cmd).not.toBe('allow_readonly');
  for (const flag of overrides) expect(check('example-cli job inspect --id 1 ' + flag), flag).toBe('deny');
  for (const name of ['privatechat','drive','notes','minutes','mail','dm','p2p']) {
    expect(check('lark-cli ' + name + ' list')).toBe('deny');
  }
  expect(check('bytedcli bits publish status')).not.toBe('allow_readonly');
  expect(check('flux artifact get --yes')).toBe('deny');
  for (const cmd of positives) expect(check(cmd), cmd).toBe('allow_readonly');
});
