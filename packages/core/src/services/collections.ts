// Flat library collections (flat sets with search, no folder tree).
//
// Visibility & access rules:
// - Any signed-in user or delegated agent in the org may list collections. Each collection's
//   `itemCount` counts ONLY live items visible to the calling principal (excluding org-link-only
//   items, matching listItems/searchItemsPage ), so private items never leak via counts.
// - Creating a collection requires a person in person, or a delegated agent with the `publish`
//   scope. Names are unique case-insensitively within an org (1–80 chars, no control chars).
// - Deleting a collection is creator-only and in-person-only (never an agent token).
// - Adding/removing an item to/from collections requires editor+ rank on the item (under the item
//   row lock) and verifies every collection id belongs to the same org.

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { type Principal, RANK, resolveActor, roleRankSql, visibleItemWhere } from "../access.js";
import { actorFields, deny, runAudited, writeAudit } from "../audit.js";
import type { Executor } from "../db/client.js";
import { collections, itemCollections } from "../db/schema.js";
import { ConflictError, ForbiddenError, InvalidError, NotFoundError } from "../errors.js";
import { newId, normalizeId } from "../ids.js";
import { type CollectionRef, type CoreDeps, requireItem } from "./common.js";

export const COLLECTION_NAME_MAX = 80;
export const COLLECTION_DESCRIPTION_MAX = 300;
export const MAX_COLLECTIONS_PER_ORG = 500;
export const MAX_COLLECTIONS_PER_ITEM = 50;

// biome-ignore lint/suspicious/noControlCharactersInRegex: explicitly rejecting ASCII control chars in collection names
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

export interface CollectionView {
  id: string;
  orgId: string;
  name: string;
  description: string | null;
  itemCount: number;
  createdByUserId: string;
  createdAt: Date;
}

export interface CreateCollectionInput {
  name: string;
  description?: string | null;
}

export interface SetItemCollectionsInput {
  add?: readonly string[];
  remove?: readonly string[];
}

export interface SetItemCollectionsResult {
  itemId: string;
  collections: CollectionRef[];
  changes: { added: string[]; removed: string[] };
}

function normalizeCollectionName(raw: string): string {
  const name = raw.trim();
  if (name.length < 1 || name.length > COLLECTION_NAME_MAX) {
    throw new InvalidError(`collection name must be 1 to ${COLLECTION_NAME_MAX} characters`);
  }
  if (CONTROL_CHARS.test(name)) {
    throw new InvalidError("collection name cannot contain control characters");
  }
  return name;
}

function normalizeCollectionDescription(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > COLLECTION_DESCRIPTION_MAX) {
    throw new InvalidError(`collection description must be at most ${COLLECTION_DESCRIPTION_MAX} characters`);
  }
  if (trimmed.includes("\0")) {
    throw new InvalidError("collection description cannot contain NUL bytes");
  }
  return trimmed;
}

function isUniqueViolation(err: unknown): boolean {
  const code =
    (err as { code?: string; cause?: { code?: string } } | null)?.code ??
    (err as { cause?: { code?: string } } | null)?.cause?.code;
  return code === "23505";
}

/**
 * Lists all flat collections in the principal's organisation, sorted case-insensitively by name.
 * `itemCount` counts ONLY live items the principal can list (org-link-only items excluded).
 */
export async function listCollections(deps: CoreDeps, principal: Principal): Promise<CollectionView[]> {
  const actor = await resolveActor(deps.db, principal);
  const rankExpr = roleRankSql(actor, { includeLink: false });
  const visibleCount = sql<number>`(
    SELECT count(*)::int
    FROM "item_collections" ic
    INNER JOIN "items" ON "items"."org_id" = ic."org_id" AND "items"."id" = ic."item_id"
    WHERE ic."org_id" = "collections"."org_id"
      AND ic."collection_id" = "collections"."id"
      AND ${visibleItemWhere(actor)}
      AND ${rankExpr} > 0
  )`.mapWith(Number);

  const rows = await deps.db
    .select({
      id: collections.id,
      orgId: collections.orgId,
      name: collections.name,
      description: collections.description,
      createdByUserId: collections.createdByUserId,
      createdAt: collections.createdAt,
      itemCount: visibleCount,
    })
    .from(collections)
    .where(eq(collections.orgId, actor.orgId))
    .orderBy(asc(sql`lower(${collections.name})`), asc(collections.id));

  return rows;
}

/**
 * Creates a flat collection in the caller's organisation. Allowed for people in person and
 * delegated agents with the `publish` scope.
 */
