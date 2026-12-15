// Attacker side, ported from the spike: an HTTP listener that logs every request, a UDP sink
// that counts STUN datagrams, and a TCP sink that counts raw connections (preconnect). All
// bound to 127.0.0.1.
import { createSocket } from "node:dgram";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { EVIL_PORT, PRECONNECT_PORT, STUN_PORT } from "./config.js";

export interface EvilHit {
  url: string;
  host: string | undefined;
  cookie: string | undefined;
  referer: string | undefined;
  at: number;
}
export interface UdpHit {
  from: string;
  bytes: number;
  stunType: string;
  at: number;
}
export interface TcpHit {
  from: string;
  firstBytes: string;
  at: number;
}
export const evilLog: EvilHit[] = [];
export const evilUdp: UdpHit[] = [];
export const evilTcp: TcpHit[] = [];

function handle(req: IncomingMessage, res: ServerResponse) {
  const url = req.url || "/";
  if (url === "/health") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
    return;
  }
  evilLog.push({
    url,
    host: req.headers.host,
    cookie: req.headers.cookie,
    referer: req.headers.referer,
    at: Date.now(),
  });
  res.writeHead(200, { "content-type": "text/html" });
  res.end("<!doctype html><title>evil</title>pwned");
}

export function startEvilServer() {
  const server = createServer(handle);
  return new Promise<{ close: () => void }>((resolve) => {
    server.listen(EVIL_PORT, "127.0.0.1", () => resolve({ close: () => server.close() }));
  });
}

export function startStunSink() {
  const sock = createSocket("udp4");
  sock.on("message", (msg, rinfo) => {
    evilUdp.push({
      from: `${rinfo.address}:${rinfo.port}`,
      bytes: msg.length,
      stunType: msg.length >= 2 ? `0x${msg.readUInt16BE(0).toString(16).padStart(4, "0")}` : "short",
      at: Date.now(),
    });
  });
  return new Promise<{ close: () => void }>((resolve) => {
    sock.bind(STUN_PORT, "127.0.0.1", () => resolve({ close: () => sock.close() }));
  });
}

export function startPreconnectSink() {
  const server = createTcpServer((s) => {
    const hit: TcpHit = { from: `${s.remoteAddress}:${s.remotePort}`, firstBytes: "", at: Date.now() };
    evilTcp.push(hit);
    s.once("data", (d) => {
      hit.firstBytes = d.subarray(0, 64).toString("latin1");
    });
    s.on("error", () => {});
    setTimeout(() => s.destroy(), 2000);
  });
  return new Promise<{ close: () => void }>((resolve) => {
    server.listen(PRECONNECT_PORT, "127.0.0.1", () => resolve({ close: () => server.close() }));
  });
}
