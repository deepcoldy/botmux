/** Keep the task label on one line even when the instruction spans several. */
export function schedulePromptName(prompt: string): string {
  const firstLine = prompt.split(/[\r\n\u2028\u2029]/, 1)[0].trimEnd();
  return firstLine.length > 20 ? firstLine.slice(0, 20) + '...' : firstLine;
}
