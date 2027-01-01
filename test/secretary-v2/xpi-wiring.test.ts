import { afterEach, expect, it, vi } from 'vitest';

const sendMessage = vi.fn(async () => 'om_sent');

vi.mock('../../src/im/lark/client.js', async importOriginal => ({
  ...await importOriginal<any>(),
  sendMessage,
  replyMessage: vi.fn(async () => 'om_reply'),
}));

afterEach(() => {
  delete process.env.BOTMUX_XPI_ENABLED;
  sendMessage.mockClear();
});

it('embeds the independent XPI choice for bot-directed secretary delivery', async () => {
  process.env.BOTMUX_XPI_ENABLED = '1';
  const { createSecretaryV2Deps } = await import('../../src/secretary-v2/daemon-wiring.js');
  const deps = createSecretaryV2Deps('cli_xpi', '/tmp/secretary-xpi-data');
  await deps.send({
    chatId: 'oc_group', text: '请处理', uuid: 'xpi-uuid', beforeWrite: async () => {},
    crossPrincipalAs: 'independent',
  });
  expect(sendMessage).toHaveBeenCalledWith(
    'cli_xpi', 'oc_group', expect.stringContaining('[botmux-as:v1:independent]'),
    'text', 'xpi-uuid', undefined, expect.objectContaining({ singleAttempt: true }),
  );
});

it('does not embed XPI token when the experimental switch is off', async () => {
  delete process.env.BOTMUX_XPI_ENABLED;
  const { createSecretaryV2Deps } = await import('../../src/secretary-v2/daemon-wiring.js');
  const deps = createSecretaryV2Deps('cli_xpi', '/tmp/secretary-xpi-data');
  await deps.send({
    chatId: 'oc_group', text: '请处理', uuid: 'xpi-uuid-2', beforeWrite: async () => {},
    crossPrincipalAs: 'independent',
  });
  expect(sendMessage).toHaveBeenCalledWith('cli_xpi', 'oc_group', '请处理', 'text', 'xpi-uuid-2', undefined, expect.anything());
}, 120_000);
