import { useState } from "react";
import { toastError, toastSuccess } from "../lib/toasts";
import { ActionButton } from "./ui";

/** Copies `value` to the clipboard. The value is never logged or shown in the toast. */
export function CopyButton({
  value,
  label = "Copy",
  copiedMessage = "Copied to the clipboard",
  variant = "secondary",
  "data-testid": testId,
}: {
  value: string;
  label?: string;
  copiedMessage?: string;
  variant?: "primary" | "secondary";
  "data-testid"?: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <ActionButton
      label={copied ? "Copied" : label}
      variant={variant}
      data-testid={testId}
      onPress={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          toastSuccess(copiedMessage);
          window.setTimeout(() => setCopied(false), 2000);
        } catch {
          toastError("Could not copy", "Your browser refused clipboard access. Select the text and copy it.");
        }
      }}
    />
  );
}
