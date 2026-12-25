// Slice 4b: the content host (sandbox shims), the web app's pages and assets, dev sign-in for
// browsers, and /api/config. Security properties 4 and 5 of the slice brief live here.

import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ConnectorRegistry,
  DwsAiGatewayClient,
  DwsViewerClient,
  LinearConnectorProvider,
} from "@artifact-hub/core";
import { shimHeaders } from "@artifact-hub/sandbox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NOT_IMPLEMENTED_MESSAGE, viewerStatuses } from "../src/viewers.js";
import {
  type AccessIdP,
  APP_ORIGIN,
  accessEnv,
  devAgent,
  email,
  type Hub,
  json,
  makeHub,
  multipart,
  PDF_BYTES,
  publishHtml,
  session,
  startAccessIdP,
  useTestDatabase,
  WEB_FIXTURE,
} from "./helpers.js";

const t = useTestDatabase();
let idp: AccessIdP;
beforeAll(async () => {
  idp = await startAccessIdP();
});
afterAll(async () => {
  await idp.close();
});

// biome-ignore lint/suspicious/noExplicitAny: response bodies are JSON read back from the wire
type Json = Record<string, any>;
const UNAUTH = { error: { code: "unauthenticated", message: "authentication required" } };
const NOT_FOUND = { error: { code: "not_found", message: "not found" } };
const SAME_SITE = { Origin: APP_ORIGIN, "X-Hub-Request": "1" };

const userCount = async () =>
  ((await t.handle.sql`SELECT count(*)::int AS n FROM users`)[0] as { n: number }).n;
const contentUrl = (label: string, path: string) => `https://${label}.hubcontent.test${path}`;

