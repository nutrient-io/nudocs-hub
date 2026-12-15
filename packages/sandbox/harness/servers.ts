// Starts every listener in one process, so Playwright's webServer owns them all.
import { startAppServer } from "./app.js";
import {
  APP_PORT,
  activeSwitches,
  CONTENT_PORT,
  EVIL_PORT,
  PRECONNECT_PORT,
  PROXY_PORT,
  STUN_PORT,
} from "./config.js";
import { startContentServer } from "./content.js";
import { startProxy } from "./proxy.js";
import { startEvilServer, startPreconnectSink, startStunSink } from "./sinks.js";

async function main() {
  const servers = await Promise.all([
    startAppServer(),
    startContentServer(),
    startEvilServer(),
    startStunSink(),
    startPreconnectSink(),
    startProxy(),
  ]);
  console.log(
    `SANDBOX HARNESS READY app=${APP_PORT} content=${CONTENT_PORT} evil=${EVIL_PORT} stun/udp=${STUN_PORT} ` +
      `preconnect/tcp=${PRECONNECT_PORT} proxy=${PROXY_PORT} switches=[${activeSwitches().join(",")}] pid=${process.pid}`,
  );
  const shutdown = () => {
    for (const s of servers) s.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  console.error("harness startup failed", e);
  process.exit(1);
});
