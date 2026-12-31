import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { shellDecision, type ShellPolicyContext } from '../src/core/guest-guard/shell-policy.js';
import { gitRemoteDecision } from '../src/core/guest-guard/git-disclosure.js';

let root = '';
let ctx: ShellPolicyContext;
const git = (...args: string[]) => execFileSync('git', ['-C', join(root, 'home/repo'), '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim();

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'guest-shell-')));
  const home = join(root, 'home');
  const repo = join(home, 'repo');
  const dataDir = join(home, '.botmux', 'data');
  for (const dir of [join(repo, 'src'), join(repo, 'config'), join(home, '.ssh'), join(home, '.aws'), join(dataDir, 'attachments/app/msg'), join(home, 'other')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(repo, 'src/main.ts'), 'export const answer = 42;\n');
  writeFileSync(join(repo, '.env'), 'SERVICE_PASSPHRASE=opensesame\n');
  writeFileSync(join(repo, 'config/app.json'), '{}\n');
  writeFileSync(join(home, '.ssh/id_ed25519'), 'k\n');
  writeFileSync(join(home, '.aws/credentials'), 'k\n');
  writeFileSync(join(home, '.botmux/bots.json'), '[]\n');
  writeFileSync(join(dataDir, 'attachments/app/msg/report.txt'), 'r\n');
  symlinkSync(join(home, '.ssh'), join(repo, 'link-to-keys'));
  writeFileSync(join(home, 'other/plain'), 'x\n');
  mkdirSync(join(home, 'auth-store'), { recursive: true });
  writeFileSync(join(home, 'auth-store/auth.json'), '{"password":"PORT=external-secret"}\n');
  symlinkSync(join(home, 'auth-store'), join(home, 'other/linked-auth'));
  mkdirSync(join(home, 'follow-fixture/.hidden'), { recursive: true });
  writeFileSync(join(home, 'follow-fixture/.hidden/auth.json'), '{"password":"PORT=hidden-secret"}\n');
  symlinkSync(join(home, 'follow-fixture/.hidden'), join(home, 'follow-fixture/visible-link'));
  mkdirSync(join(home, 'config-fixture'), { recursive: true });
  writeFileSync(join(home, 'config-fixture/.env'), 'SERVICE_PASSPHRASE=opensesame\n');
  writeFileSync(join(home, 'config-fixture/plain.txt'), 'ordinary\n');
  mkdirSync(join(home, 'file-link-internal/.hidden'), { recursive: true });
  writeFileSync(join(home, 'file-link-internal/.hidden/auth.json'), '{"password":"PORT=internal-secret"}\n');
  writeFileSync(join(home, 'file-link-internal/plain.txt'), 'ordinary\n');
  symlinkSync(join(home, 'file-link-internal/.hidden/auth.json'), join(home, 'file-link-internal/link'));
  mkdirSync(join(home, 'file-link-external'), { recursive: true });
  writeFileSync(join(home, 'file-link-external/plain.txt'), 'ordinary\n');
  symlinkSync(join(home, 'auth-store/auth.json'), join(home, 'file-link-external/link'));
  writeFileSync(join(home, '.zshrc'), 'x\n');
  // A link whose target's parent is private while the link's own parent is not.
  mkdirSync(join(repo, 'links'), { recursive: true });
  symlinkSync(dataDir, join(repo, 'links/state'));
  // A directory that only looks like a repository.
  mkdirSync(join(repo, 'planted/objects'), { recursive: true });
  writeFileSync(join(repo, 'planted/HEAD'), 'ref: refs/heads/main\n');
  // A second way in, whose parent directory is not the one its name suggests.
  mkdirSync(join(home, 'deep/er/checkout'), { recursive: true });
  writeFileSync(join(home, 'deep/er/.env'), 'NESTED=1\n');
  symlinkSync(join(home, 'deep/er/checkout'), join(home, 'shortcut'));
  mkdirSync(join(repo, 'docs'), { recursive: true });
  writeFileSync(join(repo, 'docs/.env'), 'PORT=1\n');
  writeFileSync(join(repo, 'docs/readme.md'), 'PORT is documented here\n');
  mkdirSync(join(repo, 'search-a/node_modules/pkg'), { recursive: true });
  mkdirSync(join(repo, 'search-b'), { recursive: true });
  writeFileSync(join(repo, 'search-a/node_modules/pkg/.npmrc'), '_authToken=pkgToken7291\n');
  writeFileSync(join(repo, 'search-b/plain.txt'), 'ordinary\n');
  writeFileSync(join(repo, '.gitignore'), 'docs/.env\n');
  mkdirSync(join(repo, 'dashes'), { recursive: true });
  writeFileSync(join(repo, 'dashes/-o'), 'x\n');
  git('init', '-q');
  git('add', 'src');
  git('commit', '-qm', 'one');
  git('add', '-f', '.env');
  git('commit', '-qm', 'two');
  ctx = { home, cwd: repo, workspace: repo, dataDir, external: false };
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllEnvs(); });

