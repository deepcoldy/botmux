import { expect, it } from 'vitest';
import {
  AgyCliServerClient,
  discoverAntigravityCliServer,
  redactDiscoveredAntigravityServer,
} from '../src/services/antigravity-shared-server.js';
import { createAntigravityAdapter } from '../src/adapters/cli/antigravity.js';

/**
 * Opt-in real Antigravity shared-server smoke test.
 *
 * Run against a live local `agy server start` or `agy remote-control start`
 * daemon without mutating or stopping it:
 *   BOTMUX_TEST_REAL_AGY_SERVER_FILE=~/.gemini/antigravity-cli/daemon/cli-server.json \
 *     npx vitest run --project e2e test/antigravity-shared-server-real.e2e.ts
 */
const realServerFile = process.env.BOTMUX_TEST_REAL_AGY_SERVER_FILE;

it.skipIf(!realServerFile)(
  'discovers a live Antigravity shared server, lists/fetches conversations, and builds thin-client args',
  async () => {
    const discovered = discoverAntigravityCliServer({
      serverFile: realServerFile,
    });
    expect(discovered.schemaVersion).toBe(1);
    expect(discovered.protocolVersion).toBe(1);
    expect(['local', 'remote-control']).toContain(discovered.mode);
    expect(discovered.port).toBeGreaterThan(0);

    const redacted = redactDiscoveredAntigravityServer(discovered);
    expect(redacted).not.toContain(discovered.csrfToken);

    const client = new AgyCliServerClient({ serverFile: realServerFile });
    const conversations = await client.listConversations({ pageSize: 10 });
    expect(Array.isArray(conversations)).toBe(true);

    if (conversations.length > 0) {
      const first = conversations[0]!;
      const fetched = await client.getConversation(first.conversationId);
      expect(fetched?.conversationId).toBe(first.conversationId);

      const adapter = createAntigravityAdapter();
      const args = adapter.buildArgs({
        sessionId: 'e2e-real-agy-shared',
        resume: true,
        resumeSessionId: first.conversationId,
        workingDir: process.cwd(),
        cliVersion: discovered.version,
        antigravitySharedServer: true,
      });
      expect(args[0]).toBe('--server');
      expect(args).toContain('--conversation');
      expect(args[args.indexOf('--conversation') + 1]).toBe(first.conversationId);
      expect(args).not.toContain('--app_data_dir');
    }
  },
  20_000,
);
