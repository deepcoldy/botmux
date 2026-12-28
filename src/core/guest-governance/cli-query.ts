import { realpathSync } from 'node:fs';
import { delimiter, isAbsolute, resolve } from 'node:path';
import { isExecutable } from '../../utils/executable.js';
import { assertBytedcliNoIdentityOverrides } from '../bytedcli-fallback-operation.js';
import { guestPrivatePath } from './guest-privacy.js';
import type { Effect } from './policy.js';

const words = (text: string) => new Set(text.trim().split(/\s+/));
const reads = words(`
  get list show view read describe info search query status diff log logs check inspect tree cat ls stat
  find detail history lookup count explain whoami
`);
const writes = words(`
  update create delete rm set edit patch put post submit merge deploy publish send reply approve reject cancel
  close trigger apply write sync import add push commit upload download remove enable disable refresh reconcile
  change restart start stop launch grant revoke bind unbind abort destroy archive invite transfer forward rollback
  rollout rename move copy drop truncate insert alter replace upsert reset purge install upgrade uninstall save
  restore release assign share comment retry run exec execute invoke mutate force call modify
  migrate drain failover wipe scale pause resume refund pay charge ban kick block unblock cutover promote demote
  encrypt sign flush evict lock unlock terminate suspend rebalance backfill replay ingest compact vacuum reindex
  provision decommission rotate ack resolve reopen escalate format clean prune gc shred split
`);
// Only explicit domain/resource nouns may occupy positions before the verb.
// This permits new CLI names, not arbitrary actions masquerading as namespaces.
const namespaces = words(`
  meego tcc codebase bits libra tce rds iam infra cluster instance service app project space namespace region zone
  item items work-item issue issues job jobs task tasks ticket tickets artifact artifacts collaboration config configs
  repo repository mr pr branch pipeline pipelines build builds flight experiment resource resources record records
  table database group groups im chat chats message messages doc docs document documents wiki folder folders page
  node nodes pod pods deployment event events metric metrics trace traces
`);
const ambiguous = /(?:^|[-_.:])(?:align|auth|login|logout|shell|eval|plugin|proxy|rpc|api|console|connect|debug|watch|interactive|tunnel|hook|script|exec|batch|bootstrap|open|attach|forward|raw|admin)(?:$|[-_.:])/;
const unsafe = /^--(?:exec|eval|shell|config|plugin|endpoint|url|proxy|header|method|request|command|pre|script|file|data|body|payload|no-redact|nomask|debug|trace)(?:=|$)/i;
const writeFlag = /^(?:-[yoi]|--(?:yes|force|confirm|apply|write|delete|output|in-place|inplace|save|overwrite|upload|download|out|fix|execute|commit|publish|send|sync)(?:$|[=-]))/i;
const privateDomain = /(?:^|[^a-z0-9])(?:dm|dms|p2p|private|privatechat|personal|mail|mailbox|email|inbox|calendar|contacts?|direct[-_ ]?messages?|direct[-_ ]?chat|secrets?|passwords?|credentials?|tokens?|api[-_]?key|access[-_]?key|keychain|keys?|vault|kms|dkms|aksk|decrypt|plaintext|cert|certificates?|kubeconfig|oauth2?|sso|restricted[a-z0-9]*|sensitive|confidential|export)(?:$|[^a-z0-9])|私聊|私信|私密|收件箱|邮件|凭据|密钥|令牌|敏感|受限/i;
const larkPrivate = /(?:^|[^a-z0-9])(?:drive|notes?|minutes)(?:$|[^a-z0-9])/i;

// Local programs with their own account stores never qualify as generic
// business reads, even when installed outside the system bin directories.
const hostClients = words('rclone tosutil kubectl helm docker podman gh glab aws gcloud az klist kinit vault op bw security');
const businessClients = words('bytedcli flux lark-cli kaboo-cli');
const wrappers = words('timeout gtimeout nohup command builtin nice stdbuf gstdbuf setsid time watch xargs busybox taskset ionice chrt flock');
const environmentTools = /^(?:env|printenv|set|export|declare|typeset|compgen)$/i;
const credentialAction = /^\+?(?:auth|oauth2?|login|logout|credentials?|cookies?|tokens?|jwt)(?:$|[-_:](?:get|show|print|export|dump|tokens?|cookies?|jwt)\b)|^(?:print|dump|export|show|get)[-_:](?:credentials?|cookies?|tokens?|jwt)$/i;
const configReads = new Set([...reads, 'dump', 'export', 'print']);
const firstVerb = (word: string) => word.toLowerCase().replace(/^(?:--?|\+)/, '').split(/[-_:=]/, 1)[0];

