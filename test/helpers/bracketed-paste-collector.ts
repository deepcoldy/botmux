/** Test-CLI input surface. Parse paste and Enter in wire order even when a
 * PTY combines several writes into one data callback. Self-contained so fake
 * CLI processes can embed the function without importing repository modules. */
export function createBracketedPasteCollector(
  onSubmit: (text: string) => void,
  canSubmit: (text: string) => boolean = () => true,
): (chunk: string) => void {
  let input = '';
  let pasted = '';
  return (chunk: string) => {
    input += chunk;
    while (true) {
      const start = input.indexOf('\x1b[200~');
      const cr = input.indexOf('\r');
      const lf = input.indexOf('\n');
      const enter = cr < 0 ? lf : lf < 0 ? cr : Math.min(cr, lf);
      if (start >= 0 && (enter < 0 || start < enter)) {
        const end = input.indexOf('\x1b[201~', start + 6);
        if (end < 0) return;
        pasted += input.slice(start + 6, end);
        input = input.slice(end + 6);
        continue;
      }
      if (enter < 0) return;
      input = input.slice(enter + 1);
      if (pasted && canSubmit(pasted)) {
        const text = pasted;
        pasted = '';
        onSubmit(text);
      }
    }
  };
}

/** Decode explicit bracketed-paste frames while preserving ordinary wire chunks.
 * Self-contained for `.toString()` embedding in fake CLI processes. Plain chunks
 * stay coalesced (including Enter), while frame contents arrive separately and
 * never expose their ESC markers to the fake's composer. */
export function createBracketedPasteDecoder(
  onText: (text: string, bracketedPaste: boolean) => void,
): (chunk: string) => void {
  const startMarker = '\x1b[200~';
  const endMarker = '\x1b[201~';
  let input = '';
  const partialStartSuffix = () => {
    const max = Math.min(startMarker.length - 1, input.length);
    for (let length = max; length > 0; length--) {
      if (input.endsWith(startMarker.slice(0, length))) return length;
    }
    return 0;
  };
  return (chunk: string) => {
    input += chunk;
    while (input.length > 0) {
      const start = input.indexOf(startMarker);
      if (start < 0) {
        const keep = partialStartSuffix();
        const emit = input.length - keep;
        if (emit > 0) onText(input.slice(0, emit), false);
        input = input.slice(emit);
        return;
      }
      if (start > 0) {
        onText(input.slice(0, start), false);
        input = input.slice(start);
        continue;
      }
      const end = input.indexOf(endMarker, startMarker.length);
      if (end < 0) return;
      onText(input.slice(startMarker.length, end), true);
      input = input.slice(end + endMarker.length);
    }
  };
}
