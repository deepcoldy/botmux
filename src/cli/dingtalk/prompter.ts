import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

export interface DingtalkPrompter {
  ask(question: string, options?: { hidden?: boolean; defaultValue?: string; signal?: AbortSignal }): Promise<string | null>;
  write(line: string): void;
}
export function createDingtalkPrompter(input = process.stdin, output = process.stdout): DingtalkPrompter {
  return {
    write: line => { output.write(`${line}\n`); },
    ask(question, options = {}) {
      return new Promise(done => {
        if (options.signal?.aborted) { done(null); return; }
        let settled = false;
        const writer = new Writable({ write(chunk, _encoding, next) {
          if (!options.hidden) output.write(chunk); next();
        } });
        const rl = createInterface({ input, output: writer, terminal: true });
        const onAbort = () => finish(null);
        const finish = (answer: string | null) => {
          if (settled) return;
          settled = true;
          options.signal?.removeEventListener('abort', onAbort);
          rl.close(); writer.end();
          if (options.hidden) output.write('\n');
          done(answer);
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });
        rl.on('SIGINT', () => finish(null)); rl.on('close', () => finish(null));
        const prompt = `${question}${options.defaultValue ? ` [${options.defaultValue}]` : ''}: `;
        if (options.hidden) output.write(prompt);
        rl.question(options.hidden ? '' : prompt, answer => finish(answer || options.defaultValue || ''));
      });
    },
  };
}