const verdict = (command: string, overrides: Partial<ShellPolicyContext> = {}) => {
  const result = shellDecision(command, { ...ctx, ...overrides });
  return result.action === 'ask' ? (result.risk === 'high' ? 'high' : 'ask') : result.action;
};

describe('guest shell policy', () => {
  it.each([
    'ls -la', 'pwd', 'cat src/main.ts', 'cat ./src/main.ts | head -20 | wc -l', 'cat src/*.ts', 'head -n 5 src/main.ts 2>/dev/null',
    'rg answer src', 'rg -n "answer" .', 'grep -rn "export const" src', 'grep -E "a|b" src/main.ts', 'rg --files',
    'find . -name "*.ts" -type f', 'find src -maxdepth 2', 'sed -n 1,20p src/main.ts', "sed -n '/answer/p' src/main.ts", "sed 's/a/b/g' src/main.ts",
    "awk '{print $1}' src/main.ts", "awk -F: 'NR==1 {print $2}' src/main.ts", 'jq .name config/app.json', 'cat config/app.json | jq -r .x',
    'git status', 'git log --oneline -5', 'git -C . diff --stat', 'git show HEAD~1', 'git branch', 'git stash list', 'git log -p HEAD~1',
    'cd src && ls && cat main.ts', 'ls; pwd', 'false || ls', 'node --version', 'which node', 'ps aux', 'ps -ef', 'df -h', 'date +%F',
    'LC_ALL=C sort src/main.ts', 'GIT_PAGER=cat git log -1', "bash -lc 'ls -la && git status'", 'timeout 5 ls', 'echo hello > /dev/null',
    'botmux history --limit 20', 'botmux send "done"', "botmux send <<'EOF'\nthe `code` costs $5\nEOF", 'gh pr view 12 --json title',
    'cat ~/.botmux/data/attachments/app/msg/report.txt', 'command -v node', 'git remote -v', 'echo "see config/.env"', 'botmux send "put it in config/.env"',
    'find ~ -maxdepth 1', 'diff src/main.ts config/app.json', 'diff -r src config', 'cat config/../src/main.ts', 'tree src', 'ls -R src', 'cat /dev/null', 'sort src/main.ts | uniq -c',
  ])('lets a read-only command through: %s', command => {
    expect(verdict(command)).toBe('allow');
  });

  it.each([
    'touch a.txt', 'mkdir -p out', 'cp src/main.ts src/copy.ts', 'echo x > src/new.ts', 'sed -i s/a/b/ src/main.ts', 'cat src/main.ts | tee out.txt',
    'python3 script.py', 'node -e "1"', './run.sh', '/tmp/ls', 'curl https://example.com', 'npm install left-pad', 'bun test', 'xargs cat', 'make',
    'find . -exec cat {} +', 'find . -delete', 'fd . -x cat', 'sort -o out src/main.ts', 'rg --pre ./x answer', 'rg -f patterns .', 'uniq a b', 'tree -o out',
    "awk 'BEGIN{system(\"id\")}'", "awk '{print > \"f\"}' src/main.ts", "awk 'BEGIN{while((\"id\"|getline l)>0)print l}'", "sed 's/a/b/e' src/main.ts", "sed 's/a/b/w out' src/main.ts", "sed 'r /etc/passwd' src/main.ts",
    'echo $(id)', 'echo `id`', 'cat <(id)', 'for f in a b; do cat $f; done', 'ls & id', '(ls)', '{ ls; }', 'cat {a,b}', 'eval ls', 'source x.sh', '. x.sh', 'exec ls',
    'LD_PRELOAD=./x.so ls', 'PATH=.:/bin ls', 'PAGER=./x git log', 'alias ls=rm', 'command ls', 'git -c core.pager=./x log', 'git fetch', 'git add .', 'git commit -m x',
    'bash script.sh', 'bash -c "$X"', 'lark-cli docs +fetch --doc x', 'gh pr merge 12', 'gh api graphql', 'jq -f x.jq', 'date -s 12:00', 'hostname evil', 'time ls',
    'ls\u001b[2K', "bash <<'EOF'\nid\nEOF", 'git diff --output=x', 'git show HEAD:../x', 'git grep -O./x answer', 'busybox cat x', 'nice ls', 'git -C planted log', 'cd planted && git status',
  ])('needs approval: %s', command => {
    expect(['ask', 'high']).toContain(verdict(command));
  });

  it.each([
    'rm -rf src', 'rm src/main.ts', 'sudo ls', 'kill 1', 'git push', 'git reset --hard', 'git checkout .', 'git config user.name x', 'ssh host', 'chmod 777 .', 'tmux ls', 'crontab -l', 'npm publish',
    'env', 'printenv HOME', 'export', 'echo $OPENAI_API_KEY', 'echo "${LARK_APP_SECRET}"', 'ps eww', 'ps auxe', "jq -n env", "jq -n '$ENV.X'",
    'cat .env', 'cat ./.en*', 'cat ~/.ssh/id_ed25519', 'cat link-to-keys/id_ed25519', 'cat ~/.aws/credentials', 'cat < .env', 'head -c 100 $HOME/.ssh/id_ed25519', 'cat /proc/self/environ', 'cp .env out',
    'cat /etc/ssh/ssh_host_ed25519_key', 'cat .git/modules/sub/config', 'cat .git/worktrees/wt/config.worktree', 'cat ~/.config/git/credentials',
    'grep -r pkgToken7291 search-a', 'diff -r search-a search-b',
    'git show HEAD', 'git show HEAD:.env', 'git diff HEAD~1', 'git log -p', 'git grep opensesame', 'rg --hidden SERVICE_PASSPHRASE', 'grep -r opensesame .', 'grep -rv nothing .', "grep -r '.*' .", "bash -c 'cat .env'",
    'echo x > ../other/file', 'echo x > .git/hooks/pre-commit', 'tee .claude/settings.json', 'mv src /etc/x', 'gh auth token',
    'botmux restart', 'botmux send --chat-id oc_x hi', 'botmux send --session-id=x hi', 'botmux schedule list', 'botmux sessions', 'botmux send --file .env', 'botmux send --file=.env',
    'cat ~/.zshrc', 'cat /dev/sda', 'diff -rN . config', 'grep -R anything .', 'rg -L anything', 'find ~ -name x', 'ls -R ~', 'rg --files ~', 'cat link-to-keys/../.zshrc',
  ])('is confirmed one call at a time: %s', command => {
    expect(verdict(command)).toBe('high');
  });

  it.each([
    'cat ~/.botmux/bots.json', 'ls ~/.botmux/data', 'ls ~/.botmux/data/attachments', 'echo x > ~/.botmux/bots.json', 'rm ~/.botmux/bots.json', 'cd ~/.botmux && cat bots.json',
    'cat ../.botmux/bots.json', 'cat links/state/../bots.json', 'find -L ~/.botmux', 'ls links/state', 'grep -r x ~/.botmux', 'cd links/state && ls', 'cat src/main.ts && cat ~/.botmux/bots.json', "bash -c 'cat ~/.botmux/bots.json'",
  ])('never reaches Botmux state: %s', command => {
    expect(verdict(command)).toBe('deny');
  });

  it('checks the blob behind a bare object id', () => {
    const blob = git('rev-parse', 'HEAD:.env');
    expect(verdict(`git show ${blob}`)).toBe('high');
    expect(verdict(`git show ${blob.slice(0, 8)}`)).toBe('high');
  });

  it('asks before printing any credential in a git remote URL', () => {
    const remote = (url: string) => gitRemoteDecision(ctx.cwd, () => ({ status: 0, stdout: `origin\t${url} (fetch)\n` }));
    expect(remote('https://user:password@example.com/acme/repo.git').action).toBe('ask');
    expect(remote('https://pkgToken7291@example.com/acme/repo.git').action).toBe('ask');
    expect(remote('https://example.com/acme/repo.git').action).toBe('allow');
    expect(remote('git@example.com:acme/repo.git').action).toBe('allow');
  });

  it('does not use the owner\'s accounts on behalf of people outside the organisation', () => {
    expect(verdict('gh pr view 12', { external: true })).toBe('ask');
    expect(verdict('lark-cli --as bot docs +fetch --doc x', { external: true })).toBe('ask');
    expect(verdict('lark-cli --as bot docs +fetch --doc x')).toBe('allow');
    expect(verdict('cat src/main.ts', { external: true })).toBe('allow');
  });

  it('offers a turn permission only for one plain project command or workspace edits', () => {
    expect(shellDecision('bun test', ctx).scope).toBeDefined();
    expect(shellDecision('npm run lint', ctx).scope).not.toBe(shellDecision('npm run build', ctx).scope);
    expect(shellDecision('touch a.txt', ctx).scope).toBeDefined();
    for (const command of ['bun test --config=x', 'bun test --preload ./x', 'make CC=./x build', 'cp --backup src/main.ts y', 'bun test && bun run deploy', 'bun test; touch a', 'bun -e 1', 'bun run --cwd /x test', 'npm exec foo', 'python3 x.py', 'curl https://example.com', 'touch a > ../x']) {
      expect(shellDecision(command, ctx).scope, command).toBeUndefined();
    }
  });

  // Each of these once made a shell or a program do more than the text suggests.
  it.each([
    // The shell reads the word differently.
    "cat <<~\nx\n~\nid\n/root", "cat <<$HOME\nx\n$HOME\nid", 'cat src/main<1-9>.ts', 'cat ^x', 'cat "*"*', "cat [a'-'z]*", 'cat src/{a..c}.ts', 'cat x=~/.ssh/id_ed25519',
    // Numbers and variable names that the shell evaluates.
    "printf -v 'a[$(id)]' x", "printf -v HOME x", "printf %d 'a[$(id)]'", "printf '%*d' 1 2", "test -v 'a[$(id)]'", "test 'a[$(id)]' -eq 1", "[ 'a[$(id)]' -eq 1 ]", '[ -f x',
    // Not a question for the version.
    'make version', 'yarn version', 'yarn --version', 'python3 -v', 'npm version', 'botmux restart --help', 'go -v',
    // Options that read, write or run something else.
    'ss -D out', 'sort --files0-from=list', 'sort --compress-program=./x src/main.ts', 'strings @list', 'tree -R -o x', 'file -C -m x', 'file -0C', 'file --comp', 'wc --files0-from=list',
    'diff --from-file=src/main.ts x', 'find . -files0-from list', 'find . -fprintf x y', 'find . -newermt', 'fd --search-path / x', 'date 01010000', 'du --files0-from=list', 'md5sum -c list',
    'cp -t../x src/main.ts', 'cp --target-directory=../x src/main.ts', 'mv --suffix=x src/main.ts y', 'cd dashes && sort *', 'touch --ref=x y',
    "awk 'BEGIN{for(i in SYMTAB)print i}'", "awk '{print > \"x\"}'", "awk '{ if (1) /\"/; print \"id\" | \"sh\" ; /\"/ }'", "awk '/\"/ {print | \"sh\"} /\"/'", "awk '{print \"a\" | \"sh\"}'", "awk 1 /inet/tcp/0/host/80", "awk -f x.awk",
    'ps -o environ', 'ps -o pid,environ=', 'jq -L . .', "jq 'import \"x\" as x; .'", 'jq --from-file x .',
    // Repositories and objects.
    'git diff src/main.ts /etc/hostname', 'git diff --no-index a b', 'git log -L1,2:src/main.ts', 'git show --ext-diff', 'git diff -O./order', 'git grep --open-files-in-pager answer', 'git grep -Oless answer', 'git grep --no-index x',
    'rg --hostname-bin=./x answer', 'rg -z answer', 'grep -f list src/main.ts', 'grep -y answer src/main.ts', 'grep -Z answer src/main.ts', 'grep -d recurse answer .', 'grep --recurs answer .',
  ])('does not mistake for a harmless command: %s', command => {
    expect(['ask', 'high']).toContain(verdict(command));
  });

  it.each([
    // The search would print a line of a sensitive file, however it is spelled.
    'grep -r -e. .', 'grep -r5 passphrase . -i', "grep -r '\\<opensesame\\>' .", "grep -rE '(open|x)sesame' .", "grep -rP '(?i)OPENSESAME' .", "grep -rE '(?x) open sesame' .", "grep -ri 'OPENſESAME' .", "grep -rE '\\d' .",
    'grep -rw opensesame', 'grep opensesame -r', 'rg -. opensesame', "rg --hidden 'open.*me'", "rg -g '.env' opensesame", "rg --iglob '.ENV' opensesame", 'rg -uu opensesame', 'rg --hidden -v nothing', 'grep -r "open" --exclude=x --include=*.ts .',
    'grep opensesame .', "rg --hidden -e nothing -e 'sesame'", 'diff src docs',
    // Contents of files that only git names.
    'git show --stat HEAD:.env', 'git show :.env', 'git show :0:.env', 'git show -s -p HEAD', 'git show --graph HEAD', 'git log -p --graph -2', 'git log -1 -9 -p', 'git diff HEAD~1..HEAD', 'git log -p -S opensesame', 'git show HEAD --format=%H',
    "git show ':/two'", 'git grep opensesame HEAD', "git grep -h 'open' -- .", 'git grep -e opensesame --cached',
    // Behind a working directory that is itself a link.
    'cat ../shortcut/../.env', 'cd ../shortcut && cat ../.env', 'cd ../shortcut; cat ../.env', 'false || cd ../shortcut && cat ../.env',
  ])('finds the private file behind: %s', command => {
    expect(verdict(command)).toBe('high');
  });

  it('asks when a pattern matches a file that would be read as an option', () => {
    // `-n` is a known option, so only the pattern itself gives it away; which
    // of the other names it would swallow depends on how the shell sorts them.
    const cwd = join(ctx.home, 'named-like-options');
    mkdirSync(cwd);
    for (const name of ['-n', 'plain']) writeFileSync(join(cwd, name), 'x\n');
    expect(verdict('head p*', { cwd })).toBe('allow');
    expect(verdict('cat *', { cwd })).toBe('ask');
    expect(verdict('head *', { cwd })).toBe('ask');
  });

  it('does not guess where a plain name leads while CDPATH is set', () => {
    vi.stubEnv('CDPATH', '');
    expect(verdict('cd src && ls')).toBe('allow');
    vi.stubEnv('CDPATH', join(ctx.home, 'other'));
    expect(verdict('cd src && ls')).toBe('ask');
    expect(verdict('cd ./src && ls')).toBe('allow');
  });

  it('checks an object whatever options surround it', () => {
    const blob = git('rev-parse', 'HEAD:.env');
    for (const command of [`git show --stat ${blob}`, `git show -s ${blob}`, `git cat-file -p ${blob}`, `git diff HEAD:src/main.ts ${blob}`, `git show ${blob}^{}`, `git log -p ${blob}`]) {
      expect(verdict(command), command).toBe('high');
    }
    expect(verdict(`git cat-file -p ${git('rev-parse', 'HEAD')}`)).toBe('allow');
  });

  it.each([
    'ls ~/.botmux/data/attachments/*', 'cat ~/.botmux/data/attachments/app/*/report.txt', 'echo ~/.botmux/*', 'cd ~/.botmux; ls', 'cd ~/.botmux || ls; ls', 'du ~/.botmux', 'cat --foo ~/.botmux/bots.json', 'cp ~/.botmux/bots.json x',
    'test -f ~/.botmux/bots.json', 'git -C ~/.botmux log', 'git log -- ~/.botmux/bots.json', 'botmux send --file ~/.botmux/bots.json',
  ])('does not list or read Botmux state through: %s', command => {
    expect(verdict(command)).toBe('deny');
  });

  it.each([
    'cd src; cat main.ts', 'cd src || cat src/main.ts', 'cd src && cd .. && cat src/main.ts', 'cd ../shortcut && ls', '[ -f src/main.ts ] && echo yes', 'test 3 -gt 2', "printf '%s\\n' done", "printf '%05.1f' 3.14",
    'grep -rn PORT src', 'grep -rn answer . --include=*.ts', "grep -rn 'PORT' . --include='*.md'", 'rg PORT', 'rg PORT docs', 'grep -rnE "export|const" src', "grep -rn 'x$' src", 'rg "a" src/main.ts', 'cat src/main.ts | rg answer', 'cat src/main.ts | grep answer',
    "awk '$1 > 5 {print $2}' src/main.ts", "awk 'NR>=1 && NR<=20' src/main.ts", "awk '/export|x/ {print $1}' src/main.ts", "awk '{ if ($1 > 2 || $2 == \"b\") print }' src/main.ts",
    'git show HEAD~1^{tree}', 'git show HEAD~1:src/main.ts', 'git log --stat -3', 'git log -S answer --oneline', 'git diff HEAD~1 -- src', 'git grep answer', 'git grep answer HEAD -- src', 'git log HEAD~1..HEAD --oneline', 'git diff --stat HEAD~1',
    'ps -eo pid,ppid,etime,args', 'ps -p 1 -o comm=', 'ps aux --sort=-pcpu', "find . -path ./node_modules -prune -o -name '*.ts' -print", 'date -u', 'hostname', 'cat < src/main.ts', 'jq .spec.env config/app.json', 'botmux history --help',
  ])('does not bother the owner for: %s', command => {
    expect(verdict(command)).toBe('allow');
  });

  it.each([
    { command: 'rg --hidden -v nothing', expected: 'high' },
    { command: 'rg PORT', expected: 'allow' },
    { command: 'rg PORT docs', expected: 'allow' },
    { command: "rg -g '.env' SERVICE_PASSPHRASE", expected: 'high' },
    { command: 'rg -uu SERVICE_PASSPHRASE', expected: 'high' },
  ])('keeps search semantics without ripgrep: $command', ({ command, expected }) => {
    expect(verdict(command, { env: { PATH: join(root, 'no-ripgrep') } })).toBe(expected);
  });

  it('checks a visible link into a hidden directory when following links', () => {
    for (const PATH of [process.env.PATH!, join(root, 'no-ripgrep')]) {
      expect(verdict('rg -L PORT', { cwd: join(ctx.home, 'follow-fixture'), env: { PATH } }), `PATH=${PATH}`).toBe('high');
    }
  });

  it.each([
    { command: 'rg SERVICE_PASSPHRASE', config: '--hidden\n' },
    { command: 'rg -L SERVICE_PASSPHRASE', config: '--hidden\n' },
    { command: 'rg nothing', config: '--hidden\n-v\n' },
    { command: 'rg -L nothing', config: '--hidden\n-v\n' },
  ])('keeps inherited ripgrep config conservative: $command', ({ command, config }) => {
    const variant = `${command.includes('-L') ? 'follow' : 'plain'}-${config.includes('-v') ? 'invert' : 'hidden'}`;
    const configPath = join(root, `ripgrep-${variant}.conf`);
    writeFileSync(configPath, config);
    vi.stubEnv('RIPGREP_CONFIG_PATH', configPath);
    for (const PATH of [process.env.PATH!, join(root, 'no-ripgrep')]) {
      expect(verdict(command, { cwd: join(ctx.home, 'config-fixture'), env: { PATH } }), `PATH=${PATH}`).toBe('high');
    }
  });

  it('does not approximate link following injected by ripgrep config', () => {
    const configPath = join(root, 'ripgrep-follow.conf');
    writeFileSync(configPath, '-L\n');
    vi.stubEnv('RIPGREP_CONFIG_PATH', configPath);
    for (const PATH of [process.env.PATH!, join(root, 'no-ripgrep')]) {
      expect(verdict('rg PORT', { cwd: join(ctx.home, 'other'), env: { PATH } }), `PATH=${PATH}`).toBe('high');
    }
  });

  it('honors explicit no-config with an inherited ripgrep config', () => {
    const configPath = join(root, 'ripgrep-disabled.conf');
    writeFileSync(configPath, '--hidden\n-v\n');
    vi.stubEnv('RIPGREP_CONFIG_PATH', configPath);
    for (const PATH of [process.env.PATH!, join(root, 'no-ripgrep')]) {
      expect(verdict('rg --no-config nothing', { cwd: join(ctx.home, 'config-fixture'), env: { PATH } }), `PATH=${PATH}`).toBe('allow');
    }
  });

  it.each([
    { command: "rg --no-config --hidden 'SERVICE_.*PHRASE'" },
    { command: "rg --no-config --hidden -L 'SERVICE_.*PHRASE'" },
  ])('keeps no-config in the sensitive-file trial: $command', ({ command }) => {
    const configPath = join(root, 'ripgrep-fixed-string.conf');
    writeFileSync(configPath, '-F\n');
    vi.stubEnv('RIPGREP_CONFIG_PATH', configPath);
    for (const PATH of [process.env.PATH!, join(root, 'no-ripgrep')]) {
      expect(verdict(command, { cwd: join(ctx.home, 'config-fixture'), env: { PATH } }), `PATH=${PATH}`).toBe('high');
    }
  });

  it.each(['file-link-internal', 'file-link-external'])('checks a file link followed by ripgrep config: %s', directory => {
    const configPath = join(root, 'ripgrep-file-link.conf');
    writeFileSync(configPath, '-L\n');
    vi.stubEnv('RIPGREP_CONFIG_PATH', configPath);
    for (const PATH of [process.env.PATH!, join(root, 'no-ripgrep')]) {
      expect(verdict('rg PORT', { cwd: join(ctx.home, directory), env: { PATH } }), `PATH=${PATH}`).toBe('high');
    }
  });
});
