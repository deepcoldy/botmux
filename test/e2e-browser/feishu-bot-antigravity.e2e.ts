/**
 * Antigravity (agy) bot lanes.
 *
 * - `Antigravity basic flow`: the shared one-turn smoke (createBotTest).
 * - `Antigravity multi-turn continuity`: two prompts inside one topic must hit
 *   the same agy session. The second prompt carries the RECALL_FIRST_MARKER
 *   token; the MockLlmServer only emits the requested first-turn ACK when the
 *   Gemini request still carries the earlier turn's history, so a session
 *   that restarted (or lost history) recalls the wrong marker and fails. This
 *   is the agy-specific counterpart of `feishu topic conversation`'s
 *   follow-up case, and it exercises the 1.5.x session/history path the adapter
 *   gates on (bracketed paste, --settings, OSC 7501).
 */
import { createBotTest } from './bot-test-factory.js';
import { describe, it, beforeAll, afterAll } from './midscene-suite.js';
import {
  followUpMessage,
  expectedRecallMarker,
  sendMessage,
  typeThreadReply,
  openChat,
  openThreadForMessage,
  waitForReplyLine,
  reopenTopic,
  recordTextEvidence,
} from './helpers.js';
import { openFeishuSession, releaseFeishuSession, type FeishuSession } from './feishu-session.js';

export function registerMidsceneSuites(): void {
  createBotTest('Antigravity');
  registerAntigravityMultiTurn();
}

function registerAntigravityMultiTurn(): void {
  describe('Antigravity multi-turn continuity', () => {
    let session: FeishuSession | undefined;

    beforeAll(async () => {
      session = await openFeishuSession((page, agent) => openChat(page, agent, 'Antigravity'));
    }, 120_000);

    afterAll(async () => {
      await releaseFeishuSession(session ?? {}, { closeBotSession: true, publishVideo: true });
    });

    it('recalls the first turn marker in a follow-up in the same topic', async () => {
      const live = session!;

      // The first probe also carries RECALL_FIRST_MARKER, so its expected
      // reply is the self-recall line `ACK-<tag1> RECALL ACK-<tag1>`. That
      // combined string never appears in the prompt (which keeps a literal
      // `<...>` placeholder), so waitForReplyLine cannot match the prompt.
      const first = followUpMessage('agy-multiturn-1');
      await sendMessage(live.agent, first, live.page);
      await openThreadForMessage(live.agent, {
        timeoutMs: 120_000,
        msgHint: first,
        page: live.page,
      });
      const firstRecall = expectedRecallMarker(first, first);
      await waitForReplyLine(live.page, firstRecall, {
        agent: live.agent,
        timeoutMs: 240_000,
        reopen: reopenTopic(live.agent, live.page, first),
      });

      // The follow-up is typed into the open topic, not sent as a new top-level
      // message. Exact DOM match: only the model reply can contain the combined
      // `ACK-<tag2> RECALL ACK-<tag1>` line.
      const followUp = followUpMessage('agy-multiturn-2');
      await typeThreadReply(live.agent, live.page, followUp);
      const recall = expectedRecallMarker(followUp, first);
      await waitForReplyLine(live.page, recall, {
        agent: live.agent,
        timeoutMs: 240_000,
        reopen: reopenTopic(live.agent, live.page, first),
      });
      await recordTextEvidence(
        live.agent,
        live.page,
        recall,
        'Antigravity follow-up recalls the first turn marker',
      );
    }, 600_000);
  });
}
