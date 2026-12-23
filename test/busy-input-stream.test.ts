import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
const { InputStream } = createRequire(import.meta.url)('./helpers/busy-input-stream.cjs');
const wire = (text: string) => Buffer.from(`\x1b[200~${text}\x1b[201~\r`);
function parse(parts: Buffer[]) {
  const events: any[] = [];
  const parser = new InputStream((event: unknown) => events.push(event));
  for (const part of parts) parser.push(part);
  return events;
}
describe('isolated CLI raw input boundaries', () => {
  it('retains both complete frames arriving in one read', () => {
    const events = parse([Buffer.concat([wire('first\nline'), wire('second')])]);
    expect(events.filter(e => e.type === 'paste').map(e => Buffer.from(e.payloadHex, 'hex').toString())).toEqual(['first\nline', 'second']);
    expect(events.filter(e => e.type === 'submit')).toHaveLength(2);
  });
  it('preserves Unicode bytes even when every byte arrives separately', () => {
    const bytes = wire('alpha-甲\nEND');
    const events = parse([...bytes].map(byte => Buffer.from([byte])));
    expect(events.filter(e => e.type === 'paste').map(e => e.payloadHex)).toEqual([Buffer.from('alpha-甲\nEND').toString('hex')]);
    expect(Buffer.concat(events.filter(e => e.type === 'raw').map(e => Buffer.from(e.hex, 'hex')))).toEqual(bytes);
  });
  it('does not submit embedded LF or a still-incomplete paste', () => {
    const bytes = wire('first\nsecond');
    const events: any[] = [];
    const parser = new InputStream((e: unknown) => events.push(e));
    parser.push(bytes.subarray(0, bytes.length - 7));
    expect(events.filter(e => e.type === 'paste' || e.type === 'submit')).toEqual([]);
    parser.push(bytes.subarray(bytes.length - 7));
    expect(events.filter(e => e.type === 'submit')).toHaveLength(1);
  });
  it('assigns distinct source intervals to identical payload copies', () => {
    const bytes = wire('same');
    const events = parse([bytes, bytes]);
    const frames = events.filter(e => e.type === 'paste');
    expect(frames.map(f => f.frameId)).toEqual([1, 2]);
    expect(frames.map(f => [f.start, f.end])).toEqual([[6, 10], [bytes.length + 6, bytes.length + 10]]);
    expect(events.filter(e => e.type === 'raw').map(e => [e.start, e.end])).toEqual([[0, bytes.length], [bytes.length, bytes.length * 2]]);
  });
});
