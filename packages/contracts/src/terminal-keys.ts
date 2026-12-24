/**
 * What a terminal sends by itself: pointer moves, focus changes, answers to what a program asked it, and keys let go,
 * which a terminal reports to a program that asks, as Pi does. Nobody typed them.
 */
export const notTyped = /^(?:\x1b\[[\d:]*;\d+:3(?:;[\d:]*)?[A-Za-z~]|\x1b\[<(?:3[2-9]|[45]\d|6[0-3]);\d+;\d+[Mm]|\x1b\[[IO]|\x1b\[\?[\d;]*\$?[a-z]|\x1b[\]P][^\x07\x1b]*(?:\x07|\x1b\\))+$/;

/** Whether `data` is Ctrl and this letter, sent plainly or in one of the keyboard modes agents switch on. */
export function isCtrl(data: string, letter: string) {
  const code = letter.charCodeAt(0);
  if (data === String.fromCharCode(code & 31)) return true;
  const { key, modifiers } = (/^\x1b\[(?<key>\d+)(?::\d*)*;(?<modifiers>\d+)(?::[12])?u$/.exec(data) ?? /^\x1b\[27;(?<modifiers>\d+);(?<key>\d+)~$/.exec(data))?.groups ?? {};
  // Past the first six bits are Caps Lock and Num Lock.
  return Number(key) === code && ((Number(modifiers) - 1) & 63) === 4;
}
