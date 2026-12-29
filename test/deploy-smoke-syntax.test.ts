import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const deploy = new URL("../deploy/", import.meta.url);
const shellScripts = readdirSync(deploy, { encoding: "utf8", recursive: true })
  .filter((name) => name.endsWith(".sh"))
  .sort();
/** Python heredocs embedded in smoke.sh: the TTS check and the capture_signal setting read. */
const SMOKE_PY_HEREDOCS = 2;
/** A `python3 - <<'PY' … PY` block in smoke.sh; the first capture is the embedded python body. */
const PY_HEREDOC = /<<'PY'.*\n([\s\S]*?)\nPY\n/g;
/** Compiles stdin as a python module without executing it (for the embedded heredoc bodies). */
const PY_COMPILE_STDIN =
  "import sys; compile(sys.stdin.read(), '<smoke.sh python heredoc>', 'exec')";

function deployPath(name: string): string {
  return fileURLToPath(new URL(name, deploy));
}

/** Runs one parse check; on failure the assertion message carries the command's output. */
function expectPass(label: string, cmd: string, args: string[], input?: string): void {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...(input === undefined ? {} : { input }) });
  expect(r.status, `${label}\n${r.stderr}${r.stdout}`).toBe(0);
}

// Catch syntax errors before an operator runs an installer or a smoke check on a live cluster.
describe("deploy shell scripts", () => {
  it.each(shellScripts)("deploy/%s passes bash -n", (name) => {
    expectPass(`bash -n deploy/${name}`, "bash", ["-n", deployPath(name)]);
  });
});

describe("deploy/base smoke scripts parse", () => {
  it("smoke_api.py compiles under python3", () => {
    expectPass("python3 -m py_compile deploy/base/smoke_api.py", "python3", [
      "-m",
      "py_compile",
      deployPath("base/smoke_api.py"),
    ]);
  });

  it("compiles every python heredoc embedded in smoke.sh", () => {
    const blocks = [...readFileSync(deployPath("base/smoke.sh"), "utf8").matchAll(PY_HEREDOC)].map(
      (m) => m[1] ?? "",
    );
    expect(blocks).toHaveLength(SMOKE_PY_HEREDOCS);
    for (const [i, block] of blocks.entries()) {
      expectPass(
        `python heredoc #${i + 1} in deploy/base/smoke.sh`,
        "python3",
        ["-c", PY_COMPILE_STDIN],
        block,
      );
    }
  });
});
