import { describe, expect, it } from "vitest";
import { buildRecipientChange, editRecipientEmail, isLocalItemLink, pickRecipient } from "./SharingDialog";

describe("copying a local item link", () => {
  it("recognises loopback and local development subdomains without matching unrelated hostnames", () => {
    for (const host of ["localhost", "Hub.LocalHost.", "127.0.0.1", "127.2.3.4", "[::1]"]) {
      expect(isLocalItemLink(`http://${host}:8080/i/example`)).toBe(true);
    }
    for (const host of [
      "notlocalhost",
      "localhost.example.org",
      "127.reports.example.org",
      "hub.example.org",
    ]) {
      expect(isLocalItemLink(`https://${host}/i/example?host=localhost`)).toBe(false);
    }
  });
});

describe("SharingDialog recipient draft state", () => {
  it("submits immutable user_id when picked directly, and clears user_id when manually cleared and retyped", () => {
    const picked = pickRecipient({ email: "alice@example.com", user_id: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV" });
    expect(buildRecipientChange(picked, "editor")).toEqual({
      user_id: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      role: "editor",
    });

    // Manually clearing and retyping the exact same email MUST drop the old user_id so a reassigned
    // address never silently resurrects the former holder's immutable ID.
    const cleared = editRecipientEmail("");
    expect(cleared.picked).toBeNull();
    const retyped = editRecipientEmail("alice@example.com");
    expect(retyped.picked).toBeNull();
    expect(buildRecipientChange(retyped, "viewer")).toEqual({
      email: "alice@example.com",
      role: "viewer",
    });
  });
});
