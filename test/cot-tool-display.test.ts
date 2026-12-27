import { describe, expect, it } from 'vitest';

import {
  COT_REDACTED_PLACEHOLDER,
  COT_TOOL_LABEL_MAX_CHARS,
  classifyToolDisplayCategory,
  extractExplicitToolSummary,
  extractShellCommandFromArgs,
  formatToolDisplayTitle,
  humanizeToolName,
  parseToolName,
  redactSensitiveToolFragments,
  sanitizeToolSubject,
  shortenHomePathFragments,
  simplifyMcpToolName,
  truncateDisplayText,
} from '../src/services/cot-tool-display.js';
import {
  classifyToolActivity,
  isToolActivity,
  toolActivityLabel,
} from '../src/services/task-progress-activity.js';

describe('parseToolName & simplifyMcpToolName', () => {
  it('strips runtime namespace prefixes before parsing', () => {
    expect(parseToolName('default_api:run_command')).toMatchObject({
      stripped: 'run_command',
      isMcp: false,
      toolName: 'run_command',
      canonicalName: 'run_command',
    });
    expect(parseToolName('functions.exec_command')).toMatchObject({
      stripped: 'exec_command',
      isMcp: false,
      canonicalName: 'exec_command',
    });
    expect(parseToolName('default_api:mcp_serena_find_symbol')).toMatchObject({
      isMcp: true,
      mcpServer: 'serena',
      toolName: 'find_symbol',
      canonicalName: 'find_symbol',
    });
  });

  it('simplifies double-underscore, delimited, and single-underscore MCP names', () => {
    expect(simplifyMcpToolName('mcp__playwright__browser_navigate')).toBe('playwright/browser_navigate');
    expect(simplifyMcpToolName('mcp_serena_find_symbol')).toBe('serena/find_symbol');
    expect(simplifyMcpToolName('mcp_agy-fast_fast_batch_search')).toBe('agy-fast/fast_batch_search');
    expect(simplifyMcpToolName('mcp:github:create_issue')).toBe('github/create_issue');
    expect(simplifyMcpToolName('mcp/filesystem/read_file')).toBe('filesystem/read_file');
    expect(simplifyMcpToolName('mcp_ping')).toBe('ping');
  });

  it('deduplicates repeated mcp_<server>_<server>_<tool> prefixes without collapsing to empty', () => {
    expect(simplifyMcpToolName('mcp_dataworks_dataworks_query')).toBe('dataworks/query');
    expect(simplifyMcpToolName('mcp__github__github_list_prs')).toBe('github/list_prs');
    expect(simplifyMcpToolName('mcp_foo_foo_foo_bar')).toBe('foo/bar');
    expect(simplifyMcpToolName('mcp_agy-fast_agy_fast_search')).toBe('agy-fast/search');
    expect(simplifyMcpToolName('mcp_my_svc_my_svc_run_job')).toBe('my_svc/run_job');
    expect(simplifyMcpToolName('mcp_echo_echo')).toBe('echo');
  });

  it('truncates overly long MCP tool names safely', () => {
    const raw = `mcp_enterprise-analytics_${'very_long_tool_action_name_'.repeat(3)}`;
    const simplified = simplifyMcpToolName(raw, 24);
    expect(simplified.length).toBe(25);
    expect(simplified.endsWith('…')).toBe(true);
    expect(simplified.startsWith('enterprise-analytics/')).toBe(true);
  });
});

describe('humanizeToolName & classifyToolDisplayCategory', () => {
  it.each([
    ['default_api:run_command', 'shell', '执行命令', 'Run command'],
    ['Bash', 'shell', '执行命令', 'Run command'],
    ['functions.exec_command', 'shell', '执行命令', 'Run command'],
    ['read_file', 'read', '读取文件', 'Read file'],
    ['view_file', 'read', '读取文件', 'Read file'],
    ['write_file', 'write', '写入文件', 'Write file'],
    ['edit_file', 'edit', '编辑文件', 'Edit file'],
    ['MultiEdit', 'edit', '编辑文件', 'Edit file'],
    ['apply_patch', 'edit', '编辑文件', 'Edit file'],
    ['grep_search', 'search_code', '搜索代码', 'Search code'],
    ['find_by_name', 'find_files', '查找文件', 'Find files'],
    ['WebSearch', 'web_search', '搜索网页', 'Web search'],
    ['WebFetch', 'web_fetch', '获取网页', 'Fetch URL'],
    ['invoke_subagent', 'task', '任务处理', 'Task'],
    ['skill', 'skill', '调用技能', 'Skill'],
  ] as const)('maps %s to category %s (%s / %s)', (raw, category, zh, en) => {
    expect(classifyToolDisplayCategory(raw)).toBe(category);
    expect(humanizeToolName(raw, { locale: 'zh' })).toBe(zh);
    expect(humanizeToolName(raw, { locale: 'en' })).toBe(en);
  });

  it('keeps simplified server/tool display for MCP tools while preserving semantic category', () => {
    expect(humanizeToolName('mcp_serena_find_symbol')).toBe('serena/find_symbol');
    expect(classifyToolDisplayCategory('mcp_serena_find_symbol')).toBe('search_code');
    expect(humanizeToolName('mcp_dataworks_dataworks_query')).toBe('dataworks/query');
    expect(classifyToolDisplayCategory('mcp_dataworks_dataworks_query')).toBe('mcp');
  });

  it('falls back to stripped custom tool name bounded by maxChars', () => {
    expect(humanizeToolName('default_api:custom_deploy')).toBe('custom_deploy');
    const longCustom = `tools.${'deploy_step_'.repeat(8)}`;
    const out = humanizeToolName(longCustom);
    expect(out.length).toBe(COT_TOOL_LABEL_MAX_CHARS + 1);
    expect(out.endsWith('…')).toBe(true);
    expect(humanizeToolName('   ')).toBe('');
  });
});

