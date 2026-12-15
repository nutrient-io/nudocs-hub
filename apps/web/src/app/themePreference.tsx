import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from "react";

export type ThemePreference = "system" | "light" | "dark";
export type ResolvedColorScheme = "light" | "dark";

export const THEME_STORAGE_KEY = "artifact-hub.theme";

export function parseThemePreference(raw: string | null | undefined): ThemePreference {
  if (raw === "light" || raw === "dark" || raw === "system") return raw;
  return "system";
}

export function resolveColorScheme(
  preference: ThemePreference,
  systemScheme: ResolvedColorScheme,
): ResolvedColorScheme {
  return preference === "system" ? systemScheme : preference;
}

function readStoredPreference(): ThemePreference {
  try {
    return parseThemePreference(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}

function writeStoredPreference(preference: ThemePreference): void {
  try {
    if (preference === "system") {
      window.localStorage.removeItem(THEME_STORAGE_KEY);
    } else {
      window.localStorage.setItem(THEME_STORAGE_KEY, preference);
    }
  } catch {
    // Ignore storage errors in private browsing or restricted contexts.
  }
}

interface ThemePreferenceContextValue {
  preference: ThemePreference;
  resolved: ResolvedColorScheme;
  setPreference: (next: ThemePreference) => void;
}

const ThemePreferenceContext = createContext<ThemePreferenceContextValue>({
  preference: "system",
  resolved: "light",
  setPreference: () => {},
});

export function ThemePreferenceProvider({
  systemScheme,
  children,
}: {
  systemScheme: ResolvedColorScheme;
  children: ReactNode;
}) {
  const [preference, setPreferenceState] = useState<ThemePreference>(readStoredPreference);
  const resolved = resolveColorScheme(preference, systemScheme);

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next);
    writeStoredPreference(next);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = resolved;
    root.style.colorScheme = resolved;
  }, [resolved]);

  return (
    <ThemePreferenceContext.Provider value={{ preference, resolved, setPreference }}>
      {children}
    </ThemePreferenceContext.Provider>
  );
}

export function useThemePreference(): ThemePreferenceContextValue {
  return useContext(ThemePreferenceContext);
}
