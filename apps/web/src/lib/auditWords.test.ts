import { describe, expect, it } from "vitest";
import type { AuditEvent } from "../api/types";
import { actorWords, describeEvent, reasonWords } from "./auditWords";
import { describeMode, describeReport } from "./report";

const alice = { email: "alice@nutrient.io", name: "Alice" };
const bob = { email: "bob@nutrient.io", name: "Bob" };
const ctx = {
  versionNumbers: new Map([
    ["ver_1", 1],
    ["ver_2", 2],
    ["ver_3", 3],
  ]),
};

function ev(partial: Partial<AuditEvent>): AuditEvent {
  return {
    id: "aud_1",
    at: "2026-11-17T10:00:00.000Z",
    action: "item.open",
    outcome: "allowed",
    reason: null,
    actor: alice,
    agent: null,
    version_id: null,
    detail: {},
    subject: null,
    ...partial,
  };
}

describe("pinned guest links", () => {
  it("describes resumption and a denied attempt", () => {
    const event = ev({ action: "guest.resume", version_id: "ver_2" });
    expect(describeEvent(event, ctx)).toBe("Alice resumed an external guest link for version 2");
    expect(describeEvent({ ...event, outcome: "denied" }, ctx)).toContain("resume an external guest link");
  });
});

describe("PDF markup events", () => {
  it("words the edit session, a save from markup, a discard and the hub ending a working copy", () => {
    expect(
      describeEvent(ev({ action: "item.edit", version_id: "ver_1", detail: { created: true } }), ctx),
    ).toBe("Alice started marking up the PDF from version 1");
    expect(
      describeEvent(ev({ action: "item.edit", version_id: "ver_2", detail: { created: false } }), ctx),
    ).toBe("Alice opened the PDF markup");
    expect(
      describeEvent(
        ev({ action: "item.edit", version_id: "ver_2", detail: { created: false, renewal: true } }),
        ctx,
      ),
    ).toBe("Alice's PDF markup session was renewed");
    expect(
      describeEvent(ev({ action: "version.create", detail: { number: 3, source: "working_copy" } }), ctx),
    ).toBe("Alice saved PDF markup as version 3");
    // Saved over a newer version: what it left out (review of #25).
    expect(
      describeEvent(
        ev({
          action: "version.create",
          detail: {
            number: 4,
            source: "working_copy",
            savedOverVersionId: "ver_3",
            savedOverVersionNumber: 3,
          },
        }),
        ctx,
      ),
    ).toBe("Alice saved PDF markup as version 4 over version 3; version 3's changes are not in it");
    // An older row with only the id copied it from the request, saved over or not: plain wording.
    expect(
      describeEvent(
        ev({
          action: "version.create",
          detail: { number: 4, source: "working_copy", savedOverVersionId: "ver_2" },
        }),
        ctx,
      ),
    ).toBe("Alice saved PDF markup as version 4");
    expect(describeEvent(ev({ action: "working_copy.discard" }), ctx)).toBe(
      "Alice discarded the PDF markup that had not been saved",
    );
    expect(
      describeEvent(ev({ action: "working_copy.end", actor: null, detail: { reason: "rekeyed" } }), ctx),
    ).toBe(
      "The hub ended the PDF markup: someone's access was removed, so it moved to a new document; the markup moved with it, but a change that arrived as the move finished may be missing",
    );
    expect(
      describeEvent(ev({ action: "item.edit", outcome: "denied", reason: "insufficient_role" }), ctx),
    ).toBe("Alice was denied: their role does not allow it (tried to mark up the PDF)");
    expect(reasonWords("agent_cannot_open_docx_grant")).toBe("the Word viewer is for people, not agents");
  });

  it("a re-key the hub could not verify says markup drawn during the move may have been lost (C4)", () => {
    const end = (detail: Record<string, unknown>) =>
      describeEvent(ev({ action: "working_copy.end", actor: null, detail }), ctx);
    expect(end({ reason: "rekeyed", recentMarkupMayBeLost: true })).toBe(
      "The hub ended the PDF markup: someone's access was removed, so it moved to a new document; markup drawn during the move may have been lost",
    );
    expect(end({ reason: "rekeyed", recentMarkupMayBeLost: true })).not.toContain("was kept");
  });

  it("a verified re-key claims only what it checked: a change that reached the old document after its last read may be missing (R30)", () => {
    const end = (detail: Record<string, unknown>) =>
      describeEvent(ev({ action: "working_copy.end", actor: null, detail }), ctx);
    expect(end({ reason: "rekeyed", replacedById: "wc_2", attempts: 1 })).toBe(
      "The hub ended the PDF markup: someone's access was removed, so it moved to a new document; the markup moved with it, but a change that arrived as the move finished may be missing",
    );
    expect(end({ reason: "rekeyed" })).not.toContain("the markup was kept");
    // What the move checks is what had reached the old document, not when a mark was drawn.
    expect(end({ reason: "rekeyed" })).not.toContain("drawn");
  });
});

