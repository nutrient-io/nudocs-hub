// Core `files` service & blob lifecycle (Slice 1):
// - filename & media-type validation
// - admission precheck (`checkAddArtifactFileAdmission`)
// - three-phase `addArtifactFile` (limits, monotonic `seq`, lowering limits, zero uploader identity)
// - `listArtifactFiles` (Hub Files tab, editor+, keyset pagination) & `filesBridgeModule` (`files.list` via `runBridgeMethod`)
// - `getArtifactFile` (bridge vs hub modes, concurrent delete races, BlobNotFoundError disambiguation, abort/deadline)
// - `deleteArtifactFile` (person-only, lock-then-rank C121, shared-blob preservation, rollback, post-commit purge C9)
// - stalled `BlobStore.put` abort + orphan cleanup & abort during `reserveUploads` purge-lease wait
// - shared-blob media-type isolation against `blobs.media_type`
// - `deleteItem` and `purgeDeletedItemPageData` cleanup

import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AUDIT_ACTIONS,
  addArtifactFile,
  type BlobAddress,
  BlobNotFoundError,
  type BlobStore,
  BridgeAccessDenied,
  BridgeDeadlineError,
  BridgeError,
  blobKey,
  type CoreDeps,
  checkAddArtifactFileAdmission,
  createAgentToken,
  DEFAULT_FILES_LIMITS,
  DEFAULT_STATE_LIMITS,
  decodeArtifactFileCursor,
  deleteArtifactFile,
  deleteItem,
  encodeArtifactFileCursor,
  ForbiddenError,
  filesBridgeModule,
  getArtifactFile,
  InvalidError,
  listArtifactFiles,
  MemoryBlobStore,
  NotFoundError,
  publishItem,
  purgeDeletedItemPageData,
  purgePendingBlobs,
  readVersionBytes,
  resolveActor,
  resolveAgentToken,
  runBridgeMethod,
  type StoredBlob,
  servedCapabilities,
  setGrant,
  sha256Hex,
  validateArtifactFileMediaType,
  validateArtifactFileName,
  waitForSettlingUploads,
} from "../src/index.js";
import { bytes, makeOrg, memoryDeps, text, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const htmlItem = (title: string, capabilities: string[] = ["files"]) => ({
  kind: "html" as const,
  title,
  bytes: bytes(`<!doctype html><p>${title} ${randomBytes(4).toString("hex")}</p>`),
  mediaType: "text/html",
  capabilities,
});

const STATE_LIMITS = { ...DEFAULT_STATE_LIMITS, maxAnswerBytes: 65_280 };

async function auditRows(itemId: string, action?: string) {
  if (action) {
    return t.handle.sql<
      {
        action: string;
        outcome: string;
        reason: string | null;
        actor_user_id: string | null;
        detail: Record<string, unknown>;
      }[]
    >`SELECT action, outcome, reason, actor_user_id, detail FROM audit_events
      WHERE item_id = ${itemId} AND action = ${action} ORDER BY at, id`;
  }
  return t.handle.sql<
    {
      action: string;
      outcome: string;
      reason: string | null;
      actor_user_id: string | null;
      detail: Record<string, unknown>;
    }[]
  >`SELECT action, outcome, reason, actor_user_id, detail FROM audit_events
    WHERE item_id = ${itemId} ORDER BY at, id`;
}

describe("audit actions & bridge module shape", () => {
  it("registers all artifact_file audit actions", () => {
    expect(AUDIT_ACTIONS).toContain("artifact_file.add");
    expect(AUDIT_ACTIONS).toContain("artifact_file.read");
    expect(AUDIT_ACTIONS).toContain("artifact_file.delete");
    expect(AUDIT_ACTIONS).toContain("artifact_file.list");
  });

  it("filesBridgeModule serves `files` with read-only `files.list` and NO delete method (D30)", () => {
    expect([...servedCapabilities([filesBridgeModule])]).toEqual(["files"]);
    expect(filesBridgeModule.methods.map((m) => [m.name, m.writes])).toEqual([["files.list", false]]);
  });
});

describe("validators & cursors", () => {
  it("validateArtifactFileName accepts valid names and rejects control, bidi, path traversal, and invalid UTF-16", () => {
    expect(validateArtifactFileName("report.csv")).toBe("report.csv");
    expect(validateArtifactFileName("Q4 summary (final).pdf")).toBe("Q4 summary (final).pdf");
    expect(validateArtifactFileName("a".repeat(255))).toBe("a".repeat(255));
    expect(validateArtifactFileName("日本語-данные.txt")).toBe("日本語-данные.txt");

    for (const bad of [
      "",
      "   ",
      "a".repeat(256),
      ".",
      "..",
      "a..b.txt",
      "../secret.txt",
      "dir/file.txt",
      "dir\\file.txt",
      "bad\u0000name.txt",
      "bad\nname.txt",
      "bad\rname.txt",
      "bad\tname.txt",
      "bad\u007fname.txt",
      "bad\u0085name.txt",
      "bad\u2028name.txt",
      "bad\u2029name.txt",
      "bad\u202ename.txt",
      "bad\u2066name.txt",
      "\ufeffbom.txt",
      "lone\ud800high.txt",
      "lone\udc00low.txt",
      123 as unknown as string,
      null as unknown as string,
    ]) {
      expect(() => validateArtifactFileName(bad), JSON.stringify(bad)).toThrow(InvalidError);
    }
  });

  it("validateArtifactFileMediaType defaults to application/octet-stream and rejects CR/LF/controls/malformed", () => {
    expect(validateArtifactFileMediaType(undefined)).toBe("application/octet-stream");
    expect(validateArtifactFileMediaType("text/plain")).toBe("text/plain");
    expect(validateArtifactFileMediaType("text/csv; charset=utf-8")).toBe("text/csv; charset=utf-8");
    expect(validateArtifactFileMediaType('text/plain; charset="utf-8"')).toBe('text/plain; charset="utf-8"');
    expect(validateArtifactFileMediaType("image/svg+xml")).toBe("image/svg+xml");
    expect(
      validateArtifactFileMediaType("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    ).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");

    for (const bad of [
      "",
      "text",
      "/plain",
      "text/",
      "text/plain\r\nX-Evil: 1",
      "text/plain\n",
      "text/plain\u0000",
      'text/plain; name="日本語"',
      'text/plain; name="🚀"',
      'text/plain; x="a\x7fb"',
      "text/plain;\u3000charset=utf-8",
      "text/plain;\u00a0charset=utf-8",
      "text/plain; badparam",
      `${"a".repeat(200)}/${"b".repeat(100)}`,
      null,
      42,
    ]) {
      expect(() => validateArtifactFileMediaType(bad), JSON.stringify(bad)).toThrow(InvalidError);
    }
  });

  it("encodeArtifactFileCursor / decodeArtifactFileCursor round-trip and reject malformed cursors", () => {
    const c1 = encodeArtifactFileCursor(1);
    const c42 = encodeArtifactFileCursor(42);
    expect(decodeArtifactFileCursor(c1)).toBe(1);
    expect(decodeArtifactFileCursor(c42)).toBe(42);
    for (const bad of [
      "",
      "!!!",
      Buffer.from("[0]").toString("base64url"),
      Buffer.from('["af",0]').toString("base64url"),
      Buffer.from('["af",-1]').toString("base64url"),
      Buffer.from('["other",1]').toString("base64url"),
    ]) {
      expect(() => decodeArtifactFileCursor(bad)).toThrow(InvalidError);
    }
  });
});

describe("admission, limits, ordering, and role symmetry", () => {
  it("enforces maxFileBytes, maxFiles, maxTotalBytes in admission and addArtifactFile, and lowering limits preserves reads/lists/deletes", async () => {
    const w = await makeOrg(t.db, ["alice", "bob", "stranger"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, htmlItem("Limits"));
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });

    const limits = { maxFileBytes: 10, maxFiles: 2, maxTotalBytes: 15 };

    // Unauthorized caller gets BridgeAccessDenied (404) without learning limits.
    await expect(
      checkAddArtifactFileAdmission(deps, w.stranger, item.id, version.id, { declaredSize: 9999, limits }),
    ).rejects.toBeInstanceOf(BridgeAccessDenied);

    // Malformed declaredSize -> invalid_params.
    await expect(
      checkAddArtifactFileAdmission(deps, w.bob, item.id, version.id, { declaredSize: -1, limits }),
    ).rejects.toMatchObject({ code: "invalid_params" });

    // Oversized file refused in admission and addArtifactFile.
    await expect(
      checkAddArtifactFileAdmission(deps, w.bob, item.id, version.id, { declaredSize: 11, limits }),
    ).rejects.toMatchObject({ code: "too_large" });
    await expect(
      addArtifactFile(deps, w.bob, {
        itemId: item.id,
        versionId: version.id,
        name: "big.bin",
        bytes: new Uint8Array(11),
        limits,
      }),
    ).rejects.toMatchObject({ code: "too_large" });

    // Viewer adds file 1 (8 bytes) -> succeeds with af_ prefix and ZERO uploader identity / sha256.
    const f1 = await addArtifactFile(deps, w.bob, {
      itemId: item.id,
      versionId: version.id,
      name: "one.txt",
      mediaType: "text/plain",
      bytes: bytes("12345678"),
      limits,
      method: "files.add",
      renderId: "aud_render_1",
    });
    expect(f1.id).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(Object.keys(f1).sort()).toEqual(["createdAt", "id", "mediaType", "name", "size"]);
    expect(f1).toMatchObject({ name: "one.txt", mediaType: "text/plain", size: 8 });

    // Audit row records who added it (for owner audit trail) and digest.
    const addAudits = await auditRows(item.id, "artifact_file.add");
    expect(addAudits).toHaveLength(1);
    expect(addAudits[0]).toMatchObject({
      outcome: "allowed",
      actor_user_id: w.bob.userId,
      detail: {
        fileId: f1.id,
        name: "one.txt",
        mediaType: "text/plain",
        size: 8,
        sha256: sha256Hex(bytes("12345678")),
        method: "files.add",
        renderId: "aud_render_1",
      },
    });

    // Adding 8 more bytes exceeds maxTotalBytes (15) -> limit_reached("file_bytes").
    await expect(
      checkAddArtifactFileAdmission(deps, w.alice, item.id, version.id, { declaredSize: 8, limits }),
    ).rejects.toMatchObject({ code: "limit_reached", extra: "file_bytes" });
    await expect(
      addArtifactFile(deps, w.alice, {
        itemId: item.id,
        versionId: version.id,
        name: "over-bytes.txt",
        bytes: bytes("abcdefgh"),
        limits,
      }),
    ).rejects.toMatchObject({ code: "limit_reached", extra: "file_bytes" });

    // Adding 7 bytes fits exactly (8 + 7 = 15, count = 2).
    const f2 = await addArtifactFile(deps, w.alice, {
      itemId: item.id,
      versionId: version.id,
      name: "two.bin",
      bytes: bytes("1234567"),
      limits,
    });
    expect(f2.mediaType).toBe("application/octet-stream");

    // 3rd file (even 0 bytes) hits maxFiles (2) -> limit_reached("files").
    await expect(
      checkAddArtifactFileAdmission(deps, w.bob, item.id, version.id, { declaredSize: 0, limits }),
    ).rejects.toMatchObject({ code: "limit_reached", extra: "files" });
    await expect(
      addArtifactFile(deps, w.bob, {
        itemId: item.id,
        versionId: version.id,
        name: "third.txt",
        bytes: new Uint8Array(0),
        limits,
      }),
    ).rejects.toMatchObject({ code: "limit_reached", extra: "files" });

    // Lowering limits afterwards never deletes existing files and still allows list, read, and delete!
    const lowerLimits = { maxFileBytes: 2, maxFiles: 1, maxTotalBytes: 2 };
    await expect(
      addArtifactFile(deps, w.alice, {
        itemId: item.id,
        versionId: version.id,
        name: "blocked.txt",
        bytes: bytes("x"),
        limits: lowerLimits,
      }),
    ).rejects.toMatchObject({ code: "limit_reached", extra: "files" });
    const listed = await listArtifactFiles(deps, w.alice, item.id);
    expect(listed.files.map((f) => f.id)).toEqual([f1.id, f2.id]);
    const got = await getArtifactFile(deps, w.bob, item.id, f1.id, {
      mode: "bridge",
      versionId: version.id,
      method: "files.get",
      renderId: "aud_render_1",
    });
    expect(text(got.bytes)).toBe("12345678");
    expect(Object.keys(got).sort()).toEqual(["bytes", "createdAt", "id", "mediaType", "name", "size"]);
    const del = await deleteArtifactFile(deps, w.alice, item.id, f1.id);
    expect(del).toMatchObject({ deleted: true, fileId: f1.id, blobPurged: true, bytesDeleted: 1 });
  });

  it("orders strictly by monotonic commit seq with keyset cursor across deletes and adds, and files.list respects maxAnswerBytes via runBridgeMethod", async () => {
    const w = await makeOrg(t.db, ["alice", "editor", "viewer"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, htmlItem("Cursor"));
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.editor.userId,
      role: "editor",
    });
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.viewer.userId,
      role: "viewer",
    });

    const f1 = await addArtifactFile(deps, w.viewer, {
      itemId: item.id,
      versionId: version.id,
      name: "a.txt",
      bytes: bytes("a"),
    });
    const f2 = await addArtifactFile(deps, w.editor, {
      itemId: item.id,
      versionId: version.id,
      name: "b.txt",
      bytes: bytes("b"),
    });
    const f3 = await addArtifactFile(deps, w.alice, {
      itemId: item.id,
      versionId: version.id,
      name: "c.txt",
      bytes: bytes("c"),
    });

    // Delete middle file f2, then add f4: seq must monotonically increase (1, [2 gone], 3, 4).
    await deleteArtifactFile(deps, w.editor, item.id, f2.id);
    const f4 = await addArtifactFile(deps, w.viewer, {
      itemId: item.id,
      versionId: version.id,
      name: "d.txt",
      bytes: bytes("d"),
    });

    const seqs = await t.handle.sql<{ id: string; seq: string }[]>`
      SELECT id, seq FROM artifact_files WHERE item_id = ${item.id} ORDER BY seq ASC`;
    expect(seqs.map((r) => [r.id, Number(r.seq)])).toEqual([
      [f1.id, 1],
      [f3.id, 3],
      [f4.id, 4],
    ]);

    // Hub listArtifactFiles: viewer is forbidden (audited), editor succeeds with keyset pagination and ZERO uploader identity.
    await expect(listArtifactFiles(deps, w.viewer, item.id)).rejects.toBeInstanceOf(ForbiddenError);
    expect(await auditRows(item.id, "artifact_file.list")).toMatchObject([
      { outcome: "denied", reason: "insufficient_role", actor_user_id: w.viewer.userId },
    ]);

    const p1 = await listArtifactFiles(deps, w.editor, item.id, { limit: 2 });
    expect(p1.files.map((f) => f.id)).toEqual([f1.id, f3.id]);
    expect(p1.nextCursor).not.toBeNull();
    for (const f of p1.files) {
      expect(Object.keys(f).sort()).toEqual(["createdAt", "id", "mediaType", "name", "size"]);
    }
    const p2 = await listArtifactFiles(deps, w.editor, item.id, {
      limit: 2,
      cursor: p1.nextCursor ?? undefined,
    });
    expect(p2.files.map((f) => f.id)).toEqual([f4.id]);
    expect(p2.nextCursor).toBeNull();

    // Bridge `files.list` via runBridgeMethod: owner, editor, and viewer receive byte-for-byte identical answers!
    const rawListMethod = filesBridgeModule.methods[0];
    if (!rawListMethod || rawListMethod.external) throw new Error("missing db-backed files.list method");
    const listMethod = rawListMethod;
    const callList = async (
      who: typeof w.alice,
      params: Record<string, unknown>,
      maxAnswerBytes = 65_280,
    ) => {
      const actor = await resolveActor(t.db, who);
      const limits = { ...STATE_LIMITS, maxAnswerBytes };
      return runBridgeMethod(deps, {
        actor,
        itemId: item.id,
        versionId: version.id,
        renderId: "aud_render_list",
        capability: "files",
        method: listMethod,
        params: listMethod.parse(params, limits),
        gate: () => {},
        encode: (result) => JSON.stringify({ ok: true, result }),
        limits,
        deadline: new Date(Date.now() + 5000),
        signal: new AbortController().signal,
      });
    };

    const ownerBody = await callList(w.alice, {});
    const editorBody = await callList(w.editor, {});
    const viewerBody = await callList(w.viewer, {});
    expect(editorBody).toBe(ownerBody);
    expect(viewerBody).toBe(ownerBody);
    const parsed = JSON.parse(ownerBody) as {
      ok: true;
      result: { files: Record<string, unknown>[]; next_cursor: string | null };
    };
    expect(parsed.result.next_cursor).toBeNull();
    expect(parsed.result.files.map((f) => f.id)).toEqual([f1.id, f3.id, f4.id]);
    for (const f of parsed.result.files) {
      expect(Object.keys(f).sort()).toEqual(["created_at", "id", "media_type", "name", "size"]);
    }

    // Tight maxAnswerBytes forces pagination before exceeding the cap, reaching every file cleanly.
    const smallCap = 240;
    const collected: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const body = await callList(w.viewer, cursor ? { cursor } : {}, smallCap);
      expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(smallCap);
      const page = JSON.parse(body) as { result: { files: { id: string }[]; next_cursor: string | null } };
      collected.push(...page.result.files.map((f) => f.id));
      cursor = page.result.next_cursor;
      if (!cursor) break;
    }
    expect(collected).toEqual([f1.id, f3.id, f4.id]);
  });

  it("refuses non-HTML items for addArtifactFile and checkAddArtifactFileAdmission", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, {
      kind: "pdf",
      title: "Not HTML",
      bytes: bytes("%PDF-1.4\n"),
      mediaType: "application/pdf",
    });
    await expect(checkAddArtifactFileAdmission(deps, w.alice, item.id, version.id)).rejects.toMatchObject({
      code: "invalid_params",
    });
    await expect(
      addArtifactFile(deps, w.alice, {
        itemId: item.id,
        versionId: version.id,
        name: "a.txt",
        bytes: bytes("a"),
      }),
    ).rejects.toMatchObject({ code: "invalid_params" });
  });
});

