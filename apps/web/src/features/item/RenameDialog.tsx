import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ApiError, errorMessage } from "../../api/client";
import type { Item } from "../../api/types";
import { api, getSessionGeneration } from "../../app/api";
import { ModalShell } from "../../components/ModalShell";
import { ActionButton, InlineAlert, TextInput } from "../../components/ui";
import { toastSuccess } from "../../lib/toasts";
import { invalidateItem, itemKeys } from "./queries";

const TITLE_MAX = 200;

export function RenameDialog({
  item,
  onNotFound,
  onClose,
}: {
  item: Item;
  onNotFound: () => void;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState(item.title);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingRef = useRef(false);

  const trimmed = title.trim();
  const charCount = [...trimmed].length;
  const tooLong = charCount > TITLE_MAX;
  const unchanged = trimmed === item.title;
  const canSubmit = !pending && charCount >= 1 && !tooLong && !unchanged;

  const submit = async () => {
    if (!canSubmit || pendingRef.current) return;
    const sessionGen = getSessionGeneration();
    pendingRef.current = true;
    setPending(true);
    setError(null);
    try {
      const res = await api.renameItem(item.id, trimmed);
      if (getSessionGeneration() !== sessionGen) return;
      queryClient.setQueryData<{ item: Item }>(itemKeys.item(item.id), (prev) =>
        prev ? { ...prev, item: { ...prev.item, title: res.item.title } } : { item: res.item },
      );
      void invalidateItem(queryClient, item.id);
      toastSuccess(`Renamed to “${res.item.title}”`);
      onClose();
    } catch (err) {
      if (getSessionGeneration() !== sessionGen) return;
      if (err instanceof ApiError && err.isNotFound) {
        // Confirm access with GET /api/items/:id before closing so a rolling-deploy hub without
        // PATCH /api/items/:id shows an inline error rather than falsely evicting the item.
        try {
          await api.getItem(item.id);
          if (getSessionGeneration() !== sessionGen) return;
          setError("Renaming is temporarily unavailable. Refresh and try again.");
        } catch (confirmErr) {
          if (getSessionGeneration() !== sessionGen) return;
          if (confirmErr instanceof ApiError && confirmErr.isNotFound) {
            onClose();
            onNotFound();
            return;
          }
          setError(errorMessage(err));
        }
        pendingRef.current = false;
        setPending(false);
        return;
      }
      setError(errorMessage(err));
      pendingRef.current = false;
      setPending(false);
    }
  };

  return (
    <ModalShell
      isOpen
      onClose={onClose}
      onSubmit={() => void submit()}
      title="Rename item"
      size="sm"
      isDismissable={!pending}
      data-testid="rename-dialog"
      footer={
        <>
          <ActionButton label="Cancel" variant="secondary" onPress={onClose} isDisabled={pending} />
          <ActionButton
            label={pending ? "Saving…" : "Save"}
            type="submit"
            variant="primary"
            isDisabled={!canSubmit}
            data-testid="rename-dialog-submit"
          />
        </>
      }
    >
      <TextInput
        label="Title"
        type="text"
        autoComplete="off"
        autoFocus
        value={title}
        onChange={(value) => {
          setTitle(value);
          if (error) setError(null);
        }}
        isDisabled={pending}
        errorMessage={
          tooLong ? `Title must be at most ${TITLE_MAX} characters (${charCount}/${TITLE_MAX}).` : undefined
        }
        description={
          charCount >= 160
            ? `${charCount}/${TITLE_MAX} characters`
            : "Renaming updates the title everywhere without creating a new version."
        }
        data-testid="rename-title-input"
      />
      {error ? (
        <InlineAlert arrangement="multi" variant="error" title="Could not rename item" description={error} />
      ) : null}
    </ModalShell>
  );
}
