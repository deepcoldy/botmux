export {
  WIKI_INBOX_KINDS,
  WIKI_INBOX_MAX_LINES,
  WIKI_TEMPLATES,
  WIKI_L1_HARD_MAX_LINES,
  WIKI_L1_HARD_MAX_BYTES,
  normalizeCompiledWikiConfig,
  type WikiPageType,
  type WikiInboxKind,
  type WikiTemplateId,
  type CompiledWikiConfig,
  type WikiFrontmatter,
  type WikiInboxNoteInput,
  type WikiInboxNoteResult,
  type RenderedWikiInboxNote,
  type WriteWikiInboxNoteOptions,
  type WikiInitResult,
  type WikiLintStats,
  type WikiLintReport,
  type PreparedWikiPointer,
  type PrepareWikiPointerResult,
} from './types.js';

export {
  initCompiledWiki,
  renderWikiInboxNote,
  writeWikiInboxNote,
  renderWikiL1Index,
} from './store.js';

export { lintCompiledWiki } from './linter.js';

export {
  prepareSessionWikiPointer,
  validateCompiledWikiHostRoot,
} from './pointer.js';
