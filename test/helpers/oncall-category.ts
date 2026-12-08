import { expect } from 'vitest';
import { handleOncallFormAction } from '../../src/im/lark/oncall-group.js';

/** Select a category using the callback embedded in the published card. */
export async function selectOncallCategory(raw: string, appId: string, owner: string, chatId: string, messageId: string, option: string) {
  const picker = JSON.parse(raw).body.elements[1].columns[1].elements[0];
  const value = picker.behaviors[0].value;
  expect(value.action).toBe('oncall_group_form_category');
  const result = await handleOncallFormAction({
    operator: { open_id: owner },
    context: { open_chat_id: chatId, open_message_id: messageId },
    action: { value, option },
  }, appId);
  expect(result.toast.type).toBe('info');
  await result.afterAck();
}
