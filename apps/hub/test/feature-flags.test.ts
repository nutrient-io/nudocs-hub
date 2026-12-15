// Org branding, feature-flag env defaults, runtime DB overrides,
// fail-closed enforcement, and human-in-person gate.

import { describe, expect, it } from "vitest";
import { APP_ORIGIN, devAgent, email, makeHub, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const SAME_SITE = { Origin: APP_ORIGIN, "X-Hub-Request": "1" };

describe("org branding & feature flags", () => {
  it("exposes org_name, brand_name and default feature flags in /api/config", async () => {
    const hub = makeHub(t.db, {
      ORG_NAME: "Acme Corp",
      BRAND_NAME: "Acme Hub",
      FEATURE_DWS_UPGRADE_CTA: "0",
    });
    const res = await hub.app.request("/api/config", { headers: session(email("cfg")) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      org_name: string;
      brand_name: string;
      features: Record<string, boolean>;
    };
    expect(body.org_name).toBe("Acme Corp");
    expect(body.brand_name).toBe("Acme Hub");
    expect(body.features.dws_upgrade_cta).toBe(false);
    expect(body.features.guest_links).toBe(true);
    expect(body.features.agent_tokens).toBe(false);
  });

  it("allows configured org admins to toggle org feature flags, enforces guest_links fail-closed, and refuses ordinary members and agents", async () => {
    const owner = email("flag-admin");
    const member = email("flag-member");
    const hub = makeHub(t.db, { ADMIN_EMAILS: owner });

    // Publish a working HTML item so we can test guest_links enforcement.
    const pub = await hub.app.request("/api/items", {
      method: "POST",
      headers: { ...session(owner), ...SAME_SITE, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Flagged", kind: "html", html: "<h1>Hi</h1>" }),
    });
    expect(pub.status).toBe(201);
    const itemId = ((await pub.json()) as { item: { id: string } }).item.id;

    // Agent tokens cannot read or update feature flags.
    const agentGet = await hub.app.request("/api/cli/org/features", {
      headers: devAgent(owner, ["read", "share"]),
    });
    expect(agentGet.status).toBe(403);
    const agentPut = await hub.app.request("/api/cli/org/features", {
      method: "PUT",
      headers: { ...devAgent(owner, ["read", "share"]), "Content-Type": "application/json" },
      body: JSON.stringify({ flag: "guest_links", enabled: false }),
    });
    expect(agentPut.status).toBe(403);

    // Ordinary org member sees can_manage=false and receives 403 on PUT.
    const memberGet = await hub.app.request("/api/org/features", { headers: session(member) });
    expect(memberGet.status).toBe(200);
    expect(((await memberGet.json()) as { can_manage: boolean }).can_manage).toBe(false);

    const memberPut = await hub.app.request("/api/org/features", {
      method: "PUT",
      headers: { ...session(member), ...SAME_SITE, "Content-Type": "application/json" },
      body: JSON.stringify({ flag: "guest_links", enabled: false }),
    });
    expect(memberPut.status).toBe(403);

    // Configured org admin disables guest_links via /api/org/features.
    const off = await hub.app.request("/api/org/features", {
      method: "PUT",
      headers: { ...session(owner), ...SAME_SITE, "Content-Type": "application/json" },
      body: JSON.stringify({ flag: "guest_links", enabled: false }),
    });
    expect(off.status).toBe(200);
    const offBody = (await off.json()) as {
      overrides: Record<string, boolean>;
      effective: Record<string, boolean>;
      can_manage: boolean;
    };
    expect(offBody.can_manage).toBe(true);
    expect(offBody.overrides.guest_links).toBe(false);
    expect(offBody.effective.guest_links).toBe(false);

    // Creating a guest link now fails closed with 403 feature_disabled.
    const refused = await hub.app.request(`/api/items/${itemId}/guests`, {
      method: "POST",
      headers: { ...session(owner), ...SAME_SITE, "Content-Type": "application/json" },
      body: JSON.stringify({ email: "external@partner.example" }),
    });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("feature_disabled");

    // Resetting override to null restores env default (true).
    const reset = await hub.app.request("/api/org/features", {
      method: "PUT",
      headers: { ...session(owner), ...SAME_SITE, "Content-Type": "application/json" },
      body: JSON.stringify({ flag: "guest_links", enabled: null }),
    });
    expect(reset.status).toBe(200);
    const resetBody = (await reset.json()) as {
      overrides: Record<string, boolean>;
      effective: Record<string, boolean>;
    };
    expect(resetBody.overrides.guest_links).toBeUndefined();
    expect(resetBody.effective.guest_links).toBe(true);

    // Dev mode started with agent_tokens=false still mounts OAuth/token routes so enabling
    // agent_tokens at runtime works without restart.
    const regOff = await hub.app.request("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Dev Client", redirect_uris: ["http://127.0.0.1:43222/cb"] }),
    });
    expect(regOff.status).toBe(403);

    const enableTok = await hub.app.request("/api/org/features", {
      method: "PUT",
      headers: { ...session(owner), ...SAME_SITE, "Content-Type": "application/json" },
      body: JSON.stringify({ flag: "agent_tokens", enabled: true }),
    });
    expect(enableTok.status).toBe(200);

    const regOn = await hub.app.request("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Dev Client", redirect_uris: ["http://127.0.0.1:43222/cb"] }),
    });
    expect(regOn.status).toBe(201);
  });
});
