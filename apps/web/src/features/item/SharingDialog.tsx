import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { errorMessage } from "../../api/client";
import type { GrantableRole, Item, Sharing } from "../../api/types";
import { api } from "../../app/api";
import { useSignedIn } from "../../app/session";
import { CopyButton } from "../../components/CopyButton";
import { ModalShell } from "../../components/ModalShell";
import { ErrorState, Loading } from "../../components/states";
import {
  ActionButton,
  InlineAlert,
  Select,
  Switch,
  TabItem,
  Tabs,
  Tag,
  TextInput,
} from "../../components/ui";
import { toastSuccess } from "../../lib/toasts";
import { invalidateItem, itemKeys } from "./queries";
import styles from "./SharingDialog.module.css";
import { usePeopleSuggestions } from "./usePeopleSuggestions";

const ROLE_ITEMS = [
  { id: "viewer", label: "Viewer" },
  { id: "commenter", label: "Commenter" },
  { id: "editor", label: "Editor" },
];

const GUEST_EXPIRY_ITEMS = [
  { id: "1", label: "1 day" },
  { id: "7", label: "7 days" },
  { id: "30", label: "30 days" },
];

type Change = Parameters<typeof api.share>[1];
export type ShareTab = "people" | "guests";

export interface RecipientDraft {
  email: string;
  picked: { email: string; userId?: string } | null;
}

export const EMPTY_RECIPIENT_DRAFT: RecipientDraft = { email: "", picked: null };

export function pickRecipient(p: { email: string; user_id?: string }): RecipientDraft {
  return {
    email: p.email,
    picked: { email: p.email, ...(p.user_id ? { userId: p.user_id } : {}) },
  };
}

/** Manual edits ALWAYS clear any previously picked `user_id` so clearing and retyping never resurrects a stale ID. */
export function editRecipientEmail(email: string): RecipientDraft {
  return { email, picked: null };
}

export function buildRecipientChange(
  draft: RecipientDraft,
  role: GrantableRole,
): { email: string; role: GrantableRole } | { user_id: string; role: GrantableRole } | null {
  const address = draft.email.trim();
  if (!address) return null;
  const selectedUserId =
    draft.picked?.userId && draft.picked.email === draft.email ? draft.picked.userId : undefined;
  return selectedUserId ? { user_id: selectedUserId, role } : { email: address, role };
}

export function isLocalItemLink(url: string): boolean {
  const host = new URL(url).hostname.replace(/\.$/, "");
  return (
    host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127(?:\.\d+){3}$/.test(host)
  );
}

/** The canonical item URL follows the latest version and contains no guest token or view parameters. */
function ItemLink({ item, link, onClose }: { item: Item; link?: Item["link"]; onClose: () => void }) {
  return (
    <div className={styles.itemLink}>
      <p className={styles.guestHint} data-testid="item-link-access">
        {link?.mode === "organisation"
          ? "Anyone in your organisation with this link can open the latest version."
          : link?.mode === "restricted"
            ? "Only people with access can open the latest version."
            : "This link opens the latest version."}{" "}
        Copying this link does not change permissions.
      </p>
      {isLocalItemLink(item.url) ? (
        <p className={styles.localWarning} data-testid="local-link-warning">
          This Hub is local to this device. To review from another device, use a shared Hub.
        </p>
      ) : null}
      <code className={styles.itemUrl}>{item.url}</code>
      <div className={styles.footerRow}>
        <CopyButton
          value={item.url}
          label="Copy item link"
          copiedMessage="Item link copied"
          variant="secondary"
          data-testid="copy-link"
        />
        <ActionButton label="Done" variant="secondary" onPress={onClose} />
      </div>
    </div>
  );
}

/** Readers can copy a link without mounting owner queries or fetching any grants. */
export function ItemLinkDialog({ item, onClose }: { item: Item; onClose: () => void }) {
  return (
    <ModalShell isOpen onClose={onClose} title="Copy item link" size="sm" data-testid="item-link-dialog">
      <ItemLink item={item} link={item.link} onClose={onClose} />
    </ModalShell>
  );
}