describe('extractExplicitToolSummary', () => {
  it('extracts and collapses toolSummary from objects, valid JSON, and truncated JSON', () => {
    expect(extractExplicitToolSummary({ CommandLine: 'git status', toolSummary: ' 检查\n 仓库状态 ' })).toBe('检查 仓库状态');
    expect(extractExplicitToolSummary('{"CommandLine":"ls","toolSummary":"列目录"}')).toBe('列目录');
    expect(extractExplicitToolSummary('{"toolSummary":"运行单测","CommandLine":"bun test aaaaa')).toBe('运行单测');
    expect(extractExplicitToolSummary({ toolSummary: '   ', CommandLine: 'ls' })).toBe('');
    expect(extractExplicitToolSummary('plain text')).toBe('');
  });
});

describe('redaction, path shortening, and surrogate-safe truncation', () => {
  it('redacts sensitive tokens, flags, env assignments, and URL credentials without harming plain inputs', () => {
    expect(redactSensitiveToolFragments('git status --short')).toBe('git status --short');
    expect(redactSensitiveToolFragments('https://example.com/docs?page=2&lang=zh')).toBe(
      'https://example.com/docs?page=2&lang=zh',
    );
    expect(redactSensitiveToolFragments('curl -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload" https://api.test/v1?api_key=abc123&page=1')).toBe(
      `curl -H "Authorization: Bearer ${COT_REDACTED_PLACEHOLDER}" https://api.test/v1?api_key=${COT_REDACTED_PLACEHOLDER}&page=1`,
    );
    expect(redactSensitiveToolFragments('pnpm test --token sk-1234567890abcdef --password "my secret"')).toBe(
      `pnpm test --token ${COT_REDACTED_PLACEHOLDER} --password ${COT_REDACTED_PLACEHOLDER}`,
    );
    expect(redactSensitiveToolFragments('OPENAI_API_KEY=sk-proj-abcdefghijklmno GITHUB_TOKEN=ghp_1234567890abcdef1234 bun test')).toBe(
      `OPENAI_API_KEY=${COT_REDACTED_PLACEHOLDER} GITHUB_TOKEN=${COT_REDACTED_PLACEHOLDER} bun test`,
    );
    expect(redactSensitiveToolFragments('https://admin:hunter2@db.internal/app')).toBe(
      `https://admin:${COT_REDACTED_PLACEHOLDER}@db.internal/app`,
    );
    // Does not redact shell variable references like TOKEN=$MY_TOKEN
    expect(redactSensitiveToolFragments('TOKEN=$MY_TOKEN bun test')).toBe('TOKEN=$MY_TOKEN bun test');
  });

  it('shortens local user home directories without touching URL path segments', () => {
    expect(shortenHomePathFragments('/Users/alice/workspace/src/app.ts')).toBe('~/workspace/src/app.ts');
    expect(shortenHomePathFragments('cat /home/bob/.config/app.json')).toBe('cat ~/.config/app.json');
    expect(shortenHomePathFragments('C:\\Users\\alice\\repo\\index.ts')).toBe('~\\repo\\index.ts');
    expect(shortenHomePathFragments('https://example.com/home/page?q=1')).toBe('https://example.com/home/page?q=1');
  });

  it('drops raw truncated JSON skeleton fragments and truncates without splitting UTF-16 surrogate pairs', () => {
    expect(sanitizeToolSubject('{"command":')).toBe('');
    expect(sanitizeToolSubject('{"file_path":"')).toBe('');
    const emojiText = `${'a'.repeat(9)}🚀tail`;
    // Index 9 is the high surrogate of 🚀; maxChars=10 must back off to avoid a lone high surrogate.
    const cut = truncateDisplayText(emojiText, 10);
    expect(cut).toBe(`${'a'.repeat(9)}…`);
    const beforeEllipsis = cut.charCodeAt(cut.length - 2);
    expect(beforeEllipsis >= 0xD800 && beforeEllipsis <= 0xDBFF).toBe(false);
  });
});

