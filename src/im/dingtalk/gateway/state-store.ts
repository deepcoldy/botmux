import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../../../utils/atomic-write.js';
import { DingtalkHaltedError } from '../protocol/types.js';
import { stateSchema, type DingtalkState } from '../contract/state.js';

export interface DingtalkStateStoreOptions {
  file: string;
  binding: string;
  /** Tests can fail a real persistence boundary without module mocking. */
  write?: (file: string, json: string) => void;
}

export class DingtalkStateStore {
  readonly state: DingtalkState;
  halted = false;
  private saved = '';
  constructor(private readonly options: DingtalkStateStoreOptions) {
    let text: string | undefined;
    try {
      const stat = lstatSync(options.file);
      if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new DingtalkHaltedError();
      text = readFileSync(options.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new DingtalkHaltedError();
    }
    if (text !== undefined) {
      try {
        this.state = stateSchema.parse(JSON.parse(text));
        if (this.state.binding !== options.binding) throw new Error();
      } catch { throw new DingtalkHaltedError(); }
    } else this.state = { version: 1, binding: options.binding, routes: {}, tasks: {} };
    // A crash between the durable sending intent and the durable acknowledgement
    // cannot prove delivery either way. Never automatically replay that part.
    for (const task of Object.values(this.state.tasks)) {
      if (task.phase === 'sending') task.phase = 'uncertain';
    }
    this.save();
  }
  assertHealthy(): void { if (this.halted) throw new DingtalkHaltedError(); }
  save(): void {
    this.assertHealthy();
    const json = JSON.stringify(this.state);
    if (json === this.saved) return;
    try {
      mkdirSync(dirname(this.options.file), { recursive: true, mode: 0o700 });
      (this.options.write ?? ((file, data) => atomicWriteFileSync(file, data, {
        mode: 0o600, durable: true, followTargetSymlink: false,
      })))(this.options.file, json);
      this.saved = json;
    } catch {
      this.halted = true;
      throw new DingtalkHaltedError();
    }
  }
}
