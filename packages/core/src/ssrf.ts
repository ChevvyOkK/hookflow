import dns from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';

/**
 * SSRF guard for endpoint URLs. Customers choose where we POST, so the URL must never lead to our own network.
 * Three layers use the same classification (see docs/security.md):
 *   1. the API checks the URL when an endpoint is created or changed (fast feedback),
 *   2. the worker checks it again right before every delivery (the URL or its DNS may have changed since),
 *   3. the worker's socket resolves the name itself through `lookup` below, so the address that is checked is
 *      the address that is connected to (no gap in which DNS can be re-pointed: DNS rebinding).
 * Redirects are not followed at all (worker/http.ts).
 */

export type IpClass =
  | 'public'
  | 'loopback'
  | 'private'
  | 'link-local'
  | 'metadata'
  | 'unspecified'
  | 'multicast'
  | 'reserved'
  | 'invalid';

export interface SsrfPolicy {
  /**
   * Development mode: http:// is accepted and loopback/private addresses are reachable, so a receiver on
   * localhost works. Link-local and cloud metadata addresses stay blocked even here.
   */
  allowInsecure: boolean;
}

export type SsrfErrorCode =
  'invalid-url' | 'scheme' | 'credentials' | 'blocked-address' | 'dns-failure';

export class SsrfError extends Error {
  constructor(
    readonly code: SsrfErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SsrfError';
  }
}

const METADATA_V4 = new Set(['169.254.169.254', '100.100.100.200', '192.0.0.192']);

function parseV4(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return octets.every((o) => o >= 0 && o <= 255) ? octets : null;
}

function classifyV4(ip: string): IpClass {
  const o = parseV4(ip);
  if (!o) return 'invalid';
  const [a, b, c] = o as [number, number, number, number];
  if (METADATA_V4.has(ip)) return 'metadata';
  if (a === 0) return 'unspecified';
  if (a === 127) return 'loopback';
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 100 && b >= 64 && b <= 127) return 'private'; // carrier-grade NAT
  if (a === 169 && b === 254) return 'link-local';
  if (a >= 224 && a <= 239) return 'multicast';
  if (a >= 240) return 'reserved'; // includes 255.255.255.255
  if (a === 192 && b === 0 && c === 0) return 'reserved'; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return 'reserved'; // documentation
  if (a === 198 && b === 51 && c === 100) return 'reserved';
  if (a === 203 && b === 0 && c === 113) return 'reserved';
  if (a === 198 && (b === 18 || b === 19)) return 'reserved'; // benchmarking
  if (a === 192 && b === 88 && c === 99) return 'reserved'; // 6to4 relay anycast
  return 'public';
}

