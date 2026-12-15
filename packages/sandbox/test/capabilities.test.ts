// Where a capability is effective (docs/ARCHITECTURE.md, Milestone 6, "Where a capability is effective
// "): `capabilityStatus` over made-up facts, every row of the table, and each predicate taken
// out in turn from facts under which `state` is effective.
import { describe, expect, it } from "vitest";
import {
  CAPABILITY_RULES,
  type CapabilityFacts,
  capabilityStatus,
  effectiveCapabilities,
} from "../src/capabilities.js";

/** Facts under which `state` is effective: declared, served, working, interactive, approved. */
const EFFECTIVE: CapabilityFacts = {
  declared: ["state"],
  approved: ["state"],
  dataClass: "working",
  mode: "interactive",
  served: new Set(["state"]),
};

const facts = (over: Partial<CapabilityFacts>): CapabilityFacts => ({ ...EFFECTIVE, ...over });

describe("capabilityStatus: the rows of the table, the first that matches decides", () => {
  it("row 1: not declared by the version is not_declared, whatever else holds", () => {
    expect(capabilityStatus("state", facts({ declared: [] }))).toBe("not_declared");
    expect(capabilityStatus("state", facts({ declared: ["viewer"] }))).toBe("not_declared");
    // Nothing else matters: not served, not allowed, not approved.
    expect(
      capabilityStatus(
        "state",
        facts({ declared: [], served: new Set(), dataClass: "customer", mode: "static", approved: [] }),
      ),
    ).toBe("not_declared");
  });

  it("row 2: declared, and not served or not allowed for the class and mode, is not_effective, approved or not", () => {
    for (const approved of [["state"], []]) {
      expect(capabilityStatus("state", facts({ served: new Set(), approved }))).toBe("not_effective");
      expect(capabilityStatus("state", facts({ dataClass: "confidential", approved }))).toBe("not_effective");
      expect(capabilityStatus("state", facts({ dataClass: "customer", approved }))).toBe("not_effective");
      expect(capabilityStatus("state", facts({ mode: "static", approved }))).toBe("not_effective");
    }
  });

  it("row 3: declared, served and allowed, and not approved, is not_approved", () => {
    expect(capabilityStatus("state", facts({ approved: [] }))).toBe("not_approved");
    expect(capabilityStatus("state", facts({ approved: ["viewer"] }))).toBe("not_approved");
  });

  it("row 4: declared, served, allowed and approved is effective", () => {
    expect(capabilityStatus("state", EFFECTIVE)).toBe("effective");
  });
});

describe("capabilityStatus: each predicate taken out in turn", () => {
  // Each case changes one fact of EFFECTIVE and nothing else; each must move the status off
  // `effective` to the status of the row that predicate belongs to.
  const cases: [string, Partial<CapabilityFacts>, string][] = [
    ["declared", { declared: [] }, "not_declared"],
    ["served", { served: new Set() }, "not_effective"],
    ["the data class", { dataClass: "confidential" }, "not_effective"],
    ["the render mode", { mode: "static" }, "not_effective"],
    ["approved", { approved: [] }, "not_approved"],
  ];
  for (const [what, over, expected] of cases) {
    it(`without ${what}: ${expected}`, () => {
      expect(capabilityStatus("state", facts(over))).toBe(expected);
    });
  }

  it("a confidential item whose owner turned scripts on (interactive) is not_effective (C10)", () => {
    expect(capabilityStatus("state", facts({ dataClass: "confidential", mode: "interactive" }))).toBe(
      "not_effective",
    );
  });
});

