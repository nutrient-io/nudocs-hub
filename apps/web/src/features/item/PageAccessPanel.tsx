import {
  hashKey,
  notifyManager,
  type QueryCache,
  type QueryClient,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ApiError, errorMessage } from "../../api/client";
import type { Item, Version } from "../../api/types";
import { api } from "../../app/api";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ActionButton, InlineAlert, Tag } from "../../components/ui";
import { APPROVE_RISK, type PageAccessLine, pageAccessLines } from "../../lib/pageAccess";
import { toastSuccess } from "../../lib/toasts";
import styles from "./PageAccessPanel.module.css";
import { itemKeys } from "./queries";

/**
 * The "Page access" tab of an html item ("Screens"): what the item's current
 * version asks for, whichever version is displayed, and the item's approvals. Everything shown
 * comes from the `capabilities` object of `get` through pageAccessLines; nothing here works out
 * a status. The owner approves (after a confirmation that states the risk) and revokes (without
 * one, C28); each press sends one request, never again by itself, and then the item is read
 * again, so the tab shows what `get` then reports.
 *
 * `get` reads the capabilities and the item apart, so an answer can describe a version that is no
 * longer current (review round 1). Such an answer shows no line: the panel reads the item once
 * more by itself, once per stale episode whatever the versions it names (the allowance comes back
 * only after an answer that agrees, round 2, F4), and if the answer still disagrees says it could
 * not read what the current version asks for, with a button to ask again.
 *
 * Every read the panel makes is `readAgain`: the item, then its versions, put into the page's two
 * queries together, so the page never holds an item whose current version its versions list lacks
 * (round 2). After a write that succeeded, the tab shows no line and no button until a read
 * that began after the write succeeds, since they would describe the item before the write; when
 * that read fails, a line says the change was saved, with a button to read again (round 2).
 *
 * What the tab must remember while another tab is selected (the tabs unmount it) is kept by the
 * item page, in `usePageAccessMemory`, which also makes the panel's reads and
 * writes, so they finish whichever tab is shown. See `readAgain` for which answer wins.
 */

/** What the Page access tab remembers while it is not the selected tab. */
export interface PageAccessMemory {
  /**
   * A write succeeded, and since then neither has the panel's own read after it succeeded nor
   * have the page's own reads of the item and of its versions succeeded with a pair that agrees.
   */
  unread: boolean;
  /** This stale episode's one read by itself has been made. */
  autoUsed: boolean;
  /** One of the panel's reads (a stale episode's, Try again, Read again) is under way. */
  checking: boolean;
  /** A write, or the read after it, is under way (round 2 of the final review). */
  pending: boolean;
  /**
   * One read; `auto` when it is the stale episode's read by itself. Its failure is shown by what
   * stays. Does nothing while a write is under way.
   */
  recheck(auto?: boolean): void;
  /**
   * One request for one press, then the read after it. Rejects only when the write fails; does
   * nothing while another write is under way.
   */
  write(change: { approve: string[]; revoke: string[] }): Promise<void>;
}

type Flags = Pick<PageAccessMemory, "unread" | "autoUsed" | "checking" | "pending">;

interface MemoryState extends Flags {
  itemId: string;
}

const freshMemory = (itemId: string): MemoryState => ({
  itemId,
  unread: false,
  autoUsed: false,
  checking: false,
  pending: false,
});

/** Per query, how many of the page's own fetches of the item, and of its versions, have ended. */
interface PageReads {
  item: number;
  versions: number;
}

/**
 * Resolves once `idle()` holds, asked on every event of `cache`. Its disposer, put into `waits`
 * until then, unsubscribes and resolves at once (the item page unmounting; the next round of the
 * final review, F11).
 */
export function whenIdle(cache: QueryCache, idle: () => boolean, waits: Set<() => void>): Promise<void> {
  return new Promise<void>((resolve) => {
    if (idle()) {
      resolve();
      return;
    }
    let off = () => {};
    const done = () => {
      off();
      waits.delete(done);
      resolve();
    };
    off = cache.subscribe(() => {
      if (idle()) done();
    });
    waits.add(done);
  });
}

/** The cached item and versions agree: the list holds the item's current version, and so do its capabilities. */
function cachedPairAgrees(queryClient: QueryClient, itemId: string): boolean {
  const item = queryClient.getQueryData<{ item: Item }>(itemKeys.item(itemId))?.item;
  const versions = queryClient.getQueryData<{ versions: Version[] }>(itemKeys.versions(itemId))?.versions;
  if (!item || !versions) return false;
  if (!versions.some((v) => v.id === item.current_version_id)) return false;
  return !item.capabilities || !pageAccessLines(item.capabilities, item.current_version_id).stale;
}

