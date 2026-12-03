import { isIPv4, isIPv6 } from 'node:net';

/**
 * Webhook URLs are chosen by merchants, so the server making the request must not be usable to
 * reach its own network (SSRF): cloud metadata services, databases, admin ports. The check runs
 * on the address actually being connected to, after DNS resolution, so a hostname that
 * resolves to a private address is caught too.
 */
export function isPublicAddress(address: string): boolean {
  if (isIPv4(address)) return isPublicV4(address.split('.').map(Number));
  if (isIPv6(address)) {
    const b = ipv6Bytes(address);
    if (!b) return false;
    // IPv4-mapped (::ffff:a.b.c.d): judge the IPv4 address it maps to.
    if (b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) return isPublicV4(b.slice(12));
    if (b.every((x) => x === 0)) return false; // :: unspecified
    if (b.slice(0, 15).every((x) => x === 0) && b[15] === 1) return false; // ::1 loopback
    if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) return false; // fe80::/10 link-local
    if (b[0] === 0xfe && (b[1]! & 0xc0) === 0xc0) return false; // fec0::/10 site-local
    if (b[0] === 0xff) return false; // ff00::/8 multicast
    if ((b[0]! & 0xfe) === 0xfc) return false; // fc00::/7 unique local
    return true;
  }
  return false;
}

function isPublicV4([a, b, c]: number[]): boolean {
  return !(
    a === 0 || // 0.0.0.0/8 "this network"
    a === 10 || // 10.0.0.0/8 private
    (a === 100 && b! >= 64 && b! <= 127) || // 100.64.0.0/10 carrier-grade NAT
    a === 127 || // loopback
    (a === 169 && b === 254) || // link-local, incl. 169.254.169.254 metadata
    (a === 172 && b! >= 16 && b! <= 31) || // 172.16.0.0/12 private
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24 IETF protocol assignments
    (a === 192 && b === 168) || // 192.168.0.0/16 private
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 benchmarking
    a! >= 224 // multicast and reserved
  );
}

/** Expands an IPv6 address (with optional embedded IPv4 and zone id) to its 16 bytes. */
function ipv6Bytes(address: string): number[] | null {
  let text = address.split('%')[0]!.toLowerCase();
  let tail: number[] = [];
  const lastColon = text.lastIndexOf(':');
  if (text.slice(lastColon + 1).includes('.')) {
    tail = text.slice(lastColon + 1).split('.').map(Number);
    text = `${text.slice(0, lastColon + 1)}0:0`;
  }
  const [head, rest] = text.split('::') as [string, string | undefined];
  const parse = (s: string) => (s === '' ? [] : s.split(':').map((g) => parseInt(g, 16)));
  const left = parse(head);
  const right = rest === undefined ? [] : parse(rest);
  const groups = rest === undefined ? left : [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g))) return null;
  const bytes = groups.flatMap((g) => [g >> 8, g & 0xff]);
  if (tail.length === 4) bytes.splice(12, 4, ...tail);
  return bytes;
}
