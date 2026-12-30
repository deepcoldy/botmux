import { readFileSync, writeFileSync } from 'node:fs';
import { config } from '../../src/config.js';
import {
  notePersonalSubstituteOwnerOutbound,
  commitPersonalSubstituteOwnerOutbound,
  rollbackPersonalSubstituteOwnerOutbound,
  isPersonalSubstituteOwnerOutboundEcho,
} from '../../src/services/personal-substitute-state-store.js';
import {
  noteOwnerSendProvenancePrePost,
  commitOwnerSendProvenancePrePost,
  rollbackOwnerSendProvenancePrePost,
  isRecordedOwnerSendProvenance,
} from '../../src/services/owner-send-provenance-store.js';

const [mode = '', kind = '', dir = '', handlePath = ''] = process.argv.slice(2);
const APP = 'cli_v7_cross_process';
const OWNER = { openId: 'ou_v7_cross_owner', unionId: 'on_v7_cross_owner' };
const SENDER = { sender_type: 'user', sender_id: { open_id: OWNER.openId, union_id: OWNER.unionId } };
const BASE = 1_768_400_000_000;
const content = JSON.stringify({ zh_cn: { title: '', content: [[{ tag: 'text', text: 'v7 cross process evidence' }]] } });
config.session.dataDir = dir;

if (mode === 'note-a' || mode === 'note-b') {
  const attempt = mode === 'note-a' ? 'a' : 'b';
  const now = BASE + (attempt === 'a' ? 0 : 10_000);
  if (kind === 'personal') {
    const handle = notePersonalSubstituteOwnerOutbound(
      APP, 'req_v7_cross_process', 'post', content, ['oc_v7_cross_process'], OWNER, now,
    );
    writeFileSync(handlePath, JSON.stringify(handle));
  } else {
    const result = noteOwnerSendProvenancePrePost(dir, {
      requestKey: 'req_v7_cross_process', originAppId: APP, kind: 'native_owner_send',
      chatIds: ['oc_v7_cross_process'], msgType: 'post', content, owner: OWNER, now,
    });
    if (!result.ok) throw new Error(result.reason);
    writeFileSync(handlePath, JSON.stringify(result.rollback));
  }
} else if (mode === 'rollback-a' || mode === 'rollback-b' || mode === 'commit-a' || mode === 'commit-b') {
  const handle = JSON.parse(readFileSync(handlePath, 'utf8'));
  const now = BASE + (mode.endsWith('a') ? 20_000 : 30_000);
  if (kind === 'personal') {
    if (mode.startsWith('rollback')) rollbackPersonalSubstituteOwnerOutbound(handle, now);
    else if (!commitPersonalSubstituteOwnerOutbound(handle)) throw new Error('personal commit failed');
  } else {
    if (mode.startsWith('rollback')) rollbackOwnerSendProvenancePrePost(dir, handle, now);
    else if (!commitOwnerSendProvenancePrePost(handle)) throw new Error('provenance commit failed');
  }
} else if (mode === 'match') {
  const matched = kind === 'personal'
    ? isPersonalSubstituteOwnerOutboundEcho(APP, {
        message_type: 'post', chat_id: 'oc_v7_cross_process', content, create_time: String(BASE),
      }, SENDER)
    : isRecordedOwnerSendProvenance(dir, 'oc_v7_cross_process', {
        message_id: 'om_v7_cross_match', message_type: 'post', content, create_time: BASE,
      }, SENDER, BASE + 30_100, APP);
  console.log(JSON.stringify({ matched }));
} else {
  throw new Error(`unknown step: ${mode}`);
}
