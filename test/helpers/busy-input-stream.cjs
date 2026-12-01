const START = Buffer.from('\x1b[200~');
const END = Buffer.from('\x1b[201~');

// Byte offsets refer to the uninterrupted terminal input stream, not read chunks.
class InputStream {
  constructor(emit) {
    this.emit = emit;
    this.pending = Buffer.alloc(0);
    this.base = 0;
    this.offset = 0;
    this.frame = 0;
  }
  push(bytes) {
    const chunk = Buffer.from(bytes);
    this.emit({ type: 'raw', start: this.offset, end: this.offset + chunk.length, hex: chunk.toString('hex') });
    this.offset += chunk.length;
    this.pending = Buffer.concat([this.pending, chunk]);
    while (this.pending.length) {
      if (this.pending.subarray(0, START.length).equals(START)) {
        const end = this.pending.indexOf(END, START.length);
        if (end < 0) return;
        this.emit({ type: 'paste', frameId: ++this.frame, start: this.base + START.length,
          end: this.base + end, wireStart: this.base, wireEnd: this.base + end + END.length,
          payloadHex: this.pending.subarray(START.length, end).toString('hex') });
        this.drop(end + END.length);
      } else if (START.subarray(0, this.pending.length).equals(this.pending)) {
        return;
      } else {
        const byte = this.pending[0];
        this.emit({ type: byte === 13 || byte === 10 ? 'submit' : 'control', offset: this.base, hex: byte.toString(16).padStart(2, '0') });
        this.drop(1);
      }
    }
  }
  drop(count) { this.pending = this.pending.subarray(count); this.base += count; }
}
module.exports = { InputStream };
