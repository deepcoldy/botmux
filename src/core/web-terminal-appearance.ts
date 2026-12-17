/** Default xterm appearance shared by the session iframe and host terminal. */
export const WEB_TERMINAL_APPEARANCE = {
  theme: {
    background: '#1a1b26',
    foreground: '#a9b1d6',
    cursor: '#c0caf5',
    selectionBackground: '#33467c',
    black: '#15161e',
    red: '#f7768e',
    green: '#9ece6a',
    yellow: '#e0af68',
    blue: '#7aa2f7',
    magenta: '#bb9af7',
    cyan: '#7dcfff',
    white: '#a9b1d6',
  },
  // Let xterm adjust ANSI and truecolor text against the cell background.
  minimumContrastRatio: 4.5,
};