describe("describeEvent", () => {
  it("names a person, or an agent and the person it acts for", () => {
    expect(actorWords(ev({}))).toBe("Alice");
    expect(actorWords(ev({ agent: { id: "agt_1", name: "claude-code" } }))).toBe(
      "claude-code (agent for Alice)",
    );
    expect(actorWords(ev({ actor: null }))).toBe("The hub");
    expect(actorWords(ev({ actor: { email: "x@nutrient.io", name: "" } }))).toBe("x@nutrient.io");
  });

  it("publish by an agent, with the number from detail", () => {
    const e = ev({
      action: "item.publish",
      agent: { id: "agt_1", name: "claude-code" },
      version_id: "ver_1",
      detail: { number: 1, kind: "html" },
    });
    expect(describeEvent(e, ctx)).toBe("claude-code (agent for Alice) published version 1");
  });

  it("opens take the version number from the version id and say the mode", () => {
    expect(describeEvent(ev({ version_id: "ver_2", detail: { mode: "static" } }), ctx)).toBe(
      "Alice opened version 2 (static view)",
    );
    expect(describeEvent(ev({ actor: bob, version_id: "ver_1", detail: { role: "viewer" } }), ctx)).toBe(
      "Bob opened version 1",
    );
    expect(describeEvent(ev({ version_id: "ver_unknown" }), ctx)).toBe("Alice opened a version");
  });

  it("denials say who, why and what they tried", () => {
    const e = ev({ actor: bob, outcome: "denied", reason: "no_access", version_id: "ver_2" });
    expect(describeEvent(e, ctx)).toBe("Bob was denied: not shared (tried to open version 2)");
    expect(reasonWords("something_new")).toBe("something new");
    expect(reasonWords(null)).toBe("no reason recorded");
  });

  it("words item renames (allowed, unchanged, fallback, and denied)", () => {
    expect(
      describeEvent(
        ev({ action: "item.rename", detail: { from: "Draft Spec", to: "Q4 Architecture Spec" } }),
        ctx,
      ),
    ).toBe("Alice renamed the item from “Draft Spec” to “Q4 Architecture Spec”");
    expect(
      describeEvent(
        ev({
          action: "item.rename",
          agent: { id: "agt_1", name: "claude-code" },
          detail: { from: "Draft", to: "Final" },
        }),
        ctx,
      ),
    ).toBe("claude-code (agent for Alice) renamed the item from “Draft” to “Final”");
    expect(describeEvent(ev({ action: "item.rename", detail: { from: "Same", to: "Same" } }), ctx)).toBe(
      "Alice kept the item title as “Same”",
    );
    expect(describeEvent(ev({ action: "item.rename", detail: {} }), ctx)).toBe("Alice renamed the item");
    expect(
      describeEvent(
        ev({ actor: bob, action: "item.rename", outcome: "denied", reason: "insufficient_role" }),
        ctx,
      ),
    ).toBe("Bob was denied: their role does not allow it (tried to rename the item)");
  });

  it("sharing changes name the person they were about", () => {
    const subject = { type: "user" as const, id: "usr_b", email: bob.email, name: "Bob" };
    expect(
      describeEvent(ev({ action: "grant.set", subject, detail: { before: null, after: "viewer" } }), ctx),
    ).toBe("Alice shared it with Bob as viewer");
    expect(
      describeEvent(ev({ action: "grant.set", subject, detail: { before: "viewer", after: "editor" } }), ctx),
    ).toBe("Alice changed Bob's access from viewer to editor");
    expect(describeEvent(ev({ action: "grant.remove", subject, detail: { before: "viewer" } }), ctx)).toBe(
      "Alice removed Bob's access",
    );
    expect(describeEvent(ev({ action: "grant.remove", subject: undefined }), ctx)).toBe(
      "Alice removed someone's access",
    );
    expect(describeEvent(ev({ action: "user.invite", subject }), ctx)).toBe(
      "Alice invited Bob, who has not signed in yet",
    );
  });

  it("link mode, render mode and restore", () => {
    expect(
      describeEvent(
        ev({
          action: "item.link_mode",
          detail: {
            before: { mode: "restricted", role: null },
            after: { mode: "organisation", role: "viewer" },
          },
        }),
        ctx,
      ),
    ).toBe("Alice let anyone at the organisation with the link open it as viewer");
    expect(
      describeEvent(
        ev({
          action: "item.link_mode",
          detail: {
            before: { mode: "organisation", role: "viewer" },
            after: { mode: "restricted", role: null },
          },
        }),
        ctx,
      ),
    ).toBe("Alice turned off “anyone at the organisation with the link”");
    expect(
      describeEvent(ev({ action: "item.render_mode", detail: { before: false, after: true } }), ctx),
    ).toBe("Alice allowed scripts for this item (interactive view)");
    expect(
      describeEvent(
        ev({ action: "version.restore", version_id: "ver_3", detail: { number: 3, restoredFromNumber: 1 } }),
        ctx,
      ),
    ).toBe("Alice restored version 1 as version 3");
  });

  it("comments: a new thread names its version (from the version id, not detail.number, which is the comment's)", () => {
    const e = ev({
      action: "comment.create",
      version_id: "ver_2",
      detail: { threadId: "thr_1", commentId: "cmt_1", number: 7, newThread: true, reopened: false },
    });
    expect(describeEvent(e, ctx)).toBe("Alice started a thread on version 2 (comment 7)");
    expect(describeEvent({ ...e, version_id: null }, ctx)).toBe("Alice started a thread (comment 7)");
  });

  it("comments: replies, a reply that reopened, and an agent replying for a person", () => {
    const reply = ev({ action: "comment.create", detail: { number: 3, newThread: false, reopened: false } });
    expect(describeEvent(reply, ctx)).toBe("Alice replied (comment 3)");
    expect(describeEvent({ ...reply, detail: { number: 4, newThread: false, reopened: true } }, ctx)).toBe(
      "Alice replied and reopened a thread (comment 4)",
    );
    expect(describeEvent({ ...reply, agent: { id: "agt_1", name: "claude-code" } }, ctx)).toBe(
      "claude-code (agent for Alice) replied (comment 3)",
    );
  });

  it("comments: resolve and reopen, including the no-change case", () => {
    expect(describeEvent(ev({ action: "comment.resolve", detail: { changed: true } }), ctx)).toBe(
      "Alice resolved a thread",
    );
    expect(describeEvent(ev({ action: "comment.resolve", detail: { changed: false } }), ctx)).toBe(
      "Alice resolved a thread that was already resolved",
    );
    expect(describeEvent(ev({ action: "comment.reopen", detail: { changed: true } }), ctx)).toBe(
      "Alice reopened a thread",
    );
    expect(describeEvent(ev({ action: "comment.reopen", detail: { changed: false } }), ctx)).toBe(
      "Alice reopened a thread that was already open",
    );
  });

  it("comments: delete by the author, by the owner, and again", () => {
    const del = ev({ action: "comment.delete", detail: { number: 2, changed: true, as: "author" } });
    expect(describeEvent(del, ctx)).toBe("Alice deleted their comment 2");
    expect(describeEvent({ ...del, detail: { number: 2, changed: true, as: "owner" } }, ctx)).toBe(
      "Alice deleted comment 2 as the owner",
    );
    expect(describeEvent({ ...del, detail: { number: 2, changed: false, as: "author" } }, ctx)).toBe(
      "Alice deleted comment 2, which was already deleted",
    );
    // Deleting a thread's first comment also removed the thread's quoted passage.
    const first = { number: 1, changed: true, quoteRemoved: true };
    expect(describeEvent({ ...del, detail: { ...first, as: "author" } }, ctx)).toBe(
      "Alice deleted their comment 1 and the thread's quoted passage",
    );
    expect(describeEvent({ ...del, detail: { ...first, as: "owner" } }, ctx)).toBe(
      "Alice deleted comment 1 and the thread's quoted passage as the owner",
    );
    expect(
      describeEvent(
        { ...del, detail: { number: 1, changed: false, as: "author", quoteRemoved: false } },
        ctx,
      ),
    ).toBe("Alice deleted comment 1, which was already deleted");
  });

  it("comments: reading and waiting, with counts", () => {
    expect(describeEvent(ev({ action: "comment.list", detail: { status: "all", threads: 1 } }), ctx)).toBe(
      "Alice read the comments (1 thread)",
    );
    expect(
      describeEvent(
        ev({
          action: "comment.wait",
          agent: { id: "agt_1", name: "claude-code" },
          detail: { threads: 2, comments: 3, cursor: 5, since: null },
        }),
        ctx,
      ),
    ).toBe("claude-code (agent for Alice) waited for comments and got 2 threads with 3 comments");
  });

  it("comments: denials say what was tried, including deleting someone else's comment", () => {
    expect(
      describeEvent(
        ev({ actor: bob, action: "comment.delete", outcome: "denied", reason: "not_author" }),
        ctx,
      ),
    ).toBe(
      "Bob was denied: only the comment's author or the item's owner may delete it (tried to delete a comment)",
    );
    expect(
      describeEvent(
        ev({ actor: bob, action: "comment.create", outcome: "denied", reason: "insufficient_role" }),
        ctx,
      ),
    ).toBe("Bob was denied: their role does not allow it (tried to comment)");
    for (const [action, words] of [
      ["comment.resolve", "resolve a thread"],
      ["comment.reopen", "reopen a thread"],
      ["comment.list", "read the comments"],
      ["comment.wait", "wait for comments"],
      ["comment.activity", "check for new comments"],
    ] as const) {
      expect(describeEvent(ev({ action, outcome: "denied", reason: "no_access" }), ctx)).toBe(
        `Alice was denied: not shared (tried to ${words})`,
      );
    }
  });

  it("Slack unfurls: what the card showed, and why it was restricted, without saying the poster was denied", () => {
    expect(describeEvent(ev({ action: "slack.unfurl", detail: { slack_channel: "C1" } }), ctx)).toBe(
      "Alice posted its link in Slack; the card showed its title",
    );
    expect(
      describeEvent(
        ev({ action: "slack.unfurl", actor: null, outcome: "denied", reason: "audience_no_access" }),
        ctx,
      ),
    ).toBe(
      "Someone posted its link in Slack; the card showed only “restricted” (someone in the conversation cannot open it)",
    );
    expect(
      describeEvent(ev({ action: "slack.unfurl", outcome: "denied", reason: "data_class" }), ctx),
    ).not.toContain("denied");
  });

  it("an unknown action still produces a line", () => {
    expect(describeEvent(ev({ action: "item.future" }), ctx)).toBe("Alice: item.future");
  });
});

