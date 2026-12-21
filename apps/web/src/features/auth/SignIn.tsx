import { useState } from "react";
import { errorMessage } from "../../api/client";
import { loginReturnPath } from "../../app/router";
import { useSession } from "../../app/session";
import { recordViewerEvent } from "../../app/viewerDiagnostics";
import { ActionButton, InlineAlert, TextInput } from "../../components/ui";
import styles from "./SignIn.module.css";

/** Dev mode only (AUTH_MODE=dev): sign in as any address at an allowed domain. */
export function DevSignIn() {
  const { page, signIn } = useSession();
  const brand = page?.brandName ?? "NuDocs Hub";
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const submit = async () => {
    if (pending || !email.trim()) return;
    setPending(true);
    setError(null);
    try {
      await signIn(email.trim());
    } catch (err) {
      setError(errorMessage(err));
      setPending(false);
    }
  };

  return (
    <div className={styles.wrap}>
      <form
        className={styles.card}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        aria-labelledby="sign-in-title"
      >
        <h1 id="sign-in-title" className={styles.title}>
          Sign in to {brand}
        </h1>
        <p className={styles.muted}>
          Local evaluation sign-in (<code>AUTH_MODE=dev</code>): enter an email address at an allowed domain.
          Production deployments require OIDC or Cloudflare Access.
        </p>
        <TextInput
          label="Email"
          type="email"
          name="email"
          autoComplete="email"
          autoFocus
          value={email}
          onChange={setEmail}
          isDisabled={pending}
          validationState={error ? "error" : undefined}
        />
        {error ? (
          <div data-testid="sign-in-error">
            <InlineAlert arrangement="multi" variant="error" title="Could not sign in" description={error} />
          </div>
        ) : null}
        <div>
          <ActionButton
            type="submit"
            label={pending ? "Signing in…" : "Sign in"}
            variant="primary"
            isDisabled={pending || !email.trim()}
          />
        </div>
      </form>
    </div>
  );
}

/** Standard OIDC / GitHub OAuth mode (AUTH_MODE=oidc): redirect to /auth/login. */
export function OidcSignIn() {
  const { page } = useSession();
  const brand = page?.brandName ?? "NuDocs Hub";

  return (
    <div className={styles.wrap}>
      <div className={styles.card}>
        <h1 className={styles.title}>Sign in to {brand}</h1>
        <p className={styles.muted}>
          Continue with your organization&apos;s identity provider to view and publish artifacts.
        </p>
        <div>
          <ActionButton
            label="Sign in"
            variant="primary"
            onPress={() => {
              recordViewerEvent("Sign-in started");
              window.location.assign(
                `/auth/login?next=${encodeURIComponent(loginReturnPath(window.location))}`,
              );
            }}
            data-testid="oidc-sign-in"
          />
        </div>
      </div>
    </div>
  );
}

/** Cloudflare Access mode: the session ended; Access signs the person in again on reload. */
export function SignedOut() {
  return (
    <div className={styles.wrap}>
      <div className={styles.card}>
        <h1 className={styles.title}>You are signed out</h1>
        <p className={styles.muted}>
          Your session has ended. Reload the page to sign in again with your organisation account.
        </p>
        <div>
          <ActionButton label="Reload" variant="primary" onPress={() => window.location.reload()} />
        </div>
      </div>
    </div>
  );
}
