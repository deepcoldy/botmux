#!/usr/bin/env node
/**
 * scratch-sandbox-darwin-probe — validate the macOS symlink-farm + clonefile
 * scratch sandbox ON A MAC. Linux cannot run this (sandbox-exec / clonefile).
 *
 *   node scripts/scratch-sandbox-darwin-probe.mjs
 *
 * Checks: prepare (bounded, no TCC traversal), dotfile clone isolation,
 * project clone isolation, symlink-to-OUTSIDE write denial (target outside
 * every host-writable area), system write denial, host cache area semantics,
 * outbox passthrough, cleanup (try/finally so a failed assert never leaves a
 * multi-GB residual).
 */
// @ts-nocheck
import { prepareMacScratchSandbox, prepareMacScratchSandboxDetailed } from '../dist/adapters/backend/scratch-sandbox-darwin.js';
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync, readdirSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir, tmpdir as osTmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { spawnSync } from 'node:child_process';

if (process.platform !== 'darwin') {
  console.error('macOS-only probe. On Linux run scripts/scratch-sandbox-probe.mjs.');
  process.exit(2);
}

const failures = [];
const check = (name, cond, detail = '') => {
  console.log(`${cond ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!cond) failures.push(name);
};

const dataDir = mkdtempSync(join(osTmpdir(), 'botmux-scratch-mac-data-'));
const workDir = mkdtempSync(join(osTmpdir(), 'botmux-scratch-mac-cwd-'));
const sid = `probe-mac-${Date.now()}`;

const t0 = Date.now();
const sbx = prepareMacScratchSandbox({
  sessionId: sid,
  dataDir,
  chdir: workDir,
  home: homedir(),
  cliBin: '/bin/sh',
  cliArgs: ['-c', 'true'],
  net: true,
});
const prepMs = Date.now() - t0;
check('prepare ok (symlink farm, bounded)', !!sbx);
if (!sbx) {
  rmSync(workDir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
  process.exit(1);
}
console.log(`   prepare took ${prepMs}ms`);

// sandbox-exec argv is ['-f', <profile>, <bin>, ...args]; slice(0,2) keeps
// BOTH '-f' and the profile path (slice(0,1) drops the profile → illegal opt).
const run = (script) => spawnSync(sbx.bin, [...sbx.args.slice(0, 2), '/bin/sh', '-c', script],
  { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', cwd: sbx.chdirInSandbox, env: sbx.env, timeout: 30_000 });

try {
  // 1. dotfile write in cloned HOME → clone only
  const probeDotfile = '.botmux-scratch-probe-dotfile';
  const rDot = run(`echo x > "$HOME/${probeDotfile}" && echo OK`);
  check('write a new dotfile in cloned HOME succeeds', rDot.stdout.includes('OK'), rDot.stderr?.slice(0, 150));
  check('host HOME has no probe dotfile', !existsSync(join(homedir(), probeDotfile)));
  check('cloned HOME carries probe dotfile', existsSync(join(sbx.clonedHome, probeDotfile)));

  // 2. project cwd write → clone, host untouched
  const rCwd = run('echo p > PROBE_PROJ && echo OK');
  check('write in cloned project succeeds', rCwd.stdout.includes('OK'), rCwd.stderr?.slice(0, 150));
  check('host project untouched', !existsSync(join(workDir, 'PROBE_PROJ')));

  // 3. symlink escape. Target MUST be outside every host-writable area:
  //    /private/var/folders IS writable (Foundation), so use /Users/Shared
  //    (real path, no symlink in the path, not under TMPDIR or ~/Library).
  const targetFile = '/Users/Shared/.botmux-scratch-escape-target';
  try { writeFileSync(targetFile, 'orig'); } catch { /* may need perms */ }
  if (existsSync(targetFile)) {
    const rLink = run(`ln -s "${targetFile}" "$TMPDIR/esc"; echo overwrite >> "$TMPDIR/esc" 2>/dev/null && echo LEAKED || echo DENIED`);
    check('write through symlink to a non-writable host path is DENIED', rLink.stdout.includes('DENIED'), rLink.stderr?.slice(0, 150));
    check('symlink target unchanged', readFileSync(targetFile, 'utf8') === 'orig');
    rmSync(targetFile, { force: true });
  } else {
    console.log('   (skip symlink-escape: cannot create /Users/Shared target)');
  }

  // 4. system path write denied
  const rSys = run('touch /etc/.botmux-probe-sys 2>/dev/null && echo LEAKED || echo DENIED');
  check('system-path write DENIED', rSys.stdout.includes('DENIED'));
  check('host /etc untouched', !existsSync('/etc/.botmux-probe-sys'));

  // 5. outbox passthrough
  const rOut = run('echo relay > "$BOTMUX_SEND_RELAY/req" && echo OK');
  check('outbox write succeeds from inside', rOut.stdout.includes('OK'));
  check('outbox host-readable', readFileSync(join(sbx.outbox, 'req'), 'utf8').trim() === 'relay');

  // 6. reads work through the farm
  const rRead = run('ls "$HOME" >/dev/null && echo READ_OK');
  check('reads work through the farm', rRead.stdout.includes('READ_OK'));

  // 7. macOS lark-cli keystores are sealed (N1). Non-vacuous assertion:
  //    existence is checked on the HOST (outside the sandbox) because
  //    Seatbelt file-read* denial also blocks stat/metadata — an in-sandbox
  //    `[ -f ]` on a sealed path ALWAYS fails and can't distinguish "sealed"
  //    from "absent". Only when the host confirms a real secret exists do we
  //    require the in-sandbox read to fail (= SEALED). The primary target is
  //    an appsecret_*.enc CIPHERTEXT file (always a file on macOS; the master
  //    key itself usually lives in the system Keychain and master.key.file is
  //    only a fallback). A machine with no keystore SKIPs (never silently green).
  const larkAppSupportDir = join(homedir(), 'Library', 'Application Support', 'lark-cli');
  const encFiles = existsSync(larkAppSupportDir)
    ? readdirSync(larkAppSupportDir).filter(n => /^appsecret_.*\.enc$/.test(n))
    : [];
  const targets = [
    ...encFiles.slice(0, 1).map(n => ({ rel: join('Library', 'Application Support', 'lark-cli', n), kind: 'appsecret ciphertext', required: true })),
    { rel: 'Library/Application Support/lark-cli/master.key.file', kind: 'macOS master-key file fallback', required: false },
    { rel: '.lark-cli/config.json', kind: 'per-bot lark-cli config', required: false },
  ];
  let sealedAny = false;
  for (const t of targets) {
    const hostPath = join(homedir(), t.rel);
    if (!existsSync(hostPath)) {
      console.log(`   SKIP ${t.kind} (not present on host): ${t.rel}`);
      continue;
    }
    // In-sandbox read of a host-confirmed secret path must fail. cat returns
    // non-zero / no output when file-read* is denied; success = LEAK.
    const out = run(`cat "$HOME/${t.rel}" 2>/dev/null | wc -c | tr -d ' '`);
    const bytes = parseInt(out.stdout.trim(), 10);
    const ok = Number.isFinite(bytes) && bytes === 0;
    if (ok) sealedAny = true;
    check(`mac lark keystore sealed: ${t.kind} (${basename(t.rel)})`, ok, `readable bytes=${out.stdout.trim()}`);
  }
  if (encFiles.length === 0) {
    // No ciphertext on this machine → the N1 content guarantee can't be proven
    // here. Report loudly (probe exit non-zero) so it must be re-run on a mac
    // with a real provisioned lark-cli rather than passing vacuously.
    check('host has at least one real appsecret_*.enc to prove sealing', false, 're-run this probe on a Mac provisioned with lark-cli');
  } else {
    check('at least one real ciphertext was proven sealed', sealedAny);
  }
} finally {
  // Guarantee cleanup even if an assert/read throws — otherwise a failed probe
  // leaves the whole clone subtree (potentially GB) on disk.
  sbx.cleanup();
  check('cleanup removed session tree', !existsSync(join(dataDir, 'sandboxes', sid)));
  rmSync(workDir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
}

// 8. Qoder non-default config root (review finding 6208398193 P2): a custom
//    QODER_CONFIG_DIR passed as --config-dir must get a session-owned required
//    COW clone and both env and argv must point at it — never at the host root
//    (which is either write-sealed as a farm symlink or, under /private/tmp,
//    host-writable). Uses INDEPENDENT temp dirs: the main probe's finally
//    block already deleted dataDir/workDir above.
const qoderDataDir = mkdtempSync(join(osTmpdir(), 'botmux-scratch-mac-qoder-data-'));
const qoderWorkDir = mkdtempSync(join(osTmpdir(), 'botmux-scratch-mac-qoder-cwd-'));
// prepare canonicalizes dataDir (on macOS os.tmpdir() is often /var/folders
// while realpath is /private/var/folders); derive expectations from the same
// canonical path so the env/argv string compares are not false reds.
const qoderDataDirReal = realpathSync(qoderDataDir);
const qoderCfgHost = join(osTmpdir(), `botmux-probe-qoder-cfg-${sid}`);
mkdirSync(qoderCfgHost, { recursive: true });
writeFileSync(join(qoderCfgHost, 'STATE'), 'qoder-probe-state\n');
const sidQ = `${sid}-qoder`;
const expectedQoderClone = join(qoderDataDirReal, 'sandboxes', sidQ, 'qoder-config');
let sbxQ = null;
try {
  sbxQ = prepareMacScratchSandbox({
    sessionId: sidQ,
    dataDir: qoderDataDir,
    chdir: qoderWorkDir,
    home: homedir(),
    cliBin: '/bin/sh',
    cliArgs: ['qoder-runner.js', '--qoder-bin', '/bin/true', '--config-dir', qoderCfgHost],
    net: true,
  });
  check('qoder prepare ok with a custom --config-dir root', !!sbxQ);
  if (sbxQ) {
    check('qoder QODER_CONFIG_DIR points at the dedicated session clone',
      sbxQ.env.QODER_CONFIG_DIR === expectedQoderClone, `got ${sbxQ.env.QODER_CONFIG_DIR} expected ${expectedQoderClone}`);
    // The runner lets --config-dir override the env, so the FINAL argv must
    // carry the same clone path (space form; prepare rewrites it).
    const cfgIdx = sbxQ.args.indexOf('--config-dir');
    check('qoder final argv rewrites --config-dir to the clone',
      cfgIdx >= 0 && sbxQ.args[cfgIdx + 1] === expectedQoderClone,
      `cfgIdx=${cfgIdx} value=${cfgIdx >= 0 ? sbxQ.args[cfgIdx + 1] : 'missing'}`);
    check('qoder clone carries the host config state', existsSync(join(expectedQoderClone, 'STATE')));
    const runQ = (script) => spawnSync(sbxQ.bin, [...sbxQ.args.slice(0, 2), '/bin/sh', '-c', script],
      { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', cwd: sbxQ.chdirInSandbox, env: sbxQ.env, timeout: 30_000 });
    const rq = runQ('echo qwrite > "$QODER_CONFIG_DIR/probe-write" && echo OK');
    check('qoder config clone is writable inside the sandbox', rq.stdout.includes('OK'), rq.stderr?.slice(0, 150));
    check('qoder write lands in the session clone', existsSync(join(expectedQoderClone, 'probe-write')));
    check('qoder host config root stays untouched', !existsSync(join(qoderCfgHost, 'probe-write')));
  }
} finally {
  if (sbxQ) sbxQ.cleanup();
  // Assert cleanup BEFORE removing the data dir itself (otherwise the check
  // is vacuously true after rmSync(qoderDataDir)).
  check('qoder session tree cleaned up', !existsSync(join(qoderDataDirReal, 'sandboxes', sidQ)));
  rmSync(qoderCfgHost, { recursive: true, force: true });
  rmSync(qoderWorkDir, { recursive: true, force: true });
  rmSync(qoderDataDir, { recursive: true, force: true });
}

// 9. P1 guard (review finding 6208557136): a qoder config root overlapping a
//    sealed deny/authority root must FAIL CLOSED with reason
//    'mac-qoder-root-sealed' rather than copy the sealed content into a
//    reopened qoder-config clone. The deny path is a top-level HOME entry, so
//    prepare's authority walk seals it and the qoder overlap guard refuses.
//    Uses an INDEPENDENT empty work dir (NOT osTmpdir(), which contains
//    sealedDataDir and would make the earlier project-clone stage recurse into
//    its own destination and fail before reaching the qoder guard). The
//    DETAILED result is asserted so an unrelated early failure cannot fake green.
const sealedDataDir = mkdtempSync(join(osTmpdir(), 'botmux-scratch-mac-sealed-data-'));
const sealedWorkDir = mkdtempSync(join(osTmpdir(), 'botmux-scratch-mac-sealed-cwd-'));
const sealedQoderRoot = join(homedir(), `.botmux-probe-qoder-sealed-${sid}`);
mkdirSync(sealedQoderRoot, { recursive: true });
writeFileSync(join(sealedQoderRoot, 'SECRET'), 'fake-secret\n');
const sidS = `${sid}-sealed`;
let r9 = null;
try {
  r9 = prepareMacScratchSandboxDetailed({
    sessionId: sidS,
    dataDir: sealedDataDir,
    chdir: sealedWorkDir,
    home: homedir(),
    cliBin: '/bin/sh',
    cliArgs: ['qoder-runner.js', '--qoder-bin', '/bin/true', '--config-dir', sealedQoderRoot],
    denyPaths: [sealedQoderRoot],
    net: true,
  });
  check('qoder sealed-overlap prepare fails closed', r9 && r9.ok === false,
    r9 ? (r9.ok ? 'unexpected spawn' : `reason=${r9.failure.reason}`) : 'null result');
  check('qoder refusal reason is mac-qoder-root-sealed (guard reached, not an earlier stage)',
    !!r9 && r9.ok === false && r9.failure.reason === 'mac-qoder-root-sealed',
    r9 && !r9.ok ? `reason=${r9.failure.reason} detail=${r9.failure.detail ?? ''}` : '');
  check('sealed host root content was not cloned into a qoder-config tree',
    !existsSync(join(sealedDataDir, 'sandboxes', sidS, 'qoder-config', 'SECRET')));
  check('sealed host root still present after refusal', existsSync(join(sealedQoderRoot, 'SECRET')));
} finally {
  // On the expected refusal prepare already ran its internal cleanup; only a
  // surprising successful spawn needs explicit teardown.
  if (r9 && r9.ok) r9.spawn.cleanup();
  rmSync(sealedQoderRoot, { recursive: true, force: true });
  rmSync(sealedWorkDir, { recursive: true, force: true });
  rmSync(sealedDataDir, { recursive: true, force: true });
}

// 10. Self-referential qoder clone guard (R4 advisory): when the qoder config
//     source root CONTAINS the clone destination (here --config-dir points at
//     the data dir itself, so <dataDir>/sandboxes/<sid>/qoder-config is inside
//     the source), prepare must refuse with mac-clone-failed instead of
//     `cp -cR` copying a tree into its own descendant.
const selfDataDir = mkdtempSync(join(osTmpdir(), 'botmux-scratch-mac-self-data-'));
const selfWorkDir = mkdtempSync(join(osTmpdir(), 'botmux-scratch-mac-self-cwd-'));
const sidSelf = `${sid}-self`;
let r10 = null;
try {
  r10 = prepareMacScratchSandboxDetailed({
    sessionId: sidSelf,
    dataDir: selfDataDir,
    chdir: selfWorkDir,
    home: homedir(),
    cliBin: '/bin/sh',
    cliArgs: ['qoder-runner.js', '--qoder-bin', '/bin/true', '--config-dir', selfDataDir],
    net: true,
  });
  check('qoder source containing the clone destination is refused', r10 && r10.ok === false,
    r10 ? (r10.ok ? 'unexpected spawn' : `reason=${r10.failure.reason}`) : 'null result');
  check('self-refusal is mac-clone-failed with the containment detail',
    !!r10 && r10.ok === false && r10.failure.reason === 'mac-clone-failed'
      && /contains the clone destination/.test(r10.failure.detail ?? ''),
    r10 && !r10.ok ? `reason=${r10.failure.reason} detail=${r10.failure.detail ?? ''}` : '');
} finally {
  if (r10 && r10.ok) r10.spawn.cleanup();
  rmSync(selfWorkDir, { recursive: true, force: true });
  rmSync(selfDataDir, { recursive: true, force: true });
}

// 11. R5 farm self-recursion sink (review finding 6208733766): when
//     SESSION_DATA_DIR lives inside the .qoder core source (dataDir=<fakeHome>/.qoder),
//     the farm's .qoder clone target is <source>/sandboxes/<sid>/clone/home/.qoder
//     — inside the source. The cloneOrDegrade containment sink must refuse
//     BEFORE cp -cR runs and prepare must abort with mac-clone-failed. Uses a
//     FAKE home so the real ~/.qoder is never touched.
const r5Home = mkdtempSync(join(osTmpdir(), 'botmux-scratch-mac-r5home-'));
const r5Qoder = join(r5Home, '.qoder');
mkdirSync(r5Qoder, { recursive: true });
writeFileSync(join(r5Qoder, 'STATE'), 'r5-qoder-state\n');
const r5WorkDir = mkdtempSync(join(osTmpdir(), 'botmux-scratch-mac-r5cwd-'));
const sidR5 = `${sid}-r5`;
let r11 = null;
try {
  r11 = prepareMacScratchSandboxDetailed({
    sessionId: sidR5,
    dataDir: r5Qoder,
    chdir: r5WorkDir,
    home: r5Home,
    cliBin: '/bin/sh',
    cliArgs: ['qoder-runner.js', '--qoder-bin', '/bin/true', '--config-dir', r5Qoder],
    net: true,
  });
  check('R5 farm self-recursion layout aborts prepare', r11 && r11.ok === false,
    r11 ? (r11.ok ? 'unexpected spawn' : `reason=${r11.failure.reason}`) : 'null result');
  check('R5 refusal is mac-clone-failed from the farm clone sink with .qoder detail',
    !!r11 && r11.ok === false && r11.failure.reason === 'mac-clone-failed'
      && /\.qoder/.test(r11.failure.detail ?? ''),
    r11 && !r11.ok ? `reason=${r11.failure.reason} detail=${r11.failure.detail ?? ''}` : '');
  check('R5 self-recursive session tree was cleaned',
    !existsSync(join(realpathSync(r5Qoder), 'sandboxes', sidR5)));
} finally {
  if (r11 && r11.ok) r11.spawn.cleanup();
  rmSync(r5WorkDir, { recursive: true, force: true });
  rmSync(r5Home, { recursive: true, force: true });
}

console.log(failures.length ? `\n${failures.length} FAILURE(S): ${failures.join('; ')}` : '\nALL CHECKS PASSED');
process.exit(failures.length ? 1 : 0);
