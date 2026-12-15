import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { errorMessage } from "../../api/client";
import type { Scope } from "../../api/types";
import { api } from "../../app/api";
import { useSignedIn } from "../../app/session";
import { CopyButton } from "../../components/CopyButton";
import { ErrorState, Loading } from "../../components/states";
import { ActionButton, InlineAlert, Tag, TextInput } from "../../components/ui";
import { formatTime } from "../../lib/format";
import { toastError, toastSuccess } from "../../lib/toasts";
import styles from "./FeatureFlagsPage.module.css";

const ALL_SCOPES: readonly Scope[] = ["read", "comment", "publish", "share"];

export function TokensPage() {
  const { config } = useSignedIn();
  const canCreate = config.features?.agent_tokens !== false;
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<Scope[]>(["read", "comment", "publish"]);
  const [createdToken, setCreatedToken] = useState<string | null>(null);

  const query = useQuery({
    queryKey: ["agent-tokens"],
    queryFn: () => api.listTokens(),
  });

  const createMutation = useMutation({
    mutationFn: () => api.createToken({ name: name.trim(), scopes, kind: "delegated", expires_in_days: 90 }),
    onSuccess: (res) => {
      setCreatedToken(res.token);
      setName("");
      void queryClient.invalidateQueries({ queryKey: ["agent-tokens"] });
      toastSuccess("Token created", "Copy it now — it will not be shown again.");
    },
    onError: (err) => toastError("Could not create token", errorMessage(err)),
  });

  const revokeMutation = useMutation({
    mutationFn: (id: string) => api.revokeToken(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["agent-tokens"] });
      toastSuccess("Token revoked", "It can no longer access the hub.");
    },
    onError: (err) => toastError("Could not revoke token", errorMessage(err)),
  });

  const toggleScope = (scope: Scope) => {
    setScopes((prev) => (prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]));
  };

  if (query.isPending) return <Loading label="Loading agent tokens…" />;
  if (query.isError) {
    return (
      <div className={styles.page}>
        <ErrorState
          title="Could not load tokens"
          message={errorMessage(query.error)}
          onRetry={() => query.refetch()}
        />
      </div>
    );
  }

  return (
    <div className={styles.page} data-testid="tokens-page">
      <div className={styles.header}>
        <h1 className={styles.title}>Agent tokens</h1>
        <p className={styles.subtitle}>
          Create scoped bearer tokens for CLIs, CI pipelines, and MCP clients. Tokens act on your behalf and
          can be revoked at any time.
        </p>
      </div>

      {createdToken ? (
        <InlineAlert
          variant="success"
          title="Save your new token now"
          description={
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <code style={{ wordBreak: "break-all" }} data-testid="created-token-value">
                {createdToken}
              </code>
              <div>
                <CopyButton value={createdToken} label="Copy token" />
              </div>
            </div>
          }
          onClose={() => setCreatedToken(null)}
        />
      ) : null}

      {canCreate ? (
        <form
          className={styles.list}
          style={{ padding: 18, gap: 14 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && scopes.length > 0 && !createMutation.isPending) createMutation.mutate();
          }}
        >
          <TextInput
            label="Token name"
            placeholder="e.g. Claude Code on MacBook"
            value={name}
            onChange={setName}
            isDisabled={createMutation.isPending}
            data-testid="token-name-input"
          />
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <span className={styles.flagDesc}>Scopes:</span>
            {ALL_SCOPES.map((s) => {
              const active = scopes.includes(s);
              return (
                <ActionButton
                  key={s}
                  label={s}
                  size="sm"
                  variant={active ? "primary" : "secondary"}
                  aria-pressed={active}
                  onPress={() => toggleScope(s)}
                />
              );
            })}
          </div>
          <div>
            <ActionButton
              type="submit"
              label={createMutation.isPending ? "Creating…" : "Create token"}
              variant="primary"
              isDisabled={createMutation.isPending || !name.trim() || scopes.length === 0}
              data-testid="create-token-submit"
            />
          </div>
        </form>
      ) : (
        <InlineAlert
          variant="warning"
          title="Agent token issuance is disabled"
          description="An organization administrator has turned off new agent tokens. Existing tokens cannot authenticate while disabled, and you can still review or revoke them below."
        />
      )}

      <div className={styles.list}>
        {query.data.tokens.length === 0 ? (
          <div className={styles.row}>
            <span className={styles.flagDesc}>No agent tokens yet.</span>
          </div>
        ) : (
          query.data.tokens.map((t) => (
            <div key={t.id} className={styles.row} data-testid="token-row">
              <div className={styles.meta}>
                <div className={styles.flagTitleRow}>
                  <span className={styles.flagName}>{t.name}</span>
                  {t.revoked_at ? <Tag variant="red">Revoked</Tag> : <Tag variant="green">Active</Tag>}
                  {t.scopes.map((s) => (
                    <Tag key={s} variant="neutral">
                      {s}
                    </Tag>
                  ))}
                </div>
                <p className={styles.flagDesc}>
                  Created {formatTime(t.created_at)?.short ?? t.created_at}
                  {t.last_used_at
                    ? ` · Last used ${formatTime(t.last_used_at)?.short ?? t.last_used_at}`
                    : " · Never used"}
                  {t.expires_at ? ` · Expires ${formatTime(t.expires_at)?.short ?? t.expires_at}` : ""}
                </p>
              </div>
              <div className={styles.controls}>
                {!t.revoked_at ? (
                  <ActionButton
                    label="Revoke"
                    variant="error-secondary"
                    size="sm"
                    isDisabled={revokeMutation.isPending}
                    onPress={() => revokeMutation.mutate(t.id)}
                  />
                ) : null}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
