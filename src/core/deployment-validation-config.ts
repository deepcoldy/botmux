import { isAbsolute } from 'node:path';
import type { DeploymentBotConfigInput } from './deployment-bot-config.js';

export interface DeploymentValidationProvider {
  id: string; suiteFile: string; runner: string[]; cwd: string;
  required: boolean; timeoutMs: number; parameters: Record<string, unknown>;
  inputFiles: string[];
  botConfigInputs?: DeploymentBotConfigInput[];
}
export interface DeploymentValidationConfig {
  providers: DeploymentValidationProvider[];
  /** Opt-in: these providers permit claim results to cover one immediate activation. */
  reuseClaimForMs?: number;
}
function invalid(): never { throw new Error('deployment_validation_config_invalid'); }
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function argument(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 16_384 && !value.includes('\0');
}

/** Strict deployment reader; a malformed opt-in must never turn into a no-op. */
export function parseDeploymentValidationConfig(raw: unknown): DeploymentValidationConfig | undefined {
  if (raw === undefined) return undefined;
  if (!record(raw) || Object.keys(raw).some(key => !['providers', 'reuseClaimForMs'].includes(key))
    || !Array.isArray(raw.providers) || raw.providers.length > 8) invalid();
  const reuseClaimForMs = raw.reuseClaimForMs;
  if (reuseClaimForMs !== undefined && (typeof reuseClaimForMs !== 'number'
    || !Number.isSafeInteger(reuseClaimForMs) || reuseClaimForMs < 0 || reuseClaimForMs > 300_000)) invalid();
  const ids = new Set<string>();
  return { providers: raw.providers.map(value => {
    if (!record(value) || Object.keys(value).some(key => !['id','suiteFile','runner','cwd','required','timeoutMs','parameters','inputFiles','botConfigInputs'].includes(key))) invalid();
    if (typeof value.id !== 'string' || !/^[a-z][a-z0-9._-]{0,95}$/.test(value.id) || ids.has(value.id)) invalid();
    ids.add(value.id);
    if (!argument(value.suiteFile) || !isAbsolute(value.suiteFile) || !argument(value.cwd) || !isAbsolute(value.cwd)
      || !Array.isArray(value.runner) || value.runner.length === 0 || value.runner.length > 16 || !value.runner.every(argument)) invalid();
    if (value.required !== undefined && typeof value.required !== 'boolean') invalid();
    const timeoutMs = value.timeoutMs ?? 900_000;
    if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 7_200_000) invalid();
    if (value.parameters !== undefined && !record(value.parameters)) invalid();
    const parameters = value.parameters ?? {};
    const inputFiles = value.inputFiles ?? [];
    if (!Array.isArray(inputFiles) || inputFiles.length > 256 || !inputFiles.every(path => argument(path) && isAbsolute(path))) invalid();
    let botConfigInputs: DeploymentBotConfigInput[] | undefined;
    if (value.botConfigInputs !== undefined) {
      const entries = value.botConfigInputs;
      if (!Array.isArray(entries) || entries.length > 8 || entries.some(entry => !record(entry)
        || Object.keys(entry).some(key => !['path','primaryAppId','testAppId'].includes(key))
        || !argument(entry.path) || !isAbsolute(entry.path)
        || typeof entry.primaryAppId !== 'string' || !/^cli_[A-Za-z0-9_]+$/.test(entry.primaryAppId)
        || typeof entry.testAppId !== 'string' || !/^cli_[A-Za-z0-9_]+$/.test(entry.testAppId) || entry.primaryAppId === entry.testAppId)
        || new Set(entries.map(entry => entry.path)).size !== entries.length
        || entries.some(entry => inputFiles.includes(entry.path))) invalid();
      botConfigInputs = entries.map(entry => ({...entry})) as DeploymentBotConfigInput[];
    }
    if (Buffer.byteLength(JSON.stringify(parameters)) > 128 * 1024) invalid();
    return { id: value.id, suiteFile: value.suiteFile, runner: [...value.runner], cwd: value.cwd,
      required: value.required !== false, timeoutMs, parameters, inputFiles: [...inputFiles],
      ...(botConfigInputs ? {botConfigInputs} : {}) } as DeploymentValidationProvider;
  }), ...(reuseClaimForMs !== undefined ? { reuseClaimForMs } : {}) };
}
