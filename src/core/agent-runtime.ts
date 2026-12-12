import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

type Launch = { cliId: string; bin: string; args: readonly string[]; cwd: string };
type Command = { bin: string; args: string[]; cwd: string; env: Record<string, string> };
export type BeforeAgentSpawn = (input: Readonly<Launch>) => Command | Promise<Command>;

export async function resolveAgentRuntime(modulePath: string, launch: Launch): Promise<Command> {
  if (!isAbsolute(modulePath)) throw new Error('Runtime plugin requires an absolute module path');
  const { beforeAgentSpawn } = await import(pathToFileURL(modulePath).href).catch(() => {
    throw new Error('Runtime plugin load failed; launch refused');
  });
  if (typeof beforeAgentSpawn !== 'function') throw new Error('Missing beforeAgentSpawn hook');
  const plan = await (beforeAgentSpawn as BeforeAgentSpawn)(launch);
  if (!plan || typeof plan.bin !== 'string' || !isAbsolute(plan.bin)
    || typeof plan.cwd !== 'string' || !isAbsolute(plan.cwd)
    || !Array.isArray(plan.args) || plan.args.some(arg => typeof arg !== 'string')
    || !plan.env || Object.getPrototypeOf(plan.env) !== Object.prototype
    || Object.values(plan.env).some(value => typeof value !== 'string')) {
    throw new Error('Invalid runtime plugin launch; refusing to start');
  }
  return plan;
}
