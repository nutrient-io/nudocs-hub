import { describe, expect, it } from "vitest";
import { buildRecipientChange, editRecipientEmail, pickRecipient } from "./SharingDialog";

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