/**
 * Kept by the item page, which outlives its tabs: the Page access tab's memory for the item on
 * screen, and its reads and writes. It starts again when the item changes; a patch from a read of
 * another item is dropped. The stale episode's allowance comes back when the item's answer agrees,
 * whichever tab is shown. A read of the panel answered 404 calls `onNotFound`, which closes the
 * item (round 2 of the final review). Once this item page is gone (another item, the library,
 * or the page's own 404 or error screen), a read or write it started changes nothing: no cache
 * write, no `onNotFound`, no flag (the next round).
 */
export function usePageAccessMemory(item: Item, onNotFound: () => void): PageAccessMemory {
  const queryClient = useQueryClient();
  const [state, setState] = useState<MemoryState>(() => freshMemory(item.id));
  const current = useRef(item.id);
  current.current = item.id;
  const mine = state.itemId === item.id ? state : freshMemory(item.id);
  const itemId = item.id;
  // Whether this item page is still on screen; and the waits of dropped reads, ended on unmount.
  const alive = useRef(true);
  const waits = useRef(new Set<() => void>());
  useEffect(() => {
    alive.current = true;
    const pending = waits.current;
    return () => {
      alive.current = false;
      for (const dispose of [...pending]) dispose();
    };
  }, []);
  const set = useCallback(
    (patch: Partial<Flags>) => {
      if (!alive.current) return;
      setState((prev) => {
        if (itemId !== current.current) return prev;
        return { ...(prev.itemId === itemId ? prev : freshMemory(itemId)), ...patch };
      });
    },
    [itemId],
  );
  /**
   * A patch put on the page after the query notifications already queued (a zero timeout, in the
   * order they were queued) and committed there with them, so the page never shows the tab's new
   * state before the data it follows.
   */
  const later = useCallback(
    (patch: Partial<Flags>) =>
      notifyManager.schedule(() => {
        if (alive.current) flushSync(() => set(patch));
      }),
    [set],
  );
  const notFound = useRef(onNotFound);
  notFound.current = onNotFound;

  // From the query cache, per query: the page's own fetches that ended (succeeded or failed), for
  // dropping an older read of the panel's (the next round); and those that succeeded, for
  // the notice. A write of the panel's, `setQueryData`, is `manual` and not counted. `writeMark` is
  // the success counts when the last write succeeded, while no read since has cleared the notice
  // (round 2 of the final review, F4; the next round).
  const ended = useRef<PageReads>({ item: 0, versions: 0 });
  const succeeded = useRef<PageReads>({ item: 0, versions: 0 });
  const writeMark = useRef<PageReads | null>(null);
  useEffect(() => {
    const itemHash = hashKey(itemKeys.item(itemId));
    const versionsHash = hashKey(itemKeys.versions(itemId));
    ended.current = { item: 0, versions: 0 };
    succeeded.current = { item: 0, versions: 0 };
    writeMark.current = null;
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated") return;
      const { action } = event;
      const success = action.type === "success" && !action.manual;
      if (!success && action.type !== "error") return;
      const key =
        event.query.queryHash === itemHash
          ? "item"
          : event.query.queryHash === versionsHash
            ? "versions"
            : null;
      if (!key) return;
      ended.current[key]++;
      if (!success) return;
      const ok = succeeded.current;
      ok[key]++;
      // The page itself has read both again since the write, and they agree: the notice goes,
      // after the data.
      const mark = writeMark.current;
      if (
        mark &&
        ok.item > mark.item &&
        ok.versions > mark.versions &&
        cachedPairAgrees(queryClient, itemId)
      ) {
        writeMark.current = null;
        later({ unread: false });
      }
    });
  }, [queryClient, itemId, later]);

  const stale = item.capabilities ? pageAccessLines(item.capabilities, item.current_version_id).stale : false;
  useEffect(() => {
    if (!stale && mine.autoUsed) set({ autoUsed: false });
  }, [stale, mine.autoUsed, set]);

  // Each read of the panel's takes the next number when it begins; only the latest may write the
  // cache or clear the notice (the next round of the final review).
  const latest = useRef(0);
  /**
   * Cancels the page's fetches of the item and its versions that are under way (an older answer
   * never replaces what the panel reads), and answers this read's number and how many of the
   * page's own fetches have ended. Every fetch of the page's under way after this began after it.
   */
  const begin = useCallback(async (): Promise<{ read: number; ended: PageReads }> => {
    const read = ++latest.current;
    await Promise.all(
      [itemKeys.item(itemId), itemKeys.versions(itemId)].map((queryKey) =>
        queryClient.cancelQueries({ queryKey, exact: true }),
      ),
    );
    return { read, ended: { ...ended.current } };
  }, [queryClient, itemId]);

  /**
   * Reads the item, then its versions (a list read after the item holds its current version), and
   * puts both into the page's queries in one notification, versions first, with `done` (round 2,
   * F5; H39). Unless this item page is gone: then nothing (the next round). Unless a later read
   * of the panel's has begun: then this one is superseded and ends with `done` alone (the next
   * round, F10). Unless the page has a read of its own of either that began after this one (a
   * refresh): one that ended since, succeeded or failed (the next round), or one still under
   * way. Then the panel's answer is dropped and nothing is cancelled, since that read is newer, and
   * `done` comes once the page's reads have settled (round 2 of the final review). Throws when
   * either read fails, and then changes nothing; a 404 closes the item first.
   */
  const readAgain = useCallback(
    async (began: { read: number; ended: PageReads }, done: Partial<Flags>) => {
      const keys = [itemKeys.item(itemId), itemKeys.versions(itemId)];
      const idle = () =>
        keys.every((queryKey) => (queryClient.getQueryState(queryKey)?.fetchStatus ?? "idle") === "idle");
      let fresh: Awaited<ReturnType<typeof api.getItem>>;
      let list: Awaited<ReturnType<typeof api.listVersions>>;
      try {
        fresh = await api.getItem(itemId);
        list = await api.listVersions(itemId);
      } catch (err) {
        if (alive.current && err instanceof ApiError && err.isNotFound) notFound.current();
        throw err;
      }
      if (!alive.current) return;
      if (began.read !== latest.current) {
        later(done);
        return;
      }
      const e = ended.current;
      if (!idle() || e.item !== began.ended.item || e.versions !== began.ended.versions) {
        await whenIdle(queryClient.getQueryCache(), idle, waits.current);
        later(done);
        return;
      }
      notifyManager.batch(() => {
        queryClient.setQueryData(itemKeys.versions(itemId), list);
        queryClient.setQueryData(itemKeys.item(itemId), fresh);
        writeMark.current = null;
        later({ ...done, unread: false });
      });
    },
    [queryClient, itemId, later],
  );

  // Set at once, so a second press before the page shows `pending` sends nothing, and no read of
  // the panel's begins while a write is under way (the next round of the final review).
  const writing = useRef(false);
  const recheck = useCallback(
    (auto = false) => {
      if (writing.current) return;
      set(auto ? { autoUsed: true, checking: true } : { checking: true });
      void (async () => {
        try {
          await readAgain(await begin(), { checking: false });
        } catch {
          later({ checking: false });
        }
      })();
    },
    [begin, readAgain, later, set],
  );

  const write = useCallback(
    async (change: { approve: string[]; revoke: string[] }) => {
      if (writing.current) return;
      writing.current = true;
      set({ pending: true });
      try {
        await api.setCapabilities(itemId, change);
      } catch (err) {
        writing.current = false;
        set({ pending: false });
        throw err;
      }
      void queryClient.invalidateQueries({ queryKey: itemKeys.audit(itemId) });
      void queryClient.invalidateQueries({ queryKey: ["dashboard"], refetchType: "none" });
      void queryClient.invalidateQueries({ queryKey: ["items"], refetchType: "none" });
      try {
        const began = await begin();
        writeMark.current = { ...succeeded.current };
        set({ unread: true });
        await readAgain(began, { pending: false });
      } catch {
        // The write stays acknowledged; `unread` says so once `pending` goes.
        later({ pending: false });
      } finally {
        writing.current = false;
      }
    },
    [queryClient, itemId, begin, readAgain, later, set],
  );

  return {
    unread: mine.unread,
    autoUsed: mine.autoUsed,
    checking: mine.checking,
    pending: mine.pending,
    recheck,
    write,
  };
}

