import { type KeyboardEvent, useRef, useState } from "react";
import { linkClick } from "../../app/router";
import { useSignedIn } from "../../app/session";
import styles from "./WelcomePage.module.css";

type TourTab = "report" | "comments" | "sharing";
type ReadinessFilter = "all" | "ready" | "in-review";

interface SampleMilestone {
  id: string;
  area: string;
  owner: string;
  status: "ready" | "in-review";
  summary: string;
}

const SAMPLE_MILESTONES: readonly SampleMilestone[] = [
  {
    id: "m1",
    area: "Pricing & packaging memo",
    owner: "Product",
    status: "ready",
    summary: "Updated from v1 to v3 on the same hub link; finance sign-off recorded.",
  },
  {
    id: "m2",
    area: "Customer rollout checklist",
    owner: "Solutions",
    status: "in-review",
    summary: "Two open comment threads asking for regional latency benchmarks.",
  },
  {
    id: "m3",
    area: "Security review brief",
    owner: "Engineering",
    status: "ready",
    summary: "Private to the launch team; ready to share with your organization once v4 lands.",
  },
];

interface SampleThread {
  id: string;
  author: string;
  quote: string;
  body: string;
  version: string;
  resolved: boolean;
}

const SAMPLE_THREADS: readonly SampleThread[] = [
  {
    id: "t1",
    author: "Elena Vance",
    quote: "Regional latency benchmarks",
    body: "Could we add the EU-central p95 numbers here before Thursday's launch sync?",
    version: "v2",
    resolved: false,
  },
  {
    id: "t2",
    author: "Marcus Chen",
    quote: "Default sharing scope",
    body: "Confirmed — new items stay private to the author until explicitly shared.",
    version: "v1",
    resolved: true,
  },
];

const TOUR_TABS: readonly { id: TourTab; label: string }[] = [
  { id: "report", label: "Interactive report" },
  { id: "comments", label: "Review comments" },
  { id: "sharing", label: "Private by default" },
];