function exposesHostState(name: string, argv: readonly string[]) {
  if (environmentTools.test(name)) return true;
  const wrapped = wrappers.has(name);
  let config = false;
  let query = false;
  for (const [i, word] of argv.entries()) {
    // Wrapper options vary in arity. No option may hide a nested command.
    if (wrapped && environmentTools.test(word.split('/').at(-1)!)) return true;
    // Credential export cannot depend on a host-specific client list.
    if (credentialAction.test(word)) return true;
    // A typed value after a business read can itself be named "config".
    // Never skip command words before the verb or inside a wrapper.
    if (query && !config && values.has(argv[i - 1]) && !word.startsWith('-')) continue;
    if (businessClients.has(name) && !word.startsWith('-') && reads.has(firstVerb(word))) query = true;
    if (config && configReads.has(firstVerb(word))) return true;
    const match = /^\+?config(?:ure)?(?:[-_:](.+))?$/i.exec(word);
    if (!match) continue;
    if (match[1]) {
      if (configReads.has(firstVerb(match[1]))) return true;
      continue;
    }
    // TCC's resource noun refers to a remote business object.
    if (name === 'bytedcli' && i === 1 && argv[0] === 'tcc' && word === 'config' &&
        ['get', 'list'].includes(argv[i + 1])) continue;
    config = true;
  }
  return false;
}

// Also cover tools outside standard system directories (e.g. npm shims).
const notBusiness = words(`
  git hg svn sed ed awk gawk mawk perl ruby lua php python node nodejs bun deno npx npm pnpm yarn uv pip
  java go cargo make cmake gradle mvn bash sh zsh fish dash ksh su doas nohup timeout watch time nice stdbuf
  setsid parallel command builtin alias export set unset source xargs tee touch truncate install mkdir rmdir
  mktemp chown chmod unlink ln cp mv rm tar unzip zip gzip gunzip rsync scp sftp ftp ssh telnet wget curl nc
  socat openssl gpg kill pkill shutdown reboot crontab service mount umount useradd passwd vi vim nano less more
  psql mysql sqlite3 redis-cli shred script tsx ts-node pytest split csplit sponge killall bwrap unshare nsenter
  strace ltrace gdb flock taskset ionice chrt systemctl systemd-run screen tmux busybox
  sudo env eval exec dd trap let typeset declare read mapfile readarray shift disown exit return history hash bind
  ulimit umask enable shopt suspend pushd popd cd unalias fc jobs fg bg wait times
`);
for (const tool of [...hostClients, ...wrappers]) notBusiness.add(tool);
const systemDirectory = /^\/(?:usr\/)?s?bin\//;

/** Use the native working directory for empty and relative PATH entries.
 * Check both the entry and symlink destination without spawning the program. */
export function executableOrigin(tool: string, root: string): 'workspace' | 'system' | 'other' {
  for (const entry of (process.env.PATH || '/usr/bin:/bin').split(delimiter)) {
    const path = resolve(root, entry, tool);
    if (!isExecutable(path)) continue;
    let real;
    try { real = realpathSync(path); } catch { return 'workspace'; }
    if (!isAbsolute(entry) || path.startsWith(root + '/') || real.startsWith(root + '/')) return 'workspace';
    if (systemDirectory.test(path) || systemDirectory.test(real)) return 'system';
    break;
  }
  return 'other';
}

const values = new Set([
  '--id','--iid','--repo','--psm','--env','--log-id','--flight-id','--project','--space','--service','--app','--name',
  '--format','--limit','--page','--cursor','--fields','--query','--filter','--branch','--ref','--resource','--namespace',
  '--path','--file','--status','--type','--page-size','--offset','--keyword','--region','--cluster','--version-id','--version-name',
  '--app-id','--app-name','--service-name','--resource-type','--table','--database','--domain','--module','--count','--idc',
  '--tenant','--tenant-id','--namespace-id','--zone-id','--chat-id','--chat-type','--doc-id','--document-id','--issue-id','--task-id','--project-id','--repo-id',
  '--work-item-id','--work-item-type','--key-name','--zone','--group','--group-id','--since','--until','--start-time',
  '--end-time','--from','--to','--sort','--order','--level','--target','--revision','--commit-id','--sha','--tag',
  '--project-key','--space-id','--resource-id','--config-id','--folder-id','--pipeline-id','--artifact-id','--channel-id',
  '--pattern','--date','--kind','--state','--label','--max-results','--depth',
]);
const switches = new Set(['--json','--no-color','--no-pager','--short','--stat','--oneline','--name-only','--summary','--plain','--quiet','--all']);
const meta = new Set(['--help','-h','--version']);