describe("CAPABILITY_RULES", () => {
  it("covers state, viewer, files, ai, and connector:* frozen on working items in interactive mode only (D8 option (a))", () => {
    expect(Object.keys(CAPABILITY_RULES)).toEqual(["state", "viewer", "files", "ai", "connector:*"]);
    expect(CAPABILITY_RULES.state).toEqual({ dataClasses: ["working"], modes: ["interactive"] });
    expect(CAPABILITY_RULES.viewer).toEqual({ dataClasses: ["working"], modes: ["interactive"] });
    expect(CAPABILITY_RULES.files).toEqual({ dataClasses: ["working"], modes: ["interactive"] });
    expect(CAPABILITY_RULES.ai).toEqual({ dataClasses: ["working"], modes: ["interactive"] });
    expect(CAPABILITY_RULES["connector:*"]).toEqual({ dataClasses: ["working"], modes: ["interactive"] });
    expect(Object.isFrozen(CAPABILITY_RULES)).toBe(true);
    expect(Object.isFrozen(CAPABILITY_RULES.state)).toBe(true);
    expect(Object.isFrozen(CAPABILITY_RULES.state?.dataClasses)).toBe(true);
    expect(Object.isFrozen(CAPABILITY_RULES.state?.modes)).toBe(true);
    expect(Object.isFrozen(CAPABILITY_RULES.viewer)).toBe(true);
    expect(Object.isFrozen(CAPABILITY_RULES.files)).toBe(true);
    expect(Object.isFrozen(CAPABILITY_RULES.ai)).toBe(true);
    expect(Object.isFrozen(CAPABILITY_RULES["connector:*"])).toBe(true);
    expect(Object.isFrozen(CAPABILITY_RULES["connector:*"]?.dataClasses)).toBe(true);
    expect(Object.isFrozen(CAPABILITY_RULES["connector:*"]?.modes)).toBe(true);
  });

  it("viewer is effective only when declared, served, working, interactive and approved", () => {
    const viewerEffective: CapabilityFacts = {
      declared: ["viewer"],
      approved: ["viewer"],
      dataClass: "working",
      mode: "interactive",
      served: new Set(["viewer"]),
    };
    expect(capabilityStatus("viewer", viewerEffective)).toBe("effective");
    expect(capabilityStatus("viewer", { ...viewerEffective, declared: [] })).toBe("not_declared");
    expect(capabilityStatus("viewer", { ...viewerEffective, served: new Set() })).toBe("not_effective");
    expect(capabilityStatus("viewer", { ...viewerEffective, dataClass: "confidential" })).toBe(
      "not_effective",
    );
    expect(capabilityStatus("viewer", { ...viewerEffective, dataClass: "customer" })).toBe("not_effective");
    expect(capabilityStatus("viewer", { ...viewerEffective, mode: "static" })).toBe("not_effective");
    expect(capabilityStatus("viewer", { ...viewerEffective, approved: [] })).toBe("not_approved");
  });

  it("files is effective only when declared, served, working, interactive and approved", () => {
    const filesEffective: CapabilityFacts = {
      declared: ["files"],
      approved: ["files"],
      dataClass: "working",
      mode: "interactive",
      served: new Set(["files"]),
    };
    expect(capabilityStatus("files", filesEffective)).toBe("effective");
    expect(capabilityStatus("files", { ...filesEffective, declared: [] })).toBe("not_declared");
    expect(capabilityStatus("files", { ...filesEffective, served: new Set() })).toBe("not_effective");
    expect(capabilityStatus("files", { ...filesEffective, dataClass: "confidential" })).toBe("not_effective");
    expect(capabilityStatus("files", { ...filesEffective, dataClass: "customer" })).toBe("not_effective");
    expect(capabilityStatus("files", { ...filesEffective, mode: "static" })).toBe("not_effective");
    expect(capabilityStatus("files", { ...filesEffective, approved: [] })).toBe("not_approved");
  });

  it("ai is effective only for working + interactive + served + approved + declared", () => {
    const aiEffective: CapabilityFacts = {
      declared: ["ai"],
      approved: ["ai"],
      dataClass: "working",
      mode: "interactive",
      served: new Set(["ai"]),
    };
    expect(capabilityStatus("ai", aiEffective)).toBe("effective");
    expect(capabilityStatus("ai", { ...aiEffective, declared: [] })).toBe("not_declared");
    expect(capabilityStatus("ai", { ...aiEffective, approved: [] })).toBe("not_approved");
    expect(capabilityStatus("ai", { ...aiEffective, served: new Set(["state"]) })).toBe("not_effective");
    expect(capabilityStatus("ai", { ...aiEffective, dataClass: "confidential" })).toBe("not_effective");
    expect(capabilityStatus("ai", { ...aiEffective, dataClass: "customer" })).toBe("not_effective");
    expect(capabilityStatus("ai", { ...aiEffective, mode: "static" })).toBe("not_effective");
    // Unapproved confidential/customer/static/unserved stays not_effective, never not_approved.
    expect(capabilityStatus("ai", { ...aiEffective, approved: [], dataClass: "confidential" })).toBe(
      "not_effective",
    );
    expect(capabilityStatus("ai", { ...aiEffective, approved: [], dataClass: "customer" })).toBe(
      "not_effective",
    );
    expect(capabilityStatus("ai", { ...aiEffective, approved: [], mode: "static" })).toBe("not_effective");
    expect(capabilityStatus("ai", { ...aiEffective, approved: [], served: new Set() })).toBe("not_effective");
  });

  it("a name without an entry (or malformed/literal wildcard) is effective nowhere, even declared, served and approved", () => {
    for (const name of [
      "unknown",
      "connector:*",
      "connector:",
      "connector:-bad",
      "connector:LINEAR",
      "connector:a_b",
      `connector:${"a".repeat(65)}`,
      "constructor",
      "toString",
      "__proto__",
    ]) {
      const all = facts({ declared: [name], approved: [name], served: new Set([name]) });
      expect(capabilityStatus(name, all), name).toBe("not_effective");
    }
  });
});

