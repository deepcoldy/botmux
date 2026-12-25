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
 * Render several target labels in one truncating flex line. Plain strings
 * (no disambiguator) keep the historical joined text; when any label carries a
 * disambiguator every label is wrapped so its name can shrink while its ID
 * suffix stays visible.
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
      {parts.map((part, index) => (
        <span className="group-label-item" key={index}>
          {index > 0 ? <span className="group-label-sep" aria-hidden="true">{separator}</span> : null}
          {renderGroupLabel(part)}
        </span>
      ))}
    </span>
  );
}