describe("content host", () => {
  it("serves exactly the two shims, for GET and HEAD, with the sandbox package's headers", async () => {
    const hub = makeHub(t.db);
    for (const mode of ["static", "interactive"] as const) {
      const res = await hub.app.request(contentUrl("itmabc123", `/__shim/${mode}`));
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain(`data-mode="${mode}"`);
      expect(body).toContain(`data-app-origin="${APP_ORIGIN}"`);
      expect(res.headers.get("content-security-policy")).toContain(`frame-ancestors ${APP_ORIGIN}`);
      // Exactly the sandbox package's headers: the app's middleware added nothing, no cookie.
      expect(Object.fromEntries(res.headers.entries())).toEqual(shimHeaders(mode, APP_ORIGIN));
      const head = await hub.app.request(contentUrl("itmabc123", `/__shim/${mode}`), { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
    }
    // The Host header routes too (as @hono/node-server builds the URL from it).
    const viaHost = await hub.app.request("/__shim/static", {
      headers: { Host: "itmabc123.hubcontent.test" },
    });
    expect(viaHost.status).toBe(200);
    // A content host written with a trailing dot is still the content domain (fix-infra,
    // finding 9: the dispatcher and AGENT_ORIGIN's start-up check share one rule).
    const dotted = await hub.app.request("/api/config", { headers: { Host: "itmabc123.hubcontent.test." } });
    expect(dotted.status, "a dotted content host must not reach the API").toBe(404);
  });

  it("answers 404 for everything else and never consults auth: credentials do not help, no cookie, no user row", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const users = await userCount();
    const credentials: Record<string, string>[] = [
      {},
      { "X-Dev-User": email("contentvisitor") },
      { Cookie: `ah_dev_user=${encodeURIComponent(email("cookievisitor"))}` },
      devAgent(owner, ["read", "publish"]),
      { Authorization: "Bearer aht.fake" },
      { "Cf-Access-Jwt-Assertion": await idp.sign({ email: email("accessvisitor") }) },
    ];
    const paths = [
      "/api/me",
      "/api/config",
      "/mcp",
      "/healthz",
      "/",
      "/i/itm_x",
      "/assets/app-3f9a1c.js",
      "/__shim/other",
    ];
    for (const headers of credentials) {
      for (const path of paths) {
        for (const method of ["GET", "POST"]) {
          const res = await hub.app.request(contentUrl("itmabc123", path), {
            method,
            headers: { ...headers, ...SAME_SITE },
          });
          expect(res.status, `${method} ${path} ${Object.keys(headers)}`).toBe(404);
          expect(await res.text()).toBe("not found");
          expect(res.headers.get("set-cookie")).toBeNull();
        }
      }
      // A shim with credentials is still just the shim, and sets nothing.
      const shim = await hub.app.request(contentUrl("itmabc123", "/__shim/static"), { headers });
      expect(shim.status).toBe(200);
      expect(shim.headers.get("set-cookie")).toBeNull();
      // POST to a shim path is 404 as well.
      expect(
        (await hub.app.request(contentUrl("itmabc123", "/__shim/static"), { method: "POST", headers }))
          .status,
      ).toBe(404);
    }
    expect(await userCount()).toBe(users);
  });

  it("any host on the content domain is a content host, even one that is not a valid label or port", async () => {
    const hub = makeHub(t.db);
    for (const host of [
      "hubcontent.test",
      "a.b.hubcontent.test",
      "1abc.hubcontent.test",
      "itmabc.hubcontent.test:8443",
    ]) {
      const res = await hub.app.request("/api/me", { headers: { Host: host, "X-Dev-User": email("x") } });
      expect(res.status, host).toBe(404);
      expect(await res.text()).toBe("not found");
      const shim = await hub.app.request("/__shim/static", { headers: { Host: host } });
      expect(shim.status, host).toBe(404);
    }
  });

  it("the app host does not serve the shims", async () => {
    const hub = makeHub(t.db);
    expect((await hub.app.request("/__shim/static")).status).toBe(401);
    const signedIn = await hub.app.request("/__shim/static", { headers: session(email("x")) });
    expect(signedIn.status).toBe(404);
    expect(await signedIn.json()).toEqual(NOT_FOUND);
  });

  it("the hub passes no test overrides to the sandbox package (source scan)", async () => {
    const src = fileURLToPath(new URL("../src", import.meta.url));
    const files = (await readdir(src)).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(5);
    const hits: string[] = [];
    for (const f of files) {
      const text = await readFile(join(src, f), "utf8");
      if (/unsafeTestOverrides|UnsafeTestOverrides/.test(text)) hits.push(f);
    }
    expect(hits).toEqual([]);
  });
});

describe("pages", () => {
  const PAGE_HEADERS = {
    "content-security-policy":
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-src 'self' https://*.hubcontent.test; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), display-capture=()",
    "cache-control": "no-store, no-transform",
  };

  it("serve index.html with the config meta in <head>, no inline script, and the page headers", async () => {
    const hub = makeHub(t.db);
    const fixture = await readFile(join(WEB_FIXTURE, "index.html"), "utf8");
    for (const path of [
      "/",
      "/i/01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "/getting-started",
      "/getting-started/",
      "/welcome",
      "/welcome/",
    ]) {
      const res = await hub.app.request(path);
      expect(res.status, path).toBe(200);
      const headers = Object.fromEntries(res.headers.entries());
      expect(headers).toMatchObject({ ...PAGE_HEADERS, "content-type": "text/html; charset=utf-8" });
      const html = await res.text();
      const meta = `<meta name="ah-config" content="{&quot;authMode&quot;:&quot;dev&quot;,&quot;appOrigin&quot;:&quot;${APP_ORIGIN}&quot;,&quot;brandName&quot;:&quot;NuDocs Hub&quot;}">`;
      expect(html).toContain(`<head>${meta}`);
      expect(html.replace(meta, "")).toBe(fixture);
      const moduleScript = '<script type="module" src="/assets/app-3f9a1c.js"></script>';
      expect(html).toContain(moduleScript);
      expect(html.toLowerCase().split("<script")).toHaveLength(2);
    }
    const head = await hub.app.request("/", { method: "HEAD" });
    expect(head.status).toBe(200);
  });

  it("the meta is HTML-attribute escaped", async () => {
    const hub = makeHub(t.db, { APP_ORIGIN: "https://hub.example.test" });
    const html = await (await hub.app.request("/")).text();
    const m = /<meta name="ah-config" content="([^"]*)">/.exec(html);
    expect(m).not.toBeNull();
    const decoded = (m?.[1] ?? "")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
    expect(JSON.parse(decoded)).toEqual({
      authMode: "dev",
      appOrigin: "https://hub.example.test",
      brandName: "NuDocs Hub",
    });
  });

  it("when the web app is not built the pages answer 503 and the API still works", async () => {
    const missing = join(tmpdir(), "ah-no-such-web-dist-0f3c");
    const hub = makeHub(t.db, { WEB_DIST: missing });
    const res = await hub.app.request("/");
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await res.text()).toContain("web app not built");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect((await hub.app.request("/assets/app-3f9a1c.js")).status).toBe(404);
    expect((await hub.app.request("/api/me", { headers: session(email("x")) })).status).toBe(200);
  });

  it("pages, the not-built page and a 404 carry no-transform, so Cloudflare leaves the HTML alone", async () => {
    const built = makeHub(t.db);
    const notBuilt = makeHub(t.db, { WEB_DIST: join(tmpdir(), "ah-no-such-web-dist-7c21") });
    const responses = {
      page: await built.app.request("/"),
      "not built": await notBuilt.app.request("/"),
      "unknown route": await built.app.request("/no/such/route", { headers: session(email("nt")) }),
    };
    expect(responses.page.status).toBe(200);
    expect(responses["not built"].status).toBe(503);
    expect(responses["unknown route"].status).toBe(404);
    for (const [what, res] of Object.entries(responses)) {
      expect(res.headers.get("cache-control"), what).toBe("no-store, no-transform");
    }
  });

  it("API responses keep their own headers (no page CSP)", async () => {
    const hub = makeHub(t.db);
    const res = await hub.app.request("/api/me", { headers: session(email("x")) });
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(res.headers.get("x-frame-options")).toBeNull();
  });
});

