import MarkdownIt from 'markdown-it';
import {
  readSkillFrontmatter,
  skillFrontmatterHeader,
  type SkillFrontmatter,
} from '../../../core/skills/frontmatter.js';
import { escapeHtml } from '../ui.js';

const skillMd = new MarkdownIt({ html: false, linkify: true, breaks: false });
skillMd.validateLink = (url: string) => /^(https?:|mailto:)/i.test(url.trim());

const defaultLinkOpen = skillMd.renderer.rules.link_open;
skillMd.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  tokens[idx]!.attrSet('target', '_blank');
  tokens[idx]!.attrSet('rel', 'noopener noreferrer nofollow');
  return defaultLinkOpen
    ? defaultLinkOpen(tokens, idx, options, env, self)
    : self.renderToken(tokens, idx, options);
};

// Never emit auto-fetching `<img src=…>` inside Skill previews: an installed
// third-party Skill could otherwise beacon or probe internal URLs on view.
skillMd.renderer.rules.image = (tokens, idx) => {
  const token = tokens[idx]!;
  const alt = token.children?.reduce((acc, child) => acc + (child.content ?? ''), '') ?? '';
  const label = escapeHtml(alt.trim() || 'image');
  const src = token.attrGet('src') ?? '';
  const safe = /^(https?:|mailto:)/i.test(src.trim());
  if (safe) {
    return `<span class="skills-md-img-placeholder">🖼 <a href="${escapeHtml(src)}" target="_blank" rel="noopener noreferrer nofollow">${label}</a></span>`;
  }
  return `<span class="skills-md-img-placeholder">🖼 ${label}</span>`;
};

export interface SplitSkillMarkdown {
  frontmatter: SkillFrontmatter;
  hasFrontmatter: boolean;
  body: string;
}

/** Separate YAML frontmatter from the Markdown body so Preview mode can display
 *  metadata cleanly instead of feeding `---` fences into markdown-it (which
 *  otherwise misparses the closing fence as a setext heading). */
export function splitSkillMarkdown(raw: string): SplitSkillMarkdown {
  const source = String(raw ?? '');
  const header = skillFrontmatterHeader(source);
  if (!header) {
    return { frontmatter: {}, hasFrontmatter: false, body: source };
  }
  const frontmatter = readSkillFrontmatter(source);
  const body = source.slice(header.length).replace(/^\r?\n/, '');
  return { frontmatter, hasFrontmatter: true, body };
}

/** Render Skill Markdown to sanitized HTML with raw HTML disabled, safe link
 *  schemes enforced, and auto-loading images blocked. */
export function renderSkillMarkdownHtml(markdown: string): string {
  const source = String(markdown ?? '');
  if (!source.trim()) return '';
  try {
    const html = skillMd.render(source).trim();
    return html || `<p>${escapeHtml(source)}</p>`;
  } catch {
    return `<p>${escapeHtml(source)}</p>`;
  }
}
