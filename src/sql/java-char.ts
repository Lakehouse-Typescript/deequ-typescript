/** Case mappings of single characters as `java.lang.Character` has them. */

function onlyCharacter(text: string, otherwise: number): number {
  const code = text.codePointAt(0) as number;
  return text.length === (code > 0xffff ? 2 : 1) ? code : otherwise;
}

/** Greek small letters with iota subscript turn into two letters in JavaScript. */
function iotaUpper(code: number): number {
  if (code >= 0x1f80 && code <= 0x1fa7 && (code & 8) === 0) {
    return code + 8;
  }
  return code === 0x1fb3 || code === 0x1fc3 || code === 0x1ff3 ? code + 9 : code;
}

export function toUpperCode(code: number): number {
  if (code < 0x80) {
    return code >= 0x61 && code <= 0x7a ? code - 32 : code;
  }
  return onlyCharacter(String.fromCodePoint(code).toUpperCase(), iotaUpper(code));
}

export function toLowerCode(code: number): number {
  if (code < 0x80) {
    return code >= 0x41 && code <= 0x5a ? code + 32 : code;
  }
  return code === 0x130 ? 0x69 : onlyCharacter(String.fromCodePoint(code).toLowerCase(), code);
}

/** The form of a letter at the start of a word, which differs from upper case for a few letters. */
export function toTitleCode(code: number): number {
  if (code >= 0x1c4 && code <= 0x1cc) {
    return code <= 0x1c6 ? 0x1c5 : code <= 0x1c9 ? 0x1c8 : 0x1cb;
  }
  if (code >= 0x1f1 && code <= 0x1f3) {
    return 0x1f2;
  }
  return code >= 0x10d0 && code <= 0x10ff ? code : toUpperCode(code);
}

let casedCodes: readonly number[] | undefined;

/** All characters with another case, found once on first use. */
export function charactersWithCase(): readonly number[] {
  if (!casedCodes) {
    const codes: number[] = [];
    const isCased = /\p{Changes_When_Casemapped}/u;
    for (let code = 0; code < 0x20000; code++) {
      if (code >= 0xd800 && code < 0xf900) {
        code = 0xf900;
      }
      if (isCased.test(String.fromCodePoint(code))) {
        codes.push(code);
      }
    }
    casedCodes = codes;
  }
  return casedCodes;
}
