/**
 * ANSI color code parser for terminal output
 * Converts ANSI escape sequences to HTML with CSS classes
 */

interface AnsiStyle {
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  foreground?: string;
  background?: string;
}

interface ParsedSegment {
  text: string;
  style: AnsiStyle;
}

// The ESC (\x1b) control character is intrinsic to ANSI escape sequences, so the
// no-control-regex rule does not apply here.
// SGR (color/style) sequences: ESC [ params m
// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1b\[([0-9;]*)m/g;
// Every other escape sequence (cursor movement, erase line, OSC titles, ...)
// has no meaning in a static transcript and would otherwise render as garbage.
// eslint-disable-next-line no-control-regex
const NON_SGR_REGEX = /\x1b\[[0-9;?]*[A-Za-ln-z@`]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>78]/g;

const ANSI_CODES: Record<number, (style: AnsiStyle) => void> = {
  0: (style) => {
    // Reset all
    style.bold = false;
    style.dim = false;
    style.italic = false;
    style.underline = false;
    style.foreground = undefined;
    style.background = undefined;
  },
  1: (style) => { style.bold = true; },
  2: (style) => { style.dim = true; },
  3: (style) => { style.italic = true; },
  4: (style) => { style.underline = true; },
  
  // Foreground colors (30-37)
  30: (style) => { style.foreground = 'black'; },
  31: (style) => { style.foreground = 'red'; },
  32: (style) => { style.foreground = 'green'; },
  33: (style) => { style.foreground = 'yellow'; },
  34: (style) => { style.foreground = 'blue'; },
  35: (style) => { style.foreground = 'magenta'; },
  36: (style) => { style.foreground = 'cyan'; },
  37: (style) => { style.foreground = 'white'; },
  
  // Bright foreground colors (90-97)
  90: (style) => { style.foreground = 'bright-black'; },
  91: (style) => { style.foreground = 'bright-red'; },
  92: (style) => { style.foreground = 'bright-green'; },
  93: (style) => { style.foreground = 'bright-yellow'; },
  94: (style) => { style.foreground = 'bright-blue'; },
  95: (style) => { style.foreground = 'bright-magenta'; },
  96: (style) => { style.foreground = 'bright-cyan'; },
  97: (style) => { style.foreground = 'bright-white'; },
  
  // Background colors (40-47)
  40: (style) => { style.background = 'black'; },
  41: (style) => { style.background = 'red'; },
  42: (style) => { style.background = 'green'; },
  43: (style) => { style.background = 'yellow'; },
  44: (style) => { style.background = 'blue'; },
  45: (style) => { style.background = 'magenta'; },
  46: (style) => { style.background = 'cyan'; },
  47: (style) => { style.background = 'white'; },
  
  // Bright background colors (100-107)
  100: (style) => { style.background = 'bright-black'; },
  101: (style) => { style.background = 'bright-red'; },
  102: (style) => { style.background = 'bright-green'; },
  103: (style) => { style.background = 'bright-yellow'; },
  104: (style) => { style.background = 'bright-blue'; },
  105: (style) => { style.background = 'bright-magenta'; },
  106: (style) => { style.background = 'bright-cyan'; },
  107: (style) => { style.background = 'bright-white'; },
};

// Codes that reset a single attribute.
const RESET_CODES: Record<number, (style: AnsiStyle) => void> = {
  22: (style) => { style.bold = false; style.dim = false; },
  23: (style) => { style.italic = false; },
  24: (style) => { style.underline = false; },
  39: (style) => { style.foreground = undefined; },
  49: (style) => { style.background = undefined; },
};

export function parseAnsiText(input: string): ParsedSegment[] {
  // Fast path: plain output (the common case) needs no parsing at all.
  if (!input.includes('\x1b')) {
    return input ? [{ text: input, style: {} }] : [];
  }
  const text = input.replace(NON_SGR_REGEX, '');
  const segments: ParsedSegment[] = [];
  let lastIndex = 0;
  const currentStyle: AnsiStyle = {};
  ANSI_REGEX.lastIndex = 0;

  let match;
  while ((match = ANSI_REGEX.exec(text)) !== null) {
    // Add text before the ANSI code
    if (match.index > lastIndex) {
      segments.push({
        text: text.substring(lastIndex, match.index),
        style: { ...currentStyle }
      });
    }

    // Parse the ANSI code
    // An empty parameter list ("ESC[m") means reset.
    const codes = match[1] === '' ? [0] : match[1].split(';').map((c) => (c === '' ? 0 : parseInt(c, 10)));
    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i];
      if (code === 38 || code === 48) {
        // Extended colors: 38;5;n (256-color) or 38;2;r;g;b (truecolor). They
        // are not mapped to the palette; skip their parameters so they are not
        // misread as unrelated codes.
        i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
        continue;
      }
      if (code in ANSI_CODES) {
        ANSI_CODES[code](currentStyle);
      } else if (code in RESET_CODES) {
        RESET_CODES[code](currentStyle);
      }
    }

    lastIndex = match.index + match[0].length;
  }

  // Add remaining text
  if (lastIndex < text.length) {
    segments.push({
      text: text.substring(lastIndex),
      style: { ...currentStyle }
    });
  }

  return segments;
}

export function getStyleClasses(style: AnsiStyle): string[] {
  const classes: string[] = [];

  if (style.bold) classes.push('ansi-bold');
  if (style.dim) classes.push('ansi-dim');
  if (style.italic) classes.push('ansi-italic');
  if (style.underline) classes.push('ansi-underline');
  if (style.foreground) classes.push(`ansi-${style.foreground}`);
  if (style.background) classes.push(`ansi-bg-${style.background}`);

  return classes;
}
