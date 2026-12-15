// Forward proxy, ported from the spike. Maps *.hub.test, *.hubcontent.test and
// *.attacker.test to 127.0.0.1 on the same port and passes everything else (the real CDNs)
// through over real DNS. Logs every attempt (kind/host/port) so tests can also assert the
// proxy never saw an attacker host. Bound to 127.0.0.1.
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import { LOCAL_HOST_SUFFIXES, PROXY_PORT } from "./config.js";

export interface ProxyLogEntry {
  kind: "http" | "connect" | "upgrade";
  host: string;
  port: number;
  path?: string;
  at: number;
}
export const proxyLog: ProxyLogEntry[] = [];

export function mapHost(host: string): string {
  const h = host.toLowerCase().replace(/\.$/, "");
  return LOCAL_HOST_SUFFIXES.some((s) => h.endsWith(s)) ? "127.0.0.1" : h;
}

function splitHostPort(hp: string, defPort: number): [string, number] {
  const m = hp.match(/^\[?([^\]]+?)\]?(?::(\d+))?$/);
  if (!m) return [hp, defPort];
  return [m[1] ?? hp, m[2] ? Number(m[2]) : defPort];
}

function stripProxyHeaders(h: IncomingMessage["headers"]) {
  const out = { ...h };
  delete out["proxy-connection"];
  delete out["proxy-authorization"];
  return out;
}

function handleHttp(req: IncomingMessage, res: ServerResponse) {
  let target: URL;
  try {
    target = new URL(req.url || "");
  } catch {
    res.writeHead(400);
    res.end("absolute-form URL required");
    return;
  }
  if (target.protocol !== "http:") {
    res.writeHead(400);
    res.end("only http: in absolute form");
    return;
  }
  const port = target.port ? Number(target.port) : 80;
  proxyLog.push({
    kind: "http",
    host: target.hostname,
    port,
    path: target.pathname + target.search,
    at: Date.now(),
  });
  const upstream = httpRequest(
    {
      host: mapHost(target.hostname),
      port,
      method: req.method,
      path: target.pathname + target.search,
      headers: stripProxyHeaders(req.headers),
    },
    (up) => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on("error", (e) => {
    if (!res.headersSent) res.writeHead(502);
    res.end(`proxy upstream error: ${e.message}`);
  });
  req.pipe(upstream);
}

function pipeBoth(a: Socket, b: Socket) {
  a.pipe(b);
  b.pipe(a);
  const end = () => {
    a.destroy();
    b.destroy();
  };
  a.on("error", end);
  b.on("error", end);
  a.on("close", end);
  b.on("close", end);
}

export function startProxy() {
  const server = createServer(handleHttp);
  server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
    const [host, port] = splitHostPort(req.url || "", 443);
    proxyLog.push({ kind: "connect", host, port, at: Date.now() });
    const up = connect(port, mapHost(host), () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) up.write(head);
      pipeBoth(client, up);
    });
    up.on("error", () => {
      try {
        client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      } catch {}
    });
    client.on("error", () => up.destroy());
  });
  server.on("upgrade", (req: IncomingMessage, client: Socket, head: Buffer) => {
    let target: URL;
    try {
      target = new URL(req.url || "");
    } catch {
      client.destroy();
      return;
    }
    const port = target.port ? Number(target.port) : 80;
    proxyLog.push({ kind: "upgrade", host: target.hostname, port, path: target.pathname, at: Date.now() });
    const up = connect(port, mapHost(target.hostname), () => {
      const lines = [`${req.method} ${target.pathname}${target.search} HTTP/1.1`];
      const raw = req.rawHeaders;
      for (let i = 0; i < raw.length; i += 2) {
        if (/^proxy-/i.test(raw[i] ?? "")) continue;
        lines.push(`${raw[i]}: ${raw[i + 1]}`);
      }
      up.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) up.write(head);
      pipeBoth(client, up);
    });
    up.on("error", () => client.destroy());
  });
  return new Promise<{ close: () => void }>((resolve) => {
    server.listen(PROXY_PORT, "127.0.0.1", () => resolve({ close: () => server.close() }));
  });
}