export async function createCollection(
  deps: CoreDeps,
  principal: Principal,
  input: CreateCollectionInput,
): Promise<CollectionView> {
  const actor = await resolveActor(deps.db, principal);
  const name = normalizeCollectionName(input.name);
  const description = normalizeCollectionDescription(input.description);

  return runAudited(deps.db, async (tx) => {
    if (!actor.userId) {
      throw deny(
        actor,
        "collection.create",
        new ForbiddenError("service agents cannot create collections"),
        "service_agent",
      );
    }
    if (actor.agentKind === "delegated" && !actor.scopes?.includes("publish")) {
      throw deny(
        actor,
        "collection.create",
        new ForbiddenError("token lacks publish scope"),
        "missing_scope:publish",
      );
    }

    const [countRow] = await tx
      .select({ count: sql<number>`count(*)::int`.mapWith(Number) })
      .from(collections)
      .where(eq(collections.orgId, actor.orgId));
    if ((countRow?.count ?? 0) >= MAX_COLLECTIONS_PER_ORG) {
      throw new InvalidError(`organisation limit of ${MAX_COLLECTIONS_PER_ORG} collections reached`);
    }

    const id = newId("collection");
    let inserted: typeof collections.$inferSelect | undefined;
    try {
      [inserted] = await tx
        .insert(collections)
        .values({
          id,
          orgId: actor.orgId,
          name,
          description,
          createdByUserId: actor.userId,
        })
        .returning();
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictError("a collection with that name already exists");
      }
      throw err;
    }
    if (!inserted) throw new InvalidError("failed to create collection");

    await writeAudit(tx, {
      ...actorFields(actor),
      action: "collection.create",
      outcome: "allowed",
      detail: { collectionId: inserted.id, name: inserted.name },
    });

    return {
      id: inserted.id,
      orgId: inserted.orgId,
      name: inserted.name,
      description: inserted.description,
      itemCount: 0,
      createdByUserId: inserted.createdByUserId,
      createdAt: inserted.createdAt,
    };
  });
}

/**
 * Deletes a flat collection (unlinking all items from it). Creator-only and in-person-only.
 */
export async function deleteCollection(
  deps: CoreDeps,
  principal: Principal,
  collectionId: string,
): Promise<{ id: string; itemsUnlinked: number }> {
  const actor = await resolveActor(deps.db, principal);

  return runAudited(deps.db, async (tx) => {
    if (actor.agentKind !== null || !actor.userId) {
      throw deny(
        actor,
        "collection.delete",
        new ForbiddenError("agent tokens cannot delete collections"),
        "agent_forbidden",
        { detail: { collectionId } },
      );
    }

    const [col] = await tx
      .select()
      .from(collections)
      .where(and(eq(collections.orgId, actor.orgId), eq(collections.id, collectionId)))
      .for("update");
    if (!col) {
      throw deny(actor, "collection.delete", new NotFoundError("collection"), "not_found", {
        detail: { collectionId },
      });
    }
    if (col.createdByUserId !== actor.userId) {
      throw deny(
        actor,
        "collection.delete",
        new ForbiddenError("only the collection creator can delete it"),
        "not_creator",
        { detail: { collectionId } },
      );
    }

    const unlinked = await tx
      .delete(itemCollections)
      .where(and(eq(itemCollections.orgId, actor.orgId), eq(itemCollections.collectionId, col.id)))
      .returning({ itemId: itemCollections.itemId });
    await tx.delete(collections).where(and(eq(collections.orgId, actor.orgId), eq(collections.id, col.id)));

    await writeAudit(tx, {
      ...actorFields(actor),
      action: "collection.delete",
      outcome: "allowed",
      detail: { collectionId: col.id, name: col.name, itemsUnlinked: unlinked.length },
    });

    return { id: col.id, itemsUnlinked: unlinked.length };
  });
}

/**
 * Lists the collections assigned to an item. Requires viewer+ access on the item.
 */
export async function listItemCollections(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
): Promise<CollectionRef[]> {
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    await requireItem(tx, actor, "item.get", itemId, RANK.viewer, { lock: false });
    return tx
      .select({ id: collections.id, name: collections.name })
      .from(itemCollections)
      .innerJoin(
        collections,
        and(eq(collections.orgId, itemCollections.orgId), eq(collections.id, itemCollections.collectionId)),
      )
      .where(and(eq(itemCollections.orgId, actor.orgId), eq(itemCollections.itemId, itemId)))
      .orderBy(asc(sql`lower(${collections.name})`), asc(collections.id));
  });
}

