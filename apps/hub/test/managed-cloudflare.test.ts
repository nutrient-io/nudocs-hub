import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { accountEmailAllowed } from "../src/auth.js";
import { itemContentOrigin, loadConfig, managedContentHostAllowed } from "../src/config.js";

const id = "0123456789abcdef01234567";
const origin = (account: string) => `https://nhub-${id}.${account}.workers.dev`;
const owner = "owner@example.test";
const env = {
  NODE_ENV: "production",
  APP_ORIGIN: origin("a-b"),
  MANAGED_CLOUDFLARE_RENDERER: "1",
  CONTENT_ORIGIN_TEMPLATE: "https://{label}.avelyn.app",
  AUTH_MODE: "oidc",
  OIDC_PROVIDER: "github",
  OIDC_CLIENT_ID: "fixture",
  OIDC_CLIENT_SECRET: randomBytes(32).toString("hex"),
  SESSION_SECRET: randomBytes(32).toString("hex"),
  ALLOWED_EMAIL_DOMAINS: "example.test",
  GITHUB_ALLOWED_EMAILS: owner,
  ADMIN_EMAILS: owner,
  ORG_NAME: "NuDocs Hub",
  DATABASE_URL: "postgres://localhost/unused",
  BLOB_DRIVER: "r2",
};
const runtime = { cloudflareRuntime: true };

it("keeps the entire account and install identity on a single DNS label", () => {
  for (const account of ["a", "a-b", "ab", "x--12345678"]) {
    const config = loadConfig({ ...env, APP_ORIGIN: origin(account) }, runtime);
    expect(accountEmailAllowed(owner, config)).toBe(true);
    expect(accountEmailAllowed("other@example.test", config)).toBe(false);
    const host = `x${account}${id}i${"0".repeat(26)}.avelyn.app`;
    expect(itemContentOrigin(config, "0".repeat(26))).toBe(`https://${host}`);
    expect(managedContentHostAllowed(config, host)).toBe(true);
    expect(managedContentHostAllowed(config, host.replace(/^x/, "w"))).toBe(false);
    expect(managedContentHostAllowed(config, host.replace(/^x/, "u"))).toBe(false);
    expect(managedContentHostAllowed(config, host.replace(id, "f".repeat(24)))).toBe(false);
    if (account.includes("-")) expect(managedContentHostAllowed(config, host.replace("-", ""))).toBe(false);
    expect(() => itemContentOrigin(config, "z".repeat(26))).toThrow();
  }
});

it("rejects previews, mixed runtimes and implicit account access", () => {
  for (const override of [
    ...["", "a.b", "-ab", "ab-", "A", "a_b", "a".repeat(12)].map((s) => ({ APP_ORIGIN: origin(s) })),
    { APP_ORIGIN: origin("a").replace("nhub-", "preview-nhub-") },
    { APP_ORIGIN: `${env.APP_ORIGIN}:443` },
    { APP_ORIGIN: `${env.APP_ORIGIN}/` },
    { APP_ORIGIN: `https://nhub-${id}.vercel.app` },
    { CONTENT_ORIGIN_TEMPLATE: "https://{label}.example.test" },
    { MANAGED_FLY_RENDERER: "1" },
    { MANAGED_VERCEL_RENDERER: "1" },
    { ALLOW_DIRECT_FLY_ORIGIN: "1" },
    { BLOB_DRIVER: "fs", BLOB_ROOT: "/tmp" },
    { MANAGED_CLOUDFLARE_RENDERER: "0" },
    { GITHUB_ALLOWED_EMAILS: undefined },
    { ADMIN_EMAILS: "other@example.test" },
    { ALLOWED_EMAIL_DOMAINS: "*" },
  ]) {
    expect(() => loadConfig({ ...env, ...override }, runtime)).toThrow();
  }
  expect(() => loadConfig(env)).toThrow();
});