describe("assets", () => {
  it("serves files under assets/ with the right type and immutable caching, and the favicon", async () => {
    const hub = makeHub(t.db);
    const res = await hub.app.request("/assets/app-3f9a1c.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.text()).toBe(await readFile(join(WEB_FIXTURE, "assets", "app-3f9a1c.js"), "utf8"));
    const icon = await hub.app.request("/favicon.svg");
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toBe("image/svg+xml");
    expect((await hub.app.request("/favicon.ico")).status).toBe(404);
  });

  it("content types by extension", async () => {
    const root = await mkdtemp(join(tmpdir(), "ah-web-"));
    try {
      await mkdir(join(root, "assets"));
      await writeFile(join(root, "index.html"), "<!doctype html><html><head></head><body></body></html>");
      const types: Record<string, string> = {
        "a.js": "text/javascript; charset=utf-8",
        "a.css": "text/css; charset=utf-8",
        "a.svg": "image/svg+xml",
        "a.woff2": "font/woff2",
        "a.png": "image/png",
        "a.js.map": "application/json; charset=utf-8",
        "a.wasm": "application/wasm",
      };
      for (const name of Object.keys(types)) await writeFile(join(root, "assets", name), "x");
      await writeFile(join(root, "assets", "a.exe"), "x");
      const hub = makeHub(t.db, { WEB_DIST: root });
      for (const [name, type] of Object.entries(types)) {
        const res = await hub.app.request(`/assets/${name}`);
        expect(res.status, name).toBe(200);
        expect(res.headers.get("content-type"), name).toBe(type);
      }
      expect((await hub.app.request("/assets/a.exe")).status).toBe(404);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("traversal, encoded variants, absolute paths, dotfiles and symlinks out of assets/ are 404", async () => {
    const root = await mkdtemp(join(tmpdir(), "ah-web-"));
    try {
      await mkdir(join(root, "assets"));
      await writeFile(join(root, "index.html"), "<!doctype html><html><head></head><body></body></html>");
      await writeFile(join(root, "secret.txt"), "SECRET-OUTSIDE-ASSETS");
      await writeFile(join(root, "assets", ".env.txt"), "SECRET-DOTFILE");
      await symlink(join(root, "secret.txt"), join(root, "assets", "link.txt"));
      await mkdir(join(root, "assets", "sub"));
      await writeFile(join(root, "assets", "sub", "ok.txt"), "nested ok");
      const hub = makeHub(t.db, { WEB_DIST: root });
      const user = session(email("x"));
      const attempts = [
        "/assets/../secret.txt",
        "/assets/%2e%2e/secret.txt",
        "/assets/%2E%2E/secret.txt",
        "/assets/..%2fsecret.txt",
        "/assets/..%2Fsecret.txt",
        "/assets/%2e%2e%2fsecret.txt",
        "/assets/..%5csecret.txt",
        "/assets/..\\secret.txt",
        "/assets//etc/passwd",
        "/assets/%2fetc%2fpasswd",
        `/assets/${encodeURIComponent(join(root, "secret.txt"))}`,
        "/assets/.env.txt",
        "/assets/%2eenv.txt",
        "/assets/link.txt",
        "/assets/sub",
        "/assets/",
        "/assets/sub/../../secret.txt",
        "/assets/a%00.js",
      ];
      for (const path of attempts) {
        const res = await hub.app.request(path, { headers: user });
        expect(res.status, path).toBe(404);
        expect(await res.text(), path).not.toContain("SECRET");
      }
      expect(await (await hub.app.request("/assets/sub/ok.txt")).text()).toBe("nested ok");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("the fixture's own dotfile and its file outside assets/ are not served", async () => {
    const hub = makeHub(t.db);
    const user = session(email("x"));
    for (const path of ["/assets/.hidden.txt", "/assets/../outside.txt", "/outside.txt", "/index.html"]) {
      expect((await hub.app.request(path, { headers: user })).status, path).toBe(404);
    }
  });
});

describe("cloudflare-access mode", () => {
  const accessHub = (env: Record<string, string> = {}) => makeHub(t.db, accessEnv(idp, env));

  it("recovers duplicated item links only for signed-in HTML navigations on the right host", async () => {
    const hub = accessHub();
    const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const item = `${APP_ORIGIN}/i/${id}`;
    const prefix = `${item}%20discard-me%20`;
    const url = prefix + item;
    const headers = { Accept: "text/html", "Sec-Fetch-Dest": "document" };
    for (const path of [url, `${item}/`]) expect((await hub.app.request(path, { headers })).status).toBe(401);
    const auth = { ...headers, "Cf-Access-Jwt-Assertion": await idp.sign({ email: email("recovery") }) };
    const get = (path: string) => hub.app.request(path, { headers: auth });
    expect((await get(`${item}/`)).headers.get("location")).toBe(`/i/${id}`);
    for (const link of [
      url,
      prefix + item.toLowerCase(),
      prefix + item.replace("://", ":/"),
      `${url}/`,
      `${item}/%20discard-me%20${item}`,
      `${item}/%20discard-me%20${item}/`,
    ]) {
      const res = await get(`${link}?diagnostics=1`);
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.get("cache-control")).toContain("no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      const text = await res.text();
      expect(text).toContain(`href="/i/${id}?diagnostics=1"`);
      expect(text).not.toMatch(/discard-me|https?:|<script/i);
    }
    for (const broken of [
      `${prefix}https://other.test/i/${id}`,
      `${prefix}${item.slice(0, -1)}Z`,
      `${url}?v=${id}`,
      `${item}%20extra`,
      `${item}%`,
      `${item}%20extra%20https%3A%2F%2Fother.test`,
      `${item}/?v=bad%20extra`,
      `${item}?v=`,
      `${item}?v=${id}&v=${id}`,
      `${APP_ORIGIN}/unknown-page`,
    ]) {
      const res = await get(broken);
      expect(res.status, broken).toBe(404);
      expect(res.headers.get("content-type")).toContain("text/html");
      const html = await res.text();
      expect(html).toContain('data-testid="link-unavailable"');
      expect(html).not.toMatch(/Open artifact|discard-me|<script/);
    }
    for (const path of [
      "/api/missing",
      "/assets/no.js",
      "/g/bad/path",
      "/auth/unknown",
      "/oauth/missing",
      "/.well-known/missing",
      "/device/foo",
    ]) {
      expect(await (await get(APP_ORIGIN + path)).json()).toEqual(NOT_FOUND);
    }
    expect(
      await (await hub.app.request(url, { headers: { ...auth, Accept: "application/json" } })).json(),
    ).toEqual(NOT_FOUND);
    expect(
      await (await hub.app.request(url, { headers: { ...auth, "Sec-Fetch-Dest": "iframe" } })).json(),
    ).toEqual(NOT_FOUND);
    expect(
      await (await hub.app.request(url, { method: "POST", headers: { ...auth, ...SAME_SITE } })).json(),
    ).toEqual(NOT_FOUND);
    const head = await hub.app.request(url, { method: "HEAD", headers: auth });
    expect(head.status).toBe(404);
    expect(await head.text()).toBe("");
  });

  it("pages and assets need the Access identity like everything else", async () => {
    const hub = accessHub();
    for (const path of ["/", "/i/itm_x", "/assets/app-3f9a1c.js", "/favicon.svg"]) {
      const res = await hub.app.request(`${APP_ORIGIN}${path}`);
      expect(res.status, path).toBe(401);
      expect(await res.json()).toEqual(UNAUTH);
    }
    const jwt = await idp.sign({ email: email("person") });
    // CF_Authorization cookie alone is never accepted; only Cf-Access-Jwt-Assertion.
    expect(
      (await hub.app.request(`${APP_ORIGIN}/`, { headers: { Cookie: `CF_Authorization=${jwt}` } })).status,
    ).toBe(401);
    const page = await hub.app.request(`${APP_ORIGIN}/`, { headers: { "Cf-Access-Jwt-Assertion": jwt } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("&quot;authMode&quot;:&quot;cloudflare-access&quot;");
    expect(
      (
        await hub.app.request(`${APP_ORIGIN}/assets/app-3f9a1c.js`, {
          headers: { "Cf-Access-Jwt-Assertion": jwt },
        })
      ).status,
    ).toBe(200);
  });

  it("dev sign-in does not exist and the dev cookie is ignored", async () => {
    const hub = accessHub();
    const person = email("person");
    const users = await userCount();
    const post = await hub.app.request(
      `${APP_ORIGIN}/api/dev/session`,
      json("POST", { email: person }, SAME_SITE),
    );
    expect(post.status).toBe(401);
    expect(post.headers.get("set-cookie")).toBeNull();
    const cookie = { Cookie: `ah_dev_user=${encodeURIComponent(person)}` };
    expect((await hub.app.request(`${APP_ORIGIN}/api/me`, { headers: cookie })).status).toBe(401);
    expect(
      (await hub.app.request(`${APP_ORIGIN}/api/me`, { headers: { ...cookie, "X-Dev-User": person } }))
        .status,
    ).toBe(401);
    expect(await userCount()).toBe(users);
    // With a valid Access identity the route is simply not there.
    const jwt = await idp.sign({ email: email("signedin") });
    const absent = await hub.app.request(
      `${APP_ORIGIN}/api/dev/session`,
      json("POST", { email: person }, { ...SAME_SITE, "Cf-Access-Jwt-Assertion": jwt }),
    );
    expect(absent.status).toBe(404);
    expect(absent.headers.get("set-cookie")).toBeNull();
  });
});

describe("dev sign-in for browsers", () => {
  const signIn = (hub: Hub, address: string, headers: Record<string, string> = SAME_SITE) =>
    hub.app.request("/api/dev/session", json("POST", { email: address }, headers));
  const cookieOf = (res: Response) => res.headers.get("set-cookie") ?? "";

  it("POST sets the HttpOnly, SameSite=Lax, host-only cookie (Secure on https), which then signs the browser in", async () => {
    const hub = makeHub(t.db);
    const person = email("Person");
    const res = await signIn(hub, person);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Json;
    expect(body).toMatchObject({ type: "user", user: { email: person.toLowerCase() } });
    const set = cookieOf(res);
    expect(set).toMatch(/^ah_dev_user=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
    expect(set).not.toMatch(/Domain=/i);

    const cookie = set.split(";")[0] as string;
    const me = await hub.app.request("/api/me", { headers: { Cookie: cookie } });
    expect(me.status).toBe(200);
    expect(((await me.json()) as Json).user.id).toBe(body.user.id);
    // The cookie is a browser session: state changes need Origin and X-Hub-Request.
    const publish = { kind: "html", title: "x", html: "<p>x</p>" };
    expect((await hub.app.request("/api/items", json("POST", publish, { Cookie: cookie }))).status).toBe(403);
    expect(
      (await hub.app.request("/api/items", json("POST", publish, { Cookie: cookie, ...SAME_SITE }))).status,
    ).toBe(201);

    // On plain http the cookie is not Secure.
    const httpHub = makeHub(t.db, {
      APP_ORIGIN: "http://hub.localhost:3000",
      CONTENT_ORIGIN_TEMPLATE: "http://{label}.hubcontent.localhost:3000",
    });
    const plain = await signIn(httpHub, email("plain"), {
      Origin: "http://hub.localhost:3000",
      "X-Hub-Request": "1",
    });
    expect(plain.status).toBe(200);
    expect(cookieOf(plain)).toMatch(/^ah_dev_user=[^;]+; Path=\/; HttpOnly; SameSite=Lax$/);
  });

  it("POST needs Origin == APP_ORIGIN and X-Hub-Request: 1, and the domain rule", async () => {
    const hub = makeHub(t.db);
    const users = await userCount();
    const refused: Record<string, string>[] = [
      {},
      { Origin: APP_ORIGIN },
      { "X-Hub-Request": "1" },
      { Origin: "https://evil.example", "X-Hub-Request": "1" },
    ];
    for (const headers of refused) {
      const res = await signIn(hub, email("x"), headers);
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
    for (const bad of ["x@evilnutrient.io", "x@nutrient.io.evil.com", "nobody", ""]) {
      const res = await signIn(hub, bad);
      expect(res.status, bad).toBe(400);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
    expect(await userCount()).toBe(users);
  });

  it("the header wins over the cookie; a bad cookie value is 401 and cleared", async () => {
    const hub = makeHub(t.db);
    const a = email("a");
    const b = email("b");
    const me = (headers: Record<string, string>) => hub.app.request("/api/me", { headers });
    const both = await me({ "X-Dev-User": a, Cookie: `ah_dev_user=${encodeURIComponent(b)}` });
    expect(((await both.json()) as Json).user.email).toBe(a);
    for (const bad of ["x@evil.example", "nobody", "%E0%A4%A"]) {
      const res = await me({ Cookie: `ah_dev_user=${bad}` });
      expect(res.status, bad).toBe(401);
      expect(await res.json()).toEqual(UNAUTH);
      expect(cookieOf(res), bad).toMatch(
        /^ah_dev_user=; Max-Age=0; .*Path=\/; HttpOnly; Secure; SameSite=Lax$/,
      );
    }
  });

  it("DELETE clears the cookie (with the same cross-site check)", async () => {
    const hub = makeHub(t.db);
    expect((await hub.app.request("/api/dev/session", { method: "DELETE" })).status).toBe(403);
    const res = await hub.app.request("/api/dev/session", { method: "DELETE", headers: SAME_SITE });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signed_out: true });
    expect(cookieOf(res)).toMatch(/^ah_dev_user=; Max-Age=0; .*Path=\/; HttpOnly; Secure; SameSite=Lax$/);
  });

  it("the cookie does not open /mcp, and creates no user there", async () => {
    const hub = makeHub(t.db);
    const person = email("mcpcookie");
    const users = await userCount();
    const res = await hub.app.request("/mcp", {
      method: "POST",
      headers: {
        Cookie: `ah_dev_user=${encodeURIComponent(person)}`,
        ...SAME_SITE,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(UNAUTH);
    expect(await userCount()).toBe(users);
  });
});

describe("/api/config", () => {
  const DWS = "dummy-dws-key-value-4b7e1c";
  const bodies: string[] = [];
  const get = async (hub: Hub, headers: Record<string, string>) => {
    const res = await hub.app.request(`${hub.config.appOrigin}/api/config`, { headers });
    const text = await res.text();
    bodies.push(text);
    return { status: res.status, body: JSON.parse(text) as Json };
  };
  afterAll(() => {
    // Every response body read in this block, including the ones with both keys set.
    expect(bodies.length).toBeGreaterThanOrEqual(5);
    for (const b of bodies) {
      expect(b).not.toContain(DWS);
    }
  });

  it("dev mode without keys: viewers not configured, sign-out handled by the dev route", async () => {
    const hub = makeHub(t.db);
    const { status, body } = await get(hub, session(email("x")));
    expect(status).toBe(200);
    expect(body).toEqual({
      template_drafts: true,
      version: "0.0.0-dev",
      git_sha: "dev",
      auth_mode: "dev",
      app_origin: APP_ORIGIN,
      org_name: hub.config.orgName,
      brand_name: "NuDocs Hub",
      allowed_email_domains: ["nutrient.io"],
      sign_out_url: null,
      limits: {
        max_upload_bytes: 104857600,
        max_html_bytes: 5242880,
        max_artifact_file_bytes: 10485760,
      },
      viewers: {
        html: { status: "ready" },
        pdf: { status: "not_configured", missing: ["DWS_API_KEY"] },
        docx: { status: "not_configured", missing: ["DWS_API_KEY"] },
        xlsx: { status: "not_configured", missing: ["DWS_API_KEY"] },
      },
      connectors: {
        linear: { status: "not_configured" },
        github: { status: "not_configured" },
      },
      people_search: true,
      cli_downloads_hosted: false,
      allow_customer_data_class: false,
      guest_previews: {
        docx: [],
        xlsx: [],
      },
      mcp_available: false,
      cli_available: false,
      ai: { status: "not_configured", models: [] },
      features: {
        presence: true,
        html_wait_controls: false,
        dws_upgrade_cta: false,
        guest_links: true,
        connectors: true,
        ai_bridge: true,
        self_host_onboarding: true,
        agent_tokens: false,
      },
    });
  });

  it("reports ai ready with allowed models when an AiGatewayProvider is wired in, and never leaks AI_GATEWAY_API_KEY", async () => {
    const aiSecret = "dws_ai_secret_web_config_4499";
    const ai = new DwsAiGatewayClient({
      apiKey: aiSecret,
      baseUrl: "http://127.0.0.1:9/ai/v1",
      allowedModels: ["nutrient-s", "nutrient-m"],
    });
    const hub = makeHub(t.db, { AI_GATEWAY_API_KEY: aiSecret }, { ai });
    expect(JSON.stringify(hub.config)).not.toContain(aiSecret);
    const { status, body } = await get(hub, session(email("ai-cfg")));
    expect(status).toBe(200);
    expect(body.ai).toEqual({ status: "ready", models: ["nutrient-s", "nutrient-m"] });
    expect(JSON.stringify(body)).not.toContain(aiSecret);
  });

  it("reports connectors.linear ready when a ConnectorRegistry with Linear is wired, and never leaks Linear credentials or URL", async () => {
    const linearUrl = "https://secret-linear-host.example.test/graphql";
    const linearKey = "lin_api_WebConfigSecretToken11223344";
    const connectors = new ConnectorRegistry().register(
      new LinearConnectorProvider({
        apiUrl: linearUrl,
        apiKey: linearKey,
        allowedTeams: ["SECRETTEAM"],
      }),
    );
    const hub = makeHub(
      t.db,
      {
        LINEAR_API_URL: linearUrl,
        LINEAR_API_KEY: linearKey,
        LINEAR_ALLOWED_TEAMS: "SECRETTEAM",
      },
      { connectors },
    );
    expect(hub.config.linearConfigured).toBe(true);
    const configSerialized = JSON.stringify(hub.config);
    const { status, body } = await get(hub, session(email("linear-cfg")));
    expect(status).toBe(200);
    expect(body.connectors).toEqual({
      linear: { status: "ready" },
      github: { status: "not_configured" },
    });

    const meText = await (await hub.app.request("/api/me", { headers: session(email("linear-me")) })).text();
    const owner = email("linear-item");
    const { item } = await publishHtml(hub, session(owner));
    const itemText = await (
      await hub.app.request(`/api/items/${item.id}`, { headers: session(owner) })
    ).text();
    const allTexts = [configSerialized, JSON.stringify(body), meText, itemText];
    for (const text of allTexts) {
      expect(text).not.toContain(linearKey);
      expect(text).not.toContain(linearUrl);
      expect(text).not.toContain("secret-linear-host");
      expect(text).not.toContain("SECRETTEAM");
    }
  });

  it("with DWS_API_KEY without a wired provider the viewers are honestly not implemented yet, and the value never appears", async () => {
    const hub = makeHub(t.db, { DWS_API_KEY: DWS });
    expect(JSON.stringify(hub.config)).not.toContain(DWS);
    const { body } = await get(hub, session(email("x")));
    const notImplemented = { status: "not_implemented", message: NOT_IMPLEMENTED_MESSAGE };
    expect(body.viewers).toEqual({
      html: { status: "ready" },
      pdf: notImplemented,
      docx: notImplemented,
      xlsx: notImplemented,
    });
    // Any authenticated principal may read it, a CLI agent too.
    const agentRes = await hub.app.request("/api/cli/config", {
      headers: devAgent(email("owner"), ["read"]),
    });
    expect(agentRes.status).toBe(200);
    bodies.push(await agentRes.text());
    // Other responses do not carry the values either.
    for (const path of ["/", "/api/me"]) {
      bodies.push(await (await hub.app.request(path, { headers: session(email("y")) })).text());
    }
    const { item } = await publishHtml(hub, session(email("z")));
    bodies.push(
      await (await hub.app.request(`/api/items/${item.id}`, { headers: session(email("z")) })).text(),
    );
  });

  it("Access mode: sign-out goes through Access; unauthenticated is 401", async () => {
    const hub = makeHub(t.db, accessEnv(idp, { DWS_API_KEY: DWS }));
    expect((await hub.app.request(`${APP_ORIGIN}/api/config`)).status).toBe(401);
    const { body } = await get(hub, { "Cf-Access-Jwt-Assertion": await idp.sign({ email: email("p") }) });
    expect(body.auth_mode).toBe("cloudflare-access");
    expect(body.sign_out_url).toBe("/cdn-cgi/access/logout");
    expect(body.viewers.pdf.status).toBe("not_implemented");
  });

  it("viewerStatuses reports ready only with a Viewer build, DWS_API_KEY and a provider", () => {
    const keys = { dwsApiKeyConfigured: true };
    const stub = { kind: "pdf" as const, openSession: () => Promise.reject(new Error("test stub")) };
    const viewer = { nutrientViewers: true };
    expect(viewerStatuses(keys, { pdf: stub }).pdf.status).toBe("not_configured");
    expect(viewerStatuses(keys, { pdf: stub }, viewer).pdf).toEqual({ status: "ready", provider: "dws" });
    expect(viewerStatuses({ dwsApiKeyConfigured: false }, { pdf: stub }, viewer).pdf.status).toBe(
      "not_configured",
    );
    expect(viewerStatuses(keys, { docx: stub }, viewer).docx).toEqual({ status: "ready", provider: "dws" });
    expect(viewerStatuses({ dwsApiKeyConfigured: false }, {}, viewer).docx).toEqual({
      status: "not_configured",
      missing: ["DWS_API_KEY"],
    });
  });
});

describe("viewer-edition.json fail-closed OSS gating", () => {
  it("fails closed on missing or malformed viewer-edition.json and refuses viewer sessions in OSS web editions", async () => {
    const root = await mkdtemp(join(tmpdir(), "ah-oss-edition-"));
    try {
      await writeFile(join(root, "index.html"), "<!doctype html><html><head></head><body>ok</body></html>");
      const fakeDws = new DwsViewerClient({
        apiKey: "test_dws_key_123456",
        baseUrl: "http://127.0.0.1:9",
      });
      const hub = makeHub(t.db, { WEB_DIST: root, DWS_API_KEY: "test_dws_key_123456" }, { dws: fakeDws });
      const headers = {
        "X-Dev-User": email("oss-ed"),
        Origin: APP_ORIGIN,
        "X-Hub-Request": "1",
      };

      // 1. Missing viewer-edition.json fails closed -> viewers report not_configured & session routes return 503
      const cfgMissing = await hub.app.request("/api/config", { headers });
      expect(cfgMissing.status).toBe(200);
      const cfgBody = (await cfgMissing.json()) as { viewers: Record<string, { status: string }> };
      expect(cfgBody.viewers.pdf?.status).toBe("not_configured");
      expect(cfgBody.viewers.docx?.status).toBe("not_configured");

      const itemId = "00000000-0000-4000-8000-000000000001";
      const verId = "00000000-0000-4000-8000-000000000002";
      expect(
        (
          await hub.app.request(`/api/items/${itemId}/versions/${verId}/viewer-session`, {
            method: "POST",
            headers,
          })
        ).status,
      ).toBe(503);
      expect(
        (await hub.app.request(`/api/items/${itemId}/edit-session`, { method: "POST", headers })).status,
      ).toBe(503);

      // 2. Malformed viewer-edition.json also fails closed
      await writeFile(join(root, "viewer-edition.json"), "{not-valid-json");
      expect(
        (
          await hub.app.request(`/api/items/${itemId}/versions/${verId}/viewer-session`, {
            method: "POST",
            headers,
          })
        ).status,
      ).toBe(503);

      // 3. Explicit OSS manifest {"nutrientViewers": false} also fails closed
      await writeFile(join(root, "viewer-edition.json"), JSON.stringify({ nutrientViewers: false }));
      expect(
        (
          await hub.app.request(`/api/items/${itemId}/versions/${verId}/viewer-session`, {
            method: "POST",
            headers,
          })
        ).status,
      ).toBe(503);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("serves same-origin inline PDF bytes on /pdf-inline and refuses non-PDF kinds or unauthorized callers", async () => {
    const hub = makeHub(t.db);
    const alice = email("alice-pdf-inline");
    const bob = email("bob-pdf-inline");
    await hub.app.request("/api/me", { headers: session(bob) });

    const pdfPub = await hub.app.request(
      "/api/items",
      multipart(
        {
          kind: "pdf",
          title: "OSS Architecture Brief",
          file: new File([PDF_BYTES as Uint8Array<ArrayBuffer>], "brief.pdf", { type: "application/pdf" }),
        },
        session(alice),
      ),
    );
    expect(pdfPub.status).toBe(201);
    const { item: pdfItem } = (await pdfPub.json()) as {
      item: { id: string; current_version_id: string };
    };

    const inlineRes = await hub.app.request(
      `/api/items/${pdfItem.id}/versions/${pdfItem.current_version_id}/pdf-inline`,
      { headers: session(alice) },
    );
    expect(inlineRes.status).toBe(200);
    expect(inlineRes.headers.get("content-type")).toBe("application/pdf");
    expect(inlineRes.headers.get("content-disposition")).toContain("inline");
    expect(inlineRes.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
    expect(inlineRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(inlineRes.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(new Uint8Array(await inlineRes.arrayBuffer())).toEqual(PDF_BYTES);

    // Unauthorized caller gets 404.
    const bobRes = await hub.app.request(
      `/api/items/${pdfItem.id}/versions/${pdfItem.current_version_id}/pdf-inline`,
      { headers: session(bob) },
    );
    expect(bobRes.status).toBe(404);

    // HTML items are strictly refused (400) so HTML can never be framed on APP_ORIGIN.
    const htmlPub = await publishHtml(hub, session(alice), "HTML page", "<h1>Hi</h1>");
    const htmlRes = await hub.app.request(
      `/api/items/${htmlPub.item.id}/versions/${htmlPub.version.id}/pdf-inline`,
      { headers: session(alice) },
    );
    expect(htmlRes.status).toBe(400);
  });
});
