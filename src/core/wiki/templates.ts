import {
  WIKI_INBOX_MAX_LINES,
  WIKI_L1_HARD_MAX_LINES,
  WIKI_PAGE_DIRS,
  WIKI_SCHEMA_VERSION,
  type WikiPageType,
  type WikiTemplateId,
} from './types.js';

export interface WikiStarterPageSpec {
  readonly type: WikiPageType;
  readonly filename: string;
  readonly title: string;
  readonly summary: string;
  readonly body: string;
}

export interface WikiTemplateBundle {
  readonly files: Readonly<Record<string, string>>;
}

function formatUtcDate(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function renderFormalPage(spec: WikiStarterPageSpec, dateStr: string): string {
  return [
    '---',
    `title: ${JSON.stringify(spec.title)}`,
    `type: ${spec.type}`,
    `updated: ${dateStr}`,
    `summary: ${JSON.stringify(spec.summary)}`,
    'sources:',
    '  - "starter-template"',
    '---',
    '',
    `# ${spec.title}`,
    '',
    spec.body.trim(),
    '',
  ].join('\n');
}

function renderSchemaDoc(template: WikiTemplateId, dateStr: string): string {
  return [
    `# Compiled Wiki Schema (v${WIKI_SCHEMA_VERSION})`,
    '',
    `Initialized with the \`${template}\` template on ${dateStr}.`,
    '',
    '## Directory Layout',
    '',
    '- [index.md](index.md) — Compact L1 index loaded at session start (hard limit: ' +
      `${WIKI_L1_HARD_MAX_LINES} lines). Every formal page must be listed here once.`,
    '- [log.md](log.md) — Append-only chronological record of curation updates.',
    '- [inbox/README.md](inbox/README.md) — Staging area for raw notes before curation ' +
      `(each note <= ${WIKI_INBOX_MAX_LINES} lines).`,
    '- `entities/` — Formal pages with `type: entity` (people, organizations, tools, artifacts).',
    '- `topics/` — Formal pages with `type: topic` (themes, areas of focus, concepts).',
    '- `decisions/` — Formal pages with `type: decision` (recorded choices and rationale).',
    '- `preferences/` — Formal pages with `type: preference` (working style and conventions).',
    '- `patterns/` — Formal pages with `type: pattern` (repeatable methods and playbooks).',
    '',
    '## Frontmatter Contract',
    '',
    'Every formal page begins with YAML frontmatter containing:',
    '',
    '- `title`: concise human-readable heading',
    '- `type`: singular page type matching its parent folder',
    '- `updated`: last curation date in `YYYY-MM-DD` format',
    '- `summary`: single-line synthesis used to build L1 pointers',
    '- `sources` (optional): list of source references or note identifiers',
    '',
    '## Operating Rules',
    '',
    '1. Sessions treat formal pages and `index.md` as read-only L1/L2 references.',
    '2. New observations land in `inbox/` first as short atomic notes and are promoted during curation.',
    '3. Never store secrets, credentials, private keys, signed URLs, or raw private IM identifiers in any wiki file.',
    '4. Run the wiki linter after every curation pass to enforce frontmatter, index bijection, link integrity, secret hygiene, and privacy rules.',
    '',
  ].join('\n');
}

function renderInboxReadme(): string {
  return [
    '# Wiki Inbox',
    '',
    'This folder holds short, atomic staging notes awaiting curation into formal pages.',
    '',
    '- Naming convention: `YYYY-MM-DD-<source>-<entity>.md`.',
    `- Hard budget: every note must stay within ${WIKI_INBOX_MAX_LINES} lines.`,
    '- Never include secrets, tokens, credentials, signed URLs, or raw private IM identifiers.',
    '- After promoting a note into a formal page, update [index.md](../index.md) and record the change in [log.md](../log.md).',
    '- See [SCHEMA.md](../SCHEMA.md) for the full schema contract.',
    '',
  ].join('\n');
}

function renderIndexDoc(
  template: WikiTemplateId,
  pages: readonly WikiStarterPageSpec[],
): string {
  const sectionTitles: Record<WikiPageType, string> = {
    entity: 'Entities',
    topic: 'Topics',
    decision: 'Decisions',
    preference: 'Preferences',
    pattern: 'Patterns',
  };

  const lines: string[] = [
    `# Compiled Wiki Index (${template})`,
    '',
    'Read-only L1 map of curated formal pages. Open linked L2 pages on demand; see `SCHEMA.md` for conventions and `inbox/` for uncurated notes.',
    '',
  ];

  const grouped = new Map<WikiPageType, WikiStarterPageSpec[]>();
  for (const page of pages) {
    const list = grouped.get(page.type) ?? [];
    list.push(page);
    grouped.set(page.type, list);
  }

  for (const type of ['entity', 'topic', 'decision', 'preference', 'pattern'] as const) {
    const entries = grouped.get(type);
    if (!entries || entries.length === 0) continue;
    lines.push(`## ${sectionTitles[type]}`);
    lines.push('');
    for (const entry of entries) {
      const relPath = `${WIKI_PAGE_DIRS[entry.type]}/${entry.filename}`;
      lines.push(`- [${entry.title}](${relPath}) — ${entry.summary}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function renderLogDoc(
  template: WikiTemplateId,
  dateStr: string,
  pages: readonly WikiStarterPageSpec[],
): string {
  const pageList = pages
    .map((p) => `\`${WIKI_PAGE_DIRS[p.type]}/${p.filename}\``)
    .join(', ');
  return [
    '# Wiki Change Log',
    '',
    `## ${dateStr}`,
    '',
    `- Initialized Compiled Wiki with the \`${template}\` template (schema v${WIKI_SCHEMA_VERSION}).`,
    `- Created starter pages: ${pageList}.`,
    '',
  ].join('\n');
}

function getStarterPages(template: WikiTemplateId): readonly WikiStarterPageSpec[] {
  switch (template) {
    case 'personal':
      return [
        {
          type: 'preference',
          filename: 'working-style.md',
          title: 'Working Style & Communication Preferences',
          summary: 'Personal defaults for clarity, review depth, and decision communication.',
          body: [
            '## Defaults',
            '',
            '- Lead with conclusions, trade-offs, and concrete next steps before background detail.',
            '- Capture fleeting ideas as short inbox notes rather than editing formal pages mid-task.',
            '- Keep long-lived notes concise and link related areas instead of duplicating context.',
            '',
            '## Related',
            '',
            '- See [Current Focus Areas](../topics/current-focus.md) for active themes and priorities.',
          ].join('\n'),
        },
        {
          type: 'topic',
          filename: 'current-focus.md',
          title: 'Current Focus Areas',
          summary: 'Active personal goals, recurring themes, and open questions under review.',
          body: [
            '## Active Themes',
            '',
            '- Track 2 to 3 priority themes here and archive completed items into dated notes.',
            '- Record durable takeaways as dedicated topic, decision, or pattern pages.',
            '',
            '## Related',
            '',
            '- Align workflow habits with [Working Style & Communication Preferences](../preferences/working-style.md).',
          ].join('\n'),
        },
      ];
    case 'team':
      return [
        {
          type: 'entity',
          filename: 'team-charter.md',
          title: 'Team Charter & Ownership Map',
          summary: 'Shared scope, role boundaries, and communication cadence for the team.',
          body: [
            '## Scope',
            '',
            '- Document core deliverables, cross-functional interfaces, and review expectations here.',
            '- Use role titles and shared aliases rather than raw private IM identifiers.',
            '',
            '## Related',
            '',
            '- Pair ownership boundaries with [Core Collaboration Decisions](../decisions/collaboration-principles.md).',
          ].join('\n'),
        },
        {
          type: 'decision',
          filename: 'collaboration-principles.md',
          title: 'Core Collaboration Decisions',
          summary: 'Standing team decisions covering reviews, documentation, and handoffs.',
          body: [
            '## Standing Agreements',
            '',
            '- Record significant trade-offs with context, chosen option, and revisit triggers.',
            '- Promote recurring lessons from inbox notes into formal patterns during periodic curation.',
            '',
            '## Related',
            '',
            '- See [Team Charter & Ownership Map](../entities/team-charter.md) for scope ownership.',
          ].join('\n'),
        },
      ];
    case 'research':
      return [
        {
          type: 'topic',
          filename: 'research-agenda.md',
          title: 'Research Agenda & Open Questions',
          summary: 'Primary hypotheses, evaluation criteria, and unresolved questions guiding study.',
          body: [
            '## Inquiry Tracks',
            '',
            '- State each hypothesis clearly along with what evidence would confirm or refute it.',
            '- Link primary sources, benchmark notes, and replication findings back to this agenda.',
            '',
            '## Related',
            '',
            '- Follow [Literature & Experiment Synthesis Pattern](../patterns/literature-synthesis.md) when distilling new sources.',
          ].join('\n'),
        },
        {
          type: 'pattern',
          filename: 'literature-synthesis.md',
          title: 'Literature & Experiment Synthesis Pattern',
          summary: 'Repeatable method for distilling papers, experiments, and comparisons into durable notes.',
          body: [
            '## Method',
            '',
            '1. Capture raw reading or experiment observations into short inbox notes first.',
            '2. Distill claims, methodology, limitations, and comparisons into formal topic or entity pages.',
            '3. Record explicit conclusions and remaining uncertainties when updating the wiki.',
            '',
            '## Related',
            '',
            '- Apply this workflow to [Research Agenda & Open Questions](../topics/research-agenda.md).',
          ].join('\n'),
        },
      ];
  }
}

/**
 * Generates the pure in-memory starter file map for a Compiled Wiki template.
 * Contains zero disk reads so it works identically inside compiled single-file binaries (`/$bunfs/`).
 */
export function buildWikiTemplateBundle(
  template: WikiTemplateId,
  now: Date = new Date(),
): WikiTemplateBundle {
  const dateStr = formatUtcDate(now);
  const pages = getStarterPages(template);
  const files: Record<string, string> = {
    'SCHEMA.md': renderSchemaDoc(template, dateStr),
    'index.md': renderIndexDoc(template, pages),
    'log.md': renderLogDoc(template, dateStr, pages),
    'inbox/README.md': renderInboxReadme(),
  };

  for (const page of pages) {
    const relPath = `${WIKI_PAGE_DIRS[page.type]}/${page.filename}`;
    files[relPath] = renderFormalPage(page, dateStr);
  }

  return { files };
}
