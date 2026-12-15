import type { ReactNode } from "react";
import styles from "./ModalShell.module.css";
import { ActionIconButton, Dialog, DialogTitle, Modal, ModalContent, XIcon } from "./ui";

export interface ModalShellProps {
  isOpen: boolean;
  onClose: () => void;
  title: ReactNode;
  size?: "sm" | "md" | "lg" | "content";
  children: ReactNode;
  footer?: ReactNode;
  /** Makes the body a form, so Enter in a text input submits. The handler guards its own state. */
  onSubmit?: () => void;
  "data-testid"?: string;
  /** False while an action is running, so Escape and outside clicks do not close mid-request. */
  isDismissable?: boolean;
}

/** A Baseline modal dialog with a title, a close button and an optional footer (as the reference). */
export function ModalShell({
  isOpen,
  onClose,
  title,
  size = "md",
  children,
  footer,
  onSubmit,
  isDismissable = true,
  "data-testid": testId,
}: ModalShellProps) {
  const contents = (
    <>
      {children}
      {footer != null ? <div className={styles.footer}>{footer}</div> : null}
    </>
  );
  const body =
    onSubmit != null ? (
      <form
        className={styles.body}
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        {contents}
      </form>
    ) : (
      <div className={styles.body}>{contents}</div>
    );

  return (
    <Modal
      isOpen={isOpen}
      onOpenChange={(next) => !next && isDismissable && onClose()}
      isDismissable={isDismissable}
      isKeyboardDismissDisabled={!isDismissable}
    >
      <ModalContent isDismissable={isDismissable} isKeyboardDismissDisabled={!isDismissable}>
        {() => (
          <Dialog size={size} data-testid={testId}>
            <div className={styles.header}>
              <DialogTitle>
                <span className={styles.title}>{title}</span>
              </DialogTitle>
              <ActionIconButton
                icon={XIcon}
                aria-label="Close"
                variant="tertiary"
                size="sm"
                onPress={onClose}
                isDisabled={!isDismissable}
                className={styles.close}
              />
            </div>
            {body}
          </Dialog>
        )}
      </ModalContent>
    </Modal>
  );
}
