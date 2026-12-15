import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { GlobalToastRegion, I18nProvider, useUserPreferences } from "../components/ui";
import { toastQueue } from "../lib/toasts";
import styles from "./AppProviders.module.css";
import { ThemePreferenceProvider } from "./themePreference";

function ThemedShell({ children }: { children: ReactNode }) {
  return (
    <div className={styles.root}>
      <I18nProvider locale="en-US">
        {children}
        <GlobalToastRegion toastQueue={toastQueue} />
      </I18nProvider>
    </div>
  );
}

/** Query client, theme (Light / Dark / System preference), i18n and toasts. */
export function AppProviders({ queryClient, children }: { queryClient: QueryClient; children: ReactNode }) {
  const { colorScheme } = useUserPreferences();
  const systemScheme = colorScheme === "dark" ? "dark" : "light";
  return (
    <QueryClientProvider client={queryClient}>
      <ThemePreferenceProvider systemScheme={systemScheme}>
        <ThemedShell>{children}</ThemedShell>
      </ThemePreferenceProvider>
    </QueryClientProvider>
  );
}
