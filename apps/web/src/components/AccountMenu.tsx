import { useState } from "react";
import { errorMessage } from "../api/client";
import { navigate } from "../app/router";
import { useSession, useSignedIn } from "../app/session";
import { type ThemePreference, useThemePreference } from "../app/themePreference";
import { toastError } from "../lib/toasts";
import styles from "./AccountMenu.module.css";
import {
  ActionButton,
  ActionIconButton,
  AvatarIcon,
  CaretDownIcon,
  Dialog,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "./ui";

const THEME_OPTIONS: readonly { value: ThemePreference; label: string }[] = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

/** Derives 1–2 uppercase monogram initials from the user's display name or email local part. */
export function getUserInitials(name?: string | null, email?: string | null): string {
  const fromText = (value: string): string => {
    const trimmed = value.trim();
    if (!trimmed) return "";
    const words = trimmed.split(/\s+/).filter((w) => /[a-zA-Z]/.test(w));
    if (words.length >= 2) {
      const first = words[0]?.match(/[a-zA-Z]/)?.[0] ?? "";
      const last = words[words.length - 1]?.match(/[a-zA-Z]/)?.[0] ?? "";
      return (first + last).toUpperCase();
    }
    const parts = trimmed.split(/[._-]+/).filter((p) => /^[a-zA-Z]{2,}/.test(p));
    if (parts.length >= 2) {
      return `${parts[0]?.[0] ?? ""}${parts[parts.length - 1]?.[0] ?? ""}`.toUpperCase();
    }
    const letters = trimmed.replace(/[^a-zA-Z]/g, "");
    return letters ? letters.slice(0, 2).toUpperCase() : "";
  };
  return fromText(name ?? "") || fromText((email ?? "").split("@")[0] ?? "");
}

/**
 * Formats the running hub version and commit SHA for subtle display in the account menu footer.
 * Returns null when neither field is present (older hubs).
 */
export function formatAppVersion(version?: string | null, gitSha?: string | null): string | null {
  const rawVersion = version?.trim() ?? "";
  const rawSha = gitSha?.trim() ?? "";
  if (!rawVersion && !rawSha) return null;

  const normalizedSha =
    rawSha && rawSha !== "dev" && rawSha !== "unknown"
      ? /^[0-9a-fA-F]{7,40}$/.test(rawSha)
        ? rawSha.slice(0, 7).toLowerCase()
        : rawSha
      : "";

  let label: string;
  if (!rawVersion || rawVersion === "0.0.0-dev" || rawVersion === "v0.0.0-dev") {
    label = "dev";
  } else if (/^v?\d/.test(rawVersion)) {
    label = rawVersion.startsWith("v") ? rawVersion : `v${rawVersion}`;
  } else {
    label = rawVersion;
  }

  return normalizedSha ? `${label} (${normalizedSha})` : label;
}

export function AccountMenu({
  compact = false,
  placement = "bottom end",
}: {
  compact?: boolean;
  placement?: "bottom start" | "bottom end";
} = {}) {
  const { user, config } = useSignedIn();
  const { signOut } = useSession();
  const { preference, setPreference } = useThemePreference();
  const [signingOut, setSigningOut] = useState(false);
  const initials = getUserInitials(user.name, user.email);
  const versionLabel = formatAppVersion(config.version, config.git_sha);

  return (
    <Popover type="dialog">
      <PopoverTrigger>
        {compact ? (
          initials ? (
            <ActionButton
              label={initials}
              aria-label="Account"
              variant="ghost"
              size="sm"
              className={styles.monogramTrigger}
              isDisabled={signingOut}
            />
          ) : (
            <ActionIconButton
              icon={AvatarIcon}
              aria-label="Account"
              variant="ghost"
              size="sm"
              isDisabled={signingOut}
            />
          )
        ) : (
          <ActionButton
            label="Account"
            variant="secondary"
            size="sm"
            iconStart={AvatarIcon}
            iconEnd={CaretDownIcon}
            isDisabled={signingOut}
          />
        )}
      </PopoverTrigger>
      <PopoverContent placement={placement} offset={8} containerPadding={12}>
        <Dialog aria-label="Account" size="content" className={styles.panel}>
          <div className={styles.identity} data-testid="signed-in-as">
            <span className={styles.name}>{user.name}</span>
            <span className={styles.email}>{user.email}</span>
            {config.auth_mode === "dev" ? (
              <span className={styles.evalBadge} data-testid="local-eval-badge">
                Local evaluation mode
              </span>
            ) : null}
          </div>
          <div className={styles.themeRow}>
            <span className={styles.themeLabel} id="account-theme-label">
              Theme
            </span>
            <fieldset
              className={styles.themeGroup}
              aria-labelledby="account-theme-label"
              data-testid="theme-switcher"
            >
              {THEME_OPTIONS.map((opt) => {
                const active = preference === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={active}
                    className={
                      active ? `${styles.themeOption} ${styles.themeOptionActive}` : styles.themeOption
                    }
                    onClick={() => setPreference(opt.value)}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </fieldset>
          </div>
          {config.auth_mode === "oidc" || config.auth_mode === "dev" ? (
            <button
              type="button"
              className={styles.action}
              onClick={() => navigate("/settings/tokens")}
              data-testid="account-agent-tokens"
            >
              Agent tokens
            </button>
          ) : null}
          <button
            type="button"
            className={styles.action}
            onClick={() => navigate("/settings/features")}
            data-testid="account-feature-flags"
          >
            Feature flags
          </button>
          <button
            type="button"
            className={styles.action}
            disabled={signingOut}
            onClick={async () => {
              setSigningOut(true);
              try {
                await signOut();
              } catch (err) {
                toastError("Could not sign out", errorMessage(err));
                setSigningOut(false);
              }
            }}
          >
            {signingOut ? "Signing out…" : "Sign out"}
          </button>
          {versionLabel ? (
            <div className={styles.versionFooter} data-testid="app-version">
              {versionLabel}
            </div>
          ) : null}
        </Dialog>
      </PopoverContent>
    </Popover>
  );
}
