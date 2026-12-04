/**
 * Browser textareas normalize CRLF, and the editor strips the file's leading
 * UTF-8 encoding BOM before editing (see `editableText` in
 * workspace-agents-editor.tsx). The encoding BOM is a file-format convention
 * like CRLF, not editable content: when the ORIGINAL file had one, restore
 * exactly one on every save — unconditionally, even if the draft itself starts
 * with U+FEFF. That leading draft U+FEFF is then content (a second BOM in a
 * double-BOM file, or a character the operator typed at the start); guessing
 * whether to restore from the draft's first character would silently swallow
 * that content. Shared by the service write path and the editor's byte-count
 * / receipt prediction, so both sides compute the same bytes.
 */
export function workspaceAgentsSaveContent(original: string | null, draft: string): string {
  let content = original?.includes('\r\n') ? draft.replace(/\r?\n/g, '\r\n') : draft;
  if (original?.startsWith('\uFEFF')) content = '\uFEFF' + content;
  return content;
}
