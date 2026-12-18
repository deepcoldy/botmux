import { createCanvas, loadImage } from '@napi-rs/canvas';
import xtermHeadless from '@xterm/headless';
import { describe, expect, it } from 'vitest';
import { WEB_TERMINAL_APPEARANCE, readableTerminalForeground } from '../src/core/web-terminal-appearance.js';
import { captureToPng } from '../src/utils/screenshot-renderer.js';

const rgb = (hex: string) => [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16));
function contrast(left: number[], right: number[]): number {
  const lum = (values: number[]) => {
    const linear = values.map(value => value / 255).map(s => s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
    return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  };
  const a = lum(left), b = lum(right);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe('shared terminal screenshot contrast', () => {
  it.each([
    ['#15161e', '#1a1b26'], ['#2a2a2a', '#1a1b26'],
    ['#aaaaaa', '#dddddd'], ['#1a1b26', '#15161e'],
    ['#778877', '#777777'],
  ])('raises the visible foreground %s against %s', (fg, bg) => {
    expect(contrast(rgb(readableTerminalForeground(fg, bg)), rgb(bg))).toBeGreaterThanOrEqual(4.5);
  });

  it('preserves the existing readable palette', () => {
    const theme = WEB_TERMINAL_APPEARANCE.theme;
    for (const color of [theme.foreground, theme.red, theme.green, theme.yellow, theme.blue, theme.magenta, theme.cyan]) {
      expect(readableTerminalForeground(color, theme.background)).toBe(color);
    }
  });

  it('renders ANSI black, truecolor and inverse cells with readable strokes in the real PNG', async () => {
    const terminal = new xtermHeadless.Terminal({ cols: 12, rows: 5, allowProposedApi: true });
    try {
      await new Promise<void>(done => terminal.write(
        '\x1b[30m████\x1b[0m\r\n'
        + '\x1b[38;2;42;42;42m████\x1b[0m\r\n'
        + '\x1b[7;30m████\x1b[0m\r\n'
        + '\x1b[48;2;221;221;221;38;2;170;170;170m████\x1b[0m\r\n'
        + '\x1b[8;30m████\x1b[0m',
        done,
      ));
      const png = await captureToPng(terminal, { cols: 12, rows: 5, startY: 0 });
      const image = await loadImage(png);
      const canvas = createCanvas(image.width, image.height);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      const backgrounds = ['#1a1b26', '#1a1b26', '#15161e', '#dddddd'];
      for (const [row, background] of backgrounds.entries()) {
        const pixels = ctx.getImageData(8, 8 + row * 18, 33, 18).data;
        let peak = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          peak = Math.max(peak, contrast([pixels[i], pixels[i + 1], pixels[i + 2]], rgb(background)));
        }
        expect(peak, 'screenshot row ' + row).toBeGreaterThanOrEqual(4.5);
      }
      // Raising low-contrast text must not reveal SGR invisible content.
      //
      // The renderer skips `isInvisible()` cells, so this band should be flat
      // background — but we assert the semantic property (no raised strokes),
      // not byte equality. On heterogeneous self-hosted slots the native canvas
      // build and available fonts differ: a font-poor image that only has a
      // CJK TTC fallback rasterizes the bright row above (row 3, #dddddd cell)
      // with a ~1px antialiased fringe across the y=80 boundary. Measured on
      // the affected slots that fringe is ≤2 RGB and ≈1.02 contrast, so a
      // per-pixel toEqual against the theme background is a machine-specific
      // flake (issue #5495). The bounds below sit far below the ≥4.5 contrast
      // that the identical █ glyph produces without SGR 8 in row 0 (asserted
      // above): if the invisible guard is removed, opaque ≥4.5 strokes appear
      // here and both bounds fail deterministically.
      const invisible = ctx.getImageData(8, 80, 33, 18).data;
      const invisibleBackground = rgb(WEB_TERMINAL_APPEARANCE.theme.background);
      let invisiblePeakContrast = 0;
      let invisibleMaxChannelDelta = 0;
      for (let i = 0; i < invisible.length; i += 4) {
        const pixel = [invisible[i], invisible[i + 1], invisible[i + 2]];
        invisiblePeakContrast = Math.max(invisiblePeakContrast, contrast(pixel, invisibleBackground));
        for (let channel = 0; channel < 3; channel++) {
          invisibleMaxChannelDelta = Math.max(
            invisibleMaxChannelDelta,
            Math.abs(pixel[channel] - invisibleBackground[channel]),
          );
        }
      }
      expect(invisibleMaxChannelDelta, 'invisible band channel drift').toBeLessThanOrEqual(4);
      expect(invisiblePeakContrast, 'invisible band peak contrast').toBeLessThan(1.15);
    } finally {
      terminal.dispose();
    }
  });
});
