import { type ReactNode, useLayoutEffect, useRef } from "react";
import { linkClick, type Route } from "../app/router";
import { useSignedIn } from "../app/session";
import { AccountMenu } from "./AccountMenu";
import { NutrientSymbolIcon } from "./icons/NutrientIcons";
import styles from "./Shell.module.css";

function NavLink({ to, active, children }: { to: string; active: boolean; children: ReactNode }) {
  return (
    <a
      href={to}
      onClick={linkClick(to)}
      className={active ? `${styles.navLink} ${styles.active}` : styles.navLink}
      aria-current={active ? "page" : undefined}
    >
      {children}
    </a>
  );
}

/** The header (product, navigation and account) around every signed-in screen. */
export function Shell({ route, children }: { route: Route; children: ReactNode }) {
  const { config } = useSignedIn();
  const brandName = config.brand_name ?? "NuDocs Hub";
  const headerRef = useRef<HTMLElement>(null);
  const fullScreen = route.name === "item" || route.name === "library";

  useLayoutEffect(() => {
    if (fullScreen) {
      document.documentElement.style.setProperty("--hub-header-height", "0px");
      return () => {
        document.documentElement.style.removeProperty("--hub-header-height");
      };
    }
    const header = headerRef.current;
    if (!header) return;
    const sync = () => {
      const height = Math.ceil(header.getBoundingClientRect().height);
      document.documentElement.style.setProperty("--hub-header-height", `${height}px`);
    };
    sync();
    if (typeof ResizeObserver === "undefined") {
      return () => {
        document.documentElement.style.removeProperty("--hub-header-height");
      };
    }
    const observer = new ResizeObserver(sync);
    observer.observe(header);
    return () => {
      observer.disconnect();
      document.documentElement.style.removeProperty("--hub-header-height");
    };
  }, [fullScreen]);

  if (fullScreen) {
    return <main className={styles.mainFull}>{children}</main>;
  }

  return (
    <>
      <header ref={headerRef} className={styles.header}>
        <div className={styles.headerInner}>
          <a href="/" onClick={linkClick("/")} className={styles.brand}>
            <NutrientSymbolIcon width={20} height={14} />
            <span>{brandName}</span>
          </a>
          <nav className={styles.nav} aria-label="Main">
            <NavLink to="/" active={false}>
              Library
            </NavLink>
            <NavLink to="/getting-started" active={route.name === "getting-started"}>
              Connect AI &amp; CLI
            </NavLink>
          </nav>
          <div className={styles.account}>
            <AccountMenu />
          </div>
        </div>
      </header>
      <main className={styles.main}>{children}</main>
    </>
  );
}
