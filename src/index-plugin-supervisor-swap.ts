#!/usr/bin/env node
import { runStandalonePluginSupervisorSwapWorker } from './core/plugins/standalone-update-handoff.js';

// This detached process outlives the old updater's 30s install probe. Keep a
// durable log and an actionable recovery path if an unexpected lifecycle error
// still prevents the normal resume loop from completing.
runStandalonePluginSupervisorSwapWorker().then(() => process.exit(0)).catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[plugin-supervisor-swap] ${message}; recovery: botmux plugin service start --all`);
  process.exit(1);
});