describe("concurrent read/delete races and BlobStore failure/abort handling", () => {
  it("distinguishes deleted file (not_found), deleted item (item 404), revoked capability, and genuine missing bytes; writes NO allowed audit row on lost race", async () => {
    const w = await makeOrg(t.db, ["alice", "viewer"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, htmlItem("Races"));
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.viewer.userId,
      role: "viewer",
    });

    const f1 = await addArtifactFile(deps, w.alice, {
      itemId: item.id,
      versionId: version.id,
      name: "raced-after-read.txt",
      bytes: bytes("payload-1"),
    });
    const f2 = await addArtifactFile(deps, w.alice, {
      itemId: item.id,
      versionId: version.id,
      name: "raced-before-read.txt",
      bytes: bytes("payload-2"),
    });
    const f3 = await addArtifactFile(deps, w.alice, {
      itemId: item.id,
      versionId: version.id,
      name: "revoked-mid-read.txt",
      bytes: bytes("payload-3"),
    });
    const f4 = await addArtifactFile(deps, w.alice, {
      itemId: item.id,
      versionId: version.id,
      name: "missing-in-store.txt",
      bytes: bytes("payload-4"),
    });

    // Case 1: file deleted between Step 2 (bytes read) and Step 3 (re-verify) -> BridgeError("not_found"), ZERO allowed audit rows!
    const deleteAfterGet: BlobStore = {
      put: (ns, b, mt) => deps.blobs.put(ns, b, mt),
      has: (a) => deps.blobs.has(a),
      delete: (a) => deps.blobs.delete(a),
      async get(ref) {
        const data = await deps.blobs.get(ref);
        await deleteArtifactFile(deps, w.alice, item.id, f1.id);
        return data;
      },
    };
    await expect(
      getArtifactFile({ db: t.db, blobs: deleteAfterGet }, w.viewer, item.id, f1.id, {
        mode: "bridge",
        versionId: version.id,
        method: "files.get",
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await auditRows(item.id, "artifact_file.read")).toHaveLength(0);

    // Case 2: file deleted + purged before Step 2 gets bytes -> BlobNotFoundError disambiguated to NotFoundError("file") in hub mode, ZERO allowed audit rows!
    const deleteBeforeGet: BlobStore = {
      put: (ns, b, mt) => deps.blobs.put(ns, b, mt),
      has: (a) => deps.blobs.has(a),
      delete: (a) => deps.blobs.delete(a),
      async get(ref) {
        await deleteArtifactFile(deps, w.alice, item.id, f2.id);
        return deps.blobs.get(ref);
      },
    };
    await expect(
      getArtifactFile({ db: t.db, blobs: deleteBeforeGet }, w.alice, item.id, f2.id, {
        mode: "hub",
        source: "files_tab",
      }),
    ).rejects.toMatchObject({ code: "not_found", message: "file not found" });
    expect(await auditRows(item.id, "artifact_file.read")).toHaveLength(0);

    // Case 3: capability revoked between Step 1 and Step 3 -> BridgeError("not_approved", "files"), ZERO allowed audit rows!
    let approved = true;
    const revokeDuringGet: BlobStore = {
      put: (ns, b, mt) => deps.blobs.put(ns, b, mt),
      has: (a) => deps.blobs.has(a),
      delete: (a) => deps.blobs.delete(a),
      async get(ref) {
        approved = false;
        return deps.blobs.get(ref);
      },
    };
    await expect(
      getArtifactFile({ db: t.db, blobs: revokeDuringGet }, w.viewer, item.id, f3.id, {
        mode: "bridge",
        versionId: version.id,
        gate: () => {
          if (!approved) throw new BridgeError("not_approved", "files");
        },
      }),
    ).rejects.toMatchObject({ code: "not_approved", extra: "files" });
    expect(await auditRows(item.id, "artifact_file.read")).toHaveLength(0);

    // Case 4: genuine missing bytes while DB row still exists -> rethrows BlobNotFoundError!
    await deps.blobs.delete({ namespace: w.orgId, sha256: sha256Hex(bytes("payload-4")) });
    await expect(
      getArtifactFile(deps, w.viewer, item.id, f4.id, {
        mode: "bridge",
        versionId: version.id,
      }),
    ).rejects.toBeInstanceOf(BlobNotFoundError);
    expect(await auditRows(item.id, "artifact_file.read")).toHaveLength(0);

    // Case 5: entire item deleted + purged before Step 2 -> BridgeAccessDenied (item 404, NOT file not_found)!
    const f5 = await addArtifactFile(deps, w.alice, {
      itemId: item.id,
      versionId: version.id,
      name: "item-deleted.txt",
      bytes: bytes("payload-5"),
    });
    const deleteItemBeforeGet: BlobStore = {
      put: (ns, b, mt) => deps.blobs.put(ns, b, mt),
      has: (a) => deps.blobs.has(a),
      delete: (a) => deps.blobs.delete(a),
      async get(ref) {
        await deleteItem(deps, w.alice, item.id);
        return deps.blobs.get(ref);
      },
    };
    await expect(
      getArtifactFile({ db: t.db, blobs: deleteItemBeforeGet }, w.viewer, item.id, f5.id, {
        mode: "bridge",
        versionId: version.id,
      }),
    ).rejects.toBeInstanceOf(BridgeAccessDenied);
    expect(await auditRows(item.id, "artifact_file.read")).toHaveLength(0);
  });

  it("addArtifactFile throws BridgeAccessDenied without writing artifact_file.add denial rows on Phase 1 and Phase 3 access loss, and purges Phase 3 orphans", async () => {
    const w = await makeOrg(t.db, ["alice", "viewer", "stranger"]);
    const inner = new MemoryBlobStore();
    const deps: CoreDeps = { db: t.db, blobs: inner };
    const { item, version } = await publishItem(deps, w.alice, htmlItem("AddAccessLoss"));
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.viewer.userId,
      role: "viewer",
    });

    // Phase 1: stranger has no access -> BridgeAccessDenied, zero artifact_file.add audit rows.
    await expect(
      addArtifactFile(deps, w.stranger, {
        itemId: item.id,
        versionId: version.id,
        name: "nope.txt",
        bytes: bytes("stranger"),
      }),
    ).rejects.toBeInstanceOf(BridgeAccessDenied);
    expect(await auditRows(item.id, "artifact_file.add")).toHaveLength(0);

    // Phase 1: wrong version -> BridgeAccessDenied, zero artifact_file.add audit rows.
    await expect(
      addArtifactFile(deps, w.viewer, {
        itemId: item.id,
        versionId: "ver_00000000-0000-0000-0000-000000000000",
        name: "wrong-ver.txt",
        bytes: bytes("wrong-ver"),
      }),
    ).rejects.toBeInstanceOf(BridgeAccessDenied);
    expect(await auditRows(item.id, "artifact_file.add")).toHaveLength(0);

    // Phase 3: item deleted while BlobStore.put is running -> BridgeAccessDenied, zero
    // artifact_file.add rows, and orphaned uploaded bytes are purged.
    const orphanPayload = bytes(`phase3-deleted-orphan-${randomBytes(6).toString("hex")}`);
    const orphanAddr: BlobAddress = { namespace: w.orgId, sha256: sha256Hex(orphanPayload) };
    const deleteDuringPut: BlobStore = {
      has: (a) => inner.has(a),
      get: (r) => inner.get(r),
      delete: (a) => inner.delete(a),
      async put(ns, b, mt) {
        const stored = await inner.put(ns, b, mt);
        await deleteItem(deps, w.alice, item.id);
        return stored;
      },
    };
    await expect(
      addArtifactFile({ db: t.db, blobs: deleteDuringPut }, w.viewer, {
        itemId: item.id,
        versionId: version.id,
        name: "raced-delete.txt",
        bytes: orphanPayload,
      }),
    ).rejects.toBeInstanceOf(BridgeAccessDenied);
    expect(await auditRows(item.id, "artifact_file.add")).toHaveLength(0);
    expect(await inner.has(orphanAddr)).toBe(false);
  });

  it("stalled BlobStore.put aborts at deadline/signal, keeps reservation until put settles, and purges late-landing orphan bytes", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const inner = new MemoryBlobStore();
    const { item, version } = await publishItem({ db: t.db, blobs: inner }, w.alice, htmlItem("StallPut"));

    const payload = bytes(`late-landing-orphan-bytes-${randomBytes(6).toString("hex")}`);
    const addr: BlobAddress = { namespace: w.orgId, sha256: sha256Hex(payload) };

    let releasePut!: () => void;
    let putStarted!: () => void;
    const putEntered = new Promise<void>((r) => {
      putStarted = r;
    });
    const stallStore: BlobStore = {
      has: (a) => inner.has(a),
      get: (r) => inner.get(r),
      delete: (a) => inner.delete(a),
      async put(ns, b, mt): Promise<StoredBlob> {
        putStarted();
        await new Promise<void>((r) => {
          releasePut = r;
        });
        return inner.put(ns, b, mt);
      },
    };

    const ac = new AbortController();
    const adding = addArtifactFile({ db: t.db, blobs: stallStore }, w.alice, {
      itemId: item.id,
      versionId: version.id,
      name: "stalled.bin",
      bytes: payload,
      signal: ac.signal,
    });
    await putEntered;

    // Abort while PUT is stalled: caller receives BridgeDeadlineError immediately.
    ac.abort();
    await expect(adding).rejects.toBeInstanceOf(BridgeDeadlineError);

    // While PUT is still unsettled, the reservation row remains to protect against premature purge.
    const [resDuring] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM blob_uploads WHERE org_id = ${w.orgId} AND sha256 = ${addr.sha256}`;
    expect(resDuring?.n).toBe(1);

    // Now the late PUT finishes and lands bytes in the store; settling release cleans up both reservation and orphan bytes!
    releasePut();
    await waitForSettlingUploads();

    expect(await inner.has(addr)).toBe(false);
    const [resAfter] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM blob_uploads WHERE org_id = ${w.orgId} AND sha256 = ${addr.sha256}`;
    expect(resAfter?.n).toBe(0);
    const [filesAfter] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM artifact_files WHERE item_id = ${item.id}`;
    expect(filesAfter?.n).toBe(0);
  });

  it("reserveUploads stops immediately when signal aborts during a purge delete-lease wait", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const inner = new MemoryBlobStore();
    const deps: CoreDeps = { db: t.db, blobs: inner };
    const { item, version } = await publishItem(deps, w.alice, htmlItem("LeaseWait"));

    const payload = bytes(`leased-content-${randomBytes(6).toString("hex")}`);
    const sha = sha256Hex(payload);
    const key = blobKey({ namespace: w.orgId, sha256: sha });
    // Insert a pending purge holding an active delete lease on this key.
    await t.handle
      .sql`INSERT INTO blob_purges (id, org_id, sha256, storage_key, delete_lease_id, delete_lease_until)
      VALUES (gen_random_uuid(), ${w.orgId}, ${sha}, ${key}, 'lease_1', now() + interval '5 minutes')`;

    const started = Date.now();
    await expect(
      addArtifactFile(deps, w.alice, {
        itemId: item.id,
        versionId: version.id,
        name: "leased.bin",
        bytes: payload,
        deadline: new Date(Date.now() + 150),
      }),
    ).rejects.toBeInstanceOf(BridgeDeadlineError);
    // Must stop well before PURGE_WAIT_MS (5000ms)!
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("stalled BlobStore.get aborts immediately at deadline without waiting for storage", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const inner = new MemoryBlobStore();
    const { item, version } = await publishItem({ db: t.db, blobs: inner }, w.alice, htmlItem("StallGet"));
    const f = await addArtifactFile({ db: t.db, blobs: inner }, w.alice, {
      itemId: item.id,
      versionId: version.id,
      name: "slow.txt",
      bytes: bytes("slow"),
    });

    const slowGetStore: BlobStore = {
      put: (ns, b, mt) => inner.put(ns, b, mt),
      has: (a) => inner.has(a),
      delete: (a) => inner.delete(a),
      get: () => new Promise<Uint8Array>(() => {}), // never resolves
    };

    const started = Date.now();
    await expect(
      getArtifactFile({ db: t.db, blobs: slowGetStore }, w.alice, item.id, f.id, {
        mode: "bridge",
        versionId: version.id,
        deadline: new Date(Date.now() + 100),
      }),
    ).rejects.toBeInstanceOf(BridgeDeadlineError);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("deleteArtifactFile security, lock-then-rank (C121), shared-blob isolation, and cleanup", () => {
  it("refuses agent tokens in person, refuses viewers, and enforces lock-then-rank on concurrent revocation", async () => {
    const w = await makeOrg(t.db, ["alice", "editor", "viewer"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, htmlItem("DeleteAuth"));
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.editor.userId,
      role: "editor",
    });
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.viewer.userId,
      role: "viewer",
    });

    const f = await addArtifactFile(deps, w.alice, {
      itemId: item.id,
      versionId: version.id,
      name: "keep.txt",
      bytes: bytes("keep"),
    });

    // Delegated agent with publish scope is still refused (person-only in Hub Files tab).
    const { rawToken } = await createAgentToken(t.db, w.alice, {
      kind: "delegated",
      name: "agent-del",
      scopes: ["read", "comment", "publish", "share"],
    });
    const agentPrincipal = await resolveAgentToken(t.db, rawToken);
    if (!agentPrincipal) throw new Error("agent token did not resolve");
    await expect(deleteArtifactFile(deps, agentPrincipal, item.id, f.id)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(await auditRows(item.id, "artifact_file.delete")).toMatchObject([
      { outcome: "denied", reason: "person_only" },
    ]);

    // Viewer is refused.
    await expect(deleteArtifactFile(deps, w.viewer, item.id, f.id)).rejects.toBeInstanceOf(ForbiddenError);

    // Lock-then-rank: hold FOR UPDATE lock on the item row, revoke editor's grant inside
    // that transaction, while deleteArtifactFile waits for the lock -> after commit, deleteArtifactFile
    // re-reads rank and sees editor lost access!
    let lockHeld!: () => void;
    const locked = new Promise<void>((r) => {
      lockHeld = r;
    });
    let releaseRevoke!: () => void;
    const holdTx = t.handle.sql.begin(async (tx) => {
      await tx`SELECT id FROM items WHERE id = ${item.id} FOR UPDATE`;
      lockHeld();
      await new Promise<void>((r) => {
        releaseRevoke = r;
      });
      await tx`DELETE FROM grants WHERE item_id = ${item.id} AND principal_id = ${w.editor.userId}`;
    });
    await locked;

    const racedDelete = deleteArtifactFile(deps, w.editor, item.id, f.id);
    racedDelete.catch(() => {});
    await sleep(60);
    releaseRevoke();
    await holdTx;

    await expect(racedDelete).rejects.toBeInstanceOf(NotFoundError);
    // File survived!
    expect((await listArtifactFiles(deps, w.alice, item.id)).files.map((x) => x.id)).toEqual([f.id]);

    // Rollback via beforeCommit leaves row and bytes intact.
    class Rollback extends Error {}
    await expect(
      deleteArtifactFile(
        {
          ...deps,
          hooks: {
            beforeCommit(op) {
              if (op === "artifact_file.delete") throw new Rollback("abort");
            },
          },
        },
        w.alice,
        item.id,
        f.id,
      ),
    ).rejects.toBeInstanceOf(Rollback);
    expect((await listArtifactFiles(deps, w.alice, item.id)).files.map((x) => x.id)).toEqual([f.id]);
    expect(await deps.blobs.has({ namespace: w.orgId, sha256: sha256Hex(bytes("keep")) })).toBe(true);
  });

  it("preserves shared blobs across items/versions and isolates media_type from blobs.media_type in both directions", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const sharedBytes = bytes("%PDF-1.4\nshared-bytes-content\n");
    const sharedAddr: BlobAddress = { namespace: w.orgId, sha256: sha256Hex(sharedBytes) };

    const htmlA = await publishItem(deps, w.alice, htmlItem("HTML A"));
    const htmlB = await publishItem(deps, w.alice, htmlItem("HTML B"));

    // Direction 1: Store artifact file FIRST as text/plain, then publish PDF item with identical bytes.
    const fileA = await addArtifactFile(deps, w.alice, {
      itemId: htmlA.item.id,
      versionId: htmlA.version.id,
      name: "raw.txt",
      mediaType: "text/plain",
      bytes: sharedBytes,
    });
    const pdf = await publishItem(deps, w.alice, {
      kind: "pdf",
      title: "Shared PDF",
      bytes: sharedBytes,
      mediaType: "application/pdf",
    });

    // Direction 2: Store another artifact file on HTML B with identical bytes as text/csv.
    const fileB = await addArtifactFile(deps, w.alice, {
      itemId: htmlB.item.id,
      versionId: htmlB.version.id,
      name: "table.csv",
      mediaType: "text/csv",
      bytes: sharedBytes,
    });

    // Every reader gets ITS OWN media type, never corrupted by `blobs.media_type`!
    const readPdf = await readVersionBytes(deps, w.alice, pdf.item.id, pdf.version.id);
    expect(readPdf.mediaType).toBe("application/pdf");
    const readFileA = await getArtifactFile(deps, w.alice, htmlA.item.id, fileA.id);
    expect(readFileA.mediaType).toBe("text/plain");
    const readFileB = await getArtifactFile(deps, w.alice, htmlB.item.id, fileB.id);
    expect(readFileB.mediaType).toBe("text/csv");

    // Deleting the PDF item MUST keep the shared blob because fileA and fileB reference it.
    const delPdf = await deleteItem(deps, w.alice, pdf.item.id);
    expect(delPdf).toMatchObject({ blobsPurged: 0, blobsKept: 1, filesDeleted: 0 });
    expect(await deps.blobs.has(sharedAddr)).toBe(true);

    // Deleting fileA MUST keep the shared blob because fileB still references it.
    const delFileA = await deleteArtifactFile(deps, w.alice, htmlA.item.id, fileA.id);
    expect(delFileA).toMatchObject({ deleted: true, blobPurged: false, bytesDeleted: 0 });
    expect(await deps.blobs.has(sharedAddr)).toBe(true);

    // Deleting htmlB removes fileB AND purges the shared blob since no references remain!
    const delHtmlB = await deleteItem(deps, w.alice, htmlB.item.id);
    expect(delHtmlB).toMatchObject({ filesDeleted: 1 });
    expect(await deps.blobs.has(sharedAddr)).toBe(false);
    const [remainingFiles] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM artifact_files WHERE item_id = ${htmlB.item.id}`;
    const [remainingRevs] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM artifact_file_revisions WHERE item_id = ${htmlB.item.id}`;
    expect(remainingFiles?.n).toBe(0);
    expect(remainingRevs?.n).toBe(0);

    // Item delete audit row records filesDeleted.
    const [delAudit] = await auditRows(htmlB.item.id, "item.delete");
    expect(delAudit?.detail).toMatchObject({ filesDeleted: 1 });
  });

  it("purgeDeletedItemPageData sweeps leftover artifact_files and artifact_file_revisions, queues blob_purges for unreferenced blobs, and keeps shared blobs & live items", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const gone = await publishItem(deps, w.alice, htmlItem("OldCodeDeleted"));
    const live = await publishItem(deps, w.alice, htmlItem("LiveItem"));

    const uniqueBytes = bytes(`unique-swept-file-${randomBytes(6).toString("hex")}`);
    const sharedBytes = bytes(`shared-swept-file-${randomBytes(6).toString("hex")}`);
    const uniqueAddr: BlobAddress = { namespace: w.orgId, sha256: sha256Hex(uniqueBytes) };
    const sharedAddr: BlobAddress = { namespace: w.orgId, sha256: sha256Hex(sharedBytes) };

    await addArtifactFile(deps, w.alice, {
      itemId: gone.item.id,
      versionId: gone.version.id,
      name: "unique.txt",
      bytes: uniqueBytes,
    });
    await addArtifactFile(deps, w.alice, {
      itemId: gone.item.id,
      versionId: gone.version.id,
      name: "shared.txt",
      bytes: sharedBytes,
    });
    await addArtifactFile(deps, w.alice, {
      itemId: live.item.id,
      versionId: live.version.id,
      name: "shared-live.txt",
      bytes: sharedBytes,
    });

    // Simulate pre-0021 code tombstoning `gone` without deleting its artifact_files rows.
    await t.handle.sql`UPDATE items SET deleted_at = now() WHERE id = ${gone.item.id}`;

    const swept = await purgeDeletedItemPageData(deps, { limit: 10_000 });
    expect(swept).toMatchObject({
      items: 1,
      filesDeleted: 2,
      fileRevisionsDeleted: 1,
      blobsPurged: 1,
    });

    // Leftover rows for `gone` are removed; `live` is untouched.
    const [goneFiles] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM artifact_files WHERE item_id = ${gone.item.id}`;
    const [goneRevs] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM artifact_file_revisions WHERE item_id = ${gone.item.id}`;
    expect(goneFiles?.n).toBe(0);
    expect(goneRevs?.n).toBe(0);
    expect((await listArtifactFiles(deps, w.alice, live.item.id)).files).toHaveLength(1);

    // Audit row records counts.
    expect(await auditRows(gone.item.id, "artifact.purge")).toEqual([
      {
        action: "artifact.purge",
        outcome: "allowed",
        reason: null,
        actor_user_id: null,
        detail: { counts: { files: 2, fileRevisions: 1, blobsPurged: 1 } },
      },
    ]);

    // Running purgePendingBlobs deletes the unique file's bytes while preserving the shared blob!
    const purged = await purgePendingBlobs(deps);
    expect(purged.bytesDeleted).toBeGreaterThanOrEqual(1);
    expect(await deps.blobs.has(uniqueAddr)).toBe(false);
    expect(await deps.blobs.has(sharedAddr)).toBe(true);
  });

  it("default limits match DEFAULT_FILES_LIMITS (10 MiB / 200 files / 100 MiB)", () => {
    expect(DEFAULT_FILES_LIMITS).toEqual({
      maxFileBytes: 10 * 1024 * 1024,
      maxFiles: 200,
      maxTotalBytes: 100 * 1024 * 1024,
    });
  });
});
