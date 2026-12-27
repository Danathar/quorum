import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { once } from "node:events";
import { createServer, connect, type AddressInfo, type Server, type Socket } from "node:net";
import { decodeEndpoint, encodeEndpoint, type EgressProxy } from "../../src/egress/tunnel.js";

const LOCAL = "127.0.0.1";

/**
 * A forward proxy speaking HTTP CONNECT or SOCKS5 on loopback. Destinations are names that do not
 * resolve, mapped to local ports by `routes`, so a test that reaches one went through the proxy;
 * everything else is refused, as an allowlisting proxy does.
 */
export class FakeProxy {
  /** Every destination asked for, as "host:port". */
  readonly asked: string[] = [];
  /** "host:port" to the loopback port that plays it. */
  readonly routes = new Map<string, number>();
  /** Open UDP associations: the control connection and the relay behind it. */
  readonly associations: { control: Socket; relay: UdpSocket }[] = [];
  /** Datagram destinations seen by the relays. */
  readonly relayed: string[] = [];
  /** Answers instead of the real protocol: raw bytes sent on connect, or silence for "". */
  scripted: Buffer | undefined;
  /** The relay address named in the UDP ASSOCIATE reply. */
  boundHost = LOCAL;
  /** Bytes appended to the reply that accepts a TCP tunnel, as a server speaking first would. */
  early = "";
  private readonly sockets = new Set<Socket>();
  private readonly server: Server;

  constructor(readonly protocol: EgressProxy["protocol"]) {
    this.server = createServer((s) => {
      this.sockets.add(s);
      s.on("error", () => undefined);
      s.on("close", () => this.sockets.delete(s));
      if (this.scripted) {
        if (this.scripted.length > 0) s.end(this.scripted);
        return;
      }
      void (this.protocol === "http" ? this.http(s) : this.socks(s)).catch(() => s.destroy());
    });
  }

  async start(): Promise<EgressProxy> {
    this.server.listen(0, LOCAL);
    await once(this.server, "listening");
    return this.address;
  }

  get address(): EgressProxy {
    const { port } = this.server.address() as AddressInfo;
    return { protocol: this.protocol, host: LOCAL, port };
  }

  get url(): string {
    return `${this.protocol}://${LOCAL}:${this.address.port}`;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.server.close();
    await once(this.server, "close");
  }

  private async tunnel(client: Socket, target: string, ok: Buffer, no: Buffer): Promise<void> {
    this.asked.push(target);
    const port = this.routes.get(target);
    if (port === undefined) {
      client.end(no);
      return;
    }
    const upstream = connect(port, LOCAL);
    upstream.on("error", () => client.destroy());
    await once(upstream, "connect");
    this.sockets.add(upstream);
    client.write(Buffer.concat([ok, Buffer.from(this.early)]));
    client.pipe(upstream).pipe(client);
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  }

  private async http(s: Socket): Promise<void> {
    const [head] = (await once(s, "data")) as [Buffer];
    const target = /^CONNECT (\S+) HTTP/.exec(head.toString())?.[1] ?? "not-a-connect";
    await this.tunnel(
      s,
      target,
      Buffer.from("HTTP/1.1 200 Connection established\r\n\r\n"),
      Buffer.from("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n"),
    );
  }

  private async socks(s: Socket): Promise<void> {
    await once(s, "data");
    s.write(Buffer.from([5, 0]));
    const [req] = (await once(s, "data")) as [Buffer];
    const target = decodeEndpoint(req.subarray(3));
    if (!target) throw new Error("bad request");
    if (req[1] === 3) {
      await this.associate(s);
      return;
    }
    const bound = encodeEndpoint({ host: LOCAL, port: 0 });
    await this.tunnel(
      s,
      `${target.host}:${target.port}`,
      Buffer.concat([Buffer.from([5, 0, 0]), bound]),
      Buffer.concat([Buffer.from([5, 2, 0]), bound]),
    );
  }

  private async associate(control: Socket): Promise<void> {
    const relay = createSocket("udp4");
    relay.bind(0, LOCAL);
    await once(relay, "listening");
    let client: number | undefined;
    relay.on("message", (packet, from) => {
      if (client === undefined || from.port === client) {
        client = from.port;
        const to = decodeEndpoint(packet.subarray(3));
        if (!to) return;
        const name = `${to.host}:${to.port}`;
        this.relayed.push(name);
        const port = this.routes.get(name);
        if (port !== undefined) relay.send(packet.subarray(3 + to.length), port, LOCAL);
        return;
      }
      const header = encodeEndpoint({ host: "203.0.113.9", port: 50_000 });
      relay.send(Buffer.concat([Buffer.from([0, 0, 0]), header, packet]), client, LOCAL);
    });
    control.on("close", () => relay.close());
    this.associations.push({ control, relay });
    const { port } = relay.address();
    control.write(
      Buffer.concat([Buffer.from([5, 0, 0]), encodeEndpoint({ host: this.boundHost, port })]),
    );
  }
}