/** Expands an IPv6 literal into eight 16-bit groups; handles `::` and a trailing dotted IPv4. */
function parseV6(ip: string): number[] | null {
  let text = ip;
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseV4(tail);
    if (!v4) return null;
    const hi = ((v4[0] as number) << 8) | (v4[1] as number);
    const lo = ((v4[2] as number) << 8) | (v4[3] as number);
    text = `${text.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const toGroups = (s: string): number[] | null => {
    if (s === '') return [];
    const groups = s.split(':').map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : NaN));
    return groups.some(Number.isNaN) ? null : groups;
  };
  const head = toGroups(halves[0] ?? '');
  const rest = halves.length === 2 ? toGroups(halves[1] ?? '') : [];
  if (!head || !rest) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - rest.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...rest];
}

const v4FromGroups = (hi: number, lo: number): string =>
  `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

function classifyV6(ip: string): IpClass {
  const g = parseV6(ip);
  if (!g) return 'invalid';
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const zeros = (...xs: number[]): boolean => xs.every((x) => x === 0);
  if (zeros(g0, g1, g2, g3, g4, g5, g6) && g7 === 0) return 'unspecified';
  if (zeros(g0, g1, g2, g3, g4, g5, g6) && g7 === 1) return 'loopback';
  // IPv4-mapped (::ffff:a.b.c.d): the packet goes to the embedded IPv4 address.
  if (zeros(g0, g1, g2, g3, g4) && g5 === 0xffff) return classifyV4(v4FromGroups(g6, g7));
  // NAT64 (64:ff9b::/96): a gateway forwards to the embedded IPv4 address.
  if (g0 === 0x64 && g1 === 0xff9b && zeros(g2, g3, g4, g5)) {
    return classifyV4(v4FromGroups(g6, g7));
  }
  // 6to4 (2002::/16) embeds the IPv4 address in the next 32 bits.
  if (g0 === 0x2002) return classifyV4(v4FromGroups(g1, g2));
  if (g0 === 0xfd00 && g1 === 0x0ec2 && zeros(g2, g3, g4, g5, g6) && g7 === 0x254) {
    return 'metadata'; // AWS IMDS over IPv6
  }
  if ((g0 & 0xffc0) === 0xfe80) return 'link-local';
  if ((g0 & 0xfe00) === 0xfc00) return 'private'; // unique local addresses
  if ((g0 & 0xff00) === 0xff00) return 'multicast';
  if (g0 === 0x2001 && g1 === 0x0db8) return 'reserved'; // documentation
  if (g0 === 0x0100 && zeros(g1, g2, g3)) return 'reserved'; // discard prefix
  if ((g0 & 0xe000) === 0x2000) return 'public'; // global unicast 2000::/3
  return 'reserved'; // everything else is unassigned or special-purpose
}

/** Classifies an IPv4 or IPv6 literal. Anything that is not an IP literal is 'invalid'. */
export function classifyIp(ip: string): IpClass {
  const family = isIP(ip);
  if (family === 4) return classifyV4(ip);
  if (family === 6) return classifyV6(ip);
  return 'invalid';
}

export function isAddressAllowed(ip: string, policy: SsrfPolicy): boolean {
  const c = classifyIp(ip);
  if (c === 'public') return true;
  return policy.allowInsecure && (c === 'loopback' || c === 'private');
}

const hostOf = (url: URL): string => url.hostname.replace(/^\[|\]$/g, '');

/**
 * The checks that need no DNS: syntax, scheme, credentials and IP-literal hosts. WHATWG URL parsing has already
 * turned forms such as http://2130706433/ or http://0x7f.1/ into 127.0.0.1, so they are classified correctly.
 */
export function checkUrlSyntax(raw: string, policy: SsrfPolicy): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfError('invalid-url', 'The URL is not valid');
  }
  if (url.protocol !== 'https:' && !(policy.allowInsecure && url.protocol === 'http:')) {
    throw new SsrfError(
      'scheme',
      policy.allowInsecure ? 'Only http and https URLs are allowed' : 'Only https URLs are allowed',
    );
  }
  if (url.username || url.password) {
    throw new SsrfError('credentials', 'URLs with embedded credentials are not allowed');
  }
  const host = hostOf(url);
  if (isIP(host) !== 0 && !isAddressAllowed(host, policy)) {
    throw new SsrfError('blocked-address', `The address ${host} is not allowed as a target`);
  }
  return url;
}

export interface ResolvedAddress {
  address: string;
  family: number;
}
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

const systemResolver: Resolver = (hostname) =>
  dns.promises.lookup(hostname, { all: true, verbatim: true });

export interface SsrfGuard {
  readonly policy: SsrfPolicy;
  /** Syntax checks plus DNS resolution; every resolved address must be allowed. Throws SsrfError. */
  validateUrl(raw: string): Promise<URL>;
  /** `lookup` for sockets: resolves and checks in one step, so the checked IP is the connected IP. */
  readonly lookup: LookupFunction;
}

export function createSsrfGuard(
  policy: SsrfPolicy,
  resolver: Resolver = systemResolver,
): SsrfGuard {
  async function resolveAllowed(hostname: string): Promise<ResolvedAddress[]> {
    let addresses: ResolvedAddress[];
    try {
      addresses = await resolver(hostname);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw new SsrfError(
        'dns-failure',
        `Could not resolve ${hostname}${code ? ` (${code})` : ''}`,
      );
    }
    if (addresses.length === 0) throw new SsrfError('dns-failure', `${hostname} has no addresses`);
    // One forbidden answer rejects the host: connecting to "any of them" would let an attacker pick.
    for (const a of addresses) {
      if (!isAddressAllowed(a.address, policy)) {
        throw new SsrfError(
          'blocked-address',
          `${hostname} resolves to ${a.address}, which is not allowed as a target`,
        );
      }
    }
    return addresses;
  }

  const lookup: LookupFunction = (hostname, options, callback) => {
    resolveAllowed(hostname).then(
      (addresses) => {
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0]?.address ?? '', addresses[0]?.family);
      },
      (err: Error) => callback(err as NodeJS.ErrnoException, '', undefined),
    );
  };

  return {
    policy,
    lookup,
    async validateUrl(raw) {
      const url = checkUrlSyntax(raw, policy);
      const host = hostOf(url);
      if (isIP(host) === 0) await resolveAllowed(host);
      return url;
    },
  };
}
