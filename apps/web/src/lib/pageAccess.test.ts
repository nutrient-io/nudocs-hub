import { describe, expect, it } from "vitest";
import type { ItemCapabilities } from "../api/types";
import {
  APPROVED,
  APPROVED_EARLIER_NOT_ASKED,
  ASKS_FOR_NOTHING,
  capabilityLabel,
  capabilitySentence,
  NOT_AVAILABLE,
  NOT_AVAILABLE_APPROVED_EARLIER,
  pageAccessLines,
  REVOKE_NOTE,
  WAITING,
} from "./pageAccess";

const STATE = "Save shared data. Everyone who can open this item can read and change it through the page.";

function caps(partial: Partial<ItemCapabilities>): ItemCapabilities {
  return {
    version_id: "ver_1",
    declared: [],
    approved: [],
    effective: [],
    status: {},
    can_approve: true,
    ...partial,
  };
}

/** The lines as the panel asks for them: the item's current version is the one `caps` describes. */
const view = (c: ItemCapabilities) => pageAccessLines(c, "ver_1");

/** The lines without the sentences, for compact assertions. */
const brief = (c: ItemCapabilities) =>
  view(c).lines.map(({ name, state, granted, approve, revoke }) => ({
    name,
    state,
    granted,
    approve,
    revoke,
  }));

describe("the design's words, exactly", () => {
  it("are the sentences of Milestone 6's Screens", () => {
    expect(APPROVED).toBe("Approved");
    expect(WAITING).toBe("Waiting for the owner's approval");
    expect(NOT_AVAILABLE).toBe("Not available for this item");
    expect(NOT_AVAILABLE_APPROVED_EARLIER).toBe("Not available for this item. Approved earlier.");
    expect(APPROVED_EARLIER_NOT_ASKED).toBe("Approved earlier. This version does not ask for it.");
    expect(ASKS_FOR_NOTHING).toBe("This page asks for nothing.");
    expect(REVOKE_NOTE).toBe(
      "Revoking stops the page getting new data. It does not remove what the page already stored.",
    );
    expect(capabilitySentence("state")).toBe(STATE);
  });
});

describe("pageAccessLines", () => {
  it("each status without a grant: the state in words, Approve only on the waiting line", () => {
    expect(
      brief(
        caps({
          declared: ["files", "state", "viewer"],
          status: { files: "not_effective", state: "not_approved", viewer: "not_effective" },
        }),
      ),
    ).toEqual([
      { name: "files", state: NOT_AVAILABLE, granted: false, approve: false, revoke: false },
      { name: "state", state: WAITING, granted: false, approve: true, revoke: false },
      { name: "viewer", state: NOT_AVAILABLE, granted: false, approve: false, revoke: false },
    ]);
  });

  it("each status with a grant: Revoke on every line whose name is approved, whatever its state", () => {
    expect(
      brief(
        caps({
          declared: ["files", "state"],
          approved: ["files", "state"],
          effective: ["state"],
          status: { files: "not_effective", state: "effective" },
        }),
      ),
    ).toEqual([
      { name: "files", state: NOT_AVAILABLE_APPROVED_EARLIER, granted: true, approve: false, revoke: true },
      { name: "state", state: APPROVED, granted: true, approve: false, revoke: true },
    ]);
  });

  it("a grant the version does not declare, after the declared lines, with Revoke", () => {
    expect(brief(caps({ declared: [], approved: ["state"] }))).toEqual([
      { name: "state", state: APPROVED_EARLIER_NOT_ASKED, granted: true, approve: false, revoke: true },
    ]);
    const mixed = view(
      caps({ declared: ["viewer"], approved: ["state"], status: { viewer: "not_effective" } }),
    );
    expect(mixed.lines.map((l) => [l.name, l.state, l.declared])).toEqual([
      ["viewer", NOT_AVAILABLE, true],
      ["state", APPROVED_EARLIER_NOT_ASKED, false],
    ]);
    expect(mixed.empty).toBeNull();
    // Nothing declared, but a grant: the grant's line, and not "asks for nothing".
    expect(view(caps({ declared: [], approved: ["state"] })).empty).toBeNull();
  });

  it("nothing declared and no grant reads 'This page asks for nothing.'", () => {
    const none = view(caps({}));
    expect(none.lines).toEqual([]);
    expect(none.empty).toBe(ASKS_FOR_NOTHING);
    expect(none.revokeNote).toBeNull();
    expect(view(caps({ declared: ["state"], status: { state: "not_effective" } })).empty).toBeNull();
  });

  it("without can_approve there is no button at all, on any line", () => {
    const lines = view(
      caps({
        can_approve: false,
        declared: ["files", "state", "viewer"],
        approved: ["ai", "files", "viewer"],
        status: { files: "not_effective", state: "not_approved", viewer: "not_effective" },
      }),
    ).lines;
    expect(lines.map((l) => l.name)).toEqual(["files", "state", "viewer", "ai"]);
    expect(lines.filter((l) => l.approve || l.revoke)).toEqual([]);
    expect(lines.map((l) => l.state)).toEqual([
      NOT_AVAILABLE_APPROVED_EARLIER,
      WAITING,
      NOT_AVAILABLE_APPROVED_EARLIER,
      APPROVED_EARLIER_NOT_ASKED,
    ]);
  });

  it("Revoke exactly where the name is in approved and can_approve is true; Approve exactly on waiting lines", () => {
    const statuses = ["effective", "not_approved", "not_effective"] as const;
    for (const canApprove of [true, false]) {
      for (const s of statuses) {
        for (const granted of [true, false]) {
          const [line] = view(
            caps({
              can_approve: canApprove,
              declared: ["state"],
              approved: granted ? ["state"] : [],
              status: { state: s },
            }),
          ).lines;
          const label = `${s} granted=${granted} can_approve=${canApprove}`;
          expect(line?.revoke, label).toBe(granted && canApprove);
          expect(line?.approve, label).toBe(s === "not_approved" && canApprove);
          expect(line?.granted, label).toBe(granted);
        }
      }
    }
  });

  it("whether a grant exists comes from approved, apart from the state; nothing is worked out from other fields", () => {
    // effective is the hub's list, never consulted: the state comes from status alone.
    expect(
      brief(caps({ declared: ["state"], effective: ["state"], status: { state: "not_effective" } })),
    ).toEqual([{ name: "state", state: NOT_AVAILABLE, granted: false, approve: false, revoke: false }]);
    // A declared name with no status entry, or one this app does not know, offers no Approve.
    expect(brief(caps({ declared: ["state"], status: {} }))).toEqual([
      { name: "state", state: NOT_AVAILABLE, granted: false, approve: false, revoke: false },
    ]);
    expect(
      brief(
        caps({
          declared: ["state"],
          approved: ["state"],
          status: { state: "something_new" } as unknown as ItemCapabilities["status"],
        }),
      ),
    ).toEqual([
      { name: "state", state: NOT_AVAILABLE_APPROVED_EARLIER, granted: true, approve: false, revoke: true },
    ]);
    // The hub's status for a line is passed on as it came.
    expect(view(caps({ declared: ["state"], status: { state: "not_approved" } })).lines[0]?.status).toBe(
      "not_approved",
    );
    expect(view(caps({ approved: ["state"] })).lines[0]?.status).toBeNull();
  });

  it("the note about revoking shows when, and only when, a Revoke is offered", () => {
    expect(view(caps({ approved: ["state"] })).revokeNote).toBe(REVOKE_NOTE);
    expect(view(caps({ approved: ["state"], can_approve: false })).revokeNote).toBeNull();
    expect(view(caps({ declared: ["state"], status: { state: "not_approved" } })).revokeNote).toBeNull();
  });
});

