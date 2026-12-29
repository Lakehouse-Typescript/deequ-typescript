import { SqlError } from '../../errors.ts';
import { countCharacters } from './text.ts';

/** How texts are written as bytes. */
interface Charset {
  encode(text: string): Uint8Array;
  decode(bytes: Uint8Array): string;
}

const TO_UTF8 = new TextEncoder();
const FROM_UTF8 = new TextDecoder('utf-8', { ignoreBOM: true });

const UTF_8: Charset = {
  encode: (text) => TO_UTF8.encode(text),
  decode: (bytes) => FROM_UTF8.decode(bytes),
};

/** A character set with one byte for each character. */
class SingleByteCharset implements Charset {
  readonly #characters: string;
  readonly #bytes: ReadonlyMap<string, number>;

  /** Takes the characters of all 256 bytes, with U+FFFD for those without one. */
  constructor(characters: string) {
    this.#characters = characters;
    const bytes = new Map(Array.from(characters, (char, byte) => [char, byte]));
    bytes.delete('\ufffd');
    this.#bytes = bytes;
  }

  encode(text: string): Uint8Array {
    const bytes = new Uint8Array(countCharacters(text));
    let at = 0;
    for (const char of text) {
      bytes[at++] = this.#bytes.get(char) ?? 0x3f;
    }
    return bytes;
  }

  decode(bytes: Uint8Array): string {
    let text = '';
    for (let i = 0; i < bytes.length; i++) {
      text += this.#characters[bytes[i]];
    }
    return text;
  }
}

const ALL_BYTES = Uint8Array.from({ length: 256 }, (_, i) => i);
const LATIN_1 = String.fromCharCode(...ALL_BYTES);

function utf16(order: 'big' | 'little' | 'marked'): Charset {
  return {
    encode: (text) => {
      const marked = order === 'marked' && text !== '' ? `\ufeff${text}` : text;
      const bytes = new Uint8Array(marked.length * 2);
      const view = new DataView(bytes.buffer);
      for (let i = 0; i < marked.length; i++) {
        view.setUint16(2 * i, marked.charCodeAt(i), order === 'little');
      }
      return bytes;
    },
    decode: (bytes) => {
      const mark = order === 'marked' ? (bytes[0] << 8) | bytes[1] : 0;
      const name = order === 'little' || mark === 0xfffe ? 'utf-16le' : 'utf-16be';
      const start = mark === 0xfeff || mark === 0xfffe ? 2 : 0;
      return new TextDecoder(name, { ignoreBOM: true }).decode(bytes.subarray(start));
    },
  };
}

/** Each character set with its other names in lower case. */
const CHARSETS: Readonly<Record<string, { names?: readonly string[]; make: () => Charset }>> = {
  'UTF-8': { names: ['utf8'], make: () => UTF_8 },
  'US-ASCII': {
    names: ['ascii'],
    make: () => new SingleByteCharset(LATIN_1.slice(0, 0x80).padEnd(0x100, '\ufffd')),
  },
  'ISO-8859-1': {
    names: ['iso8859-1', 'iso8859_1', 'latin1'],
    make: () => new SingleByteCharset(LATIN_1),
  },
  'ISO-8859-15': {
    names: ['iso8859-15', 'iso8859_15', 'latin9'],
    make: () => new SingleByteCharset(new TextDecoder('iso-8859-15').decode(ALL_BYTES)),
  },
  'windows-1252': {
    names: ['cp1252'],
    // Some runtimes decode the entire 0x80-0x9f block as Latin-1 controls.
    // Use Java's Windows-1252 mapping, including its five unassigned bytes.
    make: () =>
      new SingleByteCharset(
        LATIN_1.slice(0, 0x80) +
          '€\ufffd‚ƒ„…†‡ˆ‰Š‹Œ\ufffdŽ\ufffd' +
          '\ufffd‘’“”•–\u2014˜™š›œ\ufffdžŸ' +
          LATIN_1.slice(0xa0),
      ),
  },
  'UTF-16': { names: ['utf_16', 'utf16'], make: () => utf16('marked') },
  'UTF-16BE': { make: () => utf16('big') },
  'UTF-16LE': { make: () => utf16('little') },
};

/** The character set with a name that Java knows. */
export function charsetOf(name: string): Charset {
  const wanted = name.toLowerCase();
  for (const [usual, { names, make }] of Object.entries(CHARSETS)) {
    if (usual.toLowerCase() === wanted || names?.includes(wanted)) {
      return make();
    }
  }
  const known = Object.keys(CHARSETS).join(', ');
  throw new SqlError(`Unknown character set '${name}'. The known ones are ${known}`);
}
