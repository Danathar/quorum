import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const manifest = readFileSync(new URL("../deploy/lke/retention.yaml", import.meta.url), "utf8");

describe("deploy/lke/retention.yaml hardening", () => {
  it("does not mount a service-account token", () => {
    expect(manifest).not.toMatch(/automountServiceAccountToken:\s*true/);
    expect(manifest.match(/automountServiceAccountToken:\s*false/g)?.length).toBe(2);
  });

  it("runs the pod as non-root with a runtime seccomp profile", () => {
    expect(manifest).toMatch(/runAsNonRoot:\s*true/);
    expect(manifest).toMatch(/runAsUser:\s*65534/);
    expect(manifest).toMatch(/type:\s*RuntimeDefault/);
  });

  it("locks down the sweep container", () => {
    expect(manifest).toMatch(/allowPrivilegeEscalation:\s*false/);
    expect(manifest).toMatch(/readOnlyRootFilesystem:\s*true/);
    expect(manifest).toMatch(/drop:\s*\["ALL"\]/);
  });
});
