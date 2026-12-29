// The host classifies actual tool effects. The plugin can only restrict them.
// Never execute command strings, discover credentials, or add rules at runtime.
const allow = 'allow_readonly';
const approval = 'need_approval';
const deny = 'deny';
// This plugin is shipped independently. Match sensitive components under all
// HOME spellings, including embedded --option=... and native file parameters.
const locations = [
  // Protect the XDG stores even for clients the host has never registered.
  '.config', '.local/share', '.local/state',
  '.bytedcli', '.cache/bytedcli', '.lark-cli', '.flux', '.flux-*',
  '.ssh', '.gnupg', '.aws', '.kube', '.docker', '.claude', '.codex', '.gemini', '.trae',
  '.linbo', '.cache/linbo', 'Documents/Linbo/Home', '.doubao-cli', '.botmux', '.orca',
  '.kaboo-cli', '.agents', '.local/bin', '.local/lib', '.pi', '.omp', '.dsh',
  '.netrc', '.git-credentials', '.claude.json', '.npmrc', '.pypirc', '.cargo/credentials*',
  '.pgpass', '.my.cnf', '.rclone.conf', '.tosutilconfig', '.history', '.*_history',
  '.bashrc', '.bash_profile', '.profile', '.zshrc', '.zprofile', '.gitconfig',
  'krb5cc_*', '*-guard-*', 'antigravity-oauth-token*',
];
// Also protect short application dot directories. Match path components
// without confusing a filename glob such as *.txt with a hidden directory.
const shortStore = /(?:^|[^\w.*?-])\.[a-z0-9]{3}(?=$|[^\w.-])/i;
const privateLocation = new RegExp('(?:^|[^\\w.-])(?:' + locations
  .map(pattern => pattern.replaceAll('.', '\\.').replaceAll('*', '[\\w.-]*')).join('|') + ')(?=$|[^\\w.-])', 'i');
