import type { SVGProps } from "react";

export type UiIconProps = SVGProps<SVGSVGElement> & { size?: number };

export function CaretDownIcon({ size = 12, ...props }: UiIconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 12 12" fill="none" aria-hidden="true" {...props}>
      <path
        d="M3 4.5L6 7.5L9 4.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function LockIcon({ size = 12, ...props }: UiIconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 12 12" fill="none" aria-hidden="true" {...props}>
      <rect x="2.25" y="5.25" width="7.5" height="5.25" rx="1.25" stroke="currentColor" strokeWidth="1.2" />
      <path
        d="M4 5.25V3.75a2 2 0 1 1 4 0v1.5"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function AvatarIcon({ size = 16, ...props }: UiIconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <circle cx="8" cy="5.5" r="2.75" stroke="currentColor" strokeWidth="1.3" />
      <path
        d="M2.75 13.5c.6-2.3 2.7-3.75 5.25-3.75s4.65 1.45 5.25 3.75"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function EditIcon({ size = 16, ...props }: UiIconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M11.4 2.6a1.4 1.4 0 0 1 2 2L5.5 12.5l-3 .8.8-3 8.1-7.7Z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function XIcon({ size = 16, ...props }: UiIconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}
