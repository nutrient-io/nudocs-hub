import { type InlineAlertProps, ToastQueue } from "../components/ui";

// What GlobalToastRegion renders each toast as (Baseline declares the shape but does not export
// the alias; restated from InlineAlertProps, as the reference does).
type ToastContent = Omit<InlineAlertProps, "onClose"> & { canClose?: boolean };

/** The app's one toast queue, rendered once by AppProviders. */
export const toastQueue = new ToastQueue<ToastContent>({ maxVisibleToasts: 3 });

const TIMEOUT_MS = 5000;

export function toastSuccess(title: string, description = ""): void {
  toastQueue.add({ variant: "success", title, description, canClose: true }, { timeout: TIMEOUT_MS });
}

export function toastError(title: string, description = ""): void {
  toastQueue.add({ variant: "error", title, description, canClose: true }, { timeout: 8000 });
}
