import './require-fenced-data-dir.js';
import { readFileSync } from 'node:fs';
import { readGlobalConfig } from '../../src/global-config.js';
import { parseBotConfigsFromText } from '../../src/bot-registry.js';
import { resolveExecutionConcurrencyPolicy } from '../../src/core/execution-capacity-policy.js';
import { configJson } from './execution-capacity-config-cases.js';

// A fresh real process, no prewarming, no future strict-read API import.
const botPath = process.argv[2];
try {
  const global = readGlobalConfig();
  const [bot] = parseBotConfigsFromText(readFileSync(botPath, 'utf8'));
  const policy = resolveExecutionConcurrencyPolicy(global.executionConcurrency, bot.executionConcurrency);
  console.log('CONFIG_FRESH_READER ' + configJson({ pid: process.pid, phase: 'resolved', global, policy }));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : 'unknown';
  console.log('CONFIG_FRESH_READER ' + configJson({ pid: process.pid, phase: 'refused', name, message }));
  console.error(`[config-fresh-reader] ${name}: ${message}`);
  process.exitCode = 1;
}
