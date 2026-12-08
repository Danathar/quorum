import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * QUORUM_* names read in src/config.ts that deliberately have no README env-table row, each
 * with a one-line reason. The list can only shrink: an entry fails once it gains a row or is no
 * longer read.
 */
const NOT_IN_README: Record<string, string> = {};

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

const configNames = [...new Set(read("src/config.ts").match(/"QUORUM_[A-Z0-9_]+"/g) ?? [])]
  .map((literal) => literal.slice(1, -1))
  .sort();
const readmeRows = new Set(
  [...read("README.md").matchAll(/^\| `(QUORUM_[A-Z0-9_]+)`/gm)].map((m) => m[1]),
);

describe("README env table", () => {
  it("finds the variables src/config.ts reads", () => {
    expect(configNames.length).toBeGreaterThan(0);
  });

  it.each(configNames.filter((name) => !(name in NOT_IN_README)))("has a row for %s", (name) => {
    expect(
      readmeRows.has(name),
      `README.md env table has no row for ${name}, which src/config.ts reads: add a "| \`${name}\` |" row`,
    ).toBe(true);
  });

  it("keeps allowlisted names read and out of the table", () => {
    for (const name of Object.keys(NOT_IN_README)) {
      expect(configNames, `${name} is allowlisted but src/config.ts no longer reads it`).toContain(
        name,
      );
      expect(readmeRows.has(name), `${name} is allowlisted but now has a README row`).toBe(false);
    }
  });
});