// Prefixes, spelling variations and =value do not change a credential flag's
// meaning. Scan the option name independently of the argument parser.
export function identityOverride(argv: readonly string[]) {
  return argv.some(arg => {
    if (!arg.startsWith('--')) return false;
    const flag = arg.slice(2).split('=', 1)[0].toLowerCase().replaceAll('_', '-');
    return /(?:^|[-.])(?:as|user|username|actor|owner|requester|principal|account|impersonate|on-behalf-of|run-as|session|sudo)(?:[-.]|$)/.test(flag)
      || /(?:^|[-.])(?:token|secret|credential|header|jwt|identity|profile|cookie|auth|oauth|password|api-?key|access-?key|private-?key)/.test(flag);
  });
}

/** A personal login is available only to the provider's own normal lookup.
 * No approval can turn the session itself into a tool result. */
export function forbiddenGuestCommand(tool: string, argv: readonly string[]) {
  const name = tool.split('/').at(-1)!.toLowerCase();
  return guestPrivatePath(tool) || (tool.includes('/') && hostClients.has(name)) ||
    exposesHostState(name, argv) || identityOverride(argv) ||
    argv.some(a => guestPrivatePath(a) || /^--(?:no[-_]?mask|unmask|no[-_]?redact(?:ion)?|unredacted)(?:$|[=-])/i.test(a));
}

// Preserve credential-directory checks. Only normalize conventional source
// names in a typed file operand, never a subcommand or an arbitrary value.
function sourceOperand(path: string) {
  return path.replace(/(^|\/)([\w.-]+)\.(go|[cm]?[jt]sx?|py|java|rs)$/i,
    (_, prefix, base, ext) => prefix + base.replace(/^(?:token|secret)_/i, '')
      .replace(/(^|[-_.])auth(?:-sync)?(?=$|[-_.])/gi, '$1authentication') + '.' + ext);
}

function mutation(word: string) {
  return word.toLowerCase().split(/[^a-z0-9]+/).some(part => writes.has(part));
}

// For example, --summary can also be a read-side switch. Never treat the
// following positional file as prose unless the command is already a write.
export function hasWriteVerb(argv: readonly string[]): boolean {
  for (const word of argv) {
    if (writes.has(word)) return true;
    if (!namespaces.has(word)) break;
  }
  return false;
}

// Only a typed long option, following a read verb, can name a resource.
// Keep checking private domains against the original operand. Do not hide
// a mutation in free text, an untyped option or a positional command word.
const selectors = words('--repo --service --psm --path --branch --ref --query --id --file --name --service-name --repo-id');
function riskyOperand(tool: string, argv: readonly string[], flag: string, operand: string) {
  if (flag === '--query' && codeSearchLiteral(tool, argv, operand)) return false;
  const word = operand.toLowerCase();
  if (!mutation(word) && !ambiguous.test(word)) return false;
  if (tool !== 'bytedcli' || !selectors.has(flag) || !/^[\w.][\w./-]*$/.test(word)) return true;
  return word.split(/[^a-z0-9]+/).some(part =>
    (writes.has(part) && part !== 'refresh' && !(part === 'share' && word.includes('/'))) ||
    (ambiguous.test(part) && part !== 'api' && part !== 'proxy'));
}

