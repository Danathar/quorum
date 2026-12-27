import { request } from "node:http";
import { connect, isIP, type Socket } from "node:net";

/** The proxy QUORUM_EGRESS_PROXY names. */
export interface EgressProxy {
  protocol: "http" | "socks5";
  host: string;
  port: number;
}

export interface Endpoint {
  host: string;
  port: number;
}

/** Longest a proxy may take to accept a tunnel; the same bound undici puts on a connect. */
const TUNNEL_TIMEOUT_MS = 10_000;
const KEEP_ALIVE_MS = 60_000;

const SOCKS_VERSION = 5;
const SOCKS_NO_AUTH = 0;
const SOCKS_CONNECT = 1;
const SOCKS_UDP_ASSOCIATE = 3;
const ATYP_IPV4 = 1;
const ATYP_NAME = 3;
const ATYP_IPV6 = 4;
const PORT_BYTES = 2;
const IPV4_BYTES = 4;
const IPV6_BYTES = 16;
const IPV6_GROUPS = 8;
const MAX_NAME_BYTES = 255;

/** RFC 1928 section 6 reply codes. */
const SOCKS_REPLIES: Record<number, string> = {
  1: "general failure",
  2: "connection not allowed by ruleset",
  3: "network unreachable",
  4: "host unreachable",
  5: "connection refused",
  6: "TTL expired",
  7: "command not supported",
  8: "address type not supported",
};

/** The URL parser's canonical form of any IPv6 spelling: hex groups, longest zero run cut. */
function canonicalIpv6(ip: string): string {
  return new URL(`http://[${ip}]`).hostname.slice(1, -1);
}

function ipv6Bytes(ip: string): Buffer {
  const [head = "", tail = ""] = canonicalIpv6(ip).split("::");
  const left = head.split(":").filter(Boolean);
  const right = tail.split(":").filter(Boolean);
  const zeros = new Array<string>(IPV6_GROUPS - left.length - right.length).fill("0");
  const out = Buffer.alloc(IPV6_BYTES);
  [...left, ...zeros, ...right].forEach((g, i) => out.writeUInt16BE(parseInt(g, 16), i * 2));
  return out;
}

/** ATYP, address and port, as SOCKS5 requests and UDP headers carry them. */
export function encodeEndpoint({ host, port }: Endpoint): Buffer {
  const portBytes = Buffer.alloc(PORT_BYTES);
  portBytes.writeUInt16BE(port);
  switch (isIP(host)) {
    case 4:
      return Buffer.concat([Buffer.from([ATYP_IPV4, ...host.split(".").map(Number)]), portBytes]);
    case 6:
      return Buffer.concat([Buffer.from([ATYP_IPV6]), ipv6Bytes(host), portBytes]);
    default: {
      const name = Buffer.from(host);
      if (name.length > MAX_NAME_BYTES) {
        throw new Error("host name is too long for SOCKS5");
      }
      return Buffer.concat([Buffer.from([ATYP_NAME, name.length]), name, portBytes]);
    }
  }
}

/** Bytes an encoded endpoint takes, from its first two; undefined for an unknown ATYP. */
function endpointLength(atyp: number | undefined, next = 0): number | undefined {
  switch (atyp) {
    case ATYP_IPV4:
      return 1 + IPV4_BYTES + PORT_BYTES;
    case ATYP_IPV6:
      return 1 + IPV6_BYTES + PORT_BYTES;
    case ATYP_NAME:
      return 1 + 1 + next + PORT_BYTES;
    default:
      return undefined;
  }
}

/** Reads the endpoint at the start of `buf`; undefined when it is cut short or malformed. */
export function decodeEndpoint(buf: Buffer): (Endpoint & { length: number }) | undefined {
  const atyp = buf[0];
  const length = endpointLength(atyp, buf[1]);
  if (length === undefined || buf.length < length) {
    return undefined;
  }
  const port = buf.readUInt16BE(length - PORT_BYTES);
  const addr = buf.subarray(atyp === ATYP_NAME ? 2 : 1, length - PORT_BYTES);
  let host: string;
  if (atyp === ATYP_IPV4) {
    host = [...addr].join(".");
  } else if (atyp === ATYP_NAME) {
    host = addr.toString();
  } else {
    const groups = Array.from({ length: IPV6_GROUPS }, (_, i) =>
      addr.readUInt16BE(i * 2).toString(16),
    );
    host = canonicalIpv6(groups.join(":"));
  }
  return { host, port, length };
}

/** Reads exactly n bytes and leaves the rest in the socket for whoever uses it next. */
function readBytes(socket: Socket, n: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const stop = (): void => {
      socket.off("readable", onReadable);
      socket.off("close", onClose);
    };
    const onReadable = (): void => {
      const chunk = socket.read(n) as Buffer | null;
      // A shorter chunk is what was left when the proxy hung up; "close" follows it.
      if (chunk?.length === n) {
        stop();
        resolve(chunk);
      }
    };
    const onClose = (): void => {
      stop();
      reject(socket.errored ?? new Error("egress proxy closed the connection in the handshake"));
    };
    socket.on("readable", onReadable);
    socket.on("close", onClose);
    onReadable();
  });
}