describe("capabilitySentence", () => {
  it("one plain sentence for every name a version can declare, and one for a name this app does not know", () => {
    expect(capabilitySentence("files")).toBe(
      "Store files. Everyone who can open this item can add and read them through the page.",
    );
    expect(capabilitySentence("viewer")).toBe(
      "See who is viewing. The page can see the name and email of each person who opens this item.",
    );
    expect(capabilitySentence("ai")).toBe(
      "Ask an AI model. The page can send what it is given to a model and show the answer.",
    );
    expect(capabilitySentence("connector:linear")).toBe(
      "Read Linear. The page can read Linear issues and teams through the hub.",
    );
    expect(capabilitySentence("connector:salesforce")).toBe(
      "Reach salesforce. The page can read data from salesforce through the hub.",
    );
    expect(capabilitySentence("connector:")).toBe("This app does not know what this lets the page do.");
    expect(capabilitySentence("telepathy")).toBe("This app does not know what this lets the page do.");
    // The line's sentence is the name's.
    expect(view(caps({ approved: ["state"] })).lines[0]?.sentence).toBe(STATE);
  });

  it("maps known and connector capabilities to plain-English labels while keeping technical keys intact", () => {
    expect(capabilityLabel("state")).toBe("Shared data");
    expect(capabilityLabel("files")).toBe("File storage");
    expect(capabilityLabel("viewer")).toBe("Viewer identity");
    expect(capabilityLabel("ai")).toBe("AI assistant");
    expect(capabilityLabel("connector:linear")).toBe("Linear read access");
    expect(capabilityLabel("connector:github")).toBe("GitHub read access");
    expect(capabilityLabel("connector:salesforce")).toBe("Salesforce read access");
    expect(capabilityLabel("connector:")).toBe("connector:");
    expect(capabilityLabel("telepathy")).toBe("telepathy");
    const line = view(caps({ declared: ["state"], status: { state: "not_approved" } })).lines[0];
    expect(line?.label).toBe("Shared data");
    expect(line?.name).toBe("state");
  });
});

describe("a capabilities object about another version than the item's current one (review round 1, F1)", () => {
  it("is stale: no line, no 'asks for nothing', no note, whatever it declares or grants", () => {
    const old = caps({
      version_id: "ver_1",
      declared: ["state"],
      approved: ["state"],
      effective: ["state"],
      status: { state: "effective" },
    });
    expect(pageAccessLines(old, "ver_2")).toEqual({ stale: true, lines: [], empty: null, revokeNote: null });
    expect(pageAccessLines(caps({ version_id: "ver_1" }), "ver_2")).toEqual({
      stale: true,
      lines: [],
      empty: null,
      revokeNote: null,
    });
    expect(pageAccessLines(caps({ version_id: null, approved: ["state"] }), "ver_1").stale).toBe(true);
  });

  it("is not stale when it names the item's current version", () => {
    const now = pageAccessLines(
      caps({ version_id: "ver_2", declared: ["state"], status: { state: "not_approved" } }),
      "ver_2",
    );
    expect(now.stale).toBe(false);
    expect(now.lines.map((l) => l.state)).toEqual([WAITING]);
    expect(pageAccessLines(caps({ version_id: "ver_2" }), "ver_2")).toEqual({
      stale: false,
      lines: [],
      empty: ASKS_FOR_NOTHING,
      revokeNote: null,
    });
  });
});
