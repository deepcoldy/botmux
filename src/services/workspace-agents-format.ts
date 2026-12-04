/** Browser textareas normalize CRLF and may omit a BOM after select-all. Keep
 * the original file convention, shared by encoding and save receipt checks. */
export function workspaceAgentsSaveContent(original: string | null, draft: string): string {
  let content = original?.includes('\r\n') ? draft.replace(/\r?\n/g, '\r\n') : draft;
  if (original?.startsWith('\ufeff') && !content.startsWith('\ufeff')) content = '\ufeff' + content;
  return content;
}
