// Database-level guarantees, proven with raw SQL that bypasses the services.
import { describe, expect, it } from "vitest";
import { publishItem, RECORDED_STATE_MAX_BYTES } from "../src/index.js";
import { bytes, legacyFixtureId, makeOrg, memoryDeps, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

async function publishedItem() {
  const w = await makeOrg(t.db, ["alice"]);
  const deps = memoryDeps(t.db);
  const { item, version } = await publishItem(deps, w.alice, {
    kind: "html",
    title: "Guarantees",
    bytes: bytes("<p>v1</p>"),
    mediaType: "text/html",
  });
  return { w, deps, item, version };
}

describe("database guarantees", () => {
  it("versions are immutable at the database level (raw UPDATE fails)", async () => {
    const { version } = await publishedItem();
    const sql = t.handle.sql;
    await expect(sql`UPDATE versions SET message = 'rewritten' WHERE id = ${version.id}`).rejects.toThrow(
      /UPDATE on versions is not allowed/,
    );
    const [row] = await sql`SELECT message FROM versions WHERE id = ${version.id}`;
    expect(row?.message).toBeNull();
  });

  it("a recorded annotation state is one row per version and source, of a known source, within its size", async () => {
    const { w, version } = await publishedItem();
    const sql = t.handle.sql;
    const doc = '{"format":"https://pspdfkit.com/instant-json/v1","annotations":[]}';
    await sql`INSERT INTO version_annotation_states (id, org_id, version_id, source, instant_json, sha256)
              VALUES (${legacyFixtureId("ast_schema_test")}, ${w.orgId}, ${version.id}, 'viewer_copy', ${doc}, 'x')`;
    await expect(
      sql`INSERT INTO version_annotation_states (id, org_id, version_id, source, instant_json, sha256)
          VALUES (${legacyFixtureId("ast_schema_test2")}, ${w.orgId}, ${version.id}, 'viewer_copy', ${doc}, 'y')`,
    ).rejects.toThrow(/version_annotation_states_unique/);
    await expect(
      sql`INSERT INTO version_annotation_states (id, org_id, version_id, source, instant_json, sha256)
          VALUES (${legacyFixtureId("ast_schema_test3")}, ${w.orgId}, ${version.id}, 'guess', ${doc}, 'z')`,
    ).rejects.toThrow(/version_annotation_states_source/);
    await expect(
      sql`INSERT INTO version_annotation_states (id, org_id, version_id, source, instant_json, sha256)
          VALUES (${legacyFixtureId("ast_schema_test4")}, ${w.orgId}, ${version.id}, 'working_copy',
                  ${"x".repeat(RECORDED_STATE_MAX_BYTES + 1)}, 'w')`,
    ).rejects.toThrow(/version_annotation_states_size/);
  });

  it("version_blobs rows cannot be updated (raw UPDATE fails)", async () => {
    const { version } = await publishedItem();
    const sql = t.handle.sql;
    await expect(
      sql`UPDATE version_blobs SET role = 'tampered' WHERE version_id = ${version.id}`,
    ).rejects.toThrow(/UPDATE on version_blobs is not allowed/);
  });

  it("audit rows cannot be updated, deleted or truncated (raw SQL fails)", async () => {
    const { item } = await publishedItem();
    const sql = t.handle.sql;
    const [ev] =
      await sql`SELECT id FROM audit_events WHERE item_id = ${item.id} AND action = 'item.publish'`;
    expect(ev).toBeDefined();
    await expect(sql`UPDATE audit_events SET outcome = 'denied' WHERE id = ${ev?.id}`).rejects.toThrow(
      /UPDATE on audit_events is not allowed/,
    );
    await expect(sql`DELETE FROM audit_events WHERE id = ${ev?.id}`).rejects.toThrow(
      /DELETE on audit_events is not allowed/,
    );
    await expect(sql`TRUNCATE audit_events`).rejects.toThrow(/TRUNCATE on audit_events is not allowed/);
    const [still] = await sql`SELECT outcome FROM audit_events WHERE id = ${ev?.id}`;
    expect(still?.outcome).toBe("allowed");
  });

  it("(item, number) is unique", async () => {
    const { w, item, version } = await publishedItem();
    const sql = t.handle.sql;
    await expect(
      sql`INSERT INTO versions (id, org_id, item_id, number, author_user_id)
          VALUES (${legacyFixtureId("ver_dup")}, ${w.orgId}, ${item.id}, ${version.number}, ${w.alice.userId})`,
    ).rejects.toThrow(/versions_item_number_unique/);
  });

  it("a version's parent must belong to the same item", async () => {
    const a = await publishedItem();
    const deps = a.deps;
    const other = await publishItem(deps, a.w.alice, {
      kind: "html",
      title: "Other",
      bytes: bytes("<p>other</p>"),
      mediaType: "text/html",
    });
    const sql = t.handle.sql;
    await expect(
      sql`INSERT INTO versions (id, org_id, item_id, number, parent_version_id, author_user_id)
          VALUES (${legacyFixtureId("ver_cross")}, ${a.w.orgId}, ${a.item.id}, 2, ${other.version.id}, ${a.w.alice.userId})`,
    ).rejects.toThrow(/versions_parent_same_item_fk/);
    // Positive control: a parent from the same item is accepted.
    await sql`INSERT INTO versions (id, org_id, item_id, number, parent_version_id, author_user_id)
              VALUES (${legacyFixtureId("ver_same")}, ${a.w.orgId}, ${a.item.id}, 2, ${a.version.id}, ${a.w.alice.userId})`;
  });

  it("comment threads and comments: anchor on the same item, an author, a body unless deleted, unique numbers per item", async () => {
    const a = await publishedItem();
    const b = await publishItem(a.deps, a.w.alice, {
      kind: "html",
      title: "B",
      bytes: bytes("<p>b</p>"),
      mediaType: "text/html",
    });
    const sql = t.handle.sql;
    const org = a.w.orgId;
    await expect(
      sql`INSERT INTO comment_threads (id, org_id, item_id, version_id) VALUES (${legacyFixtureId("thr_x")}, ${org}, ${a.item.id}, ${b.version.id})`,
    ).rejects.toThrow(/comment_threads_version_same_item_fk/);
    await sql`INSERT INTO comment_threads (id, org_id, item_id, version_id) VALUES (${legacyFixtureId("thr_a")}, ${org}, ${a.item.id}, ${a.version.id})`;
    await sql`INSERT INTO comment_threads (id, org_id, item_id, version_id) VALUES (${legacyFixtureId("thr_b")}, ${org}, ${b.item.id}, ${b.version.id})`;
    await expect(
      sql`INSERT INTO comment_threads (id, org_id, item_id, version_id, quote) VALUES (${legacyFixtureId("thr_q")}, ${org}, ${a.item.id}, ${a.version.id}, '')`,
    ).rejects.toThrow(/comment_threads_quote_length/);
    await expect(
      sql`INSERT INTO comment_threads (id, org_id, item_id, version_id, resolved_at) VALUES (${legacyFixtureId("thr_r")}, ${org}, ${a.item.id}, ${a.version.id}, now())`,
    ).rejects.toThrow(/comment_threads_resolved_by/);
    const user = a.w.alice.userId;
    await expect(
      sql`INSERT INTO comments (id, org_id, thread_id, item_id, number, body) VALUES (${legacyFixtureId("cmt_1")}, ${org}, ${legacyFixtureId("thr_a")}, ${a.item.id}, 1, 'x')`,
    ).rejects.toThrow(/comments_has_author/);
    await expect(
      sql`INSERT INTO comments (id, org_id, thread_id, item_id, number, author_user_id, body) VALUES (${legacyFixtureId("cmt_1")}, ${org}, ${legacyFixtureId("thr_b")}, ${a.item.id}, 1, ${user}, 'x')`,
    ).rejects.toThrow(/comments_thread_same_item_fk/);
    await expect(
      sql`INSERT INTO comments (id, org_id, thread_id, item_id, number, author_user_id, body) VALUES (${legacyFixtureId("cmt_1")}, ${org}, ${legacyFixtureId("thr_a")}, ${a.item.id}, 1, ${user}, NULL)`,
    ).rejects.toThrow(/comments_body_state/);
    await sql`INSERT INTO comments (id, org_id, thread_id, item_id, number, author_user_id, body) VALUES (${legacyFixtureId("cmt_1")}, ${org}, ${legacyFixtureId("thr_a")}, ${a.item.id}, 1, ${user}, 'x')`;
    await expect(
      sql`INSERT INTO comments (id, org_id, thread_id, item_id, number, author_user_id, body) VALUES (${legacyFixtureId("cmt_2")}, ${org}, ${legacyFixtureId("thr_a")}, ${a.item.id}, 1, ${user}, 'y')`,
    ).rejects.toThrow(/comments_item_number_unique/);
    // Deleted: no body.
    await expect(
      sql`UPDATE comments SET deleted_at = now() WHERE id = ${legacyFixtureId("cmt_1")}`,
    ).rejects.toThrow(/comments_body_state/);
    await sql`UPDATE comments SET deleted_at = now(), body = NULL WHERE id = ${legacyFixtureId("cmt_1")}`;
  });

  it("a thread's reopen columns (0010): all null, or a number from 1 and a time with at least one actor", async () => {
    const { w, item, version } = await publishedItem();
    const sql = t.handle.sql;
    const org = w.orgId;
    const user = w.alice.userId;
    // A row written without the columns (as code from before 0010 does) is valid.
    await sql`INSERT INTO comment_threads (id, org_id, item_id, version_id) VALUES (${legacyFixtureId("thr_v6")}, ${org}, ${item.id}, ${version.id})`;
    const [row] = await sql`SELECT reopened_number, reopened_at, reopened_by_user_id, reopened_by_agent_id
      FROM comment_threads WHERE id = ${legacyFixtureId("thr_v6")}`;
    expect(row).toEqual({
      reopened_number: null,
      reopened_at: null,
      reopened_by_user_id: null,
      reopened_by_agent_id: null,
    });
    for (const set of [
      sql`reopened_number = 3`,
      sql`reopened_number = 3, reopened_at = now()`,
      sql`reopened_at = now(), reopened_by_user_id = ${user}`,
      sql`reopened_number = 0, reopened_at = now(), reopened_by_user_id = ${user}`,
    ]) {
      await expect(
        sql`UPDATE comment_threads SET ${set} WHERE id = ${legacyFixtureId("thr_v6")}`,
      ).rejects.toThrow(/comment_threads_reopened_by/);
    }
    await expect(
      sql`UPDATE comment_threads SET reopened_number = 3, reopened_at = now(), reopened_by_user_id = ${legacyFixtureId("usr_nobody")} WHERE id = ${legacyFixtureId("thr_v6")}`,
    ).rejects.toThrow(/comment_threads_reopened_by_user_fk/);
    await sql`UPDATE comment_threads SET reopened_number = 3, reopened_at = now(), reopened_by_user_id = ${user} WHERE id = ${legacyFixtureId("thr_v6")}`;
  });

  it("an item's current version must be one of its own versions", async () => {
    const a = await publishedItem();
    const b = await publishItem(a.deps, a.w.alice, {
      kind: "html",
      title: "B",
      bytes: bytes("<p>b</p>"),
      mediaType: "text/html",
    });
    const sql = t.handle.sql;
    await expect(
      sql`UPDATE items SET current_version_id = ${b.version.id} WHERE id = ${a.item.id}`,
    ).rejects.toThrow(/items_current_version_fk/);
  });
});
