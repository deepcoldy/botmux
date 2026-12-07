import React from 'react';

export type ComposerIconName =
  | 'chat'
  | 'assistant'
  | 'emoji'
  | 'at'
  | 'image'
  | 'attachment'
  | 'expand'
  | 'collapse'
  | 'send'
  | 'close'
  | 'search'
  | 'quote'
  | 'link';

const paths: Record<ComposerIconName, React.ReactNode> = {
  chat: <><path d="M5 5.5h14v10H9l-4 3v-13Z" /><path d="M8 9h8M8 12h5" /></>,
  assistant: <><path d="M12 3.5 14 8l4.5 2-4.5 2-2 4.5-2-4.5-4.5-2 4.5-2 2-4.5Z" /><path d="m18.5 15 .9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9.9-2.1Z" /></>,
  emoji: <><circle cx="12" cy="12" r="8.5" /><path d="M8.5 14.2s1.2 2 3.5 2 3.5-2 3.5-2M9 9.2h.01M15 9.2h.01" /></>,
  at: <><circle cx="12" cy="12" r="3.2" /><path d="M15.2 12v1.4a2.4 2.4 0 0 0 4.8 0V12a8 8 0 1 0-3.1 6.3" /></>,
  image: <><rect x="4" y="5" width="16" height="14" rx="2" /><circle cx="9" cy="10" r="1.4" /><path d="m5 17 4.2-4 3 2.5 2.4-2.1L19 17" /></>,
  attachment: <path d="m20 11-8 8a5 5 0 0 1-7-7l9-9a3.5 3.5 0 0 1 5 5l-9 9a2 2 0 0 1-3-3l8-8" />,
  expand: <path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5M4 9l5-5M20 9l-5-5M4 15l5 5M20 15l-5 5" />,
  collapse: <path d="M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5" />,
  send: <><path d="m3.5 4 17 8-17 8 2.4-8-2.4-8Z" /><path d="M5.9 12h8.6" /></>,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  search: <><circle cx="10.5" cy="10.5" r="5.5" /><path d="m15 15 4.5 4.5" /></>,
  quote: <><path d="M5 6h14v12H5z" /><path d="M8 10h8M8 13h5" /></>,
  link: <><path d="m9.5 14.5 5-5" /><path d="M7.2 17.8 5.7 19.3a3.5 3.5 0 0 1-5-5l3.6-3.6a3.5 3.5 0 0 1 5 0" transform="translate(3 -3)" /><path d="m16.8 6.2 1.5-1.5a3.5 3.5 0 0 1 5 5l-3.6 3.6a3.5 3.5 0 0 1-5 0" transform="translate(-3 3)" /></>,
};

export function ComposerIcon({ name, size = 18 }: { name: ComposerIconName; size?: number }): React.JSX.Element {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {paths[name]}
    </svg>
  );
}
