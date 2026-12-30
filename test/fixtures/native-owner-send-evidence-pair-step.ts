import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { config } from '../../src/config.js';
import {
  notePersonalSubstituteOwnerOutbound,
  commitPersonalSubstituteOwnerOutbound,
  isPersonalSubstituteOwnerOutboundEcho,
} from '../../src/services/personal-substitute-state-store.js';
import {
  noteOwnerSendProvenancePrePost,
  commitOwnerSendProvenancePrePost,
  isRecordedOwnerSendProvenance,
} from '../../src/services/owner-send-provenance-store.js';
import { commitOwnerSendEvidenceTransaction } from '../../src/services/owner-send-evidence-transaction.js';

const [mode = '', dir = ''] = process.argv.slice(2);
config.session.dataDir = dir;
const APP = 'cli_v7_pair';
const OWNER = { openId: 'ou_v7_pair_owner', unionId: 'on_v7_pair_owner' };
const SENDER = { sender_type: 'user', sender_id: { open_id: OWNER.openId, union_id: OWNER.unionId } };
const content = JSON.stringify({ zh_cn: { title: '', content: [[{ tag: 'text', text: 'v7 pair crash evidence' }]] } });
const transactionId = `v7pair${createHash('sha256').update(dir).digest('hex').slice(0, 16)}`;
const personalPath = join(dir, 'personal-handle.json');
const provenancePath = join(dir, 'provenance-handle.json');
const now = Date.now();

if (mode === 'prepare') {
  const personal = notePersonalSubstituteOwnerOutbound(
    APP, 'req_v7_pair', 'post', content, ['oc_v7_pair'], OWNER, now, undefined, transactionId,
  );
  const provenance = noteOwnerSendProvenancePrePost(dir, {
    requestKey: 'req_v7_pair', originAppId: APP, kind: 'native_owner_send', chatIds: ['oc_v7_pair'],
    msgType: 'post', content, owner: OWNER, now, transactionId,
  });
  if (!provenance.ok) throw new Error(provenance.reason);
  writeFileSync(personalPath, JSON.stringify(personal));
  writeFileSync(provenancePath, JSON.stringify(provenance.rollback));
} else if (mode === 'commit-personal' || mode === 'commit-provenance') {
  if (mode === 'commit-personal') {
    if (!commitPersonalSubstituteOwnerOutbound(JSON.parse(readFileSync(personalPath, 'utf8')))) {
      throw new Error('personal commit failed');
    }
  } else if (!commitOwnerSendProvenancePrePost(JSON.parse(readFileSync(provenancePath, 'utf8')))) {
    throw new Error('provenance commit failed');
  }
} else if (mode === 'commit-transaction') {
  if (!commitOwnerSendEvidenceTransaction(transactionId)) throw new Error('transaction commit failed');
} else if (mode === 'match') {
  const personal = isPersonalSubstituteOwnerOutboundEcho(APP, {
    message_type: 'post', chat_id: 'oc_v7_pair', content, create_time: String(now),
  }, SENDER);
  const provenance = isRecordedOwnerSendProvenance(dir, 'oc_v7_pair', {
    message_id: 'om_v7_pair_match', message_type: 'post', content, create_time: now,
  }, SENDER, now + 100, APP);
  console.log(JSON.stringify({ personal, provenance }));
} else {
  throw new Error(`unknown pair step: ${mode}`);
}
