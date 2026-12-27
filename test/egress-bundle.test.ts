import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, type Metafile, type Plugin } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { installEgress } from "../src/egress/index.js";
import { FakeProxy } from "./helpers/fakeProxy.js";
import { until } from "./helpers/harness.js";

/**
 * Packaging guard for the egress proxy (#378). Only the bundle sends discord.js's gateway and
 * voice connections through the proxy, by scripts/egress-shim.mjs, so this bundles the real
 * libraries with that shim and watches what they ask a proxy for. A discord.js release that opens
 * its connections another way fails here instead of silently going direct.
 */
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const VOICE = "node_modules/@discordjs/voice/dist/index.mjs";

/**
 * esbuild keys metafile inputs and their imports relative to the build's working directory, and
 * resolves symlinks while bundling. Under Stryker the sandbox symlinks node_modules at the real
 * checkout, so from there those paths come out "../../node_modules/...". Drop the leading parent
 * hops to read them as from the repo root, where node_modules is real.
 */
const fromRoot = (path: string) => path.replace(/^(?:\.\.\/)+/, "");

/** The metafile with every input and import path keyed as from the repo root. */
const asFromRoot = (metafile: Metafile): Metafile => ({
  ...metafile,
  inputs: Object.fromEntries(
    Object.entries(metafile.inputs).map(([path, input]) => [
      fromRoot(path),
      { ...input, imports: input.imports.map((i) => ({ ...i, path: fromRoot(i.path) })) },
    ]),
  ),
});

/** The few parts of the bundled libraries the test drives. */
interface Bundled {
  installEgress: typeof installEgress;
  WebSocketManager: new (options: Record<string, unknown>) => {
    connect(): Promise<void>;
    destroy(): Promise<void>;
    on(event: string, listener: (e: unknown) => void): void;
  };
  joinVoiceChannel(options: Record<string, unknown>): {
    on(event: "error", listener: (err: Error) => void): void;
    destroy(): void;
  };
}

let dir: string;
let lib: Bundled;
let metafile: Metafile;
const proxy = new FakeProxy("socks5");

beforeAll(async () => {
  await proxy.start();
  // Under node_modules so the external native modules resolve from the bundle.
  const base = join(ROOT, "node_modules", ".egress-test");
  mkdirSync(base, { recursive: true });
  dir = mkdtempSync(join(base, "b-"));
  const outfile = join(dir, "bundle.mjs");
  const shim = (await import(new URL("../scripts/egress-shim.mjs", import.meta.url).href)) as {
    egressShim: Plugin;
  };
  const result = await build({
    stdin: {
      contents: `
        // require(), as discord.js does it: that picks the CommonJS build.
        export const { WebSocketManager } = require("@discordjs/ws");
        export { joinVoiceChannel } from "@discordjs/voice";
        export { installEgress } from "./src/egress/index.ts";
      `,
      resolveDir: ROOT,
    },
    absWorkingDir: ROOT,
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    metafile: true,
    logLevel: "error",
    plugins: [shim.egressShim],
    external: [
      "@snazzah/davey",
      "@discordjs/opus",
      "node-opus",
      "opusscript",
      "ffmpeg-static",
      "zlib-sync",
      "bufferutil",
      "utf-8-validate",
    ],
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
  });
  metafile = asFromRoot(result.metafile);
  lib = (await import(/* @vite-ignore */ pathToFileURL(outfile).href)) as Bundled;
}, 60_000);

afterAll(async () => {
  await proxy.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe("the bundled discord.js libraries", () => {
  it("are built with the shim in the release bundle", () => {
    const script = readFileSync(join(ROOT, "scripts/bundle.mjs"), "utf8");
    expect(script).toMatch(/plugins: \[[^\]]*\begressShim\b/);
  });

  it("import quorum's ws and dgram, and nothing else imports ws", () => {
    const voice = metafile.inputs[VOICE]?.imports.map((i) => i.path) ?? [];
    expect(voice).toContain("src/egress/ws.ts");
    expect(voice).toContain("src/egress/dgram.ts");
    expect(voice).not.toContain("dgram");
    const importers = Object.entries(metafile.inputs)
      .filter(([path]) => !path.startsWith("node_modules/ws/"))
      .filter(([, input]) => input.imports.some((i) => i.path.startsWith("node_modules/ws/")))
      .map(([path]) => relative(ROOT, join(ROOT, path)));
    expect(importers).toEqual(["src/egress/ws.ts"]);
  });

  it("open the gateway and voice websockets through the proxy", async () => {
    const uninstall = lib.installEgress(proxy.address, "");
    try {
      const gateway = new lib.WebSocketManager({
        token: "t",
        intents: 0,
        rest: {
          get: async () => ({
            url: "wss://gateway.test",
            shards: 1,
            session_start_limit: { total: 1, remaining: 1, reset_after: 1, max_concurrency: 1 },
          }),
        },
      });
      gateway.on("error", () => undefined);
      await expect(gateway.connect()).rejects.toThrow(/egress proxy refused gateway\.test:443/);
      await gateway.destroy();

      interface Adapter {
        onVoiceServerUpdate(d: unknown): void;
        onVoiceStateUpdate(d: unknown): void;
      }
      let adapter: Adapter | undefined;
      const errors: string[] = [];
      const connection = lib.joinVoiceChannel({
        guildId: "1",
        channelId: "2",
        adapterCreator: (methods: Adapter) => {
          adapter = methods;
          return { sendPayload: () => true, destroy: () => undefined };
        },
      });
      connection.on("error", (err) => errors.push(err.message));
      adapter?.onVoiceStateUpdate({ session_id: "s", user_id: "3", channel_id: "2" });
      adapter?.onVoiceServerUpdate({ token: "t", guild_id: "1", endpoint: "voice.test" });
      await until(() => errors.length > 0);
      connection.destroy();
      expect(proxy.asked).toContain("voice.test:443");
      expect(errors[0]).toMatch(/egress proxy refused voice\.test:443/);
    } finally {
      uninstall();
    }
  });
});
