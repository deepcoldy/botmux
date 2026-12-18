// Element ids for the embedded task-progress block.
//
// This module is intentionally dependency-free: low-level card text/history
// extractors (`message-parser.ts`, `card-reply-text.ts`) import only the
// predicate so they can strip the progress block from quoted/history text.
// Importing it must NOT pull the card renderer's heavy graph
// (`task-progress-elements` -> `md-card` -> `skill-feedback-card` ->
// `card-handler` -> `command-handler` -> `worker-pool` -> `session-manager`),
// which would drag the whole daemon graph into lightweight parser tests and
// perturb circular-import/mock ordering.
export const TASK_PROGRESS_TURN_ELEMENT_ID = 'botmux_turn_plan';
export const TASK_PROGRESS_STREAM_ELEMENT_ID = 'botmux_stream_plan';

export function isTaskProgressElementId(value: unknown): boolean {
  return typeof value === 'string'
    && (value === TASK_PROGRESS_TURN_ELEMENT_ID
      || value === `${TASK_PROGRESS_TURN_ELEMENT_ID}_hr`
      || value === `${TASK_PROGRESS_TURN_ELEMENT_ID}_summary`
      || value === `${TASK_PROGRESS_STREAM_ELEMENT_ID}_summary`
      || value === `${TASK_PROGRESS_TURN_ELEMENT_ID}_details`
      || value === `${TASK_PROGRESS_STREAM_ELEMENT_ID}_details`
      || value === TASK_PROGRESS_STREAM_ELEMENT_ID
      || value === `${TASK_PROGRESS_STREAM_ELEMENT_ID}_hr`);
}
