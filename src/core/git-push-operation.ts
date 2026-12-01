import { BYTEDCLI_EXEC_LIMITS, decodeBytedcliBase64, type BytedcliExecInputs } from '../cli/bytedcli-exec-protocol.js';

export const GIT_PUSH_OPERATION_ID = 'git.push';
export const GIT_PUSH_COMMAND = 'botmux-git';
export function validGitPushHost(host: string): boolean {
  return host.length <= 253 && host.includes('.') && !/^\d+(?:\.\d+){3}$/.test(host)
    && host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}
export interface GitPushOperationInput {
  readonly repo: string; readonly branch: string; readonly commit: string;
  readonly argv: readonly string[];
  readonly bundle?: { readonly id: string; readonly dataBase64: string };
}
export function validGitPushBranch(branch: string): boolean {
  return branch.length <= 240 && /^[A-Za-z0-9_][A-Za-z0-9_.\/-]*$/.test(branch)
    && !branch.includes('..') && !branch.includes('//') && !branch.endsWith('/') && !branch.endsWith('.')
    && branch.split('/').every(part => !part.startsWith('.') && !part.endsWith('.lock'));
}
export function validGitPushRepo(repo: string): boolean {
  return repo.length <= 240 && repo.split('/').length >= 2
    && repo.split('/').every(part => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part)
      && !part.includes('..') && !part.endsWith('.') && !part.endsWith('.git'));
}
/** Private transport grammar: never a caller executable, URL, filesystem path,
 * Git option or identity selector. A matching malformed command must fail closed. */
export function matchGitPushOperation(argv: readonly string[], inputs: BytedcliExecInputs): GitPushOperationInput | undefined {
  if (argv[0] !== GIT_PUSH_COMMAND) return undefined;
  const deny = (): never => { throw new Error('unsupported_operation'); };
  if (argv[1] !== 'push' || argv.length % 2 !== 0) deny();
  const values = new Map<string, string>();
  for (let i = 2; i < argv.length; i += 2) {
    const flag = argv[i]!, value = argv[i + 1]!;
    if (!['--repo', '--branch', '--commit', '--body-file'].includes(flag) || values.has(flag)) deny();
    values.set(flag, value);
  }
  const repo = values.get('--repo') ?? '', branch = values.get('--branch') ?? '', commit = values.get('--commit') ?? '';
  if (!validGitPushRepo(repo) || !validGitPushBranch(branch) || !/^[a-f0-9]{40}$/.test(commit)) deny();
  const id = values.get('--body-file');
  const bundle = id ? inputs.files?.find(file => file.id === id) : undefined;
  if (inputs.stdinBase64 !== undefined || (id !== undefined && !bundle)
    || (inputs.files?.length ?? 0) !== (bundle ? 1 : 0)) deny();
  if (bundle) decodeBytedcliBase64(bundle.dataBase64, BYTEDCLI_EXEC_LIMITS.inputBytes);
  return Object.freeze({ repo, branch, commit, argv: Object.freeze([GIT_PUSH_COMMAND, 'push', '--repo', repo,
    '--branch', branch, '--commit', commit, ...(bundle ? ['--body-file', bundle.id] : [])]),
    ...(bundle ? { bundle: Object.freeze({ ...bundle }) } : {}) });
}
