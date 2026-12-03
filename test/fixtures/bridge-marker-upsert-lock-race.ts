import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dataDir = process.env.BOTMUX_TEST_MARKER_DATA_DIR!;
const barrier = process.env.BOTMUX_TEST_MARKER_BARRIER!;
writeFileSync(join(barrier, 'append-started'), '1');
const { recordBridgeReplyMarker } = await import('../../src/services/bridge-reply-marker.js');
recordBridgeReplyMarker({
  dataDir, sessionId: 'sid', sentAtMs: 200, messageId: 'om_concurrent_B', turnId: 'om_B',
  deliveryKind: 'current_session_send', content: 'independent B', responseKind: 'final', attachmentsExpected: 0,
});
writeFileSync(join(barrier, 'append-done'), '1');
