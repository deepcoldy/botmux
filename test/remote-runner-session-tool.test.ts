import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  quotedAttachments,
  QuotedAttachmentLimitError,
  remoteRunnerSessionToolArgs,
  runRemoteRunnerSessionTool,
} from '../src/services/remote-runner-session-tool.js';
import { materializeRelayedAttachments } from '../src/cli/relay-session-tool.js';
import { MAX_REMOTE_RUNNER_SESSION_TOOL_ATTACHMENT_BYTES } from '../src/adapters/backend/remote-runner-protocol.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('remote runner session tool host bridge', () => {
  it.each([0, 1])('retains the Remote Runner attachment byte boundary with offset %s', async offset => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-session-tool-limit-'));
    roots.push(root);
    const attachmentDir = join(root, 'attachments');
    mkdirSync(attachmentDir);
    const path = join(attachmentDir, 'image.png');
    const size = MAX_REMOTE_RUNNER_SESSION_TOOL_ATTACHMENT_BYTES + offset;
    writeFileSync(path, '');
    truncateSync(path, size);
    const fixture = join(root, 'fixture.mjs');
    writeFileSync(fixture, `process.stdout.write(${JSON.stringify(JSON.stringify({
      attachments: [{ path, name: 'image.png', type: 'image' }],
    }))});`);
    const result = await runRemoteRunnerSessionTool({ tool: 'quoted', messageId: 'om_boundary' }, {
      sessionId: 'session-1', turnId: 'turn-1', chatId: 'oc_current', cliPath: fixture,
      env: { PATH: process.env.PATH, SESSION_DATA_DIR: root },
    });
    if (offset === 0) {
      expect(result.outcome).toBe('completed');
      if (result.outcome !== 'completed') throw new Error('Expected a successful attachment transfer');
      expect(result.exitCode).toBe(0);
      const att = result.attachments![0]!;
      expect('dataBase64' in att && Buffer.from(att.dataBase64, 'base64').length).toBe(size);
    } else {
      expect(result.outcome).toBe('completed');
      if (result.outcome !== 'completed') throw new Error('Expected quoted text to survive oversized attachment');
      expect(result.attachments).toBeUndefined();
      const parsed = JSON.parse(result.stdout);
      expect(parsed.attachments[0]).toMatchObject({
        name: 'image.png',
        unavailable: 'exceeds_remote_transfer_limit',
        sizeBytes: size,
        transferLimitBytes: MAX_REMOTE_RUNNER_SESSION_TOOL_ATTACHMENT_BYTES,
      });
      expect(parsed.attachments[0].path).toBeUndefined();
    }
  });

  it('maps structured requests to an allowlisted current-session argv', () => {
    expect(remoteRunnerSessionToolArgs({
      tool: 'history',
      limit: 20,
      scope: 'thread',
      withCardJson: true,
    }, 'session-1', 'oc_current')).toEqual([
      'history', '--limit', '20', '--scope', 'thread', '--with-card-json',
      '--session-id', 'session-1',
    ]);
    expect(remoteRunnerSessionToolArgs({
      tool: 'skill.read',
      name: 'demo',
      path: 'references/guide.md',
    }, 'session-1', 'oc_current')).toEqual([
      'skill', 'read', 'demo', 'references/guide.md',
    ]);
    expect(remoteRunnerSessionToolArgs({
      tool: 'quoted',
      messageId: 'om_demo',
      raw: true,
    }, 'session-1', 'oc_current')).toEqual([
      'quoted', 'om_demo', '--remote-runner-session-tool', '--raw',
      '--session-id', 'session-1',
    ]);
    expect(remoteRunnerSessionToolArgs({
      tool: 'schedule.list',
    }, 'session-1', 'oc_current')).toEqual([
      'schedule', 'list', '--chat-id', 'oc_current', '--remote-runner-session-tool',
    ]);
    expect(remoteRunnerSessionToolArgs({
      tool: 'schedule.add',
      schedule: '10m',
      prompt: '提醒我复查构建',
      name: '构建复查',
      position: 'topic',
      silent: true,
      model: 'gpt-5.6-sol',
      reasoningEffort: 'high',
    }, 'session-1', 'oc_current')).toEqual([
      'schedule', 'add', '--schedule=10m', '--prompt=提醒我复查构建',
      '--name=构建复查', '--topic', '--silent',
      '--model=gpt-5.6-sol', '--reasoning-effort=high',
      '--remote-runner-session-tool',
    ]);
    expect(remoteRunnerSessionToolArgs({
      tool: 'schedule.update',
      taskId: 'deadbeef',
      schedule: 'every 4h',
      prompt: '新提示',
      calendar: null,
    }, 'session-1', 'oc_current')).toEqual([
      'schedule', 'update', 'deadbeef', '--schedule=every 4h', '--prompt=新提示', '--calendar=none',
      '--remote-runner-session-tool',
    ]);
    expect(remoteRunnerSessionToolArgs({
      tool: 'schedule.remove',
      taskId: 'deadbeef',
    }, 'session-1', 'oc_current')).toEqual([
      'schedule', 'remove', 'deadbeef', '--remote-runner-session-tool',
    ]);
  });

  it('keeps provider strings in opaque argv tokens instead of re-parsing them as flags', () => {
    const args = remoteRunnerSessionToolArgs({
      tool: 'schedule.add',
      schedule: '--workdir=/tmp/schedule',
      prompt: '--workdir=/tmp/evil',
      name: '--chat-id=oc_other',
      position: 'new-topic',
      topicTitle: '--root-msg-id=om_other',
      calendar: '--lark-app-id=cli_other',
    }, 'session-1', 'oc_current');
    expect(args).toContain('--schedule=--workdir=/tmp/schedule');
    expect(args).toContain('--prompt=--workdir=/tmp/evil');
    expect(args).toContain('--name=--chat-id=oc_other');
    expect(args).toContain('--topic-title=--root-msg-id=om_other');
    expect(args).toContain('--calendar=--lark-app-id=cli_other');
    expect(args).not.toContain('--workdir=/tmp/evil');
    expect(args).not.toContain('--chat-id=oc_other');
    expect(args).not.toContain('--root-msg-id=om_other');
    expect(args).not.toContain('--lark-app-id=cli_other');
  });

  it('freezes session authority and returns the exact child result', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-session-tool-test-'));
    roots.push(root);
    const observed = join(root, 'observed.json');
    const fixture = join(root, 'fixture.mjs');
    writeFileSync(fixture, `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
  argv: process.argv.slice(2),
  authorized: process.env.BOTMUX_HOST_RELAY_AUTHORIZED,
  sessionId: process.env.BOTMUX_SESSION_ID,
  turnId: process.env.BOTMUX_TURN_ID,
  chatId: process.env.BOTMUX_CHAT_ID,
  controllerOpenId: process.env.BOTMUX_REMOTE_RUNNER_CONTROLLER_OPEN_ID,
  dispatchAttempt: process.env.BOTMUX_DISPATCH_ATTEMPT,
}));
process.stdout.write(JSON.stringify({ total: 1 }) + '\\n');
`);
    chmodSync(fixture, 0o755);

    await expect(runRemoteRunnerSessionTool({
      tool: 'history',
      limit: 10,
      scope: 'ambient',
    }, {
      sessionId: 'session-1',
      turnId: 'turn-1',
      chatId: 'oc_current',
      controllerOpenId: 'ou_developer',
      dispatchAttempt: 4,
      cliPath: fixture,
      env: { PATH: process.env.PATH },
    })).resolves.toEqual({
      outcome: 'completed',
      exitCode: 0,
      stdout: `${JSON.stringify({ total: 1 })}\n`,
      stderr: '',
    });

    expect(JSON.parse(readFileSync(observed, 'utf8'))).toEqual({
      argv: ['history', '--limit', '10', '--scope', 'ambient', '--session-id', 'session-1'],
      authorized: '1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      chatId: 'oc_current',
      controllerOpenId: 'ou_developer',
      dispatchAttempt: '4',
    });
  });

  it('packages bounded quoted attachments without exposing host paths', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-session-tool-quoted-test-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const attachmentDir = join(dataDir, 'attachments', 'cli_test', 'om_test');
    mkdirSync(attachmentDir, { recursive: true });
    const attachment = join(attachmentDir, 'chart.png');
    writeFileSync(attachment, 'image-bytes');
    const fixture = join(root, 'fixture.mjs');
    writeFileSync(fixture, `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  messageId: 'om_test',
  attachments: [{ type: 'image', name: 'chart.png', path: ${JSON.stringify(attachment)}, mimeType: 'image/png' }],
}) + '\\n');
`);
    chmodSync(fixture, 0o755);

    const result = await runRemoteRunnerSessionTool({
      tool: 'quoted',
      messageId: 'om_test',
      raw: true,
    }, {
      sessionId: 'session-1',
      turnId: 'turn-1',
      chatId: 'oc_current',
      cliPath: fixture,
      env: { PATH: process.env.PATH, SESSION_DATA_DIR: dataDir },
    });

    expect(result).toMatchObject({
      outcome: 'completed',
      exitCode: 0,
      attachments: [{
        placeholder: 'botmux-session-tool://attachment/0',
        name: 'chart.png',
        type: 'image',
        mimeType: 'image/png',
        dataBase64: Buffer.from('image-bytes').toString('base64'),
      }],
    });
    expect(result.outcome === 'completed' ? result.stdout : '').not.toContain(attachment);
    expect(JSON.parse(result.outcome === 'completed' ? result.stdout : '')).toMatchObject({
      attachments: [{ path: 'botmux-session-tool://attachment/0' }],
    });
  });

  it('transfers video as a file while preserving its quoted media type and charging its bytes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-session-tool-video-'));
    roots.push(root);
    const attachmentDir = join(root, 'attachments');
    mkdirSync(attachmentDir);
    const imagePath = join(attachmentDir, 'chart.png');
    const videoPath = join(attachmentDir, 'demo.mp4');
    const videoBytes = Buffer.from([0, 1, 255, 0]);
    const limit = MAX_REMOTE_RUNNER_SESSION_TOOL_ATTACHMENT_BYTES;
    writeFileSync(imagePath, Buffer.alloc(limit - videoBytes.length, 0xa5));
    writeFileSync(videoPath, videoBytes);
    const stdout = JSON.stringify({ attachments: [
      { path: imagePath, type: 'image', name: 'chart.png' },
      { path: videoPath, type: 'video', name: 'demo.mp4', mimeType: 'video/mp4' },
    ] });
    const fixture = join(root, 'quoted.mjs');
    writeFileSync(fixture, `process.stdout.write(${JSON.stringify(stdout)});`);
    const env = { PATH: process.env.PATH, SESSION_DATA_DIR: root };
    const result = await runRemoteRunnerSessionTool({ tool: 'quoted', messageId: 'om_video' }, {
      sessionId: 'session-1', turnId: 'turn-1', chatId: 'oc_current', cliPath: fixture, env,
    });
    expect(result).toMatchObject({ outcome: 'completed', exitCode: 0 });
    if (result.outcome !== 'completed') throw new Error('Expected a successful attachment transfer');
    expect(result.attachments?.map(item => item.type)).toEqual(['image', 'file']);
    expect(result.attachments?.[1]?.mimeType).toBe('video/mp4');
    expect(result.stdout).not.toContain(attachmentDir);
    const localDir = join(root, 'restored');
    const restored = JSON.parse(materializeRelayedAttachments(result.stdout, result.attachments, localDir));
    const [image, video] = restored.attachments;
    expect(readFileSync(image.path).equals(readFileSync(imagePath))).toBe(true);
    expect(video).toMatchObject({ type: 'video', name: 'demo.mp4', mimeType: 'video/mp4' });
    expect(dirname(video.path)).toBe(localDir);
    expect(readFileSync(video.path)).toEqual(videoBytes);

    truncateSync(videoPath, videoBytes.length + 1);
    expect(() => quotedAttachments(stdout, env)).toThrow(new QuotedAttachmentLimitError(limit + 1, limit));
  });

  it('rejects quoted attachment paths outside the BotMux attachment root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-session-tool-escape-test-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    mkdirSync(join(dataDir, 'attachments'), { recursive: true });
    const escaped = join(root, 'escaped.txt');
    writeFileSync(escaped, 'secret');
    const fixture = join(root, 'fixture.mjs');
    writeFileSync(fixture, `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  attachments: [{ type: 'file', name: 'escaped.txt', path: ${JSON.stringify(escaped)} }],
}) + '\\n');
`);
    chmodSync(fixture, 0o755);

    await expect(runRemoteRunnerSessionTool({
      tool: 'quoted',
      messageId: 'om_test',
    }, {
      sessionId: 'session-1',
      turnId: 'turn-1',
      cliPath: fixture,
      env: { PATH: process.env.PATH, SESSION_DATA_DIR: dataDir },
    })).resolves.toMatchObject({
      outcome: 'rejected',
      code: 'session_tool_attachment_rejected',
    });
  });

  it('pins substitute privacy and per-session attachment roots in the trusted child environment', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-session-tool-substitute-env-'));
    roots.push(root);
    const observed = join(root, 'observed.json');
    const fixture = join(root, 'fixture.mjs');
    writeFileSync(fixture, `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
  excludeDashboard: process.env.BOTMUX_HOST_RELAY_EXCLUDE_DASHBOARD,
  attachmentsRoot: process.env.BOTMUX_ATTACHMENTS_ROOT,
  strictAttachmentsRoot: process.env.BOTMUX_STRICT_ATTACHMENTS_ROOT,
}));
process.stdout.write(JSON.stringify({ messageId: 'om_test', chatId: 'oc_current', attachments: [] }) + '\\n');
`);
    chmodSync(fixture, 0o755);
    const attachmentsRoot = join(root, 'session-attachments');
    mkdirSync(attachmentsRoot);
    const result = await runRemoteRunnerSessionTool({ tool: 'quoted', messageId: 'om_test', download: true }, {
      sessionId: 'session-1', turnId: 'turn-1', chatId: 'oc_current', cliPath: fixture,
      attachmentsRoot, excludeDashboardHistory: true, attachmentTransfer: 'host_file',
      env: { PATH: process.env.PATH, SESSION_DATA_DIR: root },
    });
    expect(result).toMatchObject({ outcome: 'completed', exitCode: 0 });
    expect(JSON.parse(readFileSync(observed, 'utf8'))).toEqual({ excludeDashboard: '1', attachmentsRoot, strictAttachmentsRoot: '1' });
  });

  it('rejects a non-normalized attachment root before spawning a child', async () => {
    const result = await runRemoteRunnerSessionTool({ tool: 'quoted', messageId: 'om_test' }, {
      sessionId: 'session-1', turnId: 'turn-1', chatId: 'oc_current', cliPath: '/must/not/spawn',
      attachmentsRoot: 'relative/path', env: { PATH: process.env.PATH },
    });
    expect(result).toMatchObject({ outcome: 'rejected', code: 'session_tool_attachment_root_invalid' });
  });
});
