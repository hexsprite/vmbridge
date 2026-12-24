// How the cells of the VM's screen look, and how they are written to this terminal.
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal, type IBufferCell } from "@xterm/headless";

/** The colors are the codes that switch them on, empty for the terminal's own. */
export interface Look {
  text: string;
  /** 2 for a wide character, and 0 for the cell behind it. */
  width: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  dim: boolean;
  inverse: boolean;
  strikethrough: boolean;
  color: string;
  background: string;
}

export const blank: Look = { text: " ", width: 1, bold: false, italic: false, underline: false, dim: false, inverse: false, strikethrough: false, color: "", background: "" };

const rgb = (color: number) => [color >> 16, (color >> 8) & 255, color & 255].join(";");

function styleOf(cell: Omit<IBufferCell, "getChars" | "getCode" | "getWidth">) {
  return {
    bold: Boolean(cell.isBold()),
    italic: Boolean(cell.isItalic()),
    underline: Boolean(cell.isUnderline()),
    dim: Boolean(cell.isDim()),
    inverse: Boolean(cell.isInverse()),
    strikethrough: Boolean(cell.isStrikethrough()),
    color: cell.isFgRGB() ? `;38;2;${rgb(cell.getFgColor())}` : cell.isFgPalette() ? `;38;5;${cell.getFgColor()}` : "",
    background: cell.isBgRGB() ? `;48;2;${rgb(cell.getBgColor())}` : cell.isBgPalette() ? `;48;5;${cell.getBgColor()}` : "",
  };
}

/** A screen in memory. Emoji take two columns on it, as they do for the agents and in today's terminals. */
export function screenOf(size: { cols: number; rows: number }) {
  const screen = new Terminal({ ...size, allowProposedApi: true, scrollback: 0 });
  screen.loadAddon(new Unicode11Addon());
  screen.unicode.activeVersion = "11";
  return screen;
}

export const lookOf = (cell: IBufferCell): Look => ({ text: cell.getChars() || " ", width: cell.getWidth(), ...styleOf(cell) });

export function written({ text, bold, italic, underline, dim, inverse, strikethrough, color, background }: Look) {
  const marks = `${bold ? ";1" : ""}${dim ? ";2" : ""}${italic ? ";3" : ""}${underline ? ";4" : ""}${inverse ? ";7" : ""}${strikethrough ? ";9" : ""}`;
  return `\x1b[0${marks}${color}${background}m${text}`;
}

/**
 * Switches on the colors of the VM's next text, which may be in the middle of a colored one. xterm has no public way to
 * ask for them.
 */
export function nextColors(screen: Terminal) {
  const { _core } = screen as unknown as { _core: { _inputHandler: { _curAttrData: IBufferCell } } };
  return written({ ...blank, ...styleOf(_core._inputHandler._curAttrData), text: "" });
}
