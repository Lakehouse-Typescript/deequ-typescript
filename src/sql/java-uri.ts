/** The parts of a URL as `java.net.URI` finds them, without decoding them. */
export interface JavaUri {
  readonly scheme?: string;
  readonly authority?: string;
  readonly userInfo?: string;
  readonly host?: string;
  readonly path?: string;
  readonly query?: string;
  readonly fragment?: string;
}

/** An escaped character or a visible one beyond ASCII. */
const OTHER = '%[0-9a-fA-F]{2}|[^\\0-\\x80\\p{Z}\\p{Cc}]';
const MARKS = "a-zA-Z0-9_\\-!.~'()*";

const PATH = characters(`${MARKS}:@&=+$,;/`);
const URIC = characters(`${MARKS};/?:@&=+$,\\[\\]`);
const REGISTRY = characters(`${MARKS}$,;:@&=+`);
const USER_INFO = characters(`${MARKS};:&=+$,`);

const PARTS =
  /^(?:([^/?#:]*):)?(?:\/\/([^/?#]*)(?=[^])|\/\/([^/?#]+)$)?([^?#]*)(?:\?([^#]*))?(?:#([^]*))?$/;

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HOST_NAME =
  /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\.)*[a-zA-Z](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\.?$/;
const SINGLE_LABEL = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\.?$/;

function characters(set: string): RegExp {
  return new RegExp(`^(?:[${set}]|${OTHER})*$`, 'u');
}

/** Splits a URL, or gives undefined where Java finds a syntax error. */
export function parseJavaUri(text: string): JavaUri | undefined {
  const match = PARTS.exec(text);
  if (!match) {
    return undefined;
  }
  const [, scheme, , , , , fragment] = match;
  if (scheme !== undefined && !/^[a-zA-Z][a-zA-Z0-9+\-.]*$/.test(scheme)) {
    return undefined;
  }
  if (fragment !== undefined && !URIC.test(fragment)) {
    return undefined;
  }
  const rest = text.slice(scheme === undefined ? 0 : scheme.length + 1).replace(/#[^]*$/, '');
  if (scheme !== undefined && !rest.startsWith('/')) {
    return rest !== '' && URIC.test(rest) ? { scheme, fragment } : undefined;
  }
  const [, , first, second, path, query] = match;
  const authority = first ?? second;
  if (rest === '//' && fragment === undefined) {
    return undefined;
  }
  if (!PATH.test(path) || (query !== undefined && !URIC.test(query))) {
    return undefined;
  }
  if (!authority) {
    return { scheme, path, query, fragment };
  }
  const server = parseServer(authority);
  if (!server && !REGISTRY.test(authority)) {
    return undefined;
  }
  return { scheme, authority, ...server, path, query, fragment };
}

/** Finds user and host; there are none in an authority such as `my_host`. */
function parseServer(authority: string): { userInfo?: string; host: string } | undefined {
  const at = authority.indexOf('@');
  const userInfo = at < 0 ? undefined : authority.slice(0, at);
  const match = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(authority.slice(at + 1));
  if (!match || (userInfo !== undefined && !USER_INFO.test(userInfo))) {
    return undefined;
  }
  const [, host, port] = match;
  if (Number(port ?? 0) > 2_147_483_647 || !isHost(host)) {
    return undefined;
  }
  return { userInfo, host };
}

function isHost(host: string): boolean {
  if (host.startsWith('[')) {
    return isIpv6(host.slice(1, -1));
  }
  const numbers = IPV4.exec(host);
  if (numbers) {
    return numbers.slice(1).every((number) => Number(number) <= 255);
  }
  return HOST_NAME.test(host) || SINGLE_LABEL.test(host);
}

function isIpv6(text: string): boolean {
  const address = text.replace(/%[a-zA-Z0-9_.-]+$/, '');
  if (!/^[0-9a-fA-F:.]+$/.test(address)) {
    return false;
  }
  try {
    return new URL(`http://[${address}]/`).hostname !== '';
  } catch {
    return false;
  }
}