describe("describeReport and describeMode", () => {
  const zero = {
    scripts: 0,
    links: 0,
    metaHttpEquiv: 0,
    base: 0,
    frames: 0,
    plugins: 0,
    eventHandlers: 0,
    pings: 0,
    neutralisedLinks: 0,
    hrefAnimations: 0,
  };

  it("is null when nothing was removed", () => {
    expect(describeReport(zero)).toBeNull();
    expect(describeReport(null)).toBeNull();
  });

  it("lists what was removed, with plurals, and the unclickable links", () => {
    expect(describeReport({ ...zero, scripts: 2, links: 3 })).toBe(
      "Removed 2 scripts and 3 external resource links.",
    );
    expect(describeReport({ ...zero, scripts: 1, eventHandlers: 1, frames: 2, neutralisedLinks: 1 })).toBe(
      "Removed 1 script, 1 event handler and 2 frames. Web links open in a new tab.",
    );
  });

  it("says which mode is in effect and why", () => {
    expect(describeMode("static", "confidential", false)).toBe(
      "Static view: scripts are turned off for confidential items.",
    );
    expect(describeMode("interactive", "working", false)).toMatch(/^Interactive view/);
    expect(describeMode("interactive", "confidential", true)).toMatch(/owner allowed scripts/);
    expect(describeMode("static", "customer", false)).toMatch(/customer data/);
  });
});

