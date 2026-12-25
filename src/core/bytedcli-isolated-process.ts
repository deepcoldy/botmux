import { existsSync, lstatSync, realpathSync, statSync, writeFileSync, type Stats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { systemBwrapPath } from './system-bwrap.js';
import { bytedcliNodeBuiltinSupportRoot } from './bytedcli-runtime-integrity.js';
import { BytedcliBrokerError, type BytedcliChildInvocation, type BytedcliTrustedCli } from './bytedcli-broker-process.js';

const libraries = ['/lib/x86_64-linux-gnu', '/usr/lib/x86_64-linux-gnu', '/lib/aarch64-linux-gnu', '/usr/lib/aarch64-linux-gnu', '/lib64', '/usr/lib64'];
const networkFiles = ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/ssl/certs', '/etc/pki/tls/certs'];
const contains = (parent: string, child: string) => { const rel = relative(parent, child); return rel === '' || !rel.startsWith('..') && !isAbsolute(rel); };
type BytedcliBindOwnership = 'system-code' | 'host-data' | 'reviewed';
export function bytedcliHostNetworkBindOwnership(path: string): BytedcliBindOwnership {
  // Only the resolver service's configuration crosses the root-ownership
  // boundary. Hosts, nsswitch and certificate authorities remain host authority.
  return path === '/etc/resolv.conf' ? 'host-data' : 'system-code';
}
export function bytedcliBindMetadataTrusted(stat: Pick<Stats, 'uid' | 'mode' | 'isDirectory' | 'isFile'>, ownership: BytedcliBindOwnership): boolean {
  // Resolver input can belong to a host service account. It is mounted
  // read-only data, not code. System libraries and distro Python stay root-owned.
  return (stat.isDirectory() || stat.isFile()) && !(stat.mode & 0o022) && (ownership !== 'system-code' || stat.uid === 0);
}
function fail(reason: string): never {
  console.error(`[bytedcli-isolation] ${reason}`);
  throw new BytedcliBrokerError('executor_unavailable');
}

/** Only the runtime, frozen installation/dependency trees, fixed system
 * libraries/CA/DNS and this request enter a new root. In particular, neither
 * the host root, HOME, privateRoot, nor the host PID view is mounted. A missing
 * kernel feature is an execution failure, never permission to run natively. */
export function isolateBytedcliInvocation(invocation: BytedcliChildInvocation, cli: BytedcliTrustedCli, requestRoot: string): BytedcliChildInvocation {
  if (process.platform !== 'linux') fail('platform');
  const bwrap = systemBwrapPath(); if (!bwrap) fail('bwrap-missing');
  const tool = statSync(bwrap);
  if (tool.uid !== 0 || tool.mode & 0o022 || !cli.stillCurrent()) fail('bwrap-metadata');
  const home = invocation.env.HOME;
  if (!home || !isAbsolute(requestRoot) || resolve(requestRoot) !== requestRoot || requestRoot === '/'
    || dirname(home) !== requestRoot || dirname(invocation.cwd) !== requestRoot) fail('request-layout');
  const requestStat = lstatSync(requestRoot);
  if (!requestStat.isDirectory() || requestStat.isSymbolicLink() || requestStat.mode & 0o077
    || process.getuid && requestStat.uid !== process.getuid()) fail('request-root');
  const args = ['--die-with-parent', '--new-session', '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
    '--cap-drop', 'ALL', '--clearenv', '--tmpfs', '/', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
  const bound = new Set<string>();
  const bind = (source: string, ownership: BytedcliBindOwnership = 'reviewed') => {
    if (!isAbsolute(source) || resolve(source) !== source || source === '/' || source === process.env.HOME
      || contains(source, requestRoot) || contains(requestRoot, source)) fail('bind-layout');
    if (!existsSync(source)) return; // absent Node ancestor search roots remain frozen by cli.stillCurrent()
    const real = realpathSync(source); const stat = statSync(real);
    // resolv.conf can legitimately belong to the host resolver service rather
    // than root. It is read-only network data, not executable authority.
    if (!bytedcliBindMetadataTrusted(stat, ownership)) {
      fail(`bind-metadata:${source}:uid=${stat.uid}:mode=${(stat.mode & 0o777).toString(8)}`);
    }
    if (bound.has(source)) return;
    bound.add(source); args.push('--ro-bind', real, source);
  };
  for (const path of libraries) bind(path, 'system-code');
  for (const path of networkFiles) bind(path, bytedcliHostNetworkBindOwnership(path));
  // The discovery descriptor also protects dirname(runtime), but mounting an
  // entire bin directory is unnecessary. Bind only the executable itself.
  for (const path of cli.protectedPaths ?? []) if (path !== dirname(cli.executable)) bind(path);
  const builtinSupport = bytedcliNodeBuiltinSupportRoot(cli.executable);
  if (builtinSupport) bind(builtinSupport);
  bind(cli.executable);
  if (cli.dbRuntime) {
    if (!cli.dbRuntime.stillCurrent()) fail('db-runtime-stale');
    // Source aliases are protected host paths, but only the independent code
    // executable is needed inside the request namespace.
    bind(cli.dbRuntime.executable);
  }
  if (cli.officialPackRuntime) {
    if (!cli.officialPackRuntime.stillCurrent()) fail('official-pack-runtime-stale');
    bind(cli.officialPackRuntime.executable);
  }
  if (cli.pythonRuntime) {
    if (!cli.pythonRuntime.stillCurrent()) fail('python-runtime-stale');
    for (const path of cli.pythonRuntime.protectedPaths) bind(path, 'system-code');
    bind(cli.pythonRuntime.executable, 'system-code');
  }
  if (cli.prefixArgs?.[0] && ![...bound].some(root => contains(root, cli.prefixArgs![0]!))) fail('prefix-not-bound');
  for (const key of ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
    const path = invocation.env[key]; if (path) { if (!existsSync(path)) fail('certificate-missing'); bind(path); }
  }
  // Native SDKs call getpwuid during module loading. Supply only this process's
  // numeric identity; never mount the host passwd/shadow or claim an IM actor.
  const passwd = join(requestRoot, 'passwd-' + randomUUID());
  writeFileSync(passwd, `botmux:x:${process.getuid!()}:${process.getgid!()}::/nonexistent:/bin/false\n`, { flag: 'wx', mode: 0o600 });
  args.push('--ro-bind', passwd, '/etc/passwd');
  args.push('--ro-bind', requestRoot, requestRoot, '--bind', home, home, '--bind', invocation.cwd, invocation.cwd,
    '--chdir', invocation.cwd, '--remount-ro', '/tmp', '--remount-ro', '/');
  for (const [key, value] of Object.entries(invocation.env)) if (value !== undefined) args.push('--setenv', key, value);
  args.push('--', invocation.executable, ...invocation.argv);
  return { ...invocation, executable: bwrap, argv: args };
}
