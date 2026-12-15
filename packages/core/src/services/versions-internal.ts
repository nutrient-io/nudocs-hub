// Package-internal version insertion helper shared by items.ts and docx-edit.ts.
// INTERNAL: never re-exported from packages/core/src/index.ts (Section 9.7).

import { eq, sql } from "drizzle-orm";
import type { Executor } from "../db/client.js";
import { items, versionBlobs, versions } from "../db/schema.js";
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
  return { id, number };
}
