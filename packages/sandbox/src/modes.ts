// Render-mode choice. Pure: the hub passes the item's data class and the
// owner's per-item opt-in; nothing here reads configuration.

export type RenderMode = "static" | "interactive";
export type DataClass = "working" | "confidential" | "customer";

export interface RenderModeInput {
  dataClass: DataClass;
  /** The owner turned interactive mode on for this item. Honoured only for `confidential`. */
  interactiveOptIn: boolean;
}

export function renderModeFor({ dataClass, interactiveOptIn }: RenderModeInput): RenderMode {
  switch (dataClass) {
    case "working":
      return "interactive";
    case "confidential":
      return interactiveOptIn ? "interactive" : "static";
    case "customer":
      return "static";
    default: {
      // An unknown class from a newer schema fails closed.
      const _exhaustive: never = dataClass;
      void _exhaustive;
      return "static";
    }
  }
}
