import { describe, expect, it } from 'vitest';
import {
  MAX_REMOTE_RUNNER_STATE_BYTES,
  REMOTE_RUNNER_PROTOCOL,
  REMOTE_RUNNER_PROTOCOL_VERSION,
  isCliFlagShapedRemoteRunnerValue,
  normalizeRemoteRunnerBackendState,
  normalizeRemoteRunnerSessionToolRequest,
  parseRemoteRunnerEvent,
  parseRemoteRunnerEventLine,
  projectRemoteRunnerTrustedCaller,
  remoteRunnerOutboundHostFilePathParts,
} from '../src/adapters/backend/remote-runner-protocol.js';

const BASE = {
  protocol: REMOTE_RUNNER_PROTOCOL,
  version: REMOTE_RUNNER_PROTOCOL_VERSION,
} as const;

const VALID_SHA256 = 'a'.repeat(64);

describe('remote-runner protocol security hardening', () => {
  describe('strict enum validation against array/object coercion', () => {
    it('rejects single-element array and object coercion for outbound_message responseKind and mention', () => {
      const valid = {
        ...BASE,
        type: 'outbound_message',
        operationId: 'op-1',
        turnId: 'turn-1',
        generation: 1,
        content: 'hello',
        responseKind: 'final',
        mention: 'none',
      };
      expect(parseRemoteRunnerEvent(valid)).toMatchObject({
        type: 'outbound_message',
        responseKind: 'final',
        mention: 'none',
      });

      for (const badResponseKind of [['final'], ['progress'], ['auxiliary'], { toString: () => 'final' }, 1, null]) {
        expect(parseRemoteRunnerEvent({ ...valid, responseKind: badResponseKind })).toBeUndefined();
        expect(parseRemoteRunnerEventLine(JSON.stringify({ ...valid, responseKind: badResponseKind }))).toBeUndefined();
      }

      for (const badMention of [['none'], ['requester'], { toString: () => 'none' }, 0]) {
        expect(parseRemoteRunnerEvent({ ...valid, mention: badMention })).toBeUndefined();
      }
      expect(parseRemoteRunnerEvent({
        ...valid,
        mention: ['explicit'],
        mentions: ['ou_target:Target'],
      })).toBeUndefined();
      expect(parseRemoteRunnerEventLine(JSON.stringify({
        ...valid,
        mention: ['explicit'],
        mentions: ['ou_target:Target'],
      }))).toBeUndefined();
    });

    it('rejects array coercion for failure.status and status.status', () => {
      const validFailure = {
        ...BASE,
        type: 'failure',
        requestId: 'req-1',
        turnId: 'turn-1',
        code: 'turn_failed',
        message: 'boom',
        status: 'ambiguous',
        retryable: false,
      };
      expect(parseRemoteRunnerEvent(validFailure)).toMatchObject({
        type: 'failure',
        status: 'ambiguous',
      });
      for (const badStatus of [['ambiguous'], ['failed'], ['cancelled'], { toString: () => 'failed' }]) {
        expect(parseRemoteRunnerEvent({ ...validFailure, status: badStatus })).toBeUndefined();
        expect(parseRemoteRunnerEventLine(JSON.stringify({ ...validFailure, status: badStatus }))).toBeUndefined();
      }

      const validStatus = {
        ...BASE,
        type: 'status',
        requestId: 'req-2',
        status: 'ready',
      };
      expect(parseRemoteRunnerEvent(validStatus)).toMatchObject({
        type: 'status',
        status: 'ready',
      });
      for (const badStatus of [['ready'], ['busy'], ['error'], { toString: () => 'ready' }]) {
        expect(parseRemoteRunnerEvent({ ...validStatus, status: badStatus })).toBeUndefined();
        expect(parseRemoteRunnerEventLine(JSON.stringify({ ...validStatus, status: badStatus }))).toBeUndefined();
      }
    });

    it('rejects array coercion for recoveredTurn.trustedCaller.senderType', () => {
      const makeReady = (senderType: unknown) => ({
        ...BASE,
        type: 'ready',
        requestId: 'resume-1',
        state: { version: 1, provider: 'demo', generation: 2 },
        recoveredTurn: {
          turnId: 'turn-1',
          generation: 2,
          trustedCaller: {
            requestUserOpenId: 'ou_actor',
            requestLarkAppId: 'cli_app',
            senderType,
          },
        },
      });
      expect(parseRemoteRunnerEvent(makeReady('bot'))).toMatchObject({
        type: 'ready',
        recoveredTurn: { trustedCaller: { senderType: 'bot' } },
      });
      for (const badSenderType of [['bot'], ['user'], { toString: () => 'bot' }]) {
        expect(parseRemoteRunnerEvent(makeReady(badSenderType))).toBeUndefined();
        expect(parseRemoteRunnerEventLine(JSON.stringify(makeReady(badSenderType)))).toBeUndefined();
      }
    });

    it('rejects array coercion for session tool enums in history, schedule.add, and schedule.update', () => {
      expect(normalizeRemoteRunnerSessionToolRequest({ tool: 'history', scope: 'thread' }))
        .toEqual({ tool: 'history', scope: 'thread' });
      expect(normalizeRemoteRunnerSessionToolRequest({ tool: 'history', scope: ['thread'] }))
        .toBeUndefined();

      expect(normalizeRemoteRunnerSessionToolRequest({
        tool: 'schedule.add',
        schedule: '10m',
        prompt: 'check',
        position: 'topic',
        reasoningEffort: 'high',
        calendarDayType: 'workday',
      })).toMatchObject({
        tool: 'schedule.add',
        position: 'topic',
        reasoningEffort: 'high',
        calendarDayType: 'workday',
      });

      expect(normalizeRemoteRunnerSessionToolRequest({
        tool: 'schedule.add',
        schedule: '10m',
        prompt: 'check',
        position: ['topic'],
      })).toBeUndefined();
      expect(normalizeRemoteRunnerSessionToolRequest({
        tool: 'schedule.add',
        schedule: '10m',
        prompt: 'check',
        reasoningEffort: ['high'],
      })).toBeUndefined();
      expect(normalizeRemoteRunnerSessionToolRequest({
        tool: 'schedule.add',
        schedule: '10m',
        prompt: 'check',
        calendarDayType: ['workday'],
      })).toBeUndefined();

      expect(normalizeRemoteRunnerSessionToolRequest({
        tool: 'schedule.update',
        taskId: 'deadbeef',
        calendarDayType: 'restday',
      })).toEqual({
        tool: 'schedule.update',
        taskId: 'deadbeef',
        calendarDayType: 'restday',
      });
      expect(normalizeRemoteRunnerSessionToolRequest({
        tool: 'schedule.update',
        taskId: 'deadbeef',
        calendarDayType: ['restday'],
      })).toBeUndefined();
    });
  });

  describe('host file path and skill name/path traversal hardening', () => {
    it('rejects backslashes, ASCII control characters, and Windows drive prefixes in host file paths', () => {
      expect(remoteRunnerOutboundHostFilePathParts('nested/report.txt')).toEqual(['nested', 'report.txt']);

      for (const badPath of [
        'nested\\report.txt',
        '..\\secret.txt',
        'sub\\..\\file.txt',
        'nested/report\n.txt',
        'nested/report\r.txt',
        'nested/report\t.txt',
        'nested/report\u0000.txt',
        'nested/report\u001f.txt',
        'nested/report\u007f.txt',
        'C:secret.txt',
        'C:/Windows/win.ini',
        'c:/tmp/file.txt',
        'D:/secret.txt',
      ]) {
        expect(remoteRunnerOutboundHostFilePathParts(badPath)).toBeUndefined();
        expect(parseRemoteRunnerEvent({
          ...BASE,
          type: 'outbound_message',
          operationId: 'op-file',
          turnId: 'turn-1',
          generation: 1,
          content: 'file attached',
          responseKind: 'auxiliary',
          mention: 'none',
          files: [{
            name: 'report.txt',
            hostFile: { path: badPath, sizeBytes: 12, sha256: VALID_SHA256 },
          }],
        })).toBeUndefined();
      }
    });

    it('rejects traversal, separators, drive prefixes, and flag-like skill names for skill.show/resources/read', () => {
      for (const goodName of ['demo', 'lark-im', 'my_skill.v1', 'a'.repeat(128)]) {
        expect(normalizeRemoteRunnerSessionToolRequest({ tool: 'skill.show', name: goodName }))
          .toEqual({ tool: 'skill.show', name: goodName });
        expect(normalizeRemoteRunnerSessionToolRequest({ tool: 'skill.resources', name: goodName }))
          .toEqual({ tool: 'skill.resources', name: goodName });
        expect(normalizeRemoteRunnerSessionToolRequest({ tool: 'skill.read', name: goodName, path: 'docs/guide.md' }))
          .toEqual({ tool: 'skill.read', name: goodName, path: 'docs/guide.md' });
      }

      for (const badName of [
        '.',
        '..',
        '../secret',
        'demo/../other',
        'demo/sub',
        'demo\\sub',
        'demo..v1',
        'C:demo',
        '--help',
        '-f',
        'demo\n',
        '\ndemo',
        'demo\u0000',
        'a'.repeat(129),
      ]) {
        expect(normalizeRemoteRunnerSessionToolRequest({ tool: 'skill.show', name: badName })).toBeUndefined();
        expect(normalizeRemoteRunnerSessionToolRequest({ tool: 'skill.resources', name: badName })).toBeUndefined();
        expect(normalizeRemoteRunnerSessionToolRequest({ tool: 'skill.read', name: badName, path: 'SKILL.md' })).toBeUndefined();
      }
    });

    it('rejects control characters, Windows drive prefixes, and CLI flag shapes in skill.read path', () => {
      for (const badPath of [
        'docs/guide\n.md',
        '\ndocs/guide.md',
        'docs/guide\r.md',
        'docs/guide\t.md',
        'docs/guide\u0000.md',
        'docs/guide\u001f.md',
        'docs/guide\u007f.md',
        'C:guide.md',
        'C:/Windows/win.ini',
        'C:\\Windows\\win.ini',
        'z:nested/guide.md',
        '--',
        '--help',
        '-h',
        '-?',
        '-.',
        '---flag',
        '--=x',
        '-',
        ' --help',
      ]) {
        expect(normalizeRemoteRunnerSessionToolRequest({
          tool: 'skill.read',
          name: 'demo',
          path: badPath,
        })).toBeUndefined();
      }
    });
  });

  describe('CLI flag injection and control-character hardening', () => {
    it('treats any leading dash token after trimming as CLI flag shaped', () => {
      for (const flagShaped of ['--', '-?', '-.', '---flag', '--=x', '-', '-h', '--help', '  --', '\t-?']) {
        expect(isCliFlagShapedRemoteRunnerValue(flagShaped)).toBe(true);
      }
      for (const safe of ['ou_target:Target', 'target@example.com:Target', 'a-b', 'references/guide.md', '']) {
        expect(isCliFlagShapedRemoteRunnerValue(safe)).toBe(false);
      }
    });

    it('rejects flag-shaped and control-character outbound_message mentions', () => {
      const makeOutbound = (mentions: string[]) => parseRemoteRunnerEvent({
        ...BASE,
        type: 'outbound_message',
        operationId: 'op-mention',
        turnId: 'turn-1',
        generation: 1,
        content: 'ping',
        responseKind: 'auxiliary',
        mention: 'explicit',
        mentions,
      });

      expect(makeOutbound(['ou_target:Target'])).toMatchObject({
        type: 'outbound_message',
        mentions: ['ou_target:Target'],
      });

      for (const badMention of [
        '--',
        '-?',
        '-.',
        '---flag',
        '--=x',
        '-',
        ' --',
        'ou_target:Target\n',
        'ou_target\r:Target',
        'ou_target\t:Target',
        'ou_target\u0000:Target',
        'ou_target\u001f:Target',
        'ou_target\u007f:Target',
      ]) {
        expect(makeOutbound([badMention])).toBeUndefined();
      }
    });
  });

  describe('prototype pollution, state budgets, ID validation, access_url, and botOwner projection', () => {
    it('rejects prototype-pollution keys and enforces byte/node budgets in providerState', () => {
      const protoState = JSON.parse('{"__proto__":{"polluted":true}}');
      expect(normalizeRemoteRunnerBackendState({
        version: 1,
        provider: 'demo',
        generation: 1,
        providerState: protoState,
      })).toBeUndefined();

      const nestedProtoState = JSON.parse('{"nested":{"__proto__":{"polluted":true}}}');
      expect(normalizeRemoteRunnerBackendState({
        version: 1,
        provider: 'demo',
        generation: 1,
        providerState: nestedProtoState,
      })).toBeUndefined();

      for (const forbidden of [
        { constructor: { prototype: { polluted: true } } },
        { prototype: { polluted: true } },
        { nested: { constructor: 'bad' } },
        { nested: { prototype: 'bad' } },
      ]) {
        expect(normalizeRemoteRunnerBackendState({
          version: 1,
          provider: 'demo',
          generation: 1,
          providerState: forbidden,
        })).toBeUndefined();
      }

      // Exceeds node budget while staying under MAX_REMOTE_RUNNER_STATE_BYTES.
      const manyNodes = { items: Array.from({ length: 5000 }, () => 0) };
      expect(Buffer.byteLength(JSON.stringify(manyNodes), 'utf8')).toBeLessThan(MAX_REMOTE_RUNNER_STATE_BYTES);
      expect(normalizeRemoteRunnerBackendState({
        version: 1,
        provider: 'demo',
        generation: 1,
        providerState: manyNodes,
      })).toBeUndefined();

      // Circular object fails closed without throwing.
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      expect(normalizeRemoteRunnerBackendState({
        version: 1,
        provider: 'demo',
        generation: 1,
        providerState: circular,
      })).toBeUndefined();

      expect(normalizeRemoteRunnerBackendState({
        version: 1,
        provider: 'demo',
        generation: 1,
        providerState: { runtime: 'sandbox', step: 2, flags: ['a', 'b'] },
      })).toMatchObject({
        providerState: { runtime: 'sandbox', step: 2, flags: ['a', 'b'] },
      });
    });

    it('enforces ID_RE on progress, final, failure, startup_progress turnId and recoveredTurn caller IDs', () => {
      for (const badId of ['../escape', '--flag', 'bad turn', 'turn\nid', 'turn;rm']) {
        expect(parseRemoteRunnerEvent({
          ...BASE,
          type: 'progress',
          turnId: badId,
          content: 'working',
        })).toBeUndefined();
        expect(parseRemoteRunnerEvent({
          ...BASE,
          type: 'final',
          turnId: badId,
          content: 'done',
        })).toBeUndefined();
        expect(parseRemoteRunnerEvent({
          ...BASE,
          type: 'failure',
          turnId: badId,
          code: 'turn_failed',
          message: 'failed',
          status: 'failed',
          retryable: false,
        })).toBeUndefined();
        expect(parseRemoteRunnerEvent({
          ...BASE,
          type: 'startup_progress',
          stage: 'sandbox_init',
          turnId: badId,
        })).toBeUndefined();
        expect(parseRemoteRunnerEvent({
          ...BASE,
          type: 'ready',
          requestId: 'resume-1',
          state: { version: 1, provider: 'demo', generation: 1 },
          recoveredTurn: {
            turnId: 'turn-1',
            generation: 1,
            trustedCaller: {
              requestUserOpenId: badId,
              requestLarkAppId: 'cli_app',
              senderType: 'user',
            },
          },
        })).toBeUndefined();
        expect(parseRemoteRunnerEvent({
          ...BASE,
          type: 'ready',
          requestId: 'resume-1',
          state: { version: 1, provider: 'demo', generation: 1 },
          recoveredTurn: {
            turnId: 'turn-1',
            generation: 1,
            trustedCaller: {
              requestUserOpenId: 'ou_actor',
              requestLarkAppId: badId,
              senderType: 'user',
            },
          },
        })).toBeUndefined();
      }

      // Valid IDs and optional turnId omissions still pass.
      expect(parseRemoteRunnerEvent({
        ...BASE,
        type: 'progress',
        turnId: 'schedule:deadbeef:1',
        content: 'working',
      })).toMatchObject({ type: 'progress', turnId: 'schedule:deadbeef:1' });
      expect(parseRemoteRunnerEvent({
        ...BASE,
        type: 'startup_progress',
        stage: 'sandbox_init',
      })).toMatchObject({ type: 'startup_progress', stage: 'sandbox_init' });
    });

    it('rejects control characters and embedded credentials in access_url and returns normalized URL', () => {
      expect(parseRemoteRunnerEvent({
        ...BASE,
        type: 'access_url',
        url: 'https://EXAMPLE.COM',
      })).toMatchObject({
        type: 'access_url',
        url: 'https://example.com/',
      });
      expect(parseRemoteRunnerEvent({
        ...BASE,
        type: 'access_url',
        url: 'http://localhost:8080/preview?tab=1',
      })).toMatchObject({
        type: 'access_url',
        url: 'http://localhost:8080/preview?tab=1',
      });

      for (const badUrl of [
        'https://example.com/\r\nX-Injected: 1',
        'https://example.com/\tpath',
        'https://example.com/\npath',
        'https://example.com/\u0000path',
        '\nhttps://example.com/',
        'https://example.com/\u001f',
        'https://user:pass@example.com/',
        'https://user@example.com/',
        'https://:pass@example.com/',
        'javascript:alert(1)',
      ]) {
        expect(parseRemoteRunnerEvent({
          ...BASE,
          type: 'access_url',
          url: badUrl,
        })).toBeUndefined();
      }
    });

    it('allowlist-projects botOwner in projectRemoteRunnerTrustedCaller and strips extra private fields', () => {
      const projected = projectRemoteRunnerTrustedCaller({
        requestUserOpenId: 'ou_bot',
        requestLarkAppId: 'cli_app',
        senderType: 'bot',
        botOwner: {
          openId: 'ou_owner',
          unionId: 'on_owner',
          email: 'Owner@Example.Test',
          source: 'bot_config',
          secretToken: 'must-not-leak',
          privateCookie: 'must-not-leak',
        } as never,
      });

      expect(projected).toEqual({
        requestUserOpenId: 'ou_bot',
        requestLarkAppId: 'cli_app',
        senderType: 'bot',
        botOwner: {
          openId: 'ou_owner',
          unionId: 'on_owner',
          email: 'owner@example.test',
          source: 'bot_config',
        },
      });
      expect(Object.keys(projected.botOwner!)).toEqual(['openId', 'unionId', 'email', 'source']);

      expect(() => projectRemoteRunnerTrustedCaller({
        requestUserOpenId: 'ou_human',
        requestLarkAppId: 'cli_app',
        senderType: 'user',
        botOwner: {
          openId: 'ou_owner',
          unionId: 'on_owner',
          email: 'owner@example.test',
          source: 'bot_config',
        },
      })).toThrow(/bot owner/i);

      expect(() => projectRemoteRunnerTrustedCaller({
        requestUserOpenId: 'ou_bot',
        requestLarkAppId: 'cli_app',
        senderType: 'bot',
        botOwner: {
          openId: 'bad_owner',
          unionId: 'on_owner',
          email: 'owner@example.test',
          source: 'bot_config',
        },
      })).toThrow(/bot owner/i);
    });
  });
});
