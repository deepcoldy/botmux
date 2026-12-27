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
 * Render several target labels with per-item truncation and wrapping. Every
 * item is wrapped so even a unique-name label (no ID suffix) is a shrinkable
 * flex item; wrapping onto additional lines in narrow containers prevents
 * sibling disambiguators from colliding or being clipped when a single line
 * cannot fit multiple ID suffixes. When no label carries a disambiguator the
 * historical joined text is used unchanged.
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
            <span className="group-label-disambiguated">
              <span className="group-label-name">{name}</span>
              {part.disambiguator
                ? <span className="group-label-id">{` (${part.disambiguator})`}</span>
                : null}
            </span>
            {index < parts.length - 1 ? <span className="group-label-sep">{separator}</span> : null}
          </span>
        );
      })}
    </span>
  );
}
