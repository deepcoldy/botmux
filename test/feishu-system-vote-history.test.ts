import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { buildStructuredHistoryMessage } from '../src/dashboard/session-history-structured.js';
import { FeishuHistoryView } from '../src/dashboard/web/session-history/FeishuHistoryView.js';

function display(type: 'system' | 'vote', body: unknown, deleted = false) {
  const message = buildStructuredHistoryMessage({ msg_type:type, message_id:'om_sample', deleted,
    body:{content:typeof body === 'string' ? body : JSON.stringify(body)} });
  return { message, html: renderToStaticMarkup(createElement(FeishuHistoryView,
    { sessionId:'group',messages:[message] })) };
}

it('reads the group invitation sent by Feishu, keeping names literal and away from unrelated fields', () => {
  const {html} = display('system',{template:'{from_user} invited {to_chatters} to this chat.',
    from_user:['A $& {to_chatters}'],to_chatters:['Casey','<Sam>'],extra:'unused-secret'});
  expect(html).toContain('A $&amp; {to_chatters} invited Casey');
  expect(html).toContain('&lt;Sam&gt; to this chat.');
  expect(html).not.toMatch(/unused-secret|&quot;template&quot;|&quot;from_user&quot;/);
});

it('reads the documented system divider and preserves older plain-text notices', () => {
  expect(display('system',{template:'{divider_text}',divider_text:{text:'New topic',private_key:'unused'}}).html)
    .toContain('>New topic</span>');
  expect(display('system','An existing notice').html).toContain('An existing notice');
  expect(display('system',{template:'{unknown}',unknown:{text:'hidden value'}}).html).not.toContain('hidden value');
});

it('renders vote wording and the ordered choices, with no submit or implied result', () => {
  const vote = {topic:'When should we ship?',options:['Friday','Monday'],votes:[99],voters:['hidden-id']};
  const { html } = display('vote',vote);
  expect(html).toContain('>When should we ship?<');
  expect(html).toMatch(/<li>Friday<\/li><li>Monday<\/li>/);
  expect(html).not.toMatch(/hidden-id|&quot;options&quot;|<input|<button|99/);
  expect(display('vote',vote,true).html).not.toContain('Friday');
});

it('omits malformed option records while retaining readable choices and rejects a non-text question', () => {
  const {html} = display('vote',{topic:'Choose',options:[null,{id:'secret'},'Good choice']});
  expect(html).toContain('<li>Good choice</li>');
  expect(html).not.toContain('secret');
  expect(display('vote',{topic:{id:'private'},options:['Hidden option']}).html).not.toMatch(/private|Hidden option/);
});

it('keeps repeated placeholders literal inside names, escapes options and hides broken system JSON', () => {
  const { html } = display('system', {
    template: '{from_user} added {to_chatters}. By {from_user}.',
    from_user: ['$& {divider_text}'], to_chatters: ['Lee'],
  });
  expect(html).toContain('$&amp; {divider_text} added Lee. By $&amp; {divider_text}.');
  expect(display('system', { template: '{from_user} changed a setting', text: 'Room updated' }).html)
    .toContain('>Room updated</span>');
  expect(display('system', '{ "from_user": ["hidden-partial"').html).not.toContain('hidden-partial');
  expect(display('vote', { topic: 'Release', options: ['<mark>draft</mark>'] }).html)
    .toContain('<li>&lt;mark&gt;draft&lt;/mark&gt;</li>');
});
