import { describe, expect, it } from "vitest";
import {
  createAgentToken,
  InvalidError,
  resolveAccessAgent,
  resolveAgentToken,
  revokeAgentToken,
} from "../src/index.js";
import { makeOrg, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

describe("agent tokens", () => {
  it("concurrent first requests for a delegated agent all resolve to the same row", async () => {
    const org = await makeOrg(t.db, ["alice"]);
    const getAgent = (client: "mcp" | "cli") => resolveAccessAgent(t.db, org.orgId, org.alice.userId, client);
    const callers = await Promise.all(Array.from({ length: 10 }, () => getAgent("mcp")));
    const [first] = callers;
    expect(new Set(callers.map((agent) => agent.agentId)).size).toBe(1);
    expect(first?.onBehalfOfUserId).toBe(org.alice.userId);
    expect((await getAgent("cli")).agentId).not.toBe(first?.agentId);
    const rows = await t.handle.sql`SELECT id FROM agents WHERE org_id = ${org.orgId}`;
    expect(rows).toHaveLength(2);
  });

  it("createAgentToken returns the raw token once and resolveAgentToken resolves it, updating last_used_at", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const created = await createAgentToken(t.db, w.alice, {
      name: "claude-code",
      scopes: ["read", "publish"],
      kind: "delegated",
    });
    expect(created.rawToken).toMatch(/^aht\.[0-7][0-9A-HJKMNP-TV-Z]{25}\.[A-Za-z0-9_-]{43}$/);
    const sql = t.handle.sql;
    const [before] = await sql`SELECT last_used_at FROM agent_tokens WHERE id = ${created.tokenId}`;
    expect(before?.last_used_at).toBeNull();

    const principal = await resolveAgentToken(t.db, created.rawToken);
    expect(principal).toEqual({
      kind: "agent",
      agentId: created.agentId,
      tokenScopes: ["read", "publish"],
      onBehalfOfUserId: w.alice.userId,
      tokenId: created.tokenId,
    });
    const [after] = await sql`SELECT last_used_at FROM agent_tokens WHERE id = ${created.tokenId}`;
    expect(after?.last_used_at).not.toBeNull();
  });

  it("a service agent token resolves to a principal with no person", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const created = await createAgentToken(t.db, w.alice, {
      name: "nuri",
      scopes: ["read"],
      kind: "service",
    });
    const principal = await resolveAgentToken(t.db, created.rawToken);
    expect(principal?.onBehalfOfUserId).toBeUndefined();
    expect(principal?.agentId).toBe(created.agentId);
  });

  it("raw token is not stored anywhere in the database", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const created = await createAgentToken(t.db, w.alice, {
      name: "secret-check",
      scopes: ["read", "comment", "publish", "share"],
      kind: "delegated",
    });
    await resolveAgentToken(t.db, created.rawToken);
    const secret = created.rawToken.split(".")[2] as string;
    expect(secret.length).toBe(43);

    const sql = t.handle.sql;
    // Every row of every table in the schema, rendered as text.
    const tables = await sql<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`;
    expect(tables.map((r) => r.table_name)).toContain("agent_tokens");
    let rowsScanned = 0;
    for (const { table_name } of tables) {
      const rows = await sql.unsafe(`SELECT t::text AS row FROM "${table_name}" t`);
      for (const r of rows) {
        rowsScanned++;
        expect(r.row).not.toContain(created.rawToken);
        expect(r.row).not.toContain(secret);
      }
    }
    expect(rowsScanned).toBeGreaterThan(0);
    // What IS stored is the SHA-256 of the raw token.
    const [row] = await sql`SELECT token_hash FROM agent_tokens WHERE id = ${created.tokenId}`;
    expect(row?.token_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("expired tokens resolve to null and the refusal is audited", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const created = await createAgentToken(t.db, w.alice, {
      name: "short-lived",
      scopes: ["read"],
      kind: "delegated",
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await resolveAgentToken(t.db, created.rawToken)).not.toBeNull();
    const sql = t.handle.sql;
    // Simulate the passage of time: move the expiry into the past.
    await sql`UPDATE agent_tokens SET expires_at = now() - interval '1 second' WHERE id = ${created.tokenId}`;
    expect(await resolveAgentToken(t.db, created.rawToken)).toBeNull();
    const [ev] = await sql`SELECT outcome, reason FROM audit_events
      WHERE action = 'token.resolve' AND detail->>'tokenId' = ${created.tokenId}`;
    expect(ev).toMatchObject({ outcome: "denied", reason: "expired" });
  });

  it("revoked tokens resolve to null", async () => {
    const w = await makeOrg(t.db, ["alice", "mallory"]);
    const created = await createAgentToken(t.db, w.alice, {
      name: "revokable",
      scopes: ["read"],
      kind: "delegated",
    });
    expect(await resolveAgentToken(t.db, created.rawToken)).not.toBeNull();
    // Someone else cannot revoke it (and cannot learn it exists).
    await expect(revokeAgentToken(t.db, w.mallory, created.tokenId)).rejects.toMatchObject({
      code: "not_found",
    });
    expect(await resolveAgentToken(t.db, created.rawToken)).not.toBeNull();
    await revokeAgentToken(t.db, w.alice, created.tokenId);
    expect(await resolveAgentToken(t.db, created.rawToken)).toBeNull();
  });

  it("a tampered or malformed token resolves to null", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const created = await createAgentToken(t.db, w.alice, { name: "x", scopes: ["read"], kind: "delegated" });
    const last = created.rawToken.at(-1) === "A" ? "B" : "A";
    expect(await resolveAgentToken(t.db, created.rawToken.slice(0, -1) + last)).toBeNull();
    expect(await resolveAgentToken(t.db, "not-a-token")).toBeNull();
    expect(await resolveAgentToken(t.db, "")).toBeNull();
  });

  it("createAgentToken rejects unknown scopes and past expiry", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    await expect(
      createAgentToken(t.db, w.alice, { name: "x", scopes: ["admin" as "read"], kind: "delegated" }),
    ).rejects.toBeInstanceOf(InvalidError);
    await expect(
      createAgentToken(t.db, w.alice, {
        name: "x",
        scopes: ["read"],
        kind: "delegated",
        expiresAt: new Date(Date.now() - 1000),
      }),
    ).rejects.toBeInstanceOf(InvalidError);
  });
});
