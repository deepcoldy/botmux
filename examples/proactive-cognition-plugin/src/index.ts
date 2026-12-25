import { createProactiveCognitionPluginServer } from './server.js';

const port = Number(process.env.BOTMUX_PLUGIN_SERVICE_PORT ?? '19418');
const wikiRoot = process.env.BOTMUX_PROACTIVE_WIKI_ROOT?.trim() || undefined;
const observationsToken = process.env.BOTMUX_PLUGIN_OBSERVATIONS_TOKEN ?? '';
const cardActionsToken = process.env.BOTMUX_PLUGIN_CARD_ACTIONS_TOKEN ?? '';
const telemetryToken = process.env.BOTMUX_PLUGIN_COGNITION_TELEMETRY_TOKEN ?? '';

const { server } = createProactiveCognitionPluginServer({
  engineOptions: {
    ...(wikiRoot ? { wikiRoot } : {}),
    stageCorrectionsToInbox: process.env.BOTMUX_PROACTIVE_STAGE_CORRECTIONS === '1',
  },
  observationsToken,
  cardActionsToken,
  telemetryToken,
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[proactive-cognition] listening on http://127.0.0.1:${port}`);
});
