// How the cells of the VM's screen look, and how they are written to this terminal.
import type { IBufferCell } from "@xterm/headless";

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
  color: string;
  background: string;
}

export const blank: Look = { text: " ", width: 1, bold: false, italic: false, underline: false, dim: false, inverse: false, color: "", background: "" };

const rgb = (color: number) => [color >> 16, (color >> 8) & 255, color & 255].join(";");

export function lookOf(cell: IBufferCell): Look {
  return {
    text: cell.getChars() || " ",
    width: cell.getWidth(),
    bold: Boolean(cell.isBold()),
    italic: Boolean(cell.isItalic()),
    underline: Boolean(cell.isUnderline()),
    dim: Boolean(cell.isDim()),
    inverse: Boolean(cell.isInverse()),
    color: cell.isFgRGB() ? `;38;2;${rgb(cell.getFgColor())}` : cell.isFgPalette() ? `;38;5;${cell.getFgColor()}` : "",
    background: cell.isBgRGB() ? `;48;2;${rgb(cell.getBgColor())}` : cell.isBgPalette() ? `;48;5;${cell.getBgColor()}` : "",
  };
}

export function written({ text, bold, italic, underline, dim, inverse, color, background }: Look) {
  const marks = `${bold ? ";1" : ""}${dim ? ";2" : ""}${italic ? ";3" : ""}${underline ? ";4" : ""}${inverse ? ";7" : ""}`;
  return `\x1b[0${marks}${color}${background}m${text}`;
}
