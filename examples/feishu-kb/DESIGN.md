# Design Notes: Declarative Knowledge Packs for Botmux Agent Profiles

## Problem Statement

Teams using Botmux across multiple operational roles (for example, an alert triage bot and a customer/oncall support bot) often need their agents to consult curated Feishu/Lark documentation (product manuals, billing/onboarding policies, incident postmortems) alongside live code repositories.

Two issues arise in practice when documentation is dumped into one shared directory:

1. **Scope and freshness mismatch**: Static architecture RFCs drift behind live code, while user manuals and operational policies remain living sources of truth that do not exist in Git repositories.
2. **Cross-profile contamination**: An alert bot and a support bot use different models, prompts, and document scopes; sharing one unfiltered knowledge dump adds noise and wastes context budget.

## Architecture: Storage Shared, Views Isolated

```text
Feishu/Lark Wiki (allowlisted docx nodes, per-pack lark_profile)
  └─> sync.mjs (lark-cli + optional incremental vision cache)
        └─> <snapshot_root>/snapshots/<digest>/  (immutable, 0444, atomic current symlink)
              ├─> mount --packs incidents --profile alert
              │     └─> <alert-workdir>/knowledge/feishu/  (INDEX.md + filtered docs only)
              └─> mount --packs product_manual,incidents --profile oncall
                    └─> <oncall-workdir>/knowledge/feishu/ (INDEX.md + filtered docs only)
```

Key properties:

- **Per-pack `authority_note` & freshness**: Every pack declares what it is authoritative for (and when live source code wins). `INDEX.md` surfaces `updated YYYY-MM-DD` and `rev N` alongside each entry so agents cross-check older docs.
- **Incremental multimodal understanding**: Embedded `<img>` assets are fetched via `lark-cli docs +media-preview` (which works even when raw document export is restricted) and summarized once per media token into a persistent cache (`media/index.json` + `media/files/`), keeping workspace snapshots lightweight Markdown-only.
- **Zero core coupling**: Everything runs as an optional, zero-dependency Botmux plugin (`examples/feishu-kb/`).

## Potential Upstream Extension Point (Future Follow-up)

If this pattern proves broadly useful across external knowledge providers (Feishu, Notion, Confluence, local Markdown trees), a minimal future core enhancement in `agents.json` (`AgentProfile`) could be an optional read-only mount list:

```json
{
  "knowledgeMounts": [
    {
      "id": "product_manual",
      "path": "/abs/path/to/mounted/knowledge/feishu",
      "indexFile": "INDEX.md",
      "readOnly": true
    }
  ]
}
```

Botmux Core would stay completely agnostic to Feishu or vision models—only validating paths, adding them to `sandboxPaths.readOnly`, and injecting a compact index pointer at session start—while external plugins own syncing and enrichment.
