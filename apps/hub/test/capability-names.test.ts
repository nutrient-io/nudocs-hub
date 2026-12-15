// The capability name pattern exists twice: core's CAPABILITY_NAME_PATTERN (what a version may
// declare and a grant may name, normalizeCapabilities) and a copy in the sandbox package's
// prepare.ts (what prepareArtifactHtml lets into the page's script). The sandbox package imports
// nothing of core, so the copy stays; this test, in the one package that imports both,
// holds the two to the same answers.

import { normalizeCapabilities } from "@artifact-hub/core";
import { prepareArtifactHtml } from "@artifact-hub/sandbox";
import { describe, expect, it } from "vitest";

const accepts = (fn: () => unknown): boolean => {
  try {
    fn();
    return true;
  } catch {
    return false;
  }
};

const NAMES = [
  "state",
  "files",
  "viewer",
  "ai",
  "connector:linear",
  "connector:a",
  "connector:a-b-1",
  `connector:${"a".repeat(64)}`,
  `connector:${"a".repeat(65)}`,
  "connector:",
  "connector:-a",
  "connector:A",
  "connector:a_b",
  "connector:a b",
  "connector",
  "State",
  "state ",
  " state",
  "stat",
  "states",
  "",
  "ai:x",
  "state:x",
  "connector:a:b",
  "connector:é",
  "</script>",
];

describe("the two copies of the capability name pattern", () => {
  it("core's normaliser and the sandbox's prepared page accept the same names", () => {
    const core = NAMES.map((name) => accepts(() => normalizeCapabilities([name])));
    const sandbox = NAMES.map((name) =>
      accepts(() =>
        prepareArtifactHtml("<p>x</p>", {
          mode: "interactive",
          capabilities: [name],
          contentOrigin: "https://abc.content.example",
        }),
      ),
    );
    expect(Object.fromEntries(NAMES.map((n, i) => [n, sandbox[i]]))).toEqual(
      Object.fromEntries(NAMES.map((n, i) => [n, core[i]])),
    );
    // The list has names of both kinds, so equality is not two empty answers.
    expect(core.filter(Boolean)).toHaveLength(8);
  });
});