describe("connector:<system> (D8 option a)", () => {
  const LINEAR_EFFECTIVE: CapabilityFacts = {
    declared: ["connector:linear"],
    approved: ["connector:linear"],
    dataClass: "working",
    mode: "interactive",
    served: new Set(["state", "connector:linear"]),
  };
  const linearFacts = (over: Partial<CapabilityFacts>): CapabilityFacts => ({ ...LINEAR_EFFECTIVE, ...over });

  it("connector:linear is effective iff declared, served, working, interactive and approved", () => {
    expect(capabilityStatus("connector:linear", LINEAR_EFFECTIVE)).toBe("effective");
    expect(capabilityStatus("connector:linear", linearFacts({ declared: [] }))).toBe("not_declared");
    expect(capabilityStatus("connector:linear", linearFacts({ served: new Set(["state"]) }))).toBe(
      "not_effective",
    );
    expect(capabilityStatus("connector:linear", linearFacts({ dataClass: "confidential" }))).toBe(
      "not_effective",
    );
    expect(capabilityStatus("connector:linear", linearFacts({ dataClass: "customer" }))).toBe(
      "not_effective",
    );
    expect(capabilityStatus("connector:linear", linearFacts({ mode: "static" }))).toBe("not_effective");
    expect(capabilityStatus("connector:linear", linearFacts({ approved: [] }))).toBe("not_approved");
  });

  it("confidential, customer and static items stay not_effective even when unapproved", () => {
    for (const approved of [["connector:linear"], []]) {
      expect(capabilityStatus("connector:linear", linearFacts({ dataClass: "confidential", approved }))).toBe(
        "not_effective",
      );
      expect(capabilityStatus("connector:linear", linearFacts({ dataClass: "customer", approved }))).toBe(
        "not_effective",
      );
      expect(capabilityStatus("connector:linear", linearFacts({ mode: "static", approved }))).toBe(
        "not_effective",
      );
    }
  });

  it("connector:unregistered stays not_effective when not in served, even declared and approved", () => {
    const unregistered = linearFacts({
      declared: ["connector:unregistered"],
      approved: ["connector:unregistered"],
      served: new Set(["state", "connector:linear"]),
    });
    expect(capabilityStatus("connector:unregistered", unregistered)).toBe("not_effective");
    expect(effectiveCapabilities(unregistered)).toEqual([]);
  });
});

describe("effectiveCapabilities", () => {
  it("lists the declared names whose status is effective, sorted, each once", () => {
    const f = facts({
      declared: ["viewer", "state", "connector:linear", "connector:unregistered", "files", "ai", "state"],
      approved: ["viewer", "state", "connector:linear", "connector:unregistered", "files", "ai"],
      served: new Set(["state", "connector:linear", "viewer", "files", "ai"]),
    });
    expect(effectiveCapabilities(f)).toEqual(["ai", "connector:linear", "files", "state", "viewer"]);
    expect(
      effectiveCapabilities(
        facts({
          declared: ["state", "ai", "connector:linear"],
          approved: ["state", "ai", "connector:linear"],
          served: new Set(["state"]),
        }),
      ),
    ).toEqual(["state"]);
    expect(effectiveCapabilities(facts({ approved: [] }))).toEqual([]);
    expect(effectiveCapabilities(facts({ declared: [] }))).toEqual([]);
  });

  it("a grant for a name the version does not declare makes nothing effective", () => {
    expect(effectiveCapabilities(facts({ declared: [], approved: ["state", "connector:linear"] }))).toEqual(
      [],
    );
  });
});