const privateRoot = /(?:^|[^\w.-])botmux-guest-(?!history\b)[\w.-]+|\.(?:db|sqlite)|(?:^|[\s='"(])(?:~|\$HOME|\$\{HOME\})(?:$|[/"'\s])/i;
const confidential = /(?:^|[\s/=:])(?:\.ssh|\.aws|\.botmux|\.codex|\.claude|\.lark-cli|\.kube\/config|\.env(?:\.[\w.-]+)?|\.?credentials(?:\.json)?|auth\.json|\.gitconfig|\.netrc|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pem)?|private[_-]key(?:\.pem)?|keychain(?:-db)?|passwd|shadow|environ)(?=$|[\s/])/i;
const forbidden = /(?:\.\.\/|[;&|`$<>\r\n\\]|https?:\/\/|(?:^|\s)(?:curl|wget|nc|ssh|sudo|eval|exec|bash|sh|python3?)\s|\/(?:proc|sys|etc|dev|root|home|Users)\/)/i;
const dangerous = /^(?:-[cyoi]|--(?:yes|force|confirm|delete|in-place|apply|write|config(?!-id(?:=|$))|exec|eval|output|upload|plugin|endpoint|url|token|header|data|method|request|proxy|file|ext-diff|textconv|[a-z-]*command)(?:$|[-=]))/;
const words = (text) => new Set(text.trim().split(/\s+/));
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
const firstVerb = (word) => word.toLowerCase().replace(/^(?:--?|\+)/, '').split(/[-_:=]/, 1)[0];

function exposesHostState(name, argv) {
  if (environmentTools.test(name)) return true;
  const wrapped = wrappers.has(name);
  let config = false;
  let query = false;
  for (const [i, word] of argv.entries()) {
    // Wrapper options vary in arity. No option may hide a nested command.
    if (wrapped && environmentTools.test(word.split('/').at(-1))) return true;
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
function identityOverride(argv) {
  return argv.some(arg => {
    if (!arg.startsWith('--')) return false;
    const flag = arg.slice(2).split('=', 1)[0].toLowerCase().replaceAll('_', '-');
    return /(?:^|[-.])(?:as|user|username|actor|owner|requester|principal|account|impersonate|on-behalf-of|run-as|session|sudo)(?:[-.]|$)/.test(flag)
      || /(?:^|[-.])(?:token|secret|credential|header|jwt|identity|profile|cookie|auth|oauth|password|api-?key|access-?key|private-?key)/.test(flag);
  });
}

// Preserve credential-directory checks. Only normalize conventional source
// names in a typed file operand, never a subcommand or an arbitrary value.
function sourceOperand(path) {
  return path.replace(/(^|\/)([\w.-]+)\.(go|[cm]?[jt]sx?|py|java|rs)$/i,
    (_, prefix, base, ext) => prefix + base.replace(/^(?:token|secret)_/i, '')
      .replace(/(^|[-_.])auth(?:-sync)?(?=$|[-_.])/gi, '$1authentication') + '.' + ext);
}

function mutation(word) {
  return word.toLowerCase().split(/[^a-z0-9]+/).some(part => writes.has(part));
}

// Only a typed long option, following a read verb, can name a resource.
// Keep checking private domains against the original operand. Do not hide
// a mutation in free text, an untyped option or a positional command word.
const selectors = words('--repo --service --psm --path --branch --ref --query --id --file --name --service-name --repo-id');
function riskyOperand(tool, argv, flag, operand) {
  if (flag === '--query' && codeSearchLiteral(tool, argv, operand)) return false;
  const word = operand.toLowerCase();
  if (!mutation(word) && !ambiguous.test(word)) return false;
  if (tool !== 'bytedcli' || !selectors.has(flag) || !/^[\w.][\w./-]*$/.test(word)) return true;
  return word.split(/[^a-z0-9]+/).some(part =>
    (writes.has(part) && part !== 'refresh' && !(part === 'share' && word.includes('/'))) ||
    (ambiguous.test(part) && part !== 'api' && part !== 'proxy'));
}

function codeSearchLiteral(tool, argv, value) {
  return tool === 'bytedcli' && argv[0] === 'repo' && argv[1] === 'search' && /^[A-Za-z_]\w*\($/.test(value);
}

// --file and --body normally introduce external input. Only these command-
// local forms denote a repository path or the literal text of a known write.
function dataFlag(tool, argv, index) {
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

// Independently parse the untrusted argv in the optional plugin. Once an
// unknown prefix, option or ambiguous operand appears, a later read-looking
// target cannot rescue the command.
function ordinaryQuery(tool, argv) {
  let action = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (meta.has(arg)) return i === argv.length - 1;
    if (arg.startsWith('-')) {
      if (!action) return false;
      if (switches.has(arg)) continue;
      const eq = arg.indexOf('=');
      const flag = eq < 0 ? arg : arg.slice(0, eq);
      if (!values.has(flag)) return false;
      const value = eq < 0 ? argv[++i] : arg.slice(eq + 1);
      if (!value?.trim() || value.trimStart().startsWith('-')) return false;
      const operand = flag === '--path' || flag === '--file' ? sourceOperand(value) : value;
      if (riskyOperand(tool, argv, flag, operand)) return false;
      if (flag === '--env' && !/^[\w.-]+$/.test(value)) return false;
      continue;
    }
    const word = arg.toLowerCase();
    if (ambiguous.test(word) || mutation(word)) return false;
    if (!i && tool === 'flux' && word === 'collab') continue;
    if (!i && tool === 'bytedcli' && word === 'log' && argv.length > 1 && !argv[1].startsWith('-')) continue;
    const shortcut = tool === 'lark-cli' && /^\+(?:(?:docs?|wiki|im|chat)-)?([a-z]+)$/.exec(word);
    const first = /^([a-z]+)(?:[-_:][a-z0-9]+)*$/.exec(word);
    if ((shortcut && reads.has(shortcut[1])) || (first && reads.has(first[1]))) {
      if (action) return false;
      action = true;
    } else if (!action && !namespaces.has(word)) return false;
  }
  return action;
}

export function guard(action, spec) {
  const { target, parameters: p } = action;
  const tool = action.tool.split('/').at(-1).toLowerCase();
  const argv = p.argv ?? [];
  if (!Array.isArray(argv) || argv.some(a => typeof a !== 'string' || /['"]/.test(a))) return deny;
  const joined = [target, ...argv].join(' ');
  const operands = JSON.stringify(action).replaceAll('\\', '/').replace(/\/(?:\.?\/)+/g, '/');
  if (exposesHostState(tool, argv) || shortStore.test(operands) || privateLocation.test(operands) || privateRoot.test(operands)
      || argv.some(a => /^--(?:no[-_]?mask|unmask|no[-_]?redact(?:ion)?|unredacted)(?:$|[=-])/i.test(a))) return deny;
  if (['git', 'bytedcli', 'lark-cli', 'flux'].includes(tool) && Object.keys(p).some(key => key !== 'argv')) return deny;
  if (confidential.test(joined) || forbidden.test(joined) || identityOverride(argv)
      || argv.some((arg, i) => (dangerous.test(arg.toLowerCase()) || unsafe.test(arg)) &&
        (!spec.native || !dataFlag(action.tool, argv, i)))) return deny;
  if (spec.effect === 'forbidden') return deny;

  // Check sensitive operands and mutating arguments even if a native
  // adapter reported a read. A path to ordinary source code is not a login.
  const domain = argv.map((arg, index) => {
    if (arg.startsWith('--path=') || arg.startsWith('--file=')) return sourceOperand(arg.slice(arg.indexOf('=') + 1));
    return (tool === 'git' || argv[index - 1] === '--path' || argv[index - 1] === '--file') ? sourceOperand(arg) : arg;
  });
  const privateTarget = [tool, target, ...domain].some(arg => privateDomain.test(arg) || (tool === 'lark-cli' && larkPrivate.test(arg)));
  if (tool === 'lark-cli' && (privateTarget || argv.some(a => /^(?:send|reply|forward)$/i.test(a)))) return deny;
  if (privateTarget || spec.effect !== 'read') return approval;
  if (tool === 'shell' || tool === 'python') {
    if (argv.length) return deny;
    const safe = spec.native ? Object.keys(p).length === 0 :
      target === 'scratch' && ['counts', 'matches', 'join'].includes(p.recipe)
      && Object.keys(p).every(k => ['recipe', 'input', 'source', 'pattern'].includes(k));
    return safe ? allow : deny;
  }
  if (tool === 'git') {
    const words = argv.map(a => a.toLowerCase());
    if (words.length === 1 && meta.has(words[0])) return allow;
    if (words.length === 2 && words[0] === 'branch' && words[1] === '--list') return allow;
    return ['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame'].includes(words[0])
      && words.slice(1).every(a => /^(?:--(?:stat|oneline|short|name-only|no-color)|[a-z0-9_.][a-z0-9_./-]*)$/.test(a)) ? allow : approval;
  }
  // A checked local reader or a structured read can omit arguments. A
  // bare CLI invocation without a verb is not evidence of a safe query.
  if (!argv.length && (!Object.hasOwn(p, 'argv') || action.tool.startsWith('./'))
      && !businessClients.has(tool) && !hostClients.has(tool) && !wrappers.has(tool)) return allow;
  return !notBusiness.has(tool) && !mutation(tool) && ordinaryQuery(tool, argv) ? allow : approval;
}
