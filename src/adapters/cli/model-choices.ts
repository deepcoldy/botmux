import type { CliId } from './types.js';
import { QODER_MODEL_CHOICES } from '../../services/qoder-model-catalog.js';

/** Static model metadata shared by adapters and the Dashboard.
 * Keep this module free of adapter construction, executable lookup and I/O:
 * option enumeration runs synchronously on the Dashboard request thread. */
const CODEX_MODEL_CHOICES = [
  'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna',
  'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna',
] as const;
const DSH_MODEL_CHOICES = ['deepseek-v4-flash', 'deepseek-v4-pro'] as const;

/** Explicitly account for every CLI; undefined means it has no curated list. */
export const CLI_MODEL_CHOICES: Readonly<Record<CliId, readonly string[] | undefined>> = {
  'claude-code': ['fable', 'opus', 'sonnet', 'haiku', 'claude-fable-5', 'claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5-20251001'],
  'seed': undefined,
  'relay': undefined,
  'aiden': undefined,
  'coco': [
    'Seed-Dogfooding-2.0',
    'Doubao-Seed-2.0-Code',
    'Doubao-Seed-Code',
    'Gemini-3.1-Pro-Preview',
  ],
  'codex': CODEX_MODEL_CHOICES,
  'codex-app': CODEX_MODEL_CHOICES,
  'cursor': ['auto', 'claude-4-sonnet', 'claude-4-opus', 'gpt-5'],
  'genius': ['gpt-5.5'],
  'opencode': [
    'anthropic/claude-sonnet-4',
    'anthropic/claude-opus-4',
    'openai/gpt-5',
    'google/gemini-2.5-pro',
  ],
  'opencode2': undefined,
  'mimocode': [
    'xiaomi/mimo-v2.5-pro',
    'xiaomi/mimo-v2.5-pro-ultraspeed',
  ],
  'antigravity': [
    'gemini-3.8-flash-high',
    'gemini-3.8-flash-medium',
    'gemini-3.8-flash-low',
    'gemini-3.7-flash-high',
    'gemini-3.7-flash-medium',
    'gemini-3.5-flash',
    'gemini-3.1-pro-low-thinking',
    'claude-opus-4-6-thinking',
  ],
  'mtr': undefined,
  'hermes': undefined,
  'mira': undefined,
  'mir': undefined,
  'traex': [
    'Seed-Dogfooding-2.0',
    'Doubao-Seed-2.0-Code',
    'gpt-6.2-sol',
    'gpt-6.2-astra',
    'gpt-5.5',
    'gpt-5',
    'o3',
    'Doubao_1_8',
    'DeepSeek-V4-Pro',
    'DeepSeek-V4.1-Flash',
    'DeepSeek-V4.1-Flash-1214',
    'GLM-5.4',
    'kimi-k2.6',
  ],
  'pi': undefined,
  'copilot': ['claude-sonnet-4', 'claude-sonnet-4.5', 'gpt-5'],
  'oh-my-pi': undefined,
  'ebsd': undefined,
  'kimi': [
    'kimi-k2.5',
    'kimi-k2.5-code',
    'kimi-k2.7-code',
  ],
  'grok': [
    'grok-4.7',
    'grok-4.7-build-fast',
    'grok-4.6',
    'grok-4.5',
  ],
  'kiro-cli': undefined,
  'riff': undefined,
  'reasonix': [
    'deepseek-flash/deepseek-v4-flash',
    'deepseek-pro/deepseek-v4-pro',
  ],
  'dsh': DSH_MODEL_CHOICES,
  'dsh-web': [],
  'dsh-tui': DSH_MODEL_CHOICES,
  'mojo': [
    'doubao-seed-2.0-dogfooding',
    'glm-5-turbo',
    'gpt-5.4-2026-03-05',
    'gpt-5.5-2026-04-24',
    'gpt-5.5-ptu',
  ],
  'minimax': [
    'minimax/MiniMax-M4',
    'minimax/MiniMax-M3.1-Flash',
    'minimax/MiniMax-M3.1-Flash-Preview',
    'minimax/MiniMax-M3',
    'minimax/MiniMax-M2.7',
    'minimax/MiniMax-M2.7-highspeed',
  ],
  'remote-runner': undefined,
  nca: undefined,
  atomcode: undefined,
  // Tier aliases listed by `codebuddy --help` (2.188.0); the concrete model
  // IDs in that same list are accepted too.
  codebuddy: ['default-model', 'deep-model', 'balanced-model', 'fast-model'],
  qodercli: [...QODER_MODEL_CHOICES],
  'codem': undefined,
  // Personal providers are discovered on demand; never perform I/O here.
  zcode: undefined,
  // Display names accepted by `doubao --model` (2.36). The live list is
  // account-dependent; detectModels() reads it from the CLI on demand.
  doubao: ['Auto', '豆包 2.1 Lite', '豆包 2.1 Pro', 'DeepSeek V4.1 Flash', 'GPT-6.1 Sol', '豆包 2.1 Turbo'],
  // Local providers and models are discovered on demand via `onlyloops providers --json`.
  onlyloops: ['auto'],
  // Cloud, local, peer, and hybrid models are discovered on demand via `linbo chat models --json`.
  linbo: undefined,
  // Agent Plan models are discovered on demand via `arkloop models --json`.
  arkloop: undefined,
};
