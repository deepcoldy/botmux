import type React from 'react';
import type { GroupLabelParts } from './group-disambiguation.js';

/**
 * Render a group label while keeping any duplicate-name disambiguator
 * (`(oc_…xxxxxx)`) visible at the trailing edge even when the group name
 * itself overflows and truncates. Unique-name groups return a plain string
 * directly (no wrapper element or extra React fiber).
 */
export function renderGroupLabel(parts: GroupLabelParts): React.ReactNode {
  if (!parts.disambiguator) return parts.text;
  return (
    <span className="group-label-disambiguated">
      <span className="group-label-name">{parts.name}</span>
      <span className="group-label-id">{` (${parts.disambiguator})`}</span>
    </span>
  );
}

/**
 * Render several target labels in one truncating flex line. Every item is
 * wrapped so even a unique-name label (no ID suffix) is a shrinkable flex item;
 * otherwise a long plain-text item pushes sibling disambiguators past the
 * clip edge in mixed lists. When no label carries a disambiguator the historical
 * joined text is used unchanged.
 */
export function renderGroupLabelList(
  parts: ReadonlyArray<GroupLabelParts>,
  separator = '、',
): React.ReactNode {
  if (parts.length === 0) return null;
  if (!parts.some(part => part.disambiguator)) {
    return parts.map(part => part.text).join(separator);
  }
  return (
    <span className="group-label-list">
      {parts.map((part, index) => {
        const name = part.name || part.text;
        return (
          <span className="group-label-item" key={index}>
            {index > 0 ? <span className="group-label-sep" aria-hidden="true">{separator}</span> : null}
            <span className="group-label-disambiguated">
              <span className="group-label-name">{name}</span>
              {part.disambiguator
                ? <span className="group-label-id">{` (${part.disambiguator})`}</span>
                : null}
            </span>
          </span>
        );
      })}
    </span>
  );
}
