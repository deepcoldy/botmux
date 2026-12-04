---
name: feishu-kb
description: Consume and manage read-only Feishu/Lark Knowledge Packs mounted into a Botmux workspace or Agent Profile (inspect INDEX.md, respect per-pack authority notes and freshness dates, search local docs, and sync/mount packs).
---

# Feishu Knowledge Packs (Read-Only)

This optional skill pairs with the `feishu-kb` plugin to expose curated sets of Feishu/Lark Wiki `docx` documents as immutable, sanitized read-only Knowledge Packs.

## Reading Rules (During Agent Turns)

1. **Start from `INDEX.md`**: Read the mounted `INDEX.md` first to locate only the relevant pack and document rather than scanning every file.
2. **Respect each pack's `Authority` note**:
   - Follow user-manual / policy packs for product usage, billing, and operational processes.
   - When live source code is also present in the workspace, treat live code as the source of truth for runtime behavior, error codes, and parameter limits.
3. **Check document freshness**: Each entry may show `updated YYYY-MM-DD` and `rev N`. Cross-check older documents against live code or runtime evidence.
4. **Use `[KB Image token=...]` annotations carefully**: When multimodal image enrichment is enabled, inline descriptions summarize visible UI controls, parameters, and captions from embedded screenshots. Never invent unseen tokens or UI details.
5. **Respect `reference only` packs**: Owner/contact maps are for identifying module ownership only; never auto-mention or message people based solely on a reference directory.

## Operator CLI Commands

- `botmux feishu-kb init --config <path> --space-id <id> --pack <id> --token <wiki_token>`
- `botmux feishu-kb add --config <path> --pack <id> --token <wiki_token> [--expand-children]`
- `botmux feishu-kb list --config <path>`
- `botmux feishu-kb sync --config <path> [--dry-run]`
- `botmux feishu-kb mount --config <path> --target <dir> [--packs p1,p2] [--profile <name>]`
- `botmux feishu-kb search --query <text> [--dir <kb_dir>] [--pack <id>]`