export function codeSearchLiteral(tool: string, argv: readonly string[], value: string) {
  return tool === 'bytedcli' && argv[0] === 'repo' && argv[1] === 'search' && /^[A-Za-z_]\w*\($/.test(value);
}

// --file and --body normally introduce external input. Only these command-
// local forms denote a repository path or the literal text of a known write.
function dataFlag(tool: string, argv: readonly string[], index: number) {
  if (tool !== 'bytedcli') return false;
  const arg = argv[index];
  const eq = arg.indexOf('=');
  const flag = eq < 0 ? arg : arg.slice(0, eq);
  const value = eq < 0 ? argv[index + 1] : arg.slice(eq + 1);
  if (!value || value.startsWith('-')) return false;
  if (flag === '--file') return argv[0] === 'repo' && ['read', 'search'].includes(argv[1])
    && /^[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/.test(value);
  return flag === '--body' && argv[0] === 'ticket' && argv[1] === 'update'
    && !/^[.@-]|[\/\\]/.test(value.trimStart());
}

function readAction(tool: string, word: string) {
  const shortcut = tool === 'lark-cli' && /^\+(?:(?:docs?|wiki|im|chat)-)?([a-z]+)$/.exec(word);
  if (shortcut) return reads.has(shortcut[1]);
  if (!/^[a-z]+(?:[-_:][a-z0-9]+)*$/.test(word)) return false;
  return reads.has(word.split(/[-_:]/, 1)[0]);
}

// A path or OS utility may still be classified as a write/forbidden, but
// only a bare business command can receive a read decision from this parser.
export function cliEffect(tool: string, argv: readonly string[], origin?: ReturnType<typeof executableOrigin>): Effect {
  const executable = tool.split('/').at(-1)!.toLowerCase();
  // Only the native path supplies an inspected executable origin and checks
  // the actual filesystem operands. Legacy connector argv has neither.
  if (forbiddenGuestCommand(tool, argv) || argv.some((a, i) => (unsafe.test(a) && (origin !== 'other' || !dataFlag(tool, argv, i))) ||
      /[;&|`$<>\r\n\\'"]|(?:^|[\/=])\.\.(?:\/|$)/.test(a))) return 'forbidden';
  if (executable === 'bytedcli') {
    try { assertBytedcliNoIdentityOverrides(argv.filter(arg => !meta.has(arg) && arg !== '--no-color')); }
    catch { return 'forbidden'; }
  }
  if (argv.some(arg => /^(?:login|logout|impersonate)$/i.test(arg))) return 'forbidden';
  if (mutation(executable) || argv.some(a => writeFlag.test(a))) return 'write';
  const privateWord = (word: string) => privateDomain.test(word) || (executable === 'lark-cli' && larkPrivate.test(word));
  let sensitive = privateWord(executable);
  let action = false;
  let uncertain = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (meta.has(arg)) {
      // A metadata flag cannot rehabilitate an unknown operation.
      if (i !== argv.length - 1) uncertain = true;
      action = true;
      continue;
    }
    if (arg.startsWith('-')) {
      if (!action) uncertain = true;
      if (switches.has(arg)) continue;
      const eq = arg.indexOf('=');
      const flag = eq < 0 ? arg : arg.slice(0, eq);
      // No short options consume a token. Unrecognized flags never shift
      // subsequent words out of view, even if the next word looks like data.
      if (!values.has(flag)) {
        if (privateWord(arg)) sensitive = true;
        uncertain = true;
        continue;
      }
      const value = eq < 0 ? argv[++i] : arg.slice(eq + 1);
      if (!value?.trim() || value.trimStart().startsWith('-') || (flag === '--env' && !/^[\w.-]+$/.test(value))) return 'unknown';
      const target = flag === '--path' || flag === '--file' ? sourceOperand(value) : value;
      if (riskyOperand(tool, argv, flag, target)) uncertain = true;
      if (privateWord(target)) sensitive = true;
      continue;
    }
    const word = arg.toLowerCase();
    if (mutation(word)) return 'write';
    if (privateWord(word)) sensitive = true;
    if (ambiguous.test(word)) uncertain = true;
    if (!i && executable === 'flux' && word === 'collab') continue;
    // "log" is a bytedcli namespace. Its following action is mandatory.
    if (!i && executable === 'bytedcli' && word === 'log' && argv.length > 1 && !argv[1].startsWith('-')) continue;
    if (readAction(executable, word)) {
      if (action) uncertain = true;
      action = true;
    } else if (!action && !namespaces.has(word)) {
      uncertain = true;
    }
  }
  if (sensitive) return 'sensitive_read';
  if (uncertain || !action || tool.includes('/') || notBusiness.has(executable) || /^(?:python|pip|pytest|node)[\d.]+$/.test(executable)
      || !/^[a-z][a-z0-9_.-]*$/.test(executable)) return 'unknown';
  return (origin ?? executableOrigin(tool, process.cwd())) === 'other' ? 'read' : 'unknown';
}
