import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

/** Official 8-dot Nutrient symbol from nutrient-brand-guidelines/assets/logotype/nutrient-symbol.svg */
export function NutrientSymbolIcon({ size, width = 19, height = 13, ...props }: IconProps) {
  const w = size !== undefined ? Math.round(size * 1.42) : width;
  const h = size !== undefined ? size : height;
  return (
    <svg width={w} height={h} viewBox="0 0 240 169" fill="currentColor" aria-hidden="true" {...props}>
      <path d="M20 104.287c-11.05 0-20-8.95-20-20s8.95-20 20-20 20 8.95 20 20-8.95 20-20 20Zm200-40c-11.05 0-20 8.95-20 20s8.95 20 20 20 20-8.95 20-20-8.95-20-20-20Zm-189.46 68.96c-8.46 7.1-9.57 19.72-2.47 28.18s19.72 9.57 28.18 2.47 9.57-19.72 2.47-28.18-19.72-9.57-28.18-2.47Zm178.92-97.92c8.46-7.1 9.57-19.72 2.47-28.18s-19.72-9.57-28.18-2.47-9.57 19.72-2.47 28.18 19.72 9.57 28.18 2.47ZM56.25 4.687c-8.46-7.1-21.08-6-28.18 2.47-7.1 8.47-6 21.08 2.47 28.18 8.47 7.1 21.08 6 28.18-2.47 7.1-8.47 6-21.08-2.47-28.18Zm153.21 128.56c-8.46-7.1-21.08-6-28.18 2.47-7.1 8.46-6 21.08 2.47 28.18 8.46 7.1 21.08 6 28.18-2.47 7.1-8.46 6-21.08-2.47-28.18Zm-51.07-42.86c-8.46-7.1-21.08-6-28.18 2.47-7.1 8.47-6 21.08 2.47 28.18 8.47 7.1 21.08 6 28.18-2.47 7.1-8.47 6-21.08-2.47-28.18Zm-51.07-42.85c-8.46-7.1-21.08-6-28.18 2.47-7.1 8.47-6 21.08 2.47 28.18 8.47 7.1 21.08 6 28.18-2.47 7.1-8.47 6-21.08-2.47-28.18Z" />
    </svg>
  );
}

/** Custom Nutrient dotted pushpin on the exact 24×24, r=1 dot grid */
export function DottedPinIcon({ size, width = 22, height = 22, ...props }: IconProps) {
  return (
    <svg
      width={size ?? width}
      height={size ?? height}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      {...props}
    >
      <circle cx="7.5" cy="3" r="1" />
      <circle cx="10.5" cy="3" r="1" />
      <circle cx="13.5" cy="3" r="1" />
      <circle cx="16.5" cy="3" r="1" />
      <circle cx="9.2" cy="6" r="1" />
      <circle cx="14.8" cy="6" r="1" />
      <circle cx="9.2" cy="9" r="1" />
      <circle cx="14.8" cy="9" r="1" />
      <circle cx="7.5" cy="12" r="1" />
      <circle cx="16.5" cy="12" r="1" />
      <circle cx="6" cy="15" r="1" />
      <circle cx="9" cy="15" r="1" />
      <circle cx="12" cy="15" r="1" />
      <circle cx="15" cy="15" r="1" />
      <circle cx="18" cy="15" r="1" />
      <circle cx="12" cy="18" r="1" />
      <circle cx="12" cy="21" r="1" />
    </svg>
  );
}

/** Nutrient dotted comment bubble (assets/dotted-icons/comment.svg) */
export function DottedCommentIcon({ size, width = 17, height = 17, ...props }: IconProps) {
  return (
    <svg
      width={size ?? width}
      height={size ?? height}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      {...props}
    >
      <path d="M10 3a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM7 3a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM4 6a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm0-3a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm9 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm3 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm3 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm3 3a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm0-3a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm0 6a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM4 9a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm18 3a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM4 12a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm12 3a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm-1 3a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm-4 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm2 2a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm-6-5a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm3 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm-6 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm18 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm-3 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm-6-6a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm4 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM9 9a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z" />
    </svg>
  );
}

