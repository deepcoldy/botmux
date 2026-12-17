import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

// Render the popover contents inline: this case tests the controlled input's
// Unicode behavior, not Base UI's DOM positioning or portal lifecycle.
vi.mock('@base-ui/react/popover', () => {
  const passThrough = ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children);
  return {
    Popover: {
      Root: passThrough,
      Trigger: passThrough,
      Portal: passThrough,
      Positioner: passThrough,
      Popup: passThrough,
    },
  };
});

import FeedGroupPickerPopover from '../src/dashboard/web/feed-group-picker-popover.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe('FeedGroupPickerPopover tag name input', () => {
  it('keeps 60 Unicode code points and drops the 61st without splitting emoji', () => {
    const onChange = vi.fn();
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(FeedGroupPickerPopover, {
        label: '未选择', groups: [], selectedId: '', newName: '', disabled: false, onChange,
      }));
    });
    const input = renderer.root.findByProps({ placeholder: '输入新标签名称' });
    const expected = '🤖'.repeat(60);

    act(() => input.props.onChange({ currentTarget: { value: `  ${expected}🤖` } }));

    expect(onChange).toHaveBeenCalledExactlyOnceWith('', expected);
    expect(input.props.maxLength).toBeGreaterThanOrEqual(expected.length);
    expect(Array.from(onChange.mock.calls[0][1] as string)).toHaveLength(60);
    act(() => renderer.unmount());
  });
});