async function socksRequest(
  proxy: EgressProxy,
  command: number,
  target: Endpoint,
  timeoutMs: number,
): Promise<{ socket: Socket; bound: Endpoint }> {
  const wanted = Buffer.concat([Buffer.from([SOCKS_VERSION, command, 0]), encodeEndpoint(target)]);
  const socket = connect({ host: proxy.host, port: proxy.port });
  // Kept for the socket's life: an error between two owners must not be an uncaught exception.
  socket.on("error", () => undefined);
  const timer = setTimeout(
    () => socket.destroy(new Error(`egress proxy did not answer within ${timeoutMs} ms`)),
    timeoutMs,
  );
  try {
    socket.write(Buffer.from([SOCKS_VERSION, 1, SOCKS_NO_AUTH]));
    const [version, method] = await readBytes(socket, 2);
    if (version !== SOCKS_VERSION) {
      throw new Error("egress proxy does not speak SOCKS5");
    }
    if (method !== SOCKS_NO_AUTH) {
      throw new Error("egress proxy requires SOCKS5 authentication, which quorum does not support");
    }
    socket.write(wanted);
    // VER REP RSV, then ATYP and the byte after it, which is the length of a name. A refusal
    // may carry nothing useful past REP, so REP is looked at first.
    const [, reply = 1] = await readBytes(socket, 3);
    if (reply !== 0) {
      const why = SOCKS_REPLIES[reply] ?? `reply ${reply}`;
      const what = command === SOCKS_CONNECT ? `${target.host}:${target.port}` : "a UDP relay";
      throw new Error(`egress proxy refused ${what}: ${why}`);
    }
    const start = await readBytes(socket, 2);
    const length = endpointLength(start[0], start[1]);
    if (length === undefined) {
      throw new Error("egress proxy sent a malformed SOCKS5 reply");
    }
    const rest = await readBytes(socket, length - start.length);
    const bound = decodeEndpoint(Buffer.concat([start, rest])) as Endpoint;
    socket.setKeepAlive(true, KEEP_ALIVE_MS);
    return { socket, bound };
  } catch (err) {
    socket.destroy();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function httpConnect(proxy: EgressProxy, target: Endpoint, timeoutMs: number): Promise<Socket> {
  const authority = `${isIP(target.host) === 6 ? `[${target.host}]` : target.host}:${target.port}`;
  return new Promise((resolve, reject) => {
    const req = request({
      host: proxy.host,
      port: proxy.port,
      method: "CONNECT",
      path: authority,
      headers: { host: authority },
      agent: false,
    });
    const timer = setTimeout(
      () => req.destroy(new Error(`egress proxy did not answer within ${timeoutMs} ms`)),
      timeoutMs,
    );
    // Node hands over every answer to a CONNECT here, a refusal included.
    req.on("connect", (res, stream, head) => {
      clearTimeout(timer);
      const socket = stream as Socket;
      socket.on("error", () => undefined);
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`egress proxy refused ${authority}: HTTP ${res.statusCode}`));
        return;
      }
      if (head.length > 0) {
        socket.unshift(head);
      }
      socket.setKeepAlive(true, KEEP_ALIVE_MS);
      resolve(socket);
    });
    req.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end();
  });
}

/**
 * A TCP connection to `target` through the proxy. The host name is sent as it is, never resolved
 * here, so a proxy that checks destinations against a list of host names can do so.
 */
export async function openTunnel(
  proxy: EgressProxy,
  target: Endpoint,
  timeoutMs = TUNNEL_TIMEOUT_MS,
): Promise<Socket> {
  if (proxy.protocol === "http") {
    return httpConnect(proxy, target, timeoutMs);
  }
  return (await socksRequest(proxy, SOCKS_CONNECT, target, timeoutMs)).socket;
}

/**
 * Asks a SOCKS5 proxy for a UDP relay (RFC 1928 section 7). The relay lives as long as `control`
 * stays open. A proxy that names no relay address means the address it was reached at.
 */
export async function openUdpAssociation(
  proxy: EgressProxy,
  timeoutMs = TUNNEL_TIMEOUT_MS,
): Promise<{ control: Socket; relay: Endpoint }> {
  const anywhere = { host: "0.0.0.0", port: 0 };
  const { socket, bound } = await socksRequest(proxy, SOCKS_UDP_ASSOCIATE, anywhere, timeoutMs);
  const unspecified = bound.host === "0.0.0.0" || bound.host === "::";
  const host = unspecified ? (socket.remoteAddress ?? proxy.host) : bound.host;
  return { control: socket, relay: { host, port: bound.port } };
}
