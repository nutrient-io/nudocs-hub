import {
  DocxEditConflictError,
  InvalidError,
  StorageBusyError,
  ThreadChangedError,
  UploadExpiredError,
} from "@artifact-hub/core";
import { describe, expect, it } from "vitest";
import { DOCX_EDIT_CONFLICT_CODES, toErrorResponse } from "../src/errors.js";

describe("toErrorResponse", () => {
  it("maps an expired upload to 503 upload_expired (retriable), not a bare 500", () => {
    const err = new UploadExpiredError();
    expect(toErrorResponse(err)).toEqual({
      status: 503,
      body: { error: { code: "upload_expired", message: err.message } },
    });
    expect(err.message).toMatch(/retry/);
    // Control: an unknown error is still the bare 500.
    expect(toErrorResponse(new Error("boom"))).toEqual({
      status: 500,
      body: { error: { code: "internal", message: "internal error" } },
    });
    expect(toErrorResponse(new InvalidError("bad")).status).toBe(400);
  });

  it("maps a publish that waited too long for a purge of the same bytes to 503 storage_busy (retriable)", () => {
    const err = new StorageBusyError();
    expect(toErrorResponse(err)).toEqual({
      status: 503,
      body: { error: { code: "storage_busy", message: err.message } },
    });
    expect(err.message).toMatch(/retry/);
  });

  it("maps a resolve whose thread gained an unseen comment to 409 thread_changed, naming numbers only", () => {
    const err = new ThreadChangedError(7, 1);
    expect(toErrorResponse(err)).toEqual({
      status: 409,
      body: {
        error: {
          code: "thread_changed",
          message: "comment #7 was added after the one you saw; read the thread, then resolve again",
        },
      },
    });
  });

  describe("docx_edit_conflict serialization", () => {
    const started = new Date("2026-11-29T18:40:00.000Z");
    const expires = new Date("2026-11-29T18:42:00.000Z");
    const holder = { id: "usr_alice", name: "Alice", email: "alice@nutrient.io" };
    const leaseId = "dxl_0123456789abcdef0123456789abcdef";

    it("maps all 13 DOCX conflict reasons to 409 with exact codes", () => {
      expect(Object.keys(DOCX_EDIT_CONFLICT_CODES).sort()).toEqual([
        "base_mismatch",
        "baseline_conflict",
        "baseline_missing",
        "draft_behind",
        "draft_conflict",
        "draft_stale",
        "edit_finalized",
        "edit_locked",
        "edit_locked_by_you",
        "lease_changed",
        "lease_lost",
        "stale_base",
        "version_moved",
      ]);
      for (const reason of [
        "lease_lost",
        "base_mismatch",
        "baseline_conflict",
        "baseline_missing",
        "draft_conflict",
      ] as const) {
        const res = toErrorResponse(new DocxEditConflictError(reason, `msg:${reason}`));
        expect(res).toEqual({
          status: 409,
          body: { error: { code: reason, message: `msg:${reason}` } },
        });
      }
    });

    it("preserves falsy and null fields: current_seq: 0, version: null, current_version: null", () => {
      expect(toErrorResponse(new DocxEditConflictError("draft_behind", "behind", { currentSeq: 0 }))).toEqual(
        {
          status: 409,
          body: { error: { code: "draft_behind", message: "behind", current_seq: 0 } },
        },
      );
      expect(toErrorResponse(new DocxEditConflictError("draft_stale", "stale", { currentSeq: 3 }))).toEqual({
        status: 409,
        body: { error: { code: "draft_stale", message: "stale", current_seq: 3 } },
      });
      expect(
        toErrorResponse(new DocxEditConflictError("edit_finalized", "no changes", { versionId: null })),
      ).toEqual({
        status: 409,
        body: { error: { code: "edit_finalized", message: "no changes", version: null } },
      });
      expect(
        toErrorResponse(new DocxEditConflictError("edit_finalized", "saved", { versionId: "ver_2" })),
      ).toEqual({
        status: 409,
        body: { error: { code: "edit_finalized", message: "saved", version: "ver_2" } },
      });
      expect(
        toErrorResponse(new DocxEditConflictError("version_moved", "moved", { currentVersion: null })),
      ).toEqual({
        status: 409,
        body: { error: { code: "version_moved", message: "moved", current_version: null } },
      });
      expect(
        toErrorResponse(
          new DocxEditConflictError("stale_base", "stale", {
            currentVersion: { id: "ver_3", number: 3 },
          }),
        ),
      ).toEqual({
        status: 409,
        body: {
          error: { code: "stale_base", message: "stale", current_version: { id: "ver_3", number: 3 } },
        },
      });
    });

    it("emits lease_id on edit_locked only when present (owners on acquire) and serializes edit_locked_by_you & lease_changed", () => {
      const nonOwner = toErrorResponse(
        new DocxEditConflictError("edit_locked", "locked", {
          holder,
          startedAt: started,
          leaseExpiresAt: expires,
        }),
      );
      expect(nonOwner).toEqual({
        status: 409,
        body: {
          error: {
            code: "edit_locked",
            message: "locked",
            holder,
            started_at: started.toISOString(),
            lease_expires_at: expires.toISOString(),
          },
        },
      });
      expect("lease_id" in (nonOwner.body as { error: Record<string, unknown> }).error).toBe(false);

      const owner = toErrorResponse(
        new DocxEditConflictError("edit_locked", "locked", {
          holder,
          startedAt: started,
          leaseExpiresAt: expires,
          leaseId,
        }),
      );
      expect(owner).toEqual({
        status: 409,
        body: {
          error: {
            code: "edit_locked",
            message: "locked",
            holder,
            started_at: started.toISOString(),
            lease_expires_at: expires.toISOString(),
            lease_id: leaseId,
          },
        },
      });

      expect(
        toErrorResponse(
          new DocxEditConflictError("edit_locked_by_you", "yours", {
            leaseId,
            startedAt: started,
            leaseExpiresAt: expires,
          }),
        ),
      ).toEqual({
        status: 409,
        body: {
          error: {
            code: "edit_locked_by_you",
            message: "yours",
            lease_id: leaseId,
            started_at: started.toISOString(),
            lease_expires_at: expires.toISOString(),
          },
        },
      });

      expect(
        toErrorResponse(
          new DocxEditConflictError("lease_changed", "changed", {
            currentState: { status: "unlocked" },
          }),
        ),
      ).toEqual({
        status: 409,
        body: {
          error: { code: "lease_changed", message: "changed", current_state: { status: "unlocked" } },
        },
      });

      expect(
        toErrorResponse(
          new DocxEditConflictError("lease_changed", "changed", {
            currentState: {
              status: "locked_by_you",
              leaseId,
              startedAt: started,
              leaseExpiresAt: expires,
            },
          }),
        ),
      ).toEqual({
        status: 409,
        body: {
          error: {
            code: "lease_changed",
            message: "changed",
            current_state: {
              status: "locked_by_you",
              lease_id: leaseId,
              started_at: started.toISOString(),
              lease_expires_at: expires.toISOString(),
            },
          },
        },
      });

      const lockedNoLease = toErrorResponse(
        new DocxEditConflictError("lease_changed", "changed", {
          currentState: { status: "locked", holder, startedAt: started, leaseExpiresAt: expires },
        }),
      );
      expect(lockedNoLease).toEqual({
        status: 409,
        body: {
          error: {
            code: "lease_changed",
            message: "changed",
            current_state: {
              status: "locked",
              holder,
              started_at: started.toISOString(),
              lease_expires_at: expires.toISOString(),
            },
          },
        },
      });

      const lockedWithLease = toErrorResponse(
        new DocxEditConflictError("lease_changed", "changed", {
          currentState: {
            status: "locked",
            holder,
            startedAt: started,
            leaseExpiresAt: expires,
            leaseId,
          },
        }),
      );
      expect(lockedWithLease).toEqual({
        status: 409,
        body: {
          error: {
            code: "lease_changed",
            message: "changed",
            current_state: {
              status: "locked",
              holder,
              started_at: started.toISOString(),
              lease_expires_at: expires.toISOString(),
              lease_id: leaseId,
            },
          },
        },
      });
    });
  });
});
