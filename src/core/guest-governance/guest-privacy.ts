import { realpathSync } from 'node:fs';
import { join } from 'node:path';

// Match path components in workspace operands too. The same rules cover
// ~/..., $HOME/..., the physical HOME and a HOME reached through a symlink.
const directories = [
  // Protect the XDG stores even for clients the host has never registered.
  '.config', '.local/share', '.local/state',
  '.bytedcli', '.cache/bytedcli', '.lark-cli', '.flux', '.flux-*',
  '.ssh', '.gnupg', '.aws', '.kube', '.docker', '.claude', '.codex', '.gemini', '.trae',
  '.linbo', '.cache/linbo', 'Documents/Linbo/Home', '.ark-agent-loop', '.arkcli-bytecloud', '.doubao-cli', '.botmux', '.orca',
  '.kaboo-cli', '.agents', '.local/bin', '.local/lib', '.pi', '.omp', '.dsh',
];
const files = [
  '.netrc', '.git-credentials', '.claude.json', '.npmrc', '.pypirc', '.cargo/credentials*',
  '.pgpass', '.my.cnf', '.rclone.conf', '.tosutilconfig', '.history', '.*_history',
  '.bashrc', '.bash_profile', '.profile', '.zshrc', '.zprofile', '.gitconfig',
];

// Also protect short application dot directories. Match path components
// without confusing a filename glob such as *.txt with a hidden directory.
const shortStore = /(?:^|[^\w.*?-])\.[a-z0-9]{3}(?=$|[^\w.-])/i;
const components = new RegExp('(?:^|[^\\w.-])(?:' + [...directories, ...files]
  .map(pattern => pattern.replaceAll('.', '\\.').replaceAll('*', '[\\w.-]*')).join('|') + ')(?=$|[^\\w.-])', 'i');
const transient = /(?:^|[^\w.-])(?:krb5cc_[\w.-]*|[\w.-]*-guard-[\w.-]*|botmux-guest-(?!history\b)[\w.-]+|antigravity-oauth-token[\w.-]*)(?=$|[^\w.-])|\.(?:db|sqlite)/i;

export function guestPrivatePath(value: string): boolean {
  const path = value.replaceAll('\\', '/').replace(/\/(?:\.?\/)+/g, '/');
  return shortStore.test(path) || components.test(path) || transient.test(path) || /(?:^|[\s='"(])(?:~|\$HOME|\$\{HOME\})(?:$|[/"'\s])/.test(path);
}

/** Provider permissions are a second layer. Expand only known path names,
 * without enumerating or inspecting any of the login directories. */
export function guestDenyPatterns(hostHome: string, profile: string, guard: string): string[] {
  const roots = new Set(['~', '$HOME', '**', hostHome, realpathSync(hostHome)]);
  const paths = new Set(['**/.env*', '**/auth.json', '**/*.db*', '**/*.sqlite*', '/tmp/krb5cc_*', '**/botmux-guest-*/**']);
  const directory = (path: string) => { paths.add(path); paths.add(join(path, '**')); };
  directory('/tmp/*-guard-*');
  for (const base of roots) {
    directory(join(base, '.???'));
    for (const path of directories) directory(join(base, path));
    for (const path of files) paths.add(join(base, path));
  }
  directory(profile);
  directory(guard);
  return [...paths];
}
