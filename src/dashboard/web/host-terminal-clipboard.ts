// OSC 52: selection ; base64-encoded UTF-8. Browsers only expose the system
// clipboard (c / s / default); never answer clipboard read requests (?).
export function decodeTerminalClipboard(data: string): string | null {
  if (data.length > 1024 * 1024) return null;
  const separator = data.indexOf(';');
  if (separator < 0) return null;
  const selection = data.slice(0, separator);
  if (!/^[cpsq0-7]*$/.test(selection) || (selection && !/[cs]/.test(selection))) return null;
  const encoded = data.slice(separator + 1);
  if (!encoded || encoded === '?' || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return null;
  try {
    const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
    // A leading BOM is an encoding marker, not part of the selected text.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}
