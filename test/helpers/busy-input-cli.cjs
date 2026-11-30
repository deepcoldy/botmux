const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { InputStream } = require('./busy-input-stream.cjs');
const { readControl } = require('./busy-input-control.cjs');
function namespace(name) {
  if (process.platform !== 'linux') return null;
  try { return fs.readlinkSync('/proc/self/ns/' + name); } catch { return null; }
}
function start(config) {
  require('./busy-input-network.cjs').install(config.root, config.output);
  if (process.argv.includes('--version')) { process.stdout.write('fake-traex 0.213.0\n'); process.exit(0); }
  if (process.argv[2] === 'debug') { process.stdout.write('{"models":[]}'); process.exit(0); }
  if (process.argv[2] === 'app-server') {
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      input += chunk;
      let end;
      while ((end = input.indexOf('\n')) >= 0) {
        const request = JSON.parse(input.slice(0, end)); input = input.slice(end + 1);
        process.stdout.write(JSON.stringify({ id: request.id, result: request.method === 'model/list' ? { data: [{ id: 'core' }], nextCursor: null } : {} }) + '\n');
      }
    });
    return;
  }
  const file = path.join(config.output, 'cli.jsonl');
  const control = path.join(config.output, 'control.json');
  const rollout = fs.openSync(config.rollout, 'a');
  let sequence = 0, consumeId = 0, controlSeq = 0, mode = 'idle', draft, active;
  const pending = [];
  const record = data => fs.appendFileSync(file, JSON.stringify({ runId: config.runId, pid: process.pid, sequence: ++sequence, ...data }) + '\n', { mode: 0o600 });
  const line = payload => fs.writeSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload }) + '\n');
  function idle() { process.stdout.write('\x1b[2J\x1b[H╭────────────────────────────────────╮\n│ model: core /model to change │\n│ directory: ' + config.dataDir + ' │\n╰────────────────────────────────────╯\n❯ Ask TraeCode CLI to do anything\nContext 99% left\n'); }
  function finish() {
    if (active) line({ type: 'task_complete', turn_id: active, last_agent_message: 'fixture done', duration_ms: 1 });
    active = undefined;
    idle();
  }
  function consume(frames, complete = true) {
    const bytes = Buffer.concat(frames.flatMap((f, i) => i ? [Buffer.from('\n\n'), Buffer.from(f.payloadHex, 'hex')] : [Buffer.from(f.payloadHex, 'hex')]));
    const turnId = frames[0].nativeTurnId;
    record({ type: 'consume', consumeId: ++consumeId, sourceFrames: frames.map(f => ({ frameId: f.frameId, start: f.start, end: f.end })), payloadHex: bytes.toString('hex'), separator: frames.length > 1 ? '0a0a' : null });
    active = turnId;
    line({ type: 'task_started', turn_id: turnId });
    line({ type: 'user_message', message: bytes.toString(), images: [], local_images: [], text_elements: [], turn_id: turnId });
    process.stdout.write('\x1b[2J\x1b[H◆ Working… (2s • esc to interrupt)\nContext 99% left\n');
    if (complete) setImmediate(finish);
  }
  const parser = new InputStream(event => {
    record(event);
    if (event.type === 'paste') {
      if (draft) record({ type: 'draft_replaced', oldFrame: draft.frameId, newFrame: event.frameId });
      draft = event;
    } else if (event.type === 'submit') {
      if (!draft) { record({ type: 'empty_submit', offset: event.offset }); return; }
      const frame = { ...draft, nativeTurnId: randomUUID(), submitOffset: event.offset }; draft = undefined;
      const text = Buffer.from(frame.payloadHex, 'hex').toString();
      record({ ...frame, type: 'receipt' });
      fs.appendFileSync(config.submissions, JSON.stringify({ model: 'core', text, turnId: frame.nativeTurnId, frameId: frame.frameId }) + '\n');
      fs.appendFileSync(config.history, JSON.stringify({ session_id: config.nativeId, ts: Date.now() / 1000, text }) + '\n');
      if (mode === 'hold' && active) pending.push(frame);
      else consume([frame], mode !== 'hold');
    }
  });
  function command() {
    const data = readControl(control, controlSeq);
    if (!data) return;
    controlSeq = data.sequence;
    if (data.type === 'hold') mode = 'hold';
    if (data.type === 'release') {
      finish(); mode = 'idle';
      const frames = pending.splice(0);
      if (data.policy === 'batch' && frames.length) consume(frames);
      else if (data.policy === 'latest' && frames.length) {
        for (const frame of frames.slice(0, -1)) record({ type: 'fixture_discard', frameId: frame.frameId });
        consume(frames.slice(-1));
      } else {
        // Each turn's terminal is emitted before beginning the next one.
        for (const frame of frames) { consume([frame], false); finish(); }
      }
    }
    record({ type: 'control_ack', controlSeq, mode, pendingFrames: pending.map(f => f.frameId) });
  }
  process.stdin.setRawMode?.(true);
  process.stdin.on('data', bytes => parser.push(Buffer.from(bytes)));
  fs.writeSync(rollout, JSON.stringify({ type: 'session_meta', payload: { id: config.nativeId, cwd: process.cwd() } }) + '\n');
  process.stdout.write('\x1b[?2004h');
  record({ type: 'ready', namespaces: Object.fromEntries(['pid', 'net'].map(name => [name, namespace(name)])), isRaw: process.stdin.isRaw === true, nativeId: config.nativeId });
  idle();
  fs.watchFile(control, { interval: 20 }, command);
  process.on('exit', () => { fs.unwatchFile(control); fs.closeSync(rollout); });
}
module.exports = { start };