/** Owner only: people by email with a role, organisation link, and external guest links. */
export function SharingDialog({
  item,
  initialTab = "people",
  onClose,
}: {
  item: Item;
  initialTab?: ShareTab;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: itemKeys.sharing(item.id), queryFn: () => api.sharing(item.id) });
  const { config } = useSignedIn();
  const canSearch = config.people_search === true;
  // External guest links (owner only, non-customer items).
  const guestAllowed = item.data_class !== "customer";
  const isOfficeDoc = item.kind === "docx" || item.kind === "xlsx";
  const guestPreviewAvailable =
    item.kind === "docx" || item.kind === "xlsx"
      ? (config.guest_previews?.[item.kind]?.includes(item.data_class) ?? false)
      : true;
  const guestDownloadRequired = isOfficeDoc && !guestPreviewAvailable;
  const resolvedInitialTab: ShareTab = initialTab === "guests" && !guestAllowed ? "people" : initialTab;
  const [activeTab, setActiveTab] = useState<ShareTab>(resolvedInitialTab);
  const [recipient, setRecipient] = useState<RecipientDraft>(EMPTY_RECIPIENT_DRAFT);
  const [role, setRole] = useState<GrantableRole>("viewer");
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const matches = usePeopleSuggestions(
    recipient.email,
    canSearch && recipient.picked?.email !== recipient.email,
  );

  const guestsQuery = useQuery({
    queryKey: ["item", item.id, "guests"],
    queryFn: () => api.listGuestInvites(item.id),
    enabled: guestAllowed,
  });
  const [guestEmail, setGuestEmail] = useState("");
  const [guestDays, setGuestDays] = useState("7");
  const [pin, setPin] = useState<{ id: string; number: number } | null>(null);
  const guestInvites = guestsQuery.data?.invites ?? [];
  const hasPausedLinks = guestInvites.some((invite) => invite.status === "paused");
  // Only the server knows whether a decision predates an objection. An
  // older server without eligibility data must never enable a pin.
  const pinAvailable =
    guestsQuery.isSuccess &&
    !guestsQuery.isFetching &&
    guestsQuery.data.pinnable_version_id === item.current_version_id;
  // Do not silently change an owner's selection if a new draft appears.
  const stalePin = pin !== null && (pin.id !== item.current_version_id || !pinAvailable);
  const [guestAllowDownload, setGuestAllowDownload] = useState(guestDownloadRequired);
  const [guestWatermark, setGuestWatermark] = useState("");
  const effectiveGuestAllowDownload = guestDownloadRequired || guestAllowDownload;
  const [createdGuestUrl, setCreatedGuestUrl] = useState<string | null>(null);
  const [guestPending, setGuestPending] = useState<string | null>(null);
  const [guestError, setGuestError] = useState<string | null>(null);

  const createGuest = async () => {
    const addr = guestEmail.trim();
    if (!addr || guestPending || stalePin) return;
    setGuestPending("create");
    setGuestError(null);
    setCreatedGuestUrl(null);
    try {
      const res = await api.createGuestInvite(item.id, {
        email: addr,
        expires_in_days: Number(guestDays) || 7,
        allow_download: effectiveGuestAllowDownload,
        watermark_text: guestWatermark.trim() || null,
        ...(pin ? { version_id: pin.id } : {}),
      });
      setCreatedGuestUrl(res.url);
      setGuestEmail("");
      setGuestWatermark("");
      void queryClient.invalidateQueries({ queryKey: ["item", item.id, "guests"] });
      toastSuccess(`Guest link created for ${addr}`);
    } catch (err) {
      setGuestError(errorMessage(err));
      if (pin) void invalidateItem(queryClient, item.id);
    } finally {
      setGuestPending(null);
    }
  };

  const resumeGuest = async (inviteId: string) => {
    setGuestPending(`resume:${inviteId}`);
    setGuestError(null);
    try {
      await api.resumeGuestInvite(item.id, inviteId);
      await queryClient.invalidateQueries({ queryKey: ["item", item.id, "guests"] });
      toastSuccess("Guest link resumed");
    } catch (err) {
      setGuestError(errorMessage(err));
      void guestsQuery.refetch();
    } finally {
      setGuestPending(null);
    }
  };

  const revokeGuest = async (inviteId: string, addr: string) => {
    setGuestPending(`revoke:${inviteId}`);
    setGuestError(null);
    try {
      await api.revokeGuestInvite(item.id, inviteId);
      void queryClient.invalidateQueries({ queryKey: ["item", item.id, "guests"] });
      toastSuccess(`Revoked guest link for ${addr}`);
    } catch (err) {
      setGuestError(errorMessage(err));
    } finally {
      setGuestPending(null);
    }
  };

  const apply = async (key: string, change: Change, done: string) => {
    setPending(key);
    setError(null);
    try {
      const result = await api.share(item.id, change);
      queryClient.setQueryData<Sharing>(itemKeys.sharing(item.id), result.sharing);
      void invalidateItem(queryClient, item.id, { item: false });
      const requestedRemovals = [
        ...(result.changes?.removed_user_ids ?? []),
        ...(result.changes?.removed ?? []),
      ];
      if (
        (change.remove_user_ids?.length || change.remove_people?.length) &&
        requestedRemovals.some((r) => !r.removed)
      ) {
        setError("Access had already changed; refreshed the current list.");
        return false;
      }
      toastSuccess(done);
      return true;
    } catch (err) {
      setError(errorMessage(err));
      return false;
    } finally {
      setPending(null);
    }
  };

  const addPerson = async () => {
    const address = recipient.email.trim();
    const personChange = buildRecipientChange(recipient, role);
    if (!address || !personChange || pending) return;
    if (await apply("add", { people: [personChange] }, `Shared with ${address}`)) {
      setRecipient(EMPTY_RECIPIENT_DRAFT);
    }
  };

  const sharing = query.data;
  const people = sharing?.grants.filter((g) => g.principal.type === "user") ?? [];
  const others = sharing?.grants.filter((g) => g.principal.type !== "user") ?? [];
  const orgOn = sharing?.link.mode === "organisation";
  // People who already have access are in the list below, where their role is changed.
  const haveAccessIds = new Set([
    ...(sharing ? [sharing.owner.user_id] : []),
    ...people.flatMap((g) => (g.principal.type === "user" ? [g.principal.id] : [])),
  ]);
  const haveAccessEmails = new Set([
    ...(sharing ? [sharing.owner.email.toLowerCase()] : []),
    ...people.flatMap((g) => (g.principal.type === "user" ? [g.principal.email.toLowerCase()] : [])),
  ]);
  const suggestions = matches.filter((p) =>
    p.user_id ? !haveAccessIds.has(p.user_id) : !haveAccessEmails.has(p.email.toLowerCase()),
  );

  const activeGuestCount = guestInvites.filter((inv) => inv.status === "active").length;
  const guestTabTitle = activeGuestCount > 0 ? `External guests (${activeGuestCount})` : "External guests";

  const peoplePanel = (
    <div className={styles.tabPanel} data-testid="share-people-panel">
      <form
        className={styles.addPerson}
        onSubmit={(e) => {
          e.preventDefault();
          void addPerson();
        }}
      >
        <div className={styles.grow}>
          <TextInput
            label="Add people"
            type={canSearch ? "text" : "email"}
            autoComplete="off"
            placeholder={canSearch ? "Name or work email address" : "Work email address"}
            value={recipient.email}
            onChange={(value) => setRecipient(editRecipientEmail(value))}
            isDisabled={pending !== null}
          />
        </div>
        <div className={styles.roleField}>
          <Select
            label="Role"
            items={ROLE_ITEMS}
            selectedKey={role}
            onSelectionChange={(k) => k && setRole(k as GrantableRole)}
          />
        </div>
        <ActionButton
          type="submit"
          label={pending === "add" ? "Sharing…" : "Share"}
          variant="primary"
          isDisabled={!recipient.email.trim() || pending !== null}
          className={styles.addButton}
        />
      </form>

      {suggestions.length > 0 ? (
        <ul className={styles.suggestions} aria-label="People matching" data-testid="people-suggestions">
          {suggestions.map((p) => (
            <li key={p.user_id ?? p.email}>
              <button
                type="button"
                className={styles.suggestion}
                data-email={p.email}
                data-user-id={p.user_id}
                disabled={pending !== null}
                onClick={() => setRecipient(pickRecipient(p))}
              >
                <span>{p.name || p.email}</span>
                <span className={styles.grantEmail}>{p.email}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {error ? (
        <div data-testid="share-error">
          <InlineAlert
            arrangement="multi"
            variant="error"
            title="Could not change sharing"
            description={error}
          />
        </div>
      ) : null}

      {query.isPending ? <Loading label="Loading sharing…" /> : null}
      {query.isError ? (
        <ErrorState message={errorMessage(query.error)} onRetry={() => void query.refetch()} />
      ) : null}

      {sharing ? (
        <>
          <section aria-labelledby="people-title" className={styles.shareSection}>
            <h3 id="people-title" className={styles.sectionTitle}>
              People with access
            </h3>
            <ul className={styles.grants} data-testid="grants">
              <li className={styles.grant}>
                <div className={styles.grantWho}>
                  <span className={styles.grantName}>{sharing.owner.name || sharing.owner.email}</span>
                  <span className={styles.grantEmail}>{sharing.owner.email}</span>
                </div>
                <span className={styles.ownerRole}>Owner</span>
              </li>
              {people.map((g) => {
                if (g.principal.type !== "user") return null;
                const address = g.principal.email;
                return (
                  <li
                    key={g.principal.id}
                    className={styles.grant}
                    data-testid="grant-row"
                    data-email={address}
                  >
                    <div className={styles.grantWho}>
                      <span className={styles.grantName}>
                        {g.principal.name || address}
                        {!g.principal.signed_in ? (
                          <Tag size="sm" variant="neutral">
                            Not signed in yet
                          </Tag>
                        ) : null}
                      </span>
                      <span className={styles.grantEmail}>{address}</span>
                    </div>
                    <div className={styles.grantActions}>
                      <Select
                        aria-label={`Role for ${address}`}
                        items={ROLE_ITEMS}
                        selectedKey={g.role}
                        isDisabled={pending !== null}
                        onSelectionChange={(k) => {
                          if (k && k !== g.role) {
                            void apply(
                              `role:${g.principal.id}`,
                              { people: [{ user_id: g.principal.id, role: k as GrantableRole }] },
                              `${address} is now ${k}`,
                            );
                          }
                        }}
                        triggerClassName={styles.roleSelect}
                      />
                      <ActionButton
                        label="Remove"
                        size="sm"
                        variant="tertiary"
                        aria-label={`Remove ${address}`}
                        isDisabled={pending !== null}
                        onPress={() =>
                          void apply(
                            `remove:${g.principal.id}`,
                            { remove_user_ids: [g.principal.id] },
                            `Removed ${address}`,
                          )
                        }
                      />
                    </div>
                  </li>
                );
              })}
              {others.map((g) => (
                <li key={`${g.principal.type}:${g.principal.id}`} className={styles.grant}>
                  <div className={styles.grantWho}>
                    <span className={styles.grantName}>
                      {g.principal.type === "agent"
                        ? `Agent ${g.principal.name}`
                        : "Everyone in the organisation"}
                    </span>
                  </div>
                  <span className={styles.ownerRole}>{g.role}</span>
                </li>
              ))}
            </ul>
          </section>

          <section aria-labelledby="link-title" className={`${styles.shareSection} ${styles.sectionDivider}`}>
            <h3 id="link-title" className={styles.sectionTitle}>
              General access
            </h3>
            <div className={styles.linkBlock}>
              <Switch
                label={`Anyone at ${config.org_name ?? "your organisation"} with the link can view`}
                labelPosition="left"
                className={styles.linkSwitch}
                isSelected={orgOn}
                isDisabled={pending !== null}
                onChange={(on: boolean) =>
                  void apply(
                    "org",
                    { organisation: on ? (sharing.link.role ?? "viewer") : "off" },
                    on
                      ? `Anyone at ${config.org_name ?? "your organisation"} with the link can open it`
                      : "Link access turned off",
                  )
                }
              />
              {orgOn ? (
                <div className={styles.linkRoleRow}>
                  <span className={styles.linkRoleLabel}>Link access level</span>
                  <Select
                    aria-label="Role for anyone with the link"
                    items={ROLE_ITEMS}
                    selectedKey={sharing.link.role ?? "viewer"}
                    isDisabled={pending !== null}
                    onSelectionChange={(k) => {
                      if (k && k !== sharing.link.role) {
                        void apply(
                          "org-role",
                          { organisation: k as GrantableRole },
                          `Anyone with the link is now ${k}`,
                        );
                      }
                    }}
                    triggerClassName={styles.roleSelect}
                  />
                </div>
              ) : null}
            </div>
          </section>

          {!guestAllowed ? (
            <p className={styles.customerNotice} data-testid="guest-disabled-notice">
              External guest links are disabled for customer data items.
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );

  const guestsPanel = (
    <section
      aria-label="External guest links"
      className={styles.tabPanel}
      data-testid="guest-invites-section"
    >
      <p className={styles.muted}>
        Invite an external reviewer to this item only. Guests see static view-only content with no access to
        your organisation directory, library, or internal connectors.
      </p>

      {guestError ? (
        <InlineAlert variant="error" title="Could not update guest link" description={guestError} />
      ) : null}

      {createdGuestUrl ? (
        <div className={styles.createdGuest} data-testid="created-guest-url">
          <InlineAlert
            variant="success"
            title="Guest link ready (shown once)"
            description={createdGuestUrl}
          />
          <div className={styles.createdGuestActions}>
            <CopyButton value={createdGuestUrl} label="Copy guest link" copiedMessage="Guest link copied" />
          </div>
        </div>
      ) : null}

      <form
        className={styles.guestForm}
        onSubmit={(e) => {
          e.preventDefault();
          void createGuest();
        }}
      >
        <div className={styles.guestFieldsRow}>
          <TextInput
            label="External email"
            type="email"
            autoComplete="off"
            placeholder="partner@company.com"
            value={guestEmail}
            onChange={setGuestEmail}
            isDisabled={guestPending !== null}
            data-testid="guest-email-input"
          />
          <TextInput
            label="Watermark (optional)"
            autoComplete="off"
            placeholder="e.g. Confidential — Acme"
            value={guestWatermark}
            onChange={setGuestWatermark}
            isDisabled={guestPending !== null}
            data-testid="guest-watermark-input"
          />
        </div>

        {item.kind === "html" ? (
          <div>
            <Switch
              label={`Pin approved v${pin?.number ?? item.current_version_number}`}
              labelPosition="right"
              isSelected={pin !== null}
              isDisabled={guestPending !== null || (!pin && !pinAvailable)}
              onChange={(checked) =>
                setPin(checked ? { id: item.current_version_id, number: item.current_version_number } : null)
              }
            />
            <p className={styles.guestHint}>
              {stalePin
                ? "The review changed. Clear the pin and check the current version before sharing."
                : pin
                  ? `Guests will see v${pin.number} with its current title. A change request pauses access until you resume it after a fresh approval.`
                  : guestsQuery.isFetching
                    ? "Checking reviews…"
                    : guestsQuery.isError
                      ? "Reviews are unavailable. This link follows the latest version."
                      : pinAvailable
                        ? "This link follows the latest version unless you pin it."
                        : "This link follows the latest version. Pinning requires another person's approval after any change request or withdrawal. All reviews must be complete."}
            </p>
          </div>
        ) : null}
        <div className={styles.guestControlsRow}>
          <div className={styles.guestOptions}>
            <div className={styles.expiresField}>
              <Select
                label="Expires"
                items={GUEST_EXPIRY_ITEMS}
                selectedKey={guestDays}
                isDisabled={guestPending !== null}
                onSelectionChange={(k) => {
                  if (k) setGuestDays(String(k));
                }}
              />
            </div>
            <div className={styles.downloadToggle}>
              <Switch
                label="Allow download"
                labelPosition="left"
                isSelected={effectiveGuestAllowDownload}
                isDisabled={guestPending !== null || guestDownloadRequired}
                onChange={setGuestAllowDownload}
              />
            </div>
          </div>

          <ActionButton
            type="submit"
            label={guestPending === "create" ? "Creating…" : "Create guest link"}
            variant="primary"
            isDisabled={!guestEmail.trim() || guestPending !== null || stalePin}
            data-testid="create-guest-link"
          />
        </div>
        {guestDownloadRequired ? (
          <p className={styles.guestHint} data-testid="guest-download-required-notice">
            Server-side preview isn’t configured for this {item.kind === "docx" ? "Word" : "Excel"} file, so
            downloads stay enabled for external guest links.
          </p>
        ) : isOfficeDoc ? (
          <p className={styles.guestHint} data-testid="guest-preview-available-notice">
            A read-only PDF preview is available to external guests even when original downloads are off.
          </p>
        ) : null}
      </form>

      {guestsQuery.isPending ? <Loading label="Loading guest links…" /> : null}
      {guestsQuery.isError ? (
        <ErrorState message={errorMessage(guestsQuery.error)} onRetry={() => void guestsQuery.refetch()} />
      ) : null}

      {guestsQuery.isSuccess ? (
        <div className={`${styles.shareSection} ${styles.sectionDivider}`}>
          <h3 className={styles.sectionTitle}>Guest links</h3>
          {item.kind === "html" ? (
            <div>
              {hasPausedLinks ? (
                <p className={styles.guestHint}>
                  Another person must approve the pinned version after the last change request or withdrawal.
                  Resolve all change requests before resuming.
                </p>
              ) : null}
              <ActionButton
                label="Refresh reviews"
                variant="tertiary"
                size="sm"
                isDisabled={guestPending !== null || guestsQuery.isFetching}
                onPress={() => void guestsQuery.refetch()}
              />
            </div>
          ) : null}
          {guestInvites.length > 0 ? (
            <ul className={styles.grants} data-testid="guest-list">
              {guestInvites.map((inv) => (
                <li
                  key={inv.id}
                  className={`${styles.grant} ${styles.guestRow}`}
                  data-testid="guest-row"
                  data-email={inv.email}
                >
                  <div className={styles.grantWho}>
                    <span className={styles.grantName}>{inv.email}</span>
                    <span className={styles.grantEmail}>
                      {inv.pinned_version_id ? `Pinned v${inv.pinned_version_number}` : "Latest version"} ·{" "}
                      {inv.status} · expires {inv.expires_at.slice(0, 10)}
                      {inv.allow_download ? " · download" : " · view only"}
                      {inv.watermark_text ? ` · watermark “${inv.watermark_text}”` : ""}
                    </span>
                  </div>
                  {inv.status === "paused" ? (
                    <ActionButton
                      label="Resume after approval"
                      variant="tertiary"
                      size="sm"
                      aria-label={`Resume ${inv.email} after approval`}
                      isDisabled={guestPending !== null || guestsQuery.isFetching || inv.can_resume !== true}
                      onPress={() => void resumeGuest(inv.id)}
                    />
                  ) : null}
                  {inv.status === "active" || inv.status === "paused" ? (
                    <ActionButton
                      label="Revoke"
                      variant="tertiary"
                      size="sm"
                      aria-label={`Revoke ${inv.email}`}
                      isDisabled={guestPending !== null}
                      onPress={() => void revokeGuest(inv.id, inv.email)}
                    />
                  ) : (
                    <Tag size="sm" variant="neutral">
                      {inv.status}
                    </Tag>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.muted}>No external guest links yet.</p>
          )}
        </div>
      ) : null}
    </section>
  );

  const showTabs = guestAllowed;

  return (
    <ModalShell
      isOpen
      onClose={onClose}
      title={`Share “${item.title}”`}
      size="lg"
      data-testid="share-dialog"
      footer={<ItemLink item={item} link={sharing?.link} onClose={onClose} />}
    >
      {showTabs ? (
        <Tabs
          aria-label="Sharing options"
          variant="ghost"
          selectedValue={activeTab}
          onSelectionChange={(k) => setActiveTab(String(k) as ShareTab)}
          tabHeaderClassName={styles.tabHeader}
        >
          <TabItem value="people" title="People & Org">
            {peoplePanel}
          </TabItem>
          <TabItem value="guests" title={guestTabTitle}>
            {guestsPanel}
          </TabItem>
        </Tabs>
      ) : (
        peoplePanel
      )}
    </ModalShell>
  );
}
