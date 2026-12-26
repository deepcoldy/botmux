import type { ProjectInfo } from '../services/project-scanner.js';
import { BoundedMap } from '../utils/bounded-map.js';

/** Last repository choices shown by a picker, shared with numeric `/repo N`.
 * Bounded per-chat transient state; restored cards repopulate it after restart. */
export const lastRepoScan: Map<string, ProjectInfo[]> = new BoundedMap(500);
