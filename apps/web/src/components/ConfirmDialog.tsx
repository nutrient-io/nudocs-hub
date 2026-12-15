import type { ReactNode } from "react";
import { ModalShell } from "./ModalShell";
import { ActionButton, InlineAlert } from "./ui";

export interface ConfirmDialogProps {
  title: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  /** Red confirm button for destructive actions. */
  danger?: boolean;
  isPending?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
  children: ReactNode;
}

/** A confirmation dialog; stays open while the action runs and shows its error inline. */
export function ConfirmDialog({
  title,
  confirmLabel,
  cancelLabel = "Cancel",
  danger = false,
  isPending = false,
  error,
  onConfirm,
  onCancel,
  children,
}: ConfirmDialogProps) {
  return (
    <ModalShell
      isOpen
      onClose={onCancel}
      title={title}
      size="md"
      isDismissable={!isPending}
      data-testid="confirm-dialog"
      footer={
        <>
          <ActionButton label={cancelLabel} variant="secondary" onPress={onCancel} isDisabled={isPending} />
          <ActionButton
            label={isPending ? "Working…" : confirmLabel}
            variant={danger ? "error" : "primary"}
            isDisabled={isPending}
            onPress={onConfirm}
            data-testid="confirm-dialog-confirm"
          />
        </>
      }
    >
      {children}
      {error ? (
        <InlineAlert arrangement="multi" variant="error" title="That did not work" description={error} />
      ) : null}
    </ModalShell>
  );
}