export function WelcomePage() {
  const { config } = useSignedIn();
  const brandName = config.brand_name?.trim() || "NuDocs Hub";
  const orgLabel = config.org_name?.trim() || "your organization";
  const [tab, setTab] = useState<TourTab>("report");
  const [filter, setFilter] = useState<ReadinessFilter>("all");
  const [checkedIds, setCheckedIds] = useState<ReadonlySet<string>>(() => new Set(["m1", "m3"]));
  const [showResolved, setShowResolved] = useState(false);
  const tabRefs = useRef<Partial<Record<TourTab, HTMLButtonElement | null>>>({});

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % TOUR_TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + TOUR_TABS.length) % TOUR_TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = TOUR_TABS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = TOUR_TABS[nextIndex];
    if (!nextTab) return;
    setTab(nextTab.id);
    tabRefs.current[nextTab.id]?.focus();
  }

  const visibleMilestones =
    filter === "all" ? SAMPLE_MILESTONES : SAMPLE_MILESTONES.filter((m) => m.status === filter);
  const visibleThreads = showResolved ? SAMPLE_THREADS : SAMPLE_THREADS.filter((t) => !t.resolved);

  function toggleMilestone(id: string) {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <article className={styles.page} data-testid="welcome-page">
      <header className={styles.header}>
        <div className={styles.metaRow}>
          <span className={styles.badge} data-testid="welcome-readonly-badge">
            Sample artifact · Read-only
          </span>
          <span className={styles.versionPill}>v3 · Stable link</span>
        </div>
        <h1 className={styles.title}>Welcome to {brandName}</h1>
        <p className={styles.subtitle}>
          Publish interactive reports, specs, PDFs, Word docs, and spreadsheets straight from your AI
          assistant — private by default, versioned on one link, and built for team review.
        </p>
      </header>

      <section className={styles.stage} aria-label="Interactive welcome preview">
        <div className={styles.tabBar} role="tablist" aria-label="Welcome tour">
          {TOUR_TABS.map((entry, index) => {
            const active = tab === entry.id;
            return (
              <button
                key={entry.id}
                ref={(el) => {
                  tabRefs.current[entry.id] = el;
                }}
                type="button"
                role="tab"
                id={`welcome-tab-${entry.id}`}
                tabIndex={active ? 0 : -1}
                aria-selected={active}
                aria-controls={`welcome-panel-${entry.id}`}
                className={`${styles.tab} ${active ? styles.tabActive : ""}`}
                onClick={() => setTab(entry.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
              >
                {entry.label}
              </button>
            );
          })}
        </div>

        {tab === "report" ? (
          <div
            role="tabpanel"
            id="welcome-panel-report"
            aria-labelledby="welcome-tab-report"
            className={styles.panel}
            data-testid="welcome-panel-report"
          >
            <div className={styles.panelHead}>
              <div>
                <h2 className={styles.panelTitle}>Q4 Launch Readiness</h2>
                <p className={styles.panelHint}>
                  Try filtering or toggling rows — local preview only, nothing is saved.
                </p>
              </div>
              <fieldset className={styles.filterGroup} aria-label="Filter readiness items">
                {(
                  [
                    ["all", "All"],
                    ["ready", "Ready"],
                    ["in-review", "In review"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={filter === value}
                    className={`${styles.filterChip} ${filter === value ? styles.filterChipActive : ""}`}
                    onClick={() => setFilter(value)}
                  >
                    {label}
                  </button>
                ))}
              </fieldset>
            </div>

            <div className={styles.metrics}>
              <div className={styles.metricCard}>
                <span className={styles.metricValue}>
                  {checkedIds.size}/{SAMPLE_MILESTONES.length}
                </span>
                <span className={styles.metricLabel}>Checked off locally</span>
              </div>
              <div className={styles.metricCard}>
                <span className={styles.metricValue}>1 link</span>
                <span className={styles.metricLabel}>Updated in place from v1 → v3</span>
              </div>
              <div className={styles.metricCard}>
                <span className={styles.metricValue}>Private</span>
                <span className={styles.metricLabel}>Only invited teammates can view</span>
              </div>
            </div>

            <ul className={styles.milestoneList}>
              {visibleMilestones.map((m) => {
                const checked = checkedIds.has(m.id);
                return (
                  <li key={m.id} className={styles.milestoneRow} data-testid="welcome-milestone-row">
                    <label className={styles.milestoneLabel}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleMilestone(m.id)}
                        className={styles.checkbox}
                      />
                      <span className={styles.milestoneBody}>
                        <span className={styles.milestoneHead}>
                          <span className={checked ? styles.milestoneDone : styles.milestoneName}>
                            {m.area}
                          </span>
                          <span className={styles.ownerChip}>{m.owner}</span>
                          <span className={m.status === "ready" ? styles.statusReady : styles.statusReview}>
                            {m.status === "ready" ? "Ready" : "In review"}
                          </span>
                        </span>
                        <span className={styles.milestoneSummary}>{m.summary}</span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}

        {tab === "comments" ? (
          <div
            role="tabpanel"
            id="welcome-panel-comments"
            aria-labelledby="welcome-tab-comments"
            className={styles.panel}
            data-testid="welcome-panel-comments"
          >
            <div className={styles.panelHead}>
              <div>
                <h2 className={styles.panelTitle}>Anchored feedback on every version</h2>
                <p className={styles.panelHint}>
                  Teammates comment directly on an artifact, and your AI can read open threads to publish the
                  next revision.
                </p>
              </div>
              <label className={styles.toggleLabel}>
                <input
                  type="checkbox"
                  checked={showResolved}
                  onChange={(e) => setShowResolved(e.currentTarget.checked)}
                />
                <span>Show resolved</span>
              </label>
            </div>

            <ul className={styles.threadList}>
              {visibleThreads.map((thread) => (
                <li key={thread.id} className={styles.threadCard} data-testid="welcome-thread-card">
                  <div className={styles.threadMeta}>
                    <strong>{thread.author}</strong>
                    <span className={styles.versionPill}>{thread.version}</span>
                    {thread.resolved ? <span className={styles.statusReady}>Resolved</span> : null}
                  </div>
                  <blockquote className={styles.threadQuote}>“{thread.quote}”</blockquote>
                  <p className={styles.threadBody}>{thread.body}</p>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {tab === "sharing" ? (
          <div
            role="tabpanel"
            id="welcome-panel-sharing"
            aria-labelledby="welcome-tab-sharing"
            className={styles.panel}
            data-testid="welcome-panel-sharing"
          >
            <h2 className={styles.panelTitle}>How {brandName} keeps sharing calm and safe</h2>
            <div className={styles.pillarGrid}>
              <div className={styles.pillarCard}>
                <h3>Published by your AI</h3>
                <p>
                  Connect Claude, ChatGPT, Cursor, or the <code>nhub</code> CLI once. Ask for a report, memo,
                  or interactive page and get a link back automatically — no manual uploads.
                </p>
              </div>
              <div className={styles.pillarCard}>
                <h3>Private until you share</h3>
                <p>
                  Artifacts are private by default unless you ask your AI to share at publish time. Share with
                  specific colleagues, open to {orgLabel}, or post an access-checked link to Slack whenever
                  you are ready.
                </p>
              </div>
              <div className={styles.pillarCard}>
                <h3>One link across revisions</h3>
                <p>
                  When you ask your AI to revise a document, it publishes a new version to the same URL so
                  bookmarks, Slack threads, and review comments stay connected.
                </p>
              </div>
            </div>
          </div>
        ) : null}
      </section>

      <footer className={styles.ctaBar}>
        <div>
          <h2 className={styles.ctaTitle}>Ready to publish your first artifact?</h2>
          <p className={styles.ctaBody}>
            Connect your AI assistant in under a minute — your published items will show up in your Library
            automatically.
          </p>
        </div>
        <div className={styles.ctaActions}>
          <a
            href="/getting-started"
            onClick={linkClick("/getting-started")}
            className={styles.primaryCta}
            data-testid="welcome-connect-link"
          >
            Connect AI &amp; CLI
          </a>
          <a href="/" onClick={linkClick("/")} className={styles.secondaryCta}>
            Back to Library
          </a>
        </div>
      </footer>
    </article>
  );
}
