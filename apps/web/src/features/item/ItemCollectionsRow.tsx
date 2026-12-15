import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { errorMessage } from "../../api/client";
import type { CollectionRef } from "../../api/types";
import { api } from "../../app/api";
import { Tag } from "../../components/ui";
import { toastError, toastSuccess } from "../../lib/toasts";
import { collectionsKey, itemsKey } from "../library/LibraryPage";
import styles from "./ItemCollectionsRow.module.css";

export function ItemCollectionsRow({
  itemId,
  assigned,
  editable,
  openSignal = 0,
}: {
  itemId: string;
  assigned: CollectionRef[];
  editable: boolean;
  openSignal?: number;
}) {
  const queryClient = useQueryClient();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (openSignal === 0) return;
    if (editable) setOpen(true);
    wrapRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [openSignal, editable]);

  const orgCols = useQuery({
    queryKey: collectionsKey,
    queryFn: () => api.listCollections(),
    enabled: open && editable,
  });

  const assignedIds = new Set(assigned.map((c) => c.id));

  if (assigned.length === 0 && !editable) return null;

  const syncAfterChange = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["item", itemId] }),
      queryClient.invalidateQueries({ queryKey: itemsKey }),
      queryClient.invalidateQueries({ queryKey: collectionsKey }),
    ]);
  };

  const toggle = async (colId: string) => {
    if (busyId) return;
    setBusyId(colId);
    try {
      const has = assignedIds.has(colId);
      await api.updateItemCollections(itemId, has ? { remove: [colId] } : { add: [colId] });
      await syncAfterChange();
    } catch (err) {
      toastError("Could not update collections", errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const createAndAttach = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    try {
      const created = await api.createCollection(trimmed);
      await api.updateItemCollections(itemId, { add: [created.collection.id] });
      setNewName("");
      await syncAfterChange();
      toastSuccess(`Added to “${created.collection.name}”`);
    } catch (err) {
      toastError("Could not create collection", errorMessage(err));
    } finally {
      setCreating(false);
    }
  };

  return (
    <div ref={wrapRef} className={styles.wrap} data-testid="item-collections">
      <div className={styles.row}>
        <span className={styles.label}>Collections</span>
        <div className={styles.tags}>
          {assigned.map((c) => (
            <Tag key={c.id} size="sm" variant="neutral">
              {c.name}
            </Tag>
          ))}
          {assigned.length === 0 ? <span className={styles.none}>None</span> : null}
          {editable ? (
            <button
              type="button"
              className={styles.toggleBtn}
              data-testid="edit-collections"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
            >
              {open ? "Done" : "+ Collections"}
            </button>
          ) : null}
        </div>
      </div>

      {open && editable ? (
        <div className={styles.picker} data-testid="collections-picker">
          {orgCols.isPending ? <span className={styles.hint}>Loading collections…</span> : null}
          {orgCols.isSuccess && orgCols.data.collections.length > 0 ? (
            <div className={styles.options}>
              {orgCols.data.collections.map((c) => {
                const active = assignedIds.has(c.id);
                return (
                  <button
                    key={c.id}
                    type="button"
                    className={`${styles.option} ${active ? styles.optionActive : ""}`}
                    aria-pressed={active}
                    disabled={busyId === c.id}
                    data-testid="collection-option"
                    data-collection-id={c.id}
                    onClick={() => void toggle(c.id)}
                  >
                    {active ? "✓ " : "+ "}
                    {c.name}
                  </button>
                );
              })}
            </div>
          ) : null}
          <form onSubmit={createAndAttach} className={styles.createForm}>
            <input
              type="text"
              className={styles.input}
              placeholder="New collection name…"
              aria-label="New collection name"
              maxLength={80}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              data-testid="item-new-collection-input"
            />
            <button
              type="submit"
              className={styles.createBtn}
              disabled={creating || !newName.trim()}
              data-testid="item-new-collection-submit"
            >
              {creating ? "Adding…" : "Add"}
            </button>
          </form>
        </div>
      ) : null}
    </div>
  );
}