export function PageAccessPanel({
  item,
  versions,
  memory,
}: {
  item: Item;
  versions: Version[];
  memory: PageAccessMemory;
}) {
  const noteId = useId();
  const [approving, setApproving] = useState<PageAccessLine | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const capabilities = item.capabilities;
  const view = capabilities ? pageAccessLines(capabilities, item.current_version_id) : null;
  /** This answer describes another version than the item's current one. */
  const stale = view?.stale === true;
  const { unread, autoUsed, checking, pending, recheck, write } = memory;
  /** A read or a write of the tab's is under way. */
  const busy = checking || pending;

  // Only while this tab is the selected one (it is mounted only then).
  // Not while a write is under way: a read begun then would be older than the write's own.
  useEffect(() => {
    if (!stale || autoUsed || pending) return;
    recheck(true);
  }, [stale, autoUsed, pending, recheck]);

  if (!capabilities || !view) {
    return (
      <p className={styles.muted} data-testid="page-access">
        The hub did not say what this page asks for.
      </p>
    );
  }
  if (unread && !pending) {
    return (
      <div className={styles.pageAccess} data-testid="page-access" aria-busy={busy}>
        <p className={styles.muted} data-testid="page-access-unread">
          Your change was saved, but this page could not read the item again, so it does not show what the
          page may use now.
        </p>
        <div>
          <ActionButton
            label={checking ? "Reading…" : "Read again"}
            size="sm"
            variant="secondary"
            isDisabled={checking}
            onPress={() => recheck()}
          />
        </div>
      </div>
    );
  }
  if (view.stale) {
    return (
      <div className={styles.pageAccess} data-testid="page-access" aria-busy={busy}>
        {checking || !autoUsed ? (
          <p className={styles.muted} data-testid="page-access-checking">
            Checking what the current version asks for…
          </p>
        ) : (
          <>
            <p className={styles.muted} data-testid="page-access-stale">
              Could not read what the current version asks for.
            </p>
            <div>
              <ActionButton
                label="Try again"
                size="sm"
                variant="secondary"
                isDisabled={pending}
                onPress={() => recheck()}
              />
            </div>
          </>
        )}
      </div>
    );
  }
  const number = versions.find((v) => v.id === capabilities.version_id)?.number;

  const approve = async () => {
    if (!approving || pending) return;
    setError(null);
    try {
      await write({ approve: [approving.name], revoke: [] });
      toastSuccess(
        approving.label !== approving.name
          ? `Approved ${approving.label} (“${approving.name}”) for this page`
          : `Approved “${approving.name}” for this page`,
      );
      setApproving(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const revoke = async (line: PageAccessLine) => {
    if (pending) return;
    setRevokeError(null);
    try {
      await write({ approve: [], revoke: [line.name] });
      toastSuccess(
        line.label !== line.name
          ? `Revoked ${line.label} (“${line.name}”) for this page`
          : `Revoked “${line.name}” for this page`,
      );
    } catch (err) {
      setRevokeError(errorMessage(err));
    }
  };

  return (
    <div className={styles.pageAccess} data-testid="page-access" aria-busy={busy}>
      <p className={styles.muted} data-testid="page-access-version">
        {number !== undefined ? `For the current version (version ${number}).` : "For the current version."}
      </p>
      {view.empty ? (
        <p className={styles.empty} data-testid="page-access-empty">
          {view.empty}
        </p>
      ) : (
        <ul className={styles.lines}>
          {view.lines.map((line) => (
            <li
              key={line.name}
              className={styles.line}
              data-testid="page-access-line"
              data-name={line.name}
              data-status={line.status ?? ""}
              data-granted={line.granted ? "true" : "false"}
            >
              <div className={styles.lineText}>
                <div className={styles.lineHead}>
                  <span className={styles.label} data-testid="page-access-label">
                    {line.label}
                  </span>
                  <code className={styles.name} data-testid="page-access-name">
                    {line.name}
                  </code>
                  <Tag size="sm" variant={line.status === "effective" ? "blue" : "neutral"}>
                    <span data-testid="page-access-state">{line.state}</span>
                  </Tag>
                </div>
                <p className={styles.sentence} data-testid="page-access-sentence">
                  {line.sentence}
                </p>
              </div>
              {line.approve || line.revoke ? (
                <div className={styles.actions}>
                  {line.approve ? (
                    <ActionButton
                      label="Approve"
                      size="sm"
                      variant="secondary"
                      aria-label={`Approve ${line.name}`}
                      isDisabled={pending}
                      onPress={() => {
                        setError(null);
                        setApproving(line);
                      }}
                    />
                  ) : null}
                  {line.revoke ? (
                    <ActionButton
                      label="Revoke"
                      size="sm"
                      variant="secondary"
                      aria-label={`Revoke ${line.name}`}
                      aria-describedby={view.revokeNote ? noteId : undefined}
                      isDisabled={pending}
                      onPress={() => void revoke(line)}
                    />
                  ) : null}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {view.revokeNote ? (
        <p id={noteId} className={styles.muted} data-testid="page-access-revoke-note">
          {view.revokeNote}
        </p>
      ) : null}
      {!capabilities.can_approve && view.lines.length > 0 ? (
        <p className={styles.muted} data-testid="page-access-owner-only">
          Only the owner can approve or revoke what this page may use.
        </p>
      ) : null}
      {revokeError ? (
        <InlineAlert arrangement="multi" variant="error" title="Could not revoke" description={revokeError} />
      ) : null}

      {approving ? (
        <ConfirmDialog
          title={
            approving.label !== approving.name
              ? `Approve ${approving.label} (“${approving.name}”) for “${item.title}”?`
              : `Approve “${approving.name}” for “${item.title}”?`
          }
          confirmLabel="Approve"
          danger
          isPending={pending}
          error={error}
          onConfirm={() => void approve()}
          onCancel={() => setApproving(null)}
        >
          <p>{approving.sentence}</p>
          <p>{APPROVE_RISK}</p>
          <p>The approval holds for later versions that ask for it, until you revoke it.</p>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
