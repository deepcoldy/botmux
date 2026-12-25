# Proactive Cognition Reference Plugin (`examples/proactive-cognition-plugin`)

Minimal, opt-in Botmux plugin demonstrating the full **Proactive Cognition × Relational Ontology** closed loop using Botmux's built-in `src/core/cognition/` runtime primitives:

1. **`POST /observations`** (`contributions.observations`): authenticates via `BOTMUX_PLUGIN_OBSERVATIONS_TOKEN`, ingests normalized `im.message` / `vc.meeting` / `schedule.run` / `trigger.result` / `trace.settled` batches, grounds events against optional `ledger/` relational ontology (1-hop BFS), updates hot `OpenLoop` state, and adjudicates `AttentionBudget` (`L0`–`L3`).
2. **`POST /card-actions`** (`contributions.cardActions.microFeedback: true`): authenticates via `BOTMUX_PLUGIN_CARD_ACTIONS_TOKEN`, idempotently applies 4-state `botmux.micro_feedback.{accepted,snoozed,dismissed_noisy,corrected}` verdicts, auto-calibrates `TrustLevel` (safety-brake demotion on noise), and optionally stages sanitized corrections to `<wikiRoot>/inbox/`.
3. **`GET /cognition/health`** (`contributions.cognitionTelemetry`): authenticates via `BOTMUX_PLUGIN_COGNITION_TELEMETRY_TOKEN`, returns canonical `PluginCognitionHealthSnapshot` consumed directly by Dashboard `<CognitionHealthPanel />`.
4. **`GET /blackboard`**: returns the current `<= 6 KiB` L3 Hot World Blackboard snapshot (`revision`, active open loops, ontology anchors, recent signals).

## Build

```bash
node examples/proactive-cognition-plugin/build.mjs
```

All endpoints bind strictly to `127.0.0.1` and enforce constant-time Bearer token verification (`crypto.timingSafeEqual`).
