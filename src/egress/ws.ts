import type { ClientRequestArgs } from "node:http";
import WS, { type ClientOptions } from "ws";
import { activeEgress } from "./index.js";

type Options = ClientOptions | ClientRequestArgs;

/**
 * `ws` with the egress proxy's agent on every client connection that names none. quorum imports
 * it directly; scripts/egress-shim.mjs makes @discordjs/ws and @discordjs/voice import it too.
 */
export class WebSocket extends WS {
  constructor(address: string | URL, protocols?: string | string[] | Options, options?: Options) {
    // ws takes the options in second place too.
    const swapped = typeof protocols === "object" && !Array.isArray(protocols);
    const given = swapped ? protocols : options;
    const agent = given?.agent ? undefined : activeEgress()?.agentFor(address);
    super(address, swapped ? [] : protocols, agent ? { ...given, agent } : given);
  }
}

export default WebSocket;
