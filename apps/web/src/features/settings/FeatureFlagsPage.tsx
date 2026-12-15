import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { errorMessage } from "../../api/client";
import { api } from "../../app/api";
import { useSession, useSignedIn } from "../../app/session";
import { ErrorState, Loading } from "../../components/states";
import { ActionButton, Switch, Tag } from "../../components/ui";
import { toastError, toastSuccess } from "../../lib/toasts";
import styles from "./FeatureFlagsPage.module.css";

interface FlagMeta {
  key: string;
  label: string;
  description: string;
}

const FLAG_META: readonly FlagMeta[] = [
  {
    key: "guest_links",
    label: "External guest links",
    description: "Allow artifact owners to issue time-limited guest links for external reviewers.",
  },
  {
    key: "connectors",
    label: "External connectors",
    description: "Enable connector integrations (GitHub, Slack, Linear, Notion, etc.) for artifacts.",
  },
  {
    key: "ai_bridge",
    label: "Sandbox AI bridge",
    description: "Allow interactive HTML artifacts to invoke the server-mediated AI bridge.",
  },
  {
    key: "self_host_onboarding",
    label: "Self-hosting onboarding tips",
    description: "Show self-hosting and agent setup tips in the Getting Started guide.",
  },
  {
    key: "agent_tokens",
    label: "Agent bearer tokens & device login",
    description: "Allow scoped personal/agent bearer tokens and device-code CLI sign-in.",
  },
];

export function FeatureFlagsPage() {
  const { config } = useSignedIn();
  const { refreshConfig } = useSession();
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: ["org-features"],
    queryFn: () => api.getOrgFeatures(),
  });

  const mutation = useMutation({
    mutationFn: ({ key, enabled }: { key: string; enabled: boolean | null }) =>
      api.setOrgFeature(key, enabled),
    onSuccess: (data) => {
      queryClient.setQueryData(["org-features"], data);
      void refreshConfig();
      toastSuccess("Feature setting saved");
    },
    onError: (err) => {
      toastError("Could not update feature flag", errorMessage(err));
    },
  });

  if (query.isPending) return <Loading label="Loading feature flags…" />;
  if (query.isError) {
    return (
      <div className={styles.page}>
        <ErrorState
          title="Could not load feature flags"
          message={errorMessage(query.error)}
          onRetry={() => query.refetch()}
        />
      </div>
    );
  }

  const data = query.data;
  const canManage = data.can_manage !== false;

  return (
    <div className={styles.page} data-testid="feature-flags-page">
      <div className={styles.header}>
        <h1 className={styles.title}>Feature flags</h1>
        <p className={styles.subtitle}>
          {canManage
            ? `Toggle optional features for ${config.org_name}. Environment defaults can be overridden per organization and reset at any time.`
            : `Viewing active feature flags for ${config.org_name}. Only configured organization administrators (ADMIN_EMAILS) can change these settings.`}
        </p>
      </div>
      <div className={styles.list}>
        {FLAG_META.map((flag) => {
          const effective = data.effective[flag.key] ?? false;
          const envDefault = data.defaults[flag.key] ?? false;
          const hasOverride = Object.hasOwn(data.overrides, flag.key);
          const labelId = `feature-flag-label-${flag.key}`;
          return (
            <div key={flag.key} className={styles.row} data-testid={`feature-row-${flag.key}`}>
              <div className={styles.meta}>
                <div className={styles.flagTitleRow}>
                  <span id={labelId} className={styles.flagName}>
                    {flag.label}
                  </span>
                  <span className={styles.flagKey}>{flag.key}</span>
                  {hasOverride ? (
                    <Tag variant="blue">Overridden</Tag>
                  ) : (
                    <Tag variant="neutral">Env default: {envDefault ? "On" : "Off"}</Tag>
                  )}
                </div>
                <p className={styles.flagDesc}>{flag.description}</p>
              </div>
              <div className={styles.controls}>
                {hasOverride && canManage ? (
                  <ActionButton
                    label="Reset"
                    variant="ghost"
                    size="sm"
                    isDisabled={mutation.isPending}
                    onPress={() => mutation.mutate({ key: flag.key, enabled: null })}
                    data-testid={`feature-reset-${flag.key}`}
                  />
                ) : null}
                <Switch
                  aria-labelledby={labelId}
                  isSelected={effective}
                  isDisabled={!canManage || mutation.isPending}
                  onChange={(next) => mutation.mutate({ key: flag.key, enabled: next })}
                  data-testid={`feature-toggle-${flag.key}`}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
