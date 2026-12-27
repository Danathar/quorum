import { BlockList, isIP } from "node:net";

/** True when a connection to host:port must not use the proxy. */
export type Bypass = (host: string, port: number) => boolean;

const IPV4_BITS = 32;
const IPV6_BITS = 128;

function family(ip: string): "ipv4" | "ipv6" {
  return isIP(ip) === 6 ? "ipv6" : "ipv4";
}

/** A host as it is compared: lowercase, without IPv6 brackets or a trailing dot. */
function normalise(host: string): string {
  return host
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "");
}

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

function parseCidr(entry: string): BlockList | undefined {
  const m = /^(.+)\/(\d{1,3})$/.exec(entry);
  const net = m?.[1] ?? "";
  const prefix = Number(m?.[2]);
  if (!isIP(net) || prefix > (isIP(net) === 6 ? IPV6_BITS : IPV4_BITS)) {
    return undefined;
  }
  const list = new BlockList();
  list.addSubnet(net, prefix, family(net));
  return list;
}

function parseEntry(raw: string): Bypass {
  if (raw === "*") {
    return () => true;
  }
  const cidr = parseCidr(raw);
  if (cidr) {
    return (host) => isIP(host) !== 0 && cidr.check(host, family(host));
  }
  // A bare IPv6 address is full of colons; only "[v6]:port" and "name:port" carry a port.
  const m = isIP(raw) ? null : /^(.+):(\d+)$/.exec(raw);
  const port = m ? Number(m[2]) : undefined;
  const name = normalise(m?.[1] ?? raw).replace(/^\*\./, ".");
  const onPort = (p: number): boolean => port === undefined || port === p;
  if (isIP(name)) {
    // Compared as an address, not as text: one IPv6 address has many spellings.
    const address = new BlockList();
    address.addAddress(name, family(name));
    return (host, p) => onPort(p) && isIP(host) !== 0 && address.check(host, family(host));
  }
  const suffix = name.startsWith(".") ? name : `.${name}`;
  return (host, p) => onPort(p) && isIP(host) === 0 && (host === name || host.endsWith(suffix));
}

/**
 * Parses NO_PROXY the way Go's net/http does, because hive (Go) passes quorum the value it uses
 * itself: `name` matches the host and its subdomains, `.name` and `*.name` only subdomains, an IP
 * or CIDR matches address literals, `:port` narrows an entry and `*` matches everything. Loopback
 * is always reached directly: the proxy's loopback is not quorum's.
 */
export function parseNoProxy(raw: string): Bypass {
  const entries = raw
    .split(/[,\s]+/)
    .filter(Boolean)
    .map(parseEntry);
  return (rawHost, port) => {
    const host = normalise(rawHost);
    if (host === "localhost" || (isIP(host) !== 0 && loopback.check(host, family(host)))) {
      return true;
    }
    return entries.some((matches) => matches(host, port));
  };
}