describe('formatToolDisplayTitle', () => {
  it('prefers explicit toolSummary, simplifies MCP prefix, redacts secrets, and bounds output', () => {
    expect(formatToolDisplayTitle('default_api:run_command', {
      CommandLine: 'OPENAI_API_KEY=sk-1234567890abcdef bun test',
      toolSummary: '运行单元测试',
    })).toBe('执行命令 · 运行单元测试');

    expect(formatToolDisplayTitle('mcp_dataworks_dataworks_query', {
      query: 'SELECT * FROM orders',
      toolSummary: '查询离线对账表',
    })).toBe('dataworks/query · 查询离线对账表');

    expect(formatToolDisplayTitle('mcp__playwright__playwright_navigate', {
      url: 'https://example.com/app?token=secret123&tab=1',
    })).toBe(`playwright/navigate · https://example.com/app?token=${COT_REDACTED_PLACEHOLDER}&tab=1`);

    expect(formatToolDisplayTitle('read_file', {
      file_path: '/Users/alice/projects/botmux/src/app.ts',
    })).toBe('读取文件 · ~/projects/botmux/src/app.ts');

    expect(formatToolDisplayTitle('default_api:grep_search', {
      pattern: 'TODO',
      path: '/Users/alice/repo/src',
    }, { locale: 'en' })).toBe('Search code · ~/repo/src');

    expect(formatToolDisplayTitle('default_api:read_file', { toolSummary: '读取文件' })).toBe('读取文件');
  });
});

describe('extractShellCommandFromArgs & classifyToolActivity', () => {
  it('extracts commands from command/cmd/CommandLine and strips harmless shell launchers', () => {
    expect(extractShellCommandFromArgs(JSON.stringify({
      CommandLine: 'export PATH="$HOME/.bun/bin:$PATH" && cd /repo && bun test test/cot-subject.test.ts',
    }))).toBe('bun test test/cot-subject.test.ts');
    expect(extractShellCommandFromArgs(JSON.stringify({
      command: ['/bin/zsh', '-lc', 'gh pr checks 123'],
    }))).toBe('gh pr checks 123');
    expect(extractShellCommandFromArgs('{broken')).toBeUndefined();
  });

  it.each([
    ['default_api:run_command', JSON.stringify({ CommandLine: 'export PATH="$HOME/.bun/bin:$PATH" && bun test' }), 'test'],
    ['default_api:run_command', JSON.stringify({ CommandLine: 'cd /repo && bun run build' }), 'build'],
    ['functions.exec_command', JSON.stringify({ cmd: 'git status --short' }), 'changes'],
    ['Bash', JSON.stringify({ command: 'gh pr view 42' }), 'pr'],
    ['shell', JSON.stringify({ command: ['/bin/zsh', '-lc', 'gh pr checks 42 --secret'] }), 'ci'],
    ['default_api:read_file', JSON.stringify({ file_path: '/repo/src/a.ts' }), 'read'],
    ['default_api:grep_search', JSON.stringify({ pattern: 'foo' }), 'read'],
    ['default_api:edit_file', JSON.stringify({ file_path: '/repo/src/a.ts' }), 'edit'],
    ['default_api:write_file', JSON.stringify({ file_path: '/repo/src/a.ts' }), 'edit'],
    ['default_api:search_web', JSON.stringify({ query: 'vitest' }), 'search'],
    ['WebFetch', JSON.stringify({ url: 'https://example.com' }), 'search'],
    ['mcp__filesystem__read_file', JSON.stringify({ path: '/repo/a.ts' }), 'read'],
    ['mcp__filesystem__write_file', JSON.stringify({ path: '/repo/a.ts' }), 'edit'],
    ['mcp_serena_find_symbol', JSON.stringify({ query: 'parseToolName' }), 'read'],
    ['mcp_github_github_list_prs', JSON.stringify({ repo: 'botmux' }), 'pr'],
    ['mcp__github__list_workflow_runs', JSON.stringify({ repo: 'botmux' }), 'ci'],
    // Safety guardrails: never over-classify generic/unknown names or echoed strings
    ['test', 'secret', undefined],
    ['shell', JSON.stringify({ command: 'echo bun test' }), undefined],
    ['default_api:run_command', '{broken', undefined],
  ] as const)('classifies %s -> %s', (name, args, expected) => {
    const actual = classifyToolActivity({ kind: 'tool_call', id: 'id', name, args });
    expect(actual).toBe(expected);
    if (actual !== undefined) {
      expect(isToolActivity(actual)).toBe(true);
      expect(toolActivityLabel(actual, false)).toBeTruthy();
      expect(toolActivityLabel(actual, true)).toBeTruthy();
    }
  });
});