/** Nutrient dotted clock (assets/dotted-icons/clock.svg) */
export function DottedClockIcon({ size, width = 17, height = 17, ...props }: IconProps) {
  return (
    <svg
      width={size ?? width}
      height={size ?? height}
      viewBox="0 0 32 32"
      fill="currentColor"
      aria-hidden="true"
      {...props}
    >
      <path d="M16 14.67c-.73 0-1.33.6-1.33 1.33s.6 1.33 1.33 1.33 1.33-.6 1.33-1.33-.6-1.33-1.33-1.33Zm0-4c-.73 0-1.33.6-1.33 1.33s.6 1.33 1.33 1.33 1.33-.6 1.33-1.33-.6-1.33-1.33-1.33Zm0-4c-.73 0-1.33.6-1.33 1.33s.6 1.33 1.33 1.33 1.33-.6 1.33-1.33-.6-1.33-1.33-1.33Zm3.77 11.21a1.33 1.33 0 1 0-1.88 1.88 1.33 1.33 0 0 0 1.88-1.88Zm5.66 5.67a1.33 1.33 0 1 0-1.88 1.88 1.33 1.33 0 0 0 1.88-1.88ZM28 14.67a1.33 1.33 0 1 0 0 2.66 1.33 1.33 0 0 0 0-2.66Zm-24 0a1.33 1.33 0 1 0 0 2.66 1.33 1.33 0 0 0 0-2.66ZM14.67 4a1.33 1.33 0 1 0 2.66 0 1.33 1.33 0 0 0-2.66 0Zm0 24a1.33 1.33 0 1 0 2.66 0 1.33 1.33 0 0 0-2.66 0Zm11.9-17.83a1.33 1.33 0 1 0 1.03 2.47 1.33 1.33 0 0 0-1.03-2.47ZM4.4 19.36a1.33 1.33 0 1 0 1.03 2.47 1.33 1.33 0 0 0-1.03-2.47ZM10.17 5.43a1.33 1.33 0 1 0 2.47-1.03 1.33 1.33 0 0 0-2.47 1.03Zm9.19 22.17a1.33 1.33 0 1 0 2.47-1.03 1.33 1.33 0 0 0-2.47 1.03Zm4.19-21.03a1.33 1.33 0 1 0 1.88 1.88 1.33 1.33 0 0 0-1.88-1.88ZM6.57 23.55a1.33 1.33 0 1 0 1.88 1.88 1.33 1.33 0 0 0-1.88-1.88Zm0-15.1a1.33 1.33 0 1 0 1.88-1.88 1.33 1.33 0 0 0-1.88 1.88ZM19.36 4.4a1.33 1.33 0 1 0 2.47 1.03 1.33 1.33 0 0 0-2.47-1.03Zm-9.19 22.17a1.33 1.33 0 1 0 2.47 1.03 1.33 1.33 0 0 0-2.47-1.03ZM4.4 12.64a1.33 1.33 0 1 0 1.03-2.47 1.33 1.33 0 0 0-1.03 2.47Zm22.17 9.19a1.33 1.33 0 1 0 1.03-2.47 1.33 1.33 0 0 0-1.03 2.47Z" />
    </svg>
  );
}

/** Nutrient dotted eye (assets/dotted-icons/eye.svg) */
export function DottedEyeIcon({ size, width = 22, height = 22, ...props }: IconProps) {
  return (
    <svg
      width={size ?? width}
      height={size ?? height}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      {...props}
    >
      <path d="M13 8a1 1 0 1 0-2 0 1 1 0 0 0 2 0Zm-1 3a1 1 0 1 1 0 2 1 1 0 0 1 0-2Zm8 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2Zm-8 6a1 1 0 1 1 0-2 1 1 0 0 1 0 2ZM9.9 8.6a1 1 0 1 0-2 0 1 1 0 0 0 2 0Zm5.2 7.8a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm1-7.8a1 1 0 1 0-2 0 1 1 0 0 0 2 0Zm-7.2 7.8a1 1 0 1 1 0-2 1 1 0 0 1 0 2ZM7 10a1 1 0 1 0-2 0 1 1 0 0 0 2 0Zm11 5a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm1-5a1 1 0 1 0-2 0 1 1 0 0 0 2 0ZM6 15a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm-3-3a1 1 0 1 0 2 0 1 1 0 0 0-2 0Z" />
    </svg>
  );
}

