import { useRoute } from "./app/router";
import { useSession } from "./app/session";
import { Shell } from "./components/Shell";
import { ErrorState, Loading, NotFoundPage } from "./components/states";
import styles from "./components/states.module.css";
import { DevSignIn, OidcSignIn, SignedOut } from "./features/auth/SignIn";
import { GettingStartedPage } from "./features/getting-started/GettingStartedPage";
import { ItemPage } from "./features/item/ItemPage";
import { LibraryPage } from "./features/library/LibraryPage";
import { DeviceApprovePage } from "./features/settings/DeviceApprovePage";
import { FeatureFlagsPage } from "./features/settings/FeatureFlagsPage";
import { TokensPage } from "./features/settings/TokensPage";
import { WelcomePage } from "./features/welcome/WelcomePage";

export function App() {
  const { state, page, retry } = useSession();
  const route = useRoute();

  if (state.status === "loading") return <Loading label="Signing you in…" />;
  if (state.status === "error") {
    return (
      <div className={styles.startError}>
        <ErrorState title="Could not start" message={state.message} onRetry={retry} />
      </div>
    );
  }
  if (state.status === "signed-out") {
    if (page?.authMode === "dev") return <DevSignIn />;
    if (page?.authMode === "oidc") return <OidcSignIn />;
    return <SignedOut />;
  }

  return (
    <Shell route={route}>
      {route.name === "library" ? (
        <LibraryPage scope={route.scope ?? "all"} collectionId={route.collectionId ?? ""} />
      ) : null}
      {route.name === "item" ? (
        <ItemPage key={route.id} itemId={route.id} versionId={route.versionId} initialPanel={route.panel} />
      ) : null}
      {route.name === "getting-started" ? <GettingStartedPage /> : null}
      {route.name === "welcome" ? <WelcomePage /> : null}
      {route.name === "settings-features" ? <FeatureFlagsPage /> : null}
      {route.name === "settings-tokens" ? <TokensPage /> : null}
      {route.name === "device" ? <DeviceApprovePage initialCode={route.code} /> : null}
      {route.name === "not-found" ? <NotFoundPage what="page" /> : null}
    </Shell>
  );
}