/** Batched lookup of collections for a list of item IDs within one organisation (zero N+1). */
export async function listCollectionsForItems(
  db: Executor,
  orgId: string,
  itemIds: readonly string[],
): Promise<Map<string, CollectionRef[]>> {
  const map = new Map<string, CollectionRef[]>();
  if (itemIds.length === 0) return map;
  const rows = await db
    .select({
      itemId: itemCollections.itemId,
      id: collections.id,
      name: collections.name,
    })
    .from(itemCollections)
    .innerJoin(
      collections,
      and(eq(collections.orgId, itemCollections.orgId), eq(collections.id, itemCollections.collectionId)),
    )
    .where(and(eq(itemCollections.orgId, orgId), inArray(itemCollections.itemId, [...itemIds])))
    .orderBy(asc(sql`lower(${collections.name})`), asc(collections.id));

  for (const r of rows) {
    let list = map.get(r.itemId);
    if (!list) {
      list = [];
      map.set(r.itemId, list);
    }
    list.push({ id: r.id, name: r.name });
  }
  return map;
}

/**
 * Adds and/or removes flat collections on an item. Requires editor+ rank on the item (under the
 * item row lock). Every collection id in `add` must exist in the item's organisation.
 */
export async function setItemCollections(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  input: SetItemCollectionsInput,
): Promise<SetItemCollectionsResult> {
  const actor = await resolveActor(deps.db, principal);

  const canonical = (id: string) => normalizeId(id.trim(), "collection") ?? id.trim();
  const addIds = [...new Set((input.add ?? []).map(canonical).filter(Boolean))];
  const removeIds = [...new Set((input.remove ?? []).map(canonical).filter(Boolean))];
  if (addIds.length === 0 && removeIds.length === 0) {
    throw new InvalidError("specify at least one collection id in add or remove");
  }
  const removeSet = new Set(removeIds);
  for (const id of addIds) {
    if (removeSet.has(id)) {
      throw new InvalidError(`collection ${id} cannot be in both add and remove`);
    }
  }
  if (addIds.length > MAX_COLLECTIONS_PER_ITEM || removeIds.length > MAX_COLLECTIONS_PER_ITEM) {
    throw new InvalidError(`at most ${MAX_COLLECTIONS_PER_ITEM} collections may be changed at once`);
  }

  return runAudited(deps.db, async (tx) => {
    const { item } = await requireItem(tx, actor, "item.collections", itemId, RANK.editor, { lock: true });
    if (!actor.userId) {
      throw deny(
        actor,
        "item.collections",
        new ForbiddenError("service agents cannot modify item collections"),
        "service_agent",
        { itemId: item.id },
      );
    }

    if (addIds.length > 0) {
      const found = await tx
        .select({ id: collections.id })
        .from(collections)
        .where(and(eq(collections.orgId, actor.orgId), inArray(collections.id, addIds)));
      if (found.length !== addIds.length) {
        throw new InvalidError("one or more collection ids do not exist");
      }
    }

    const existing = await tx
      .select({ collectionId: itemCollections.collectionId })
      .from(itemCollections)
      .where(and(eq(itemCollections.orgId, actor.orgId), eq(itemCollections.itemId, item.id)));
    const existingSet = new Set(existing.map((r) => r.collectionId));

    const toAdd = addIds.filter((id) => !existingSet.has(id));
    const toRemove = removeIds.filter((id) => existingSet.has(id));

    const nextTotal = existingSet.size - toRemove.length + toAdd.length;
    if (nextTotal > MAX_COLLECTIONS_PER_ITEM) {
      throw new InvalidError(`an item may belong to at most ${MAX_COLLECTIONS_PER_ITEM} collections`);
    }

    if (toRemove.length > 0) {
      await tx
        .delete(itemCollections)
        .where(
          and(
            eq(itemCollections.orgId, actor.orgId),
            eq(itemCollections.itemId, item.id),
            inArray(itemCollections.collectionId, toRemove),
          ),
        );
    }

    if (toAdd.length > 0) {
      await tx
        .insert(itemCollections)
        .values(
          toAdd.map((collectionId) => ({
            orgId: actor.orgId,
            itemId: item.id,
            collectionId,
            addedByUserId: actor.userId as string,
          })),
        )
        .onConflictDoNothing();
    }

    const after = await tx
      .select({ id: collections.id, name: collections.name })
      .from(itemCollections)
      .innerJoin(
        collections,
        and(eq(collections.orgId, itemCollections.orgId), eq(collections.id, itemCollections.collectionId)),
      )
      .where(and(eq(itemCollections.orgId, actor.orgId), eq(itemCollections.itemId, item.id)))
      .orderBy(asc(sql`lower(${collections.name})`), asc(collections.id));

    await writeAudit(tx, {
      ...actorFields(actor),
      action: "item.collections",
      outcome: "allowed",
      itemId: item.id,
      detail: { added: toAdd, removed: toRemove, total: after.length },
    });

    return {
      itemId: item.id,
      collections: after,
      changes: { added: toAdd, removed: toRemove },
    };
  });
}
