import { expect, it } from 'vitest';
import { adaptiveBubble, adaptiveRepliesEnabled } from '../src/im/lark/adaptive-reply.js';

it('keeps unified cards and API-only bots on their existing paths', () => {
  expect(adaptiveRepliesEnabled({ adaptiveReplies: true, replyCardMode: 'unified' })).toBe(false);
  expect(adaptiveRepliesEnabled({ adaptiveReplies: true, apiOnly: true })).toBe(false);
  expect(adaptiveRepliesEnabled({})).toBe(false);
});

it('delivers natural transcript answers without protocol markers', () => {
  expect(adaptiveBubble('你好！')).toEqual({ msgType: 'text', content: '你好！' });
  expect(adaptiveBubble('**重点**', 'text')?.msgType).toBe('text');
  expect(adaptiveBubble('- one\n- two')?.msgType).toBe('post');
  expect(adaptiveBubble('[example](https://example.org)')?.msgType).toBe('post');
  for (const text of ['| A | B |\n|---|---|', '![chart](img:0)', '中'.repeat(9000), '<at id=all></at>']) {
    expect(adaptiveBubble(text)).toBeUndefined();
  }
});

it('keeps GFM tables on the native card renderer with or without outer pipes', () => {
  for (const text of [
    'A | B\n--- | ---\n1 | 2',
    '| A | B |\n| --- | --- |\n| 1 | 2 |',
    'A | B\n:--- | ---:\n1 | 2',
  ]) {
    expect(adaptiveBubble(text)).toBeUndefined();
  }
  expect(adaptiveBubble('ordinary prose\nnot a delimiter')).toMatchObject({ msgType: 'text' });
  expect(adaptiveBubble('before\n| `a|b` | c |\n| --- | --- |\n| 1 | 2 |\nafter')).toBeUndefined();

  const fenced = '```text\nA | B\n--- | ---\n1 | 2\n```';
  expect(adaptiveBubble(fenced)).toMatchObject({ msgType: 'post' });
  expect(adaptiveBubble(fenced, 'text')).toMatchObject({ msgType: 'text' });
  expect(adaptiveBubble(fenced, 'post')).toMatchObject({ msgType: 'post' });
  expect(adaptiveBubble('    A | B\n    --- | ---\n    1 | 2', 'text')).toMatchObject({ msgType: 'text' });
});

it('uses only resolved recipients and the correct mention encoding for each carrier', () => {
  expect(adaptiveBubble('ok', 'text', ['ou_a', 'ou_a'])?.content).toBe('<at user_id="ou_a"></at> ok');
  expect(JSON.parse(adaptiveBubble('ok', 'post', ['ou_a'])!.content).zh_cn.content[0])
    .toEqual([{ tag: 'at', user_id: 'ou_a' }]);
  expect(adaptiveBubble('ok', 'post', ['all'])).toBeUndefined();
});
