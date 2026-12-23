/** Default appearance shared by live terminals, PTY replay and screenshots. */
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

/** Canvas has no xterm minimumContrastRatio option. Resolve its final visible
 * cell foreground after ANSI palette lookup and inverse-color handling.
 * Preserve readable colors; mix only low-contrast colors toward black/white. */
export function readableTerminalForeground(foreground: string, background: string): string {
  const channels = (hex: string) => [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16));
  const luminance = (rgb: number[]) => rgb.reduce((sum, value, index) => {
    const s = value / 255;
    return sum + (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4) * [0.2126, 0.7152, 0.0722][index];
  }, 0);
  const fg = channels(foreground);
  const bg = luminance(channels(background));
  const contrast = (rgb: number[]) => {
    const lum = luminance(rgb);
    return (Math.max(lum, bg) + 0.05) / (Math.min(lum, bg) + 0.05);
  };
  const minimum = WEB_TERMINAL_APPEARANCE.minimumContrastRatio;
  if (contrast(fg) >= minimum) return foreground;
  const target = (1.05 / (bg + 0.05)) >= ((bg + 0.05) / 0.05) ? 255 : 0;
  const mixed = (step: number) => fg.map(value => Math.round(value + (target - value) * step / 255));
  let low = 0, high = 255;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (contrast(mixed(mid)) >= minimum) high = mid;
    else low = mid + 1;
  }
  return '#' + mixed(high).map(value => value.toString(16).padStart(2, '0')).join('');
}