/** Nutrient dotted home (assets/dotted-icons/home.svg) */
export function DottedHomeIcon({ size, width = 17, height = 17, ...props }: IconProps) {
  return (
    <svg
      width={size ?? width}
      height={size ?? height}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      {...props}
    >
      <path d="M12 5a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm2 2a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm3 1a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm1 3a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm-7-5a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM8 9a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm-1 1a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm-1 4a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm13-1a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM6 17a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm13-1a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM6 20a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm13-1a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm-4 1a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm-2-1a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm-4 1a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z" />
    </svg>
  );
}

/** Nutrient dotted folder (assets/dotted-icons/folder.svg) */
export function DottedFolderIcon({ size, width = 17, height = 17, ...props }: IconProps) {
  return (
    <svg
      width={size ?? width}
      height={size ?? height}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      {...props}
    >
      <path d="M2 19a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm12 0a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm-6 0a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm9 0a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm-6 0a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm9-6a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm0 3a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm0-6a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm0-3a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm-3 0a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm-3 0a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm-3 0a1 1 0 1 0 2 0 1 1 0 0 0-2 0ZM8 4a1 1 0 1 0 2 0 1 1 0 0 0-2 0ZM5 4a1 1 0 1 0 2 0 1 1 0 0 0-2 0ZM2 4a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm0 3a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm0 3a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm0 3a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm0 3a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm18 3a1 1 0 1 0 2 0 1 1 0 0 0-2 0Z" />
    </svg>
  );
}

/** Nutrient dotted magnifier (assets/dotted-icons/magnifier.svg) */
export function DottedSearchIcon({ size, width = 16, height = 16, ...props }: IconProps) {
  return (
    <svg
      width={size ?? width}
      height={size ?? height}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      {...props}
    >
      <path d="M13 4a1 1 0 1 1 0 2 1 1 0 0 1 0-2Zm3 1a1 1 0 1 1 0 2 1 1 0 0 1 0-2Zm-6 12a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm8-10a1 1 0 1 1 0 2 1 1 0 0 1 0-2ZM8 15a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm2-10a1 1 0 1 1 0 2 1 1 0 0 1 0-2Zm6 12a1 1 0 1 1 0-2 1 1 0 0 1 0 2ZM8 7a1 1 0 1 1 0 2 1 1 0 0 1 0-2Zm10 8a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm-5 1a1 1 0 1 1 0 2 1 1 0 0 1 0-2Zm7-5a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM8 11a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm-2 6a1 1 0 1 0 2 0 1 1 0 0 0-2 0Zm-1 3a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z" />
    </svg>
  );
}

/** Nutrient dotted page (assets/dotted-icons/page.svg) */
export function DottedPageIcon({ size, width = 17, height = 17, ...props }: IconProps) {
  return (
    <svg
      width={size ?? width}
      height={size ?? height}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      {...props}
    >
      <path d="M13 3a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm5 10a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm1 2a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm0 6a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm-1-11a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm0-6a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm-3 18a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm1-19a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm-3 18a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm-7-8a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm4 8a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm0-18a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM7 21a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm0-6a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm0-6a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm0-6a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z" />
    </svg>
  );
}

/** Nutrient dotted layers (assets/dotted-icons/layers.svg) */
export function DottedLayersIcon({ size, width = 17, height = 17, ...props }: IconProps) {
  return (
    <svg
      width={size ?? width}
      height={size ?? height}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      {...props}
    >
      <path d="M12 2c-.55 0-1 .45-1 1s.45 1 1 1 1-.45 1-1-.45-1-1-1Zm0 14c-.55 0-1 .45-1 1s.45 1 1 1 1-.45 1-1-.45-1-1-1Zm0 7c-.55 0-1-.45-1-1s.45-1 1-1 1 .45 1 1-.45 1-1 1Zm9-15c-.55 0-1 .45-1 1s.45 1 1 1 1-.45 1-1-.45-1-1-1Zm0 7c-.55 0-1 .45-1 1s.45 1 1 1 1-.45 1-1-.45-1-1-1ZM3 8c-.55 0-1 .45-1 1s.45 1 1 1 1-.45 1-1-.45-1-1-1Zm0 7c-.55 0-1 .45-1 1s.45 1 1 1 1-.45 1-1-.45-1-1-1Z" />
    </svg>
  );
}

