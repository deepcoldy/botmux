import { logger } from '../utils/logger.js';

/**
 * CLI subcommands (send/thread/bots/list/etc) print JSON or concise output to
 * stdout for callers to parse, and should not emit daemon-oriented warnings to
 * stderr either unless DEBUG=1 is set.
 *
 * This module MUST be imported first in `src/cli.ts` so `logger.setSilent(...)`
 * runs before other static imports (such as `config.ts` reading `BACKEND_TYPE`)
 * evaluate. Fleet entry subcommands keep normal logging sinks.
 */
export const FLEET_LOG_ENTRY_SUBCOMMANDS = new Set([
  '__core-only',
  '__daemon',
  '__worker',
  '__supervisor',
  '__dashboard',
  '__topic-indexer',
  '__plugin-supervisor',
]);

logger.setSilent(!FLEET_LOG_ENTRY_SUBCOMMANDS.has(process.argv[2] ?? ''));
