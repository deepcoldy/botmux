import { discoverBytedcliGdprDoas, deriveBytedcliGdprDoasPaths } from './bytedcli-gdpr-lease.js';
import { discoverSkillMcpRuntime } from './bytedcli-skill-mcp.js';
import { readGlobalConfig, parseBytedcliBrokerConfig, type BytedcliBrokerConfig } from '../global-config.js';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { parseBytedcliMachineProfile } from './bytedcli-broker-credentials.js';
import { snapshotBytedcliRuntimeTrees, snapshotBytedcliTrustedFiles } from './bytedcli-runtime-integrity.js';
import { bytedcliHostNetworkEnvironment } from './bytedcli-host-network.js';
import { parseBytedcliHostApiProxyRoutes, parseBytedcliHostApiDirectRoutes } from './bytedcli-host-api-proxy.js';
import { BYTEDCLI_TRUSTED_HELPER_DIRECTORIES, discoverBytedcliDbRuntime } from './bytedcli-broker-process.js';
import { discoverBytedcliPythonRuntime } from './bytedcli-python-runtime.js';
import { discoverBytedcliOfficialPackRuntime } from './bytedcli-official-pack.js';
import { discoverGitPushRuntime } from './git-push-host.js';
import { pluginsHome, pluginRegistryPath } from './plugins/paths.js';
/** Frozen once at host assembly. Daemon PATH only discovers the CLI/runtime;
 * helper execution uses canonical fixed system directories, never workspace entries. */
