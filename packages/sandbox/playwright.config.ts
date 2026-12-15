import { defineConfig, devices } from "@playwright/test";
import { PROXY_PORT } from "./harness/config.js";

// Ported from spikes/html-sandbox/playwright.config.ts; see that spike's README, "Harness
// corrections". Three registrable domains on loopback:
//  - chromium        : --host-resolver-rules, so the browser dials 127.0.0.1 itself and
//                      TCP/UDP/DNS side channels reach the sinks / NetLog directly.
//  - chromium-proxy,
//    firefox, webkit : the forward proxy in harness/proxy.ts.
const HOST_RESOLVER_RULES = [
  "MAP app.hub.test 127.0.0.1",
  "MAP *.content.hubcontent.test 127.0.0.1",
  "MAP evil.attacker.test 127.0.0.1",
].join(",");
const PROXY = { server: `http://127.0.0.1:${PROXY_PORT}` };

// Restore browser defaults Playwright turns off (they are features under test):
//  - Chromium: --disable-back-forward-cache (T10); run the FULL browser (channel
//    "chromium"), not the headless shell, which drops preconnect / dns-prefetch.
//  - Firefox : speculative-parallel-limit 0 -> 6 (preconnect), bfcacheInParent -> true (T10),
//    media.peerconnection.ice.loopback -> true (Firefox 159 drops loopback ICE candidates by
//    default, breaking the G1-cal / S-cal.udp WebRTC calibrations against the loopback sink).
const CHROMIUM_IGNORE = ["--disable-back-forward-cache"];
const FIREFOX_PREFS = {
  "network.http.speculative-parallel-limit": 6,
  "fission.bfcacheInParent": true,
  "media.peerconnection.ice.loopback": true,
};

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1, // tests share the sinks and the allow-list; keep them serial
  retries: 0, // a flake is reported, never retried away
  reporter: [["list"], ["json", { outputFile: process.env.PW_JSON_OUT || "test-results/results.json" }]],
  timeout: 45_000,
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        channel: "chromium",
        launchOptions: {
          args: [`--host-resolver-rules=${HOST_RESOLVER_RULES}`],
          ignoreDefaultArgs: CHROMIUM_IGNORE,
        },
      },
    },
    {
      name: "chromium-proxy",
      use: {
        ...devices["Desktop Chrome"],
        channel: "chromium",
        proxy: PROXY,
        launchOptions: { ignoreDefaultArgs: CHROMIUM_IGNORE },
      },
    },
    {
      name: "firefox",
      use: {
        ...devices["Desktop Firefox"],
        proxy: PROXY,
        launchOptions: { firefoxUserPrefs: FIREFOX_PREFS },
      },
    },
    { name: "webkit", use: { ...devices["Desktop Safari"], proxy: PROXY } },
  ],
  webServer: {
    command: "node --import tsx harness/servers.ts",
    url: "http://127.0.0.1:4410/health",
    reuseExistingServer: false,
    timeout: 30_000,
    stdout: "pipe",
  },
});
