import { createSocket as createDirectSocket, type Socket, type SocketType } from "node:dgram";
import { activeEgress } from "./index.js";
import type { Socks5UdpSocket } from "./udp.js";

/** What @discordjs/voice imports from `dgram` in the bundle (scripts/egress-shim.mjs). */
export function createSocket(type: SocketType): Socket | Socks5UdpSocket {
  return activeEgress()?.udpSocket() ?? createDirectSocket(type);
}