export function bytedcliTrustedHostLayout(settings:BytedcliBrokerConfig & {readonly protectedRoots?:readonly string[]}={}){
  // Resolve the operator's home alias before enforcing physical authority paths.
  const machineHome=realpathSync(homedir()),path=process.env.PATH??'/usr/local/bin:/usr/bin:/bin';
  const directories=path.split(delimiter).filter(isAbsolute);
  const config=parseBytedcliBrokerConfig({machineProfile:settings.machineProfile,cliEntrypoint:settings.cliEntrypoint})!;
  const configuredEntry=config.cliEntrypoint;
  const candidatePaths=configuredEntry?[configuredEntry]:directories.map(dir=>join(dir,'bytedcli')).filter(existsSync);
  const candidates=[...new Set(candidatePaths.flatMap(file=>{try{return [realpathSync(file)];}catch{return [];}}))];
  const runtimeCandidates=directories.map(dir=>join(dir,'node')).filter(existsSync);
  const runtimeExecutable=runtimeCandidates[0]??'/usr/bin/node';
  const installationRoots=[...new Set(candidates.map(file=>dirname(dirname(file))))];
  const privateRoot=join(machineHome,'.botmux','host-authority','bytedcli-broker');
  const dbBinary = process.env.DB_CLI_BINARY ?? join(machineHome, '.local', 'share', 'bytedcli', 'dependency', 'db', 'node_modules', '@bytedance-dev', 'db-cli', 'bin',
    `db-cli-${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`);
  const dbRuntime = discoverBytedcliDbRuntime(dbBinary, join(privateRoot, 'db-code'));
  const pythonRuntime = discoverBytedcliPythonRuntime();
  const officialPackBinary = process.env.BYTECLOUD_OFFICIAL_PACK_PATH ?? join(machineHome, '.local', 'share', 'bytedcli', 'dependency',
    'bytecloud-official-pack', 'node_modules', '@bytedance-dev', 'bytecloud-official-pack', 'npm-bin',
    `${process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`, 'bytecloud-official-pack');
  const officialPackRuntime = discoverBytedcliOfficialPackRuntime(officialPackBinary);
  const gitRuntime = discoverGitPushRuntime();
  // Explicit host selection is exclusive. A missing/changed dedicated install
  // cannot silently fall back to a different global CLI or dependency tree.
  let unavailableReason: string | undefined = configuredEntry && !candidates.length ? 'configured ByteCloud CLI unavailable' : undefined;
  let entrySnapshot: ReturnType<typeof snapshotBytedcliTrustedFiles> | undefined;
  if(configuredEntry){
    try { entrySnapshot=snapshotBytedcliTrustedFiles([configuredEntry]); }
    catch { unavailableReason ??= 'unproven configured ByteCloud CLI'; }
  }
  let networkEnv: Readonly<NodeJS.ProcessEnv> = Object.freeze({});
  try { networkEnv = bytedcliHostNetworkEnvironment(process.env); }
  catch (error) { unavailableReason = (error as Error).message; }
  let apiProxyRoutes: ReturnType<typeof parseBytedcliHostApiProxyRoutes> = Object.freeze([]);
  try { apiProxyRoutes = parseBytedcliHostApiProxyRoutes(process.env.BOTMUX_BYTEDCLI_API_PROXY_ROUTES); }
  catch { unavailableReason = 'invalid host API proxy routes'; }
  let apiDirectRoutes: ReturnType<typeof parseBytedcliHostApiDirectRoutes> = Object.freeze([]);
  try {
    apiDirectRoutes = parseBytedcliHostApiDirectRoutes(process.env.BOTMUX_BYTEDCLI_API_DIRECT_ROUTES);
    if (apiDirectRoutes.some(direct => apiProxyRoutes.some(proxy => direct.hostname === proxy.hostname))) throw Error();
  } catch { unavailableReason = 'invalid host API direct routes'; }
  const certificatePaths = ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR'].flatMap(key=>networkEnv[key]?[networkEnv[key]!]:[]);
  let certificates: ReturnType<typeof snapshotBytedcliTrustedFiles> = { protectedPaths: [], stillCurrent: () => false };
  try { certificates = snapshotBytedcliTrustedFiles(certificatePaths); }
  catch { unavailableReason ??= 'unproven ByteCloud host certificate paths'; }
  let runtimeProven = true;
  const runtimeTrees = candidates.flatMap(entry => {
    try { return [snapshotBytedcliRuntimeTrees(entry, dirname(dirname(entry)), runtimeExecutable)]; }
    catch (error) { runtimeProven = false; unavailableReason ??= 'unproven ByteCloud runtime dependency tree';
      console.error(`[bytedcli-layout] runtime tree rejected: ${(error as Error).message}`); return []; }
  });
  const mcpRuntime = discoverSkillMcpRuntime(process.env.BOTMUX_BYTEDCLI_MCP_PROXY_ROOT, runtimeExecutable);
  const auditRoot=join(privateRoot,'audit');
  const gdprMachineFile = process.env.BOTMUX_BYTEDCLI_GDPR_MACHINE_FILE || undefined;
  if (gdprMachineFile && !isAbsolute(gdprMachineFile)) throw new Error('invalid GDPR machine file');
  // Derive the cache/identity locations before executable discovery so a
  // pre-existing custom login cache stays hidden even when DoAs is absent or
  // fails the integrity snapshot.
  const gdprDoasPaths = gdprMachineFile ? deriveBytedcliGdprDoasPaths(gdprMachineFile) : undefined;
  const gdprDoas = discoverBytedcliGdprDoas(machineHome, gdprDoasPaths, networkEnv);
  const credentialRoots=[pluginsHome(),pluginRegistryPath(),...(gdprMachineFile ? [gdprMachineFile, dirname(gdprMachineFile)] : []),...(gdprDoasPaths ? [gdprDoasPaths.identityDirectory, gdprDoasPaths.cacheDirectory] : []),join(machineHome,'.local','share','bytedcli'),join(machineHome,'.botmux','data','bytedcli-home'),
    join(machineHome,'.botmux','data','cli-auth-epoch'),join(machineHome,'.botmux','host-authority'),
    join(machineHome,'.botmux','device-auth'),join(machineHome,'.botmux','platform.json'),join(machineHome,'.git-credentials'),join(machineHome,'.gitconfig'),join(machineHome,'.netrc'),join(machineHome,'.ssh'),
    join(machineHome,'.botmux','data','meego-home'),join(machineHome,'.meegle'),
    join(machineHome,'.botmux','.env'),join(machineHome,'.config','bytedcli'),
    join(machineHome,'.config','git'),'/etc/gitconfig',
    join(machineHome,'.config','codebase'),join(machineHome,'.codebase'),
    join(machineHome,'.bits'),join(machineHome,'.bits-cli'),join(machineHome,'.config','bitscli'),
    join(machineHome,'.relay','byted-cloud-auth.json'),join(machineHome,'.claude-runtime','byted-cloud-auth.json'),
    ...['BYTEDCLI_CONFIG_DIR','BYTEDCLI_HOME','BOTS_CONFIG','SSH_AUTH_SOCK','GIT_CONFIG_GLOBAL','GIT_CONFIG_SYSTEM'].flatMap(key=>process.env[key]&&isAbsolute(process.env[key]!)?[process.env[key]!]:[]),
    ...['AIME_WORKSPACE_PATH','AILY_WORKSPACE_PATH','AILY_WORKSPACE_DIR'].flatMap(key=>process.env[key]&&isAbsolute(process.env[key]!)?[process.env[key]!]:[]),
    ...(settings.protectedRoots??[])];
  const executableReadOnlyRoots=[...(gdprDoas ? [gdprDoas.executable] : []),...(pythonRuntime?.protectedPaths ?? []),...(officialPackRuntime?.protectedPaths ?? (isAbsolute(officialPackBinary) ? [officialPackBinary] : [])),...(mcpRuntime?.protectedPaths ?? []),...installationRoots,...runtimeTrees.flatMap(tree=>tree.protectedPaths),...certificates.protectedPaths,...(dbRuntime?.protectedPaths ?? (isAbsolute(dbBinary) ? [dbBinary] : [])),
    ...directories.flatMap(dir=>{try{const canonical=realpathSync(dir);return BYTEDCLI_TRUSTED_HELPER_DIRECTORIES.includes(canonical)?[canonical]:[];}catch{return [];}}),
    ...directories.filter(dir=>existsSync(join(dir,'bytedcli'))),...directories.map(dir=>join(dir,'bytedcli')).filter(existsSync),
    runtimeExecutable,dirname(runtimeExecutable)];
  // Host execution needs /bin/sh at its lexical path for askpass. Session
  // sandboxes rebuild /bin as an usrmerge symlink and protect its real target;
  // a separate lexical /bin/sh rule has no policy parent and cannot be mounted.
  executableReadOnlyRoots.push(...(entrySnapshot?.protectedPaths ?? []), ...(gitRuntime?.protectedPaths ?? []).map(path=>realpathSync(path)));
  if([...credentialRoots,...executableReadOnlyRoots].some(root=>!isAbsolute(root)||root.startsWith('/$bunfs/')))throw new Error('invalid trusted protected root');
  const canonicalAliases=(paths:readonly string[])=>Object.freeze([...new Set(paths.flatMap(root=>{
    let ancestor=root;const suffix:string[]=[];
    while(!existsSync(ancestor)&&dirname(ancestor)!==ancestor){suffix.unshift(basename(ancestor));ancestor=dirname(ancestor);}
    try{return [root,join(realpathSync(ancestor),...suffix)];}catch{return [root];}
  }))]);
  const credentialRootAliases=canonicalAliases(credentialRoots);
  const executableRootAliases=canonicalAliases(executableReadOnlyRoots).filter(path=>existsSync(path));
  const aliases=canonicalAliases([...credentialRootAliases,...executableRootAliases]);
  return Object.freeze({machineHome,path,gdprMachineFile,gdprDoas,candidates:Object.freeze(candidates),runtimeExecutable,dbRuntime,pythonRuntime,officialPackRuntime,mcpRuntime,gitRuntime,
    installationRoots:Object.freeze(installationRoots),privateRoot,auditRoot,machineProfile:parseBytedcliMachineProfile(settings.machineProfile),credentialRoots:credentialRootAliases,
    executableReadOnlyRoots:executableRootAliases,protectedRoots:aliases,networkEnv:Object.freeze(networkEnv),apiProxyRoutes,apiDirectRoutes,
    unavailableReason,
    runtimeStillCurrent:()=>!unavailableReason && runtimeProven && runtimeTrees.every(tree=>tree.stillCurrent()) && certificates.stillCurrent()
      && (!entrySnapshot || entrySnapshot.stillCurrent())});
}
export type BytedcliHostLayout=ReturnType<typeof bytedcliTrustedHostLayout>;

let frozenLayout: BytedcliHostLayout | undefined;
/** Machine configuration must be installed before the first worker/broker. */
export function freezeBytedcliHostLayout(layout?: BytedcliHostLayout): BytedcliHostLayout {
  if (layout && frozenLayout && layout !== frozenLayout) throw new Error('ByteCloud host layout already frozen');
  return frozenLayout ??= layout ?? bytedcliTrustedHostLayout(readGlobalConfig().bytedcliBroker);
}