describe("version.compare (C6)", () => {
  it("an allowed comparison names both versions, and says two versions when a number is not known", () => {
    expect(
      describeEvent(
        ev({
          action: "version.compare",
          version_id: "ver_3",
          detail: { fromVersionId: "ver_2", toVersionId: "ver_3" },
        }),
        ctx,
      ),
    ).toBe("Alice compared version 2 with version 3");
    expect(
      describeEvent(
        ev({
          action: "version.compare",
          version_id: "ver_9",
          detail: { fromVersionId: "ver_2", toVersionId: "ver_9" },
        }),
        ctx,
      ),
    ).toBe("Alice compared two versions");
    expect(describeEvent(ev({ action: "version.compare", detail: {} }), ctx)).toBe(
      "Alice compared two versions",
    );
  });

  it("a comparison with a side that could not be read says so, and does not say it compared (R33)", () => {
    const compare = (detail: Record<string, unknown>) =>
      describeEvent(ev({ action: "version.compare", version_id: "ver_2", detail }), ctx);
    const v = { fromVersionId: "ver_1", toVersionId: "ver_2" };
    expect(compare({ ...v, fromSource: "not_recorded", toSource: "saved" })).toBe(
      "Alice tried to compare version 1 with version 2; the markup of version 1 was not recorded",
    );
    expect(compare({ ...v, fromSource: "viewer_copy", toSource: "unavailable" })).toBe(
      "Alice tried to compare version 1 with version 2; the markup of version 2 could not be read",
    );
    expect(compare({ ...v, fromSource: "not_recorded", toSource: "not_recorded" })).toBe(
      "Alice tried to compare version 1 with version 2; the markup of version 1 and version 2 was not recorded",
    );
    expect(compare({ ...v, fromSource: "not_recorded", toSource: "unavailable" })).toBe(
      "Alice tried to compare version 1 with version 2; the markup of version 1 was not recorded and the markup of version 2 could not be read",
    );
    // A version compared with itself is one side.
    expect(
      compare({
        fromVersionId: "ver_1",
        toVersionId: "ver_1",
        fromSource: "unavailable",
        toSource: "unavailable",
      }),
    ).toBe("Alice tried to compare version 1 with version 1; the markup of version 1 could not be read");
    // Numbers this page does not know: no guess.
    const unknown = { fromVersionId: "ver_1", toVersionId: "ver_9" };
    expect(compare({ ...unknown, fromSource: "saved", toSource: "not_recorded" })).toBe(
      "Alice tried to compare two versions; the markup of one of them was not recorded",
    );
    expect(compare({ ...unknown, fromSource: "unavailable", toSource: "unavailable" })).toBe(
      "Alice tried to compare two versions; the markup of both could not be read",
    );
    expect(compare({ ...unknown, fromSource: "not_recorded", toSource: "unavailable" })).toBe(
      "Alice tried to compare two versions; the markup of one was not recorded and the markup of the other could not be read",
    );
    // Both sides read: compared, as before.
    expect(compare({ ...v, fromSource: "working_copy", toSource: "saved" })).toBe(
      "Alice compared version 1 with version 2",
    );
  });

  it("a version compared with itself whose number the page does not know is one version, not two (R33, review 3)", () => {
    const compare = (detail: Record<string, unknown>) =>
      describeEvent(ev({ action: "version.compare", version_id: "ver_9", detail }), ctx);
    // Equal ids absent from the version map.
    const itself = { fromVersionId: "ver_9", toVersionId: "ver_9" };
    expect(compare({ ...itself, fromSource: "not_recorded", toSource: "not_recorded" })).toBe(
      "Alice tried to compare a version with itself; its markup was not recorded",
    );
    expect(compare({ ...itself, fromSource: "unavailable", toSource: "unavailable" })).toBe(
      "Alice tried to compare a version with itself; its markup could not be read",
    );
    expect(compare({ ...itself, fromSource: "saved", toSource: "saved" })).toBe(
      "Alice compared a version with itself",
    );
    // Its number known: named, once.
    expect(
      compare({
        fromVersionId: "ver_2",
        toVersionId: "ver_2",
        fromSource: "not_recorded",
        toSource: "not_recorded",
      }),
    ).toBe("Alice tried to compare version 2 with version 2; the markup of version 2 was not recorded");
  });
});

