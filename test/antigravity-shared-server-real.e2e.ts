import { expect, it } from 'vitest';
import { homedir } from 'node:os';
import {
  AgyCliServerClient,
  discoverAntigravityCliServer,
  redactDiscoveredAntigravityServer,
} from '../src/services/antigravity-shared-server.js';
import { openAntigravitySharedConversation } from '../src/core/shared-antigravity-opening.js';
import { createAntigravityAdapter } from '../src/adapters/cli/antigravity.js';
import type { Session } from '../src/types.js';

/**
 * Opt-in real Antigravity shared-server smoke test.
 *
 * Run against a live local `agy server start` or `agy remote-control start`
 * daemon without stopping it (any test conversation created by the create-flow
 * test is deleted in `finally`):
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

it.skipIf(!realServerFile)(
  'runs three-checkpoint openAntigravitySharedConversation against the live server and cleans up',
  async () => {
    const discovered = discoverAntigravityCliServer({ serverFile: realServerFile });
    const client = new AgyCliServerClient({ serverFile: realServerFile });
    const home = homedir();
    let session: Session = {
      sessionId: 'e2e-real-agy-create',
      chatId: 'oc_e2e',
      larkAppId: 'cli_e2e',
      rootMessageId: 'om_e2e',
      title: 'botmux-e2e-shared-create-smoke',
      workingDir: process.cwd(),
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      status: 'active',
      cliId: 'antigravity',
      projectRouteRevision: 1,
      antigravitySharedOpening: {
        serverFile: discovered.serverFile,
        home,
        cwd: process.cwd(),
        title: 'botmux-e2e-shared-create-smoke',
        projectRouteRevision: 1,
      },
    };
    let createdId: string | undefined;
    try {
      createdId = await openAntigravitySharedConversation(
        change => {
          const copy = structuredClone(session);
          const result = change(copy);
          session = copy;
          return result;
        },
        client,
        { model: 'Gemini 4 Hydrogen (Low)', reasoningEffort: 'low' },
      );
      expect(createdId).toBeTruthy();
      expect(session.cliSessionId).toBe(createdId);
      expect(session.sharedServer).toEqual({
        transport: 'agy-connect',
        serverFile: discovered.serverFile,
        home,
      });
      expect(session.antigravitySharedOpening?.pendingDefaults).toEqual({
        model: 'Gemini 4 Hydrogen (Low)',
      });
    } finally {
      if (createdId) {
        await client.deleteConversation(createdId);
      }
    }
  },
  20_000,
);
