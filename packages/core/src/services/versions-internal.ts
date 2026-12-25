// Package-internal version insertion helper shared by items.ts and docx-edit.ts.
// INTERNAL: never re-exported from packages/core/src/index.ts (Section 9.7).

import { eq, sql } from "drizzle-orm";
import { userRankSql } from "../access.js";
import type { Executor } from "../db/client.js";
import {
  items,
  versionAlertMutes,
  versionAlerts,
  versionApprovals,
  versionBlobs,
  versions,
} from "../db/schema.js";
import { newId } from "../ids.js";
import type { ItemRow } from "./common.js";
import type { BlobBinding } from "./uploads.js";

/** Inserts the next version of a (locked) item and makes it current. */
export async function insertVersion(
  tx: Executor,
  item: ItemRow,
  input: {
    authorUserId: string;
    actorAgentId: string | null;
    parentVersionId: string | null;
    message: string | null;
    bindings: BlobBinding[];
  },
): Promise<{ id: string; number: number }> {
  const [maxRow] = await tx
    .select({ max: sql<number>`COALESCE(max(${versions.number}), 0)`.mapWith(Number) })
    .from(versions)
    .where(eq(versions.itemId, item.id));
  const number = (maxRow?.max ?? 0) + 1;
  const id = newId("version");
  await tx.insert(versions).values({
    id,
    orgId: item.orgId,
    itemId: item.id,
    number,
    parentVersionId: input.parentVersionId,
    authorUserId: input.authorUserId,
    actorAgentId: input.actorAgentId,
    message: input.message,
  });
  if (input.bindings.length > 0) {
    await tx.insert(versionBlobs).values(
      input.bindings.map((b) => ({
        orgId: item.orgId,
        versionId: id,
        role: b.role,
        blobSha256: b.sha256,
      })),
    );
  }
  await tx.update(items).set({ currentVersionId: id }).where(eq(items.id, item.id));
  if (number > 1) {
    // Serialize with approval decisions, mutes and sharing via the existing item lock.
    // Snapshot each person's most recent approved version, even across skipped releases.
    // Link-only access never makes an item discoverable in a person's inbox.
    await tx.execute(sql`
      INSERT INTO ${versionAlerts} (org_id, item_id, reviewer_user_id, version_id, approved_version_id)
      SELECT DISTINCT ON (a.reviewer_user_id) items.org_id, items.id, a.reviewer_user_id, ${id}, a.version_id
      FROM ${items}
      JOIN ${versionApprovals} a ON a.item_id = items.id AND a.org_id = items.org_id
      JOIN ${versions} prior ON prior.id = a.version_id
      WHERE items.id = ${item.id} AND items.deleted_at IS NULL
        AND a.status = 'approved' AND prior.number < ${number}
        AND ${userRankSql(sql`a.reviewer_user_id`, false)} > 0
        AND NOT EXISTS (
          SELECT 1 FROM ${versionAlertMutes} m
          WHERE m.item_id = items.id AND m.reviewer_user_id = a.reviewer_user_id
        )
      ORDER BY a.reviewer_user_id, prior.number DESC
      ON CONFLICT (reviewer_user_id, version_id) DO NOTHING
    `);
  }
  return { id, number };
}