describe("page access (Milestone 6, H9)", () => {
  const caps = (detail: Record<string, unknown>) =>
    describeEvent(ev({ action: "item.capabilities", version_id: "ver_2", detail }), ctx);

  it("an approval, a revocation and both at once name the capabilities and what is approved after", () => {
    expect(caps({ approved: ["state"], revoked: [], after: ["state"] })).toBe(
      "Alice approved “state” for the page; approved now: “state”",
    );
    expect(caps({ approved: [], revoked: ["state"], after: [] })).toBe(
      "Alice revoked “state” for the page; nothing is approved now",
    );
    expect(caps({ approved: ["files", "state"], revoked: ["viewer"], after: ["files", "state"] })).toBe(
      "Alice approved “files” and “state” and revoked “viewer” for the page; approved now: “files” and “state”",
    );
    expect(caps({ approved: ["ai", "files", "state"], revoked: [], after: ["ai", "files", "state"] })).toBe(
      "Alice approved “ai”, “files” and “state” for the page; approved now: “ai”, “files” and “state”",
    );
  });

  it("a call that changed nothing says so (the hub writes a row for it too)", () => {
    expect(caps({ approved: [], revoked: [], after: ["state"] })).toBe(
      "Alice asked to change the page's access, which was already as asked; approved now: “state”",
    );
    expect(caps({ approved: [], revoked: [], after: [] })).toBe(
      "Alice asked to change the page's access, which was already as asked; nothing is approved now",
    );
  });

  it("a detail without lists (or with other members) never throws and makes no claim about what is approved", () => {
    expect(caps({})).toBe("Alice asked to change the page's access, which was already as asked");
    expect(caps({ approved: "state", revoked: [1], after: null })).toBe(
      "Alice asked to change the page's access, which was already as asked",
    );
  });

  it("the three refusals: an agent token, no access, not the owner", () => {
    const denied = (reason: string, agent: AuditEvent["agent"] = null) =>
      describeEvent(ev({ action: "item.capabilities", outcome: "denied", reason, agent }), ctx);
    expect(denied("owner_in_person_only", { id: "agt_1", name: "claude-code" })).toBe(
      "claude-code (agent for Alice) was denied: only the owner, in person, may do this (tried to change the page's access)",
    );
    expect(denied("no_access")).toBe("Alice was denied: not shared (tried to change the page's access)");
    expect(denied("not_owner")).toBe(
      "Alice was denied: only the owner may do this (tried to change the page's access)",
    );
  });

  it("a bridge call refused for access or a capability (bridge.call, denied only)", () => {
    const refused = (reason: string, method: unknown = "state.set") =>
      describeEvent(
        ev({
          action: "bridge.call",
          outcome: "denied",
          reason,
          detail: { method, code: reason, renderId: "aud_1" },
        }),
        ctx,
      );
    expect(refused("not_approved")).toBe(
      "Alice was denied: the owner has not approved it (tried to use “state.set” from the page)",
    );
    expect(refused("not_declared", "state.get")).toBe(
      "Alice was denied: this version of the page does not ask for it (tried to use “state.get” from the page)",
    );
    expect(refused("not_effective")).toBe(
      "Alice was denied: it is not available for this item (tried to use “state.set” from the page)",
    );
    expect(refused("no_access")).toBe(
      "Alice was denied: not shared (tried to use “state.set” from the page)",
    );
    expect(refused("not_approved", "<b>x</b>")).toBe(
      "Alice was denied: the owner has not approved it (tried to use something from the page)",
    );
  });

  it("the sweep's row has no actor and counts the approvals a deleted item still had", () => {
    const purge = (detail: Record<string, unknown>) =>
      describeEvent(ev({ action: "artifact.purge", actor: null, detail }), ctx);
    expect(purge({ counts: { capabilityGrants: 2 } })).toBe(
      "The hub removed 2 page approvals the deleted item still had",
    );
    expect(purge({ counts: { capabilityGrants: 1 } })).toBe(
      "The hub removed 1 page approval the deleted item still had",
    );
    expect(purge({})).toBe("The hub removed page data the deleted item still had");
  });

  it("a deletion that removed the item's approvals says how many", () => {
    expect(describeEvent(ev({ action: "item.delete", detail: { capabilityGrantsRemoved: 1 } }), ctx)).toBe(
      "Alice deleted the item and 1 page approval",
    );
    expect(describeEvent(ev({ action: "item.delete", detail: {} }), ctx)).toBe("Alice deleted the item");
  });

  it("a deletion and a sweep that removed shared state say how many keys", () => {
    expect(
      describeEvent(
        ev({ action: "item.delete", detail: { capabilityGrantsRemoved: 1, stateKeysRemoved: 3 } }),
        ctx,
      ),
    ).toBe("Alice deleted the item and 1 page approval and 3 keys of shared data");
    expect(describeEvent(ev({ action: "item.delete", detail: { stateKeysRemoved: 1 } }), ctx)).toBe(
      "Alice deleted the item and 1 key of shared data",
    );
    const purge = (detail: Record<string, unknown>) =>
      describeEvent(ev({ action: "artifact.purge", actor: null, detail }), ctx);
    expect(purge({ counts: { stateKeys: 2, stateRevisions: 1 } })).toBe(
      "The hub removed 2 keys of shared data the deleted item still had",
    );
    expect(purge({ counts: { stateRevisions: 1 } })).toBe(
      "The hub removed page data the deleted item still had",
    );
  });

  it("a state write names the kind of write, never a key or a value (artifact_state.write)", () => {
    const write = (method: unknown) =>
      describeEvent(
        ev({ action: "artifact_state.write", detail: { method, bytes: 12, renderId: "aud_1" } }),
        ctx,
      );
    expect(write("state.set")).toBe("Alice saved shared data through the page");
    expect(write("state.incr")).toBe("Alice added to a count in the page's shared data");
    expect(write("state.delete")).toBe("Alice removed shared data through the page");
    expect(write("state.other")).toBe("Alice changed the page's shared data");
  });

  it("an allowed viewer read states that the page read the viewer's name and email (bridge.viewer_read)", () => {
    expect(
      describeEvent(
        ev({
          action: "bridge.viewer_read",
          actor: bob,
          detail: { method: "viewer.get", renderId: "aud_9" },
        }),
        ctx,
      ),
    ).toBe("The page read Bob's name and email");
    expect(
      describeEvent(
        ev({
          action: "bridge.viewer_read",
          actor: null,
          detail: { method: "viewer.get", renderId: "aud_9" },
        }),
        ctx,
      ),
    ).toBe("The page read a viewer's name and email");
    // Denied viewer.get uses bridge.call wording.
    expect(
      describeEvent(
        ev({
          action: "bridge.call",
          outcome: "denied",
          reason: "not_approved",
          actor: bob,
          detail: { method: "viewer.get", code: "not_approved", renderId: "aud_9" },
        }),
        ctx,
      ),
    ).toBe("Bob was denied: the owner has not approved it (tried to use “viewer.get” from the page)");
  });

  it("an AI model call names the actor, model and token count only, never prompt text or secrets (bridge.ai_call)", () => {
    const aiCall = (detail: Record<string, unknown>, actor = alice) =>
      describeEvent(ev({ action: "bridge.ai_call", actor, detail }), ctx);
    expect(
      aiCall({
        method: "ai.ask",
        model: "nutrient-m",
        promptTokens: 12,
        completionTokens: 34,
        totalTokens: 46,
        renderId: "aud_1",
      }),
    ).toBe("Alice asked the AI model “nutrient-m” through the page (46 tokens)");
    expect(aiCall({ model: "nutrient-s", totalTokens: 1 }, bob)).toBe(
      "Bob asked the AI model “nutrient-s” through the page (1 token)",
    );
    expect(aiCall({ model: "nutrient-l" })).toBe("Alice asked the AI model “nutrient-l” through the page");
    const model100 = "m".repeat(100);
    expect(aiCall({ model: model100, totalTokens: 5 })).toBe(
      `Alice asked the AI model “${model100}” through the page (5 tokens)`,
    );
    expect(aiCall({ model: "m".repeat(101), totalTokens: 5 })).toBe(
      "Alice asked an AI model through the page (5 tokens)",
    );
    expect(aiCall({ totalTokens: 0 })).toBe("Alice asked an AI model through the page (0 tokens)");
    expect(aiCall({})).toBe("Alice asked an AI model through the page");
    // Malformed model names, non-integer/negative token counts, and any unexpected text fields are ignored safely.
    const unsafe = aiCall({
      model: "<script>alert(1)</script>",
      totalTokens: -5,
      prompt: "secret user prompt",
      text: "secret model output",
      apiKey: "dws_ai_secret_123456",
    });
    expect(unsafe).toBe("Alice asked an AI model through the page");
    expect(unsafe).not.toContain("secret");
    expect(unsafe).not.toContain("dws_ai_");
    expect(unsafe).not.toContain("script");
    expect(aiCall({ model: "nutrient-m", totalTokens: 12.5 })).toBe(
      "Alice asked the AI model “nutrient-m” through the page",
    );
    // Denied ai.ask calls use bridge.call, and a denied bridge.ai_call also renders cleanly.
    expect(
      describeEvent(
        ev({
          action: "bridge.call",
          outcome: "denied",
          reason: "not_approved",
          detail: { method: "ai.ask", code: "not_approved", renderId: "aud_1" },
        }),
        ctx,
      ),
    ).toBe("Alice was denied: the owner has not approved it (tried to use “ai.ask” from the page)");
    expect(
      describeEvent(ev({ action: "bridge.ai_call", outcome: "denied", reason: "not_approved" }), ctx),
    ).toBe("Alice was denied: the owner has not approved it (tried to ask an AI model from the page)");
  });

  it("a connector read names only system, operation and result count, never queries, identifiers, titles or secrets (bridge.connector_read)", () => {
    const read = (detail: Record<string, unknown>) =>
      describeEvent(ev({ action: "bridge.connector_read", detail }), ctx);

    expect(
      read({
        system: "linear",
        operation: "issue",
        resultCount: 1,
        method: "linear.issue",
        renderId: "aud_1",
      }),
    ).toBe("Alice read an issue from Linear through the page");
    expect(
      read({
        system: "linear",
        operation: "issue",
        resultCount: 0,
        method: "linear.issue",
        renderId: "aud_1",
      }),
    ).toBe("Alice checked an issue in Linear through the page (not found)");
    expect(read({ system: "linear", operation: "issue" })).toBe(
      "Alice read an issue from Linear through the page",
    );

    expect(read({ system: "linear", operation: "issues", resultCount: 0 })).toBe(
      "Alice read issues from Linear through the page (0 issues)",
    );
    expect(read({ system: "linear", operation: "issues", resultCount: 1 })).toBe(
      "Alice read issues from Linear through the page (1 issue)",
    );
    expect(read({ system: "linear", operation: "issues", resultCount: 4 })).toBe(
      "Alice read issues from Linear through the page (4 issues)",
    );
    expect(read({ system: "linear", operation: "issues" })).toBe(
      "Alice read issues from Linear through the page",
    );

    expect(read({ system: "linear", operation: "teams", resultCount: 1 })).toBe(
      "Alice listed teams from Linear through the page (1 team)",
    );
    expect(read({ system: "linear", operation: "teams", resultCount: 3 })).toBe(
      "Alice listed teams from Linear through the page (3 teams)",
    );
    expect(read({ system: "linear", operation: "teams" })).toBe(
      "Alice listed teams from Linear through the page",
    );

    // Fallbacks: unknown operation, future valid connector system, malformed/missing system, negative/non-int count.
    expect(read({ system: "linear", operation: "custom", resultCount: 2 })).toBe(
      "Alice read data from Linear through the page (2 results)",
    );
    expect(read({ system: "linear", operation: "custom", resultCount: -1 })).toBe(
      "Alice read data from Linear through the page",
    );
    expect(read({ system: "github", operation: "issues", resultCount: 2 })).toBe(
      "Alice read issues from GitHub through the page (2 issues)",
    );
    expect(read({ system: "github", operation: "pull", resultCount: 1 })).toBe(
      "Alice read a pull request from GitHub through the page",
    );
    expect(read({ system: "github", operation: "pulls", resultCount: 3 })).toBe(
      "Alice read pull requests from GitHub through the page (3 pull requests)",
    );
    expect(read({ system: "github", operation: "runs", resultCount: 4 })).toBe(
      "Alice read workflow runs from GitHub through the page (4 runs)",
    );
    expect(read({ system: "notion", operation: "issues", resultCount: 2 })).toBe(
      "Alice read issues from “notion” through the page (2 issues)",
    );
    expect(read({ system: "<script>alert(1)</script>", operation: "other" })).toBe(
      "Alice read data from an external connector through the page",
    );
    expect(read({})).toBe("Alice read data from an external connector through the page");

    // Extra unexpected fields (query, identifier, title, credentials) are ignored completely.
    const withExtras = read({
      system: "linear",
      operation: "issues",
      resultCount: 2,
      query: "SECRET roadmap",
      identifier: "SECRET-42",
      title: "Confidential roadmap",
      token: "lin_api_SecretTokenValue",
    });
    expect(withExtras).toBe("Alice read issues from Linear through the page (2 issues)");
    expect(withExtras).not.toContain("SECRET");
    expect(withExtras).not.toContain("Confidential");
    expect(withExtras).not.toContain("lin_api_");

    // Denied connector bridge call uses the existing bridge.call attempt wording.
    expect(
      describeEvent(
        ev({
          action: "bridge.call",
          outcome: "denied",
          reason: "not_approved",
          detail: { method: "linear.issue", code: "not_approved", renderId: "aud_1" },
        }),
        ctx,
      ),
    ).toBe("Alice was denied: the owner has not approved it (tried to use “linear.issue” from the page)");
  });

  it("stored file events (artifact_file.add, read, delete, list) and file deletion counts", () => {
    expect(
      describeEvent(
        ev({
          action: "artifact_file.add",
          detail: {
            fileId: "af_1",
            name: "chart.png",
            mediaType: "image/png",
            size: 42,
            method: "files.add",
          },
        }),
        ctx,
      ),
    ).toBe("Alice saved file “chart.png” through the page");
    expect(describeEvent(ev({ action: "artifact_file.add", detail: {} }), ctx)).toBe(
      "Alice saved a file through the page",
    );

    expect(
      describeEvent(
        ev({
          action: "artifact_file.read",
          actor: bob,
          detail: { fileId: "af_1", name: "chart.png", size: 42, method: "files.get", renderId: "aud_1" },
        }),
        ctx,
      ),
    ).toBe("Bob read file “chart.png” through the page");
    expect(
      describeEvent(
        ev({
          action: "artifact_file.read",
          actor: bob,
          detail: { fileId: "af_1", name: "chart.png", size: 42, source: "files_tab" },
        }),
        ctx,
      ),
    ).toBe("Bob downloaded file “chart.png”");
    expect(describeEvent(ev({ action: "artifact_file.read", detail: { source: "files_tab" } }), ctx)).toBe(
      "Alice downloaded a file",
    );

    expect(
      describeEvent(
        ev({
          action: "artifact_file.delete",
          detail: { fileId: "af_1", name: "chart.png", size: 42, blobPurged: true },
        }),
        ctx,
      ),
    ).toBe("Alice deleted file “chart.png”");
    expect(describeEvent(ev({ action: "artifact_file.delete", detail: {} }), ctx)).toBe(
      "Alice deleted a file",
    );

    // Denials for all four artifact_file.* actions
    expect(
      describeEvent(
        ev({ actor: bob, action: "artifact_file.list", outcome: "denied", reason: "insufficient_role" }),
        ctx,
      ),
    ).toBe("Bob was denied: their role does not allow it (tried to list the files)");
    expect(
      describeEvent(
        ev({ actor: bob, action: "artifact_file.read", outcome: "denied", reason: "insufficient_role" }),
        ctx,
      ),
    ).toBe("Bob was denied: their role does not allow it (tried to download a file)");
    expect(
      describeEvent(
        ev({
          actor: bob,
          action: "artifact_file.read",
          outcome: "denied",
          reason: "no_access",
          detail: { method: "files.get" },
        }),
        ctx,
      ),
    ).toBe("Bob was denied: not shared (tried to read a file through the page)");
    expect(
      describeEvent(
        ev({
          action: "artifact_file.delete",
          outcome: "denied",
          reason: "person_only",
          agent: { id: "agt_1", name: "claude-code" },
        }),
        ctx,
      ),
    ).toBe(
      "claude-code (agent for Alice) was denied: only a person, in person, may do this (tried to delete a file)",
    );
    expect(
      describeEvent(
        ev({ actor: bob, action: "artifact_file.add", outcome: "denied", reason: "no_access" }),
        ctx,
      ),
    ).toBe("Bob was denied: not shared (tried to save a file through the page)");

    // Deletion and purge counts including stored files
    expect(
      describeEvent(
        ev({
          action: "item.delete",
          detail: { capabilityGrantsRemoved: 1, stateKeysRemoved: 2, filesDeleted: 3 },
        }),
        ctx,
      ),
    ).toBe("Alice deleted the item and 1 page approval, 2 keys of shared data and 3 stored files");
    expect(describeEvent(ev({ action: "item.delete", detail: { filesDeleted: 1 } }), ctx)).toBe(
      "Alice deleted the item and 1 stored file",
    );
    expect(
      describeEvent(
        ev({ action: "artifact.purge", actor: null, detail: { counts: { files: 2, fileRevisions: 1 } } }),
        ctx,
      ),
    ).toBe("The hub removed 2 stored files the deleted item still had");
  });
});

