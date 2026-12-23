const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const adapterScope = new AsyncLocalStorage();
function observeAdapter(adapter) {
  const original = adapter.writeInput;
  adapter.writeInput = function (...args) {
    const context = args[2];
    return adapterScope.run({ turnId: context?.turnId, dispatchAttempt: context?.dispatchAttempt }, () => original.apply(this, args));
  };
  return adapter;
}
function install(config, Backend) {
  require('./busy-input-network.cjs').install(config.root, config.output);
  const scope = new AsyncLocalStorage();
  let sequence = 0;
  let depth = 0;
  let rootOperation;
  const file = path.join(config.output, 'writes.jsonl');
  const record = data => fs.appendFileSync(file, JSON.stringify({ runId: config.runId, pid: process.pid, ...data }) + '\n', { mode: 0o600 });
  const emit = process.emit;
  process.emit = function (event, ...args) {
    const message = args[0];
    if (event === 'message' && message && message.type === 'message') {
      return scope.run({ turnId: message.turnId, dispatchAttempt: message.dispatchAttempt }, () => emit.call(this, event, ...args));
    }
    return emit.call(this, event, ...args);
  };
  for (const name of ['write', 'sendText', 'pasteText', 'submitBracketedPaste', 'sendSpecialKeys']) {
    const original = Backend.prototype[name];
    if (!original) continue;
    Backend.prototype[name] = function (...args) {
      const operationId = ++sequence;
      const parentOperationId = rootOperation;
      const counted = depth === 0;
      if (counted) rootOperation = operationId;
      const text = name === 'sendSpecialKeys' ? undefined : args[0];
      const hex = typeof text === 'string' ? Buffer.from(text).toString('hex')
        : args.length === 1 && args[0] === 'Enter' ? '0d' : undefined;
      const selected = typeof text === 'string' && text.includes('BM16:' + config.runId + ':');
      record({ event: 'begin', operationId, parentOperationId, counted, method: name,
        kind: name === 'sendSpecialKeys' ? 'control' : selected ? 'text' : 'setup-text', hex: selected || name === 'sendSpecialKeys' ? hex : undefined, byteLength: hex ? hex.length / 2 : undefined, sha256: typeof text === 'string' ? createHash('sha256').update(text).digest('hex') : undefined, keys: name === 'sendSpecialKeys' ? args : undefined,
        ipcContext: scope.getStore(), adapterContext: adapterScope.getStore() });
      depth++;
      try {
        const result = original.apply(this, args);
        record({ event: 'return', operationId, result });
        return result;
      } catch (error) {
        record({ event: 'throw', operationId, code: error.code || error.name });
        throw error;
      } finally {
        depth--;
        if (counted) rootOperation = undefined;
      }
    };
  }
}
module.exports = { install, observeAdapter };
