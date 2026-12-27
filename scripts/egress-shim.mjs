import { URL, fileURLToPath } from "node:url";

const WS = fileURLToPath(new URL("../src/egress/ws.ts", import.meta.url));
const DGRAM = fileURLToPath(new URL("../src/egress/dgram.ts", import.meta.url));

/**
 * @discordjs/ws and @discordjs/voice open their websockets with `ws` and the voice UDP socket with
 * `dgram`, and take no agent, proxy or socket. This shim resolves those imports to quorum's
 * wrappers, which connect through QUORUM_EGRESS_PROXY when it is set and are plain `ws` and
 * `dgram` when it is not (#378).
 */
export const egressShim = {
  name: "egress-shim",
  setup(b) {
    b.onResolve({ filter: /^ws$/ }, (args) => (args.importer === WS ? undefined : { path: WS }));
    b.onResolve({ filter: /^(node:)?dgram$/ }, (args) =>
      /[\\/]@discordjs[\\/]voice[\\/]/.test(args.importer) ? { path: DGRAM } : undefined,
    );
  },
};