describe("DOCX editing events (Milestone 5, Section 9.10)", () => {
  const bobSubject = { type: "user" as const, id: "usr_b", email: bob.email, name: "Bob" };

  it("words docx_edit.start for fresh, taken_over, and broken sessions", () => {
    expect(
      describeEvent(
        ev({
          action: "docx_edit.start",
          version_id: "ver_1",
          detail: { leaseId: "dxl_1", baseVersionId: "ver_1" },
        }),
        ctx,
      ),
    ).toBe("Alice started editing the Word document from version 1");
    expect(
      describeEvent(
        ev({
          action: "docx_edit.start",
          version_id: "ver_2",
          detail: { leaseId: "dxl_2", baseVersionId: "ver_2", replacedReason: "taken_over" },
        }),
        ctx,
      ),
    ).toBe("Alice took over editing the Word document from version 2");
    expect(
      describeEvent(
        ev({
          action: "docx_edit.start",
          version_id: "ver_2",
          detail: { leaseId: "dxl_3", baseVersionId: "ver_2", replacedReason: "broken" },
        }),
        ctx,
      ),
    ).toBe("Alice broke the edit lock and started editing the Word document from version 2");
  });

  it("words all six docx_edit.end reasons and names subjectWords(e.subject) when holder differs from actor", () => {
    expect(
      describeEvent(
        ev({
          action: "docx_edit.end",
          version_id: "ver_2",
          detail: { reason: "finished", versionId: "ver_2" },
        }),
        ctx,
      ),
    ).toBe("Alice finished editing the Word document (saved as version 2)");
    expect(
      describeEvent(
        ev({
          action: "docx_edit.end",
          version_id: null,
          detail: { reason: "finished", versionId: null },
        }),
        ctx,
      ),
    ).toBe("Alice finished editing the Word document (no changes saved)");
    expect(
      describeEvent(
        ev({
          action: "docx_edit.end",
          actor: null,
          subject: bobSubject,
          version_id: "ver_2",
          detail: { reason: "expired", versionId: "ver_2" },
        }),
        ctx,
      ),
    ).toBe("The hub ended Bob's Word editing session after the lease expired (saved as version 2)");
    expect(
      describeEvent(
        ev({
          action: "docx_edit.end",
          version_id: null,
          detail: { reason: "taken_over", versionId: null },
        }),
        ctx,
      ),
    ).toBe("Alice took over their Word editing session from another tab (no changes saved)");
    expect(
      describeEvent(
        ev({
          action: "docx_edit.end",
          subject: bobSubject,
          version_id: "ver_3",
          detail: { reason: "broken", versionId: "ver_3" },
        }),
        ctx,
      ),
    ).toBe("Alice broke Bob's Word edit lock (saved as version 3)");
    expect(
      describeEvent(
        ev({
          action: "docx_edit.end",
          subject: bobSubject,
          version_id: "ver_2",
          detail: { reason: "access_lost", versionId: "ver_2" },
        }),
        ctx,
      ),
    ).toBe(
      "Alice ended Bob's Word editing session after their editing access was removed (saved as version 2)",
    );
    expect(
      describeEvent(
        ev({
          action: "docx_edit.end",
          subject: bobSubject,
          version_id: null,
          detail: { reason: "item_deleted", versionId: null },
        }),
        ctx,
      ),
    ).toBe("Alice ended Bob's Word editing session because the item was deleted");
    expect(
      describeEvent(
        ev({
          action: "docx_edit.end",
          actor: null,
          version_id: "ver_99",
          detail: { reason: "expired", versionId: "ver_99" },
        }),
        ctx,
      ),
    ).toBe("The hub ended a Word editing session after the lease expired (saved a new version)");
  });

  it("words docx_edit.purge with and without lock counts", () => {
    expect(
      describeEvent(ev({ action: "docx_edit.purge", actor: null, detail: { locksDeleted: 2 } }), ctx),
    ).toBe("The hub removed 2 Word edit locks the deleted item still had");
    expect(
      describeEvent(ev({ action: "docx_edit.purge", actor: null, detail: { locksDeleted: 1 } }), ctx),
    ).toBe("The hub removed 1 Word edit lock the deleted item still had");
    expect(describeEvent(ev({ action: "docx_edit.purge", actor: null, detail: {} }), ctx)).toBe(
      "The hub removed Word edit data the deleted item still had",
    );
  });

  it("words version.create with source docx_edit, including overVersion with known vs unknown overVersionId", () => {
    expect(
      describeEvent(
        ev({
          action: "version.create",
          version_id: "ver_2",
          detail: { number: 2, source: "docx_edit" },
        }),
        ctx,
      ),
    ).toBe("Alice saved Word edits as version 2");
    expect(
      describeEvent(
        ev({
          action: "version.create",
          version_id: "ver_3",
          detail: { number: 3, source: "docx_edit", overVersion: true, overVersionId: "ver_2" },
        }),
        ctx,
      ),
    ).toBe("Alice saved Word edits as version 3 over version 2");
    expect(
      describeEvent(
        ev({
          action: "version.create",
          version_id: "ver_3",
          detail: { number: 3, source: "docx_edit", overVersion: true, overVersionId: "ver_missing" },
        }),
        ctx,
      ),
    ).toBe("Alice saved Word edits as version 3 over a newer version");
  });

  it("words denials for docx_edit.start, docx_edit.draft, docx_edit.end, and agent refusal reasons", () => {
    const agent = { id: "agt_1", name: "claude-code" };
    expect(
      describeEvent(
        ev({
          action: "docx_edit.start",
          outcome: "denied",
          reason: "agent_cannot_edit_docx",
          agent,
        }),
        ctx,
      ),
    ).toBe(
      "claude-code (agent for Alice) was denied: editing Word documents is for people, not agents (tried to edit the DOCX)",
    );
    expect(
      describeEvent(
        ev({
          action: "docx_edit.draft",
          outcome: "denied",
          reason: "agent_cannot_edit_docx",
          agent,
        }),
        ctx,
      ),
    ).toBe(
      "claude-code (agent for Alice) was denied: editing Word documents is for people, not agents (tried to save a DOCX draft)",
    );
    expect(
      describeEvent(
        ev({
          action: "docx_edit.end",
          outcome: "denied",
          reason: "insufficient_role",
        }),
        ctx,
      ),
    ).toBe("Alice was denied: their role does not allow it (tried to finish editing the DOCX)");
    expect(
      describeEvent(
        ev({
          action: "item.open",
          outcome: "denied",
          reason: "agent_cannot_open_docx_grant",
          version_id: "ver_1",
          agent,
        }),
        ctx,
      ),
    ).toBe(
      "claude-code (agent for Alice) was denied: the Word viewer is for people, not agents (tried to open version 1)",
    );
  });

  it("describes Slack-originated comments and slack.ingest denials", () => {
    expect(
      describeEvent(
        ev({
          action: "comment.create",
          version_id: "ver_1",
          detail: { newThread: true, number: 1, source: "slack", slackChannel: "C123" },
        }),
        ctx,
      ),
    ).toBe("Alice started a thread from Slack on version 1 (comment 1)");
    expect(
      describeEvent(
        ev({
          action: "comment.create",
          detail: { newThread: false, reopened: true, number: 3, source: "slack" },
        }),
        ctx,
      ),
    ).toBe("Alice replied from Slack and reopened a thread (comment 3)");
    expect(
      describeEvent(
        ev({
          action: "slack.ingest",
          outcome: "denied",
          reason: "insufficient_role",
        }),
        ctx,
      ),
    ).toBe("Alice was denied: their role does not allow it (tried to sync a Slack reply)");
  });

  it("describes version approval events", () => {
    expect(describeEvent(ev({ action: "approval.alerts" }), ctx)).toBe("Alice managed their version alerts");
    expect(
      describeEvent(
        ev({ action: "approval.request", version_id: "ver_1", detail: { approvalId: "apr_1" } }),
        ctx,
      ),
    ).toBe("Alice requested approval on version 1");
    expect(
      describeEvent(
        ev({ action: "approval.decide", version_id: "ver_1", detail: { decision: "approved" } }),
        ctx,
      ),
    ).toBe("Alice approved version 1");
    expect(
      describeEvent(
        ev({ action: "approval.decide", version_id: "ver_1", detail: { decision: "changes_requested" } }),
        ctx,
      ),
    ).toBe("Alice requested changes on version 1");
    expect(
      describeEvent(
        ev({ action: "approval.cancel", version_id: "ver_1", detail: { approvalId: "apr_1" } }),
        ctx,
      ),
    ).toBe("Alice cancelled an approval request on version 1");
  });

  it("describes rendition.build events without leaking raw action keys", () => {
    expect(
      describeEvent(
        ev({ action: "rendition.build", version_id: "ver_1", detail: { kind: "markdown", result: "ready" } }),
        ctx,
      ),
    ).toBe("Alice built a Markdown rendition for version 1");
    expect(
      describeEvent(
        ev({ action: "rendition.build", version_id: "ver_1", detail: { kind: "pdf", result: "failed" } }),
        ctx,
      ),
    ).toBe("Alice tried to build a PDF snapshot for version 1");
    expect(
      describeEvent(
        ev({
          action: "rendition.build",
          outcome: "denied",
          reason: "rendition_data_class",
          version_id: "ver_1",
        }),
        ctx,
      ),
    ).toBe(
      "Alice was denied: this item's data class cannot be sent to that rendition producer (tried to build a rendition)",
    );
  });

  it("distinguishes cover thumbnail loads from full item opens in Activity", () => {
    expect(
      describeEvent(
        ev({ action: "item.open", version_id: "ver_1", detail: { rendition: "cover", cached: true } }),
        ctx,
      ),
    ).toBe("Alice loaded a thumbnail preview of version 1");
    expect(
      describeEvent(ev({ action: "item.open", version_id: "ver_2", detail: { rendition: "cover" } }), ctx),
    ).toBe("Alice loaded a cover preview of version 2");
  });
});
