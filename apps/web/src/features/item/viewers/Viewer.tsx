import type { ComponentType } from "react";
import type { Kind } from "../../../api/types";
import { DocumentViewer } from "./DocumentViewer";
import { HtmlViewer } from "./HtmlViewer";
import type { ViewerProps } from "./types";

export const VIEWERS: Record<Kind, ComponentType<ViewerProps>> = {
  html: HtmlViewer,
  pdf: DocumentViewer,
  docx: DocumentViewer,
  xlsx: DocumentViewer,
};

export function Viewer(props: ViewerProps) {
  const Chosen = VIEWERS[props.item.kind];
  // Key by version so a version change unmounts the previous frame cleanly.
  return <Chosen key={props.version.id} {...props} />;
}