/** Nutrient dotted MCP / code icon */
export function DottedMcpIcon({ size, width = 17, height = 17, ...props }: IconProps) {
  return (
    <svg
      width={size ?? width}
      height={size ?? height}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      {...props}
    >
      <path d="M7.29 10.71a1 1 0 1 1 1.42-1.42 1 1 0 0 1-1.42 1.42Zm0 3a1 1 0 1 1 1.42-1.42 1 1 0 0 1-1.42 1.42Zm0 3a1 1 0 1 1 1.42-1.42 1 1 0 0 1-1.42 1.42Zm2 2a1 1 0 1 1 1.42-1.42 1 1 0 0 1-1.42 1.42Zm2 2a1 1 0 1 1 1.42-1.42 1 1 0 0 1-1.42 1.42Zm2-2a1 1 0 1 1 1.42-1.42 1 1 0 0 1-1.42 1.42Zm2-2a1 1 0 1 1 1.42-1.42 1 1 0 0 1-1.42 1.42Zm0-3a1 1 0 1 1 1.42-1.42 1 1 0 0 1-1.42 1.42Zm0-3a1 1 0 1 1 1.42-1.42 1 1 0 0 1-1.42 1.42Z" />
    </svg>
  );
}

/** Standard sidebar open/close panel icon (left or right divider) */
export function SidebarPanelIcon({
  side = "right",
  size,
  width = 18,
  height = 18,
  ...props
}: IconProps & { side?: "left" | "right" }) {
  return (
    <svg
      width={size ?? width}
      height={size ?? height}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d={side === "left" ? "M8.5 4v16" : "M15.5 4v16"} />
    </svg>
  );
}

/** Curved arrow icon for snapping the floating canvas toolbar between bottom and left */
export function DockMoveIcon({
  dock = "bottom",
  size,
  width = 22,
  height = 22,
  ...props
}: IconProps & { dock?: "bottom" | "left" }) {
  return (
    <svg
      width={size ?? width}
      height={size ?? height}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {dock === "bottom" ? (
        <>
          <path d="M17 17H11a4 4 0 0 1-4-4V7" />
          <path d="M4 10l3-3 3 3" />
        </>
      ) : (
        <>
          <path d="M7 7v6a4 4 0 0 0 4 4h6" />
          <path d="M14 14l3 3-3 3" />
        </>
      )}
    </svg>
  );
}

/** Crisp pointer cursor icon for default Read / Select text mode */
export function SelectCursorIcon({ size, width = 22, height = 22, ...props }: IconProps) {
  return (
    <svg
      width={size ?? width}
      height={size ?? height}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      {...props}
    >
      <path d="M5.5 3.5 18.8 11.2l-5.7 1.6-2.5 5.6L5.5 3.5Z" />
    </svg>
  );
}

/** Crisp share arrow-out icon for the primary Share button */
export function ShareOutIcon({ size, width = 15, height = 15, ...props }: IconProps) {
  return (
    <svg
      width={size ?? width}
      height={size ?? height}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M11 4h5v5" />
      <path d="M16 4 9.5 10.5" />
      <path d="M14 11.5V15a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 15V7.5A1.5 1.5 0 0 1 5 6h3.5" />
    </svg>
  );
}

/** Crisp chevron-down icon for unmistakable clickable title dropdown */
export function ChevronDownIcon({ size, width = 15, height = 15, ...props }: IconProps) {
  return (
    <svg
      width={size ?? width}
      height={size ?? height}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M5.5 7.75 10 12.25l4.5-4.5" />
    </svg>
  );
}
