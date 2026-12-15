import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { errorMessage } from "../../api/client";
import { api } from "../../app/api";
import { ActionButton, InlineAlert, Tag, TextInput } from "../../components/ui";
import styles from "./FeatureFlagsPage.module.css";

export function DeviceApprovePage({ initialCode }: { initialCode: string | null }) {
  const [inputCode, setInputCode] = useState(initialCode ?? "");
  const [lookupCode, setLookupCode] = useState(initialCode ?? "");
  const [resolvedStatus, setResolvedStatus] = useState<"approved" | "denied" | null>(null);

  const query = useQuery({
    queryKey: ["device-code", lookupCode],
    queryFn: () => api.lookupDeviceCode(lookupCode),
    enabled: lookupCode.trim().length > 0,
    retry: false,
  });

  const resolveMutation = useMutation({
    mutationFn: (decision: "approve" | "deny") => api.resolveDeviceCode(lookupCode, decision),
    onSuccess: (res) => {
      if (res.status === "approved" || res.status === "denied") setResolvedStatus(res.status);
    },
  });

  return (
    <div className={styles.page} data-testid="device-approve-page">
      <div className={styles.header}>
        <h1 className={styles.title}>Approve device sign-in</h1>
        <p className={styles.subtitle}>
          Enter the code displayed by <code>hub login --device</code> to grant delegated access from your
          terminal.
        </p>
      </div>

      <form
        className={styles.list}
        style={{ padding: 18, gap: 12 }}
        onSubmit={(e) => {
          e.preventDefault();
          setResolvedStatus(null);
          setLookupCode(inputCode.trim());
        }}
      >
        <TextInput
          label="Device code"
          placeholder="XXXX-XXXX"
          value={inputCode}
          onChange={setInputCode}
          data-testid="device-code-input"
        />
        <div>
          <ActionButton
            type="submit"
            label="Look up code"
            variant="secondary"
            isDisabled={!inputCode.trim()}
          />
        </div>
      </form>

      {query.isError ? (
        <InlineAlert variant="error" title="Code not found" description={errorMessage(query.error)} />
      ) : null}

      {resolvedStatus ? (
        <InlineAlert
          variant={resolvedStatus === "approved" ? "success" : "info"}
          title={resolvedStatus === "approved" ? "Device approved" : "Device denied"}
          description={
            resolvedStatus === "approved"
              ? "You can return to your terminal — sign-in will complete automatically."
              : "The login request was denied."
          }
        />
      ) : query.data ? (
        <div className={styles.list} style={{ padding: 18, gap: 12 }}>
          <div className={styles.flagTitleRow}>
            <span className={styles.flagName}>{query.data.name}</span>
            <Tag variant="blue">{query.data.user_code}</Tag>
            <Tag variant={query.data.status === "pending" ? "yellow" : "neutral"}>{query.data.status}</Tag>
          </div>
          <div className={styles.flagTitleRow}>
            <span className={styles.flagDesc}>Scopes:</span>
            {query.data.scopes.map((s) => (
              <Tag key={s} variant="neutral">
                {s}
              </Tag>
            ))}
          </div>
          {query.data.status === "pending" ? (
            <div className={styles.controls}>
              <ActionButton
                label="Approve"
                variant="primary"
                isDisabled={resolveMutation.isPending}
                onPress={() => resolveMutation.mutate("approve")}
                data-testid="device-approve-btn"
              />
              <ActionButton
                label="Deny"
                variant="error-secondary"
                isDisabled={resolveMutation.isPending}
                onPress={() => resolveMutation.mutate("deny")}
                data-testid="device-deny-btn"
              />
            </div>
          ) : null}
          {resolveMutation.isError ? (
            <InlineAlert
              variant="error"
              title="Could not update request"
              description={errorMessage(resolveMutation.error)}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
