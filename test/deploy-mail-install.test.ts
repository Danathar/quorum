import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";

const mail = fileURLToPath(new URL("../deploy/hive-oke/mail/", import.meta.url));

// Keep the two Secrets in the working directory between runs. Record the operations in order,
// omitting the existence probes and the token value.
const kubectl = `#!/usr/bin/env bash
set -eu
[[ $1 == --context && $2 == stub ]]
shift 2
case "$*" in
  "-n mail get secret hive-mx-hub-token") test -f token; exit ;;
  "-n mail get secret hive-mx-hub-token -o jsonpath={.data.token}")
    openssl base64 -A < token
    exit ;;
  "-n mail create secret generic hive-mx-hub-token --from-literal=token="*)
    printf '%s' "\${7#--from-literal=token=}" > token
    echo "-n mail create secret generic hive-mx-hub-token" >> calls
    exit ;;
  "-n mail get secret hive-mx-tls") test -f tls; exit ;;
  "-n mail wait --for=condition=complete job/"*) touch tls ;;
esac
echo "$*" >> calls
`;

function installer() {
  const dir = mkdtempSync(join(tmpdir(), "mail-install-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "kubectl"), kubectl, { mode: 0o755 });

  return {
    run(...args: string[]) {
      writeFileSync(join(dir, "calls"), "");
      const result = spawnSync("bash", [join(mail, "install.sh"), ...args], {
        cwd: dir,
        env: { PATH: `${dir}:/usr/bin:/bin`, KUBE_CONTEXT: "stub" },
        encoding: "utf8",
      });
      const calls = readFileSync(join(dir, "calls"), "utf8").split("\n").filter(Boolean);
      return { ...result, calls };
    },
    token: () => readFileSync(join(dir, "token"), "utf8"),
  };
}

describe("deploy/hive-oke/mail/install.sh", () => {
  it("rejects an unknown argument before invoking kubectl", () => {
    const run = installer().run("--unknown");
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("unknown argument: --unknown");
    expect(run.calls).toEqual([]);
  });

  it("seeds the Secrets once and copies the existing token only with --hub-secret", () => {
    const install = installer();
    const first = install.run();
    expect(first.status, first.stderr).toBe(0);
    const token = install.token();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const job = first.calls[4]?.split(" ").at(-1);
    expect(job).toMatch(/^hive-mx-tls-seed-\d+$/);
    const rollout = [
      `apply -f ${mail}hive-mx.yaml`,
      "-n mail rollout status deploy/hive-mx --timeout=180s",
      "-n mail get svc hive-mx -o wide",
    ];
    expect(first.calls).toEqual([
      `apply -f ${mail}namespace.yaml`,
      "-n mail create secret generic hive-mx-hub-token",
      `apply -f ${mail}policy.yaml`,
      `apply -f ${mail}tls-sync.yaml`,
      `-n mail create job --from=cronjob/hive-mx-tls-sync ${job}`,
      `-n mail wait --for=condition=complete job/${job} --timeout=180s`,
      `-n mail logs job/${job}`,
      ...rollout,
    ]);

    const second = install.run("--hub-secret");
    expect(second.status, second.stderr).toBe(0);
    expect(install.token()).toBe(token);
    const encoded = Buffer.from(token).toString("base64");
    expect(second.calls).toEqual([
      `apply -f ${mail}namespace.yaml`,
      `-n hive-hub patch secret hive-hub-secrets --type merge -p {"data":{"mail-token":"${encoded}"}}`,
      `apply -f ${mail}policy.yaml`,
      `apply -f ${mail}tls-sync.yaml`,
      ...rollout,
    ]);
    for (const run of [first, second]) {
      expect(run.stdout + run.stderr).not.toContain(token);
      expect(run.stdout + run.stderr).not.toContain(encoded);
    }
  });
});
