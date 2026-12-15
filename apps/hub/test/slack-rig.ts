// A hub wired to the fake Slack (packages/core/test/fake-slack.ts), for tests outside apps/hub
// (the CLI's), as slack-posts.test.ts wires its own. Nothing here calls Slack.

import { type Db, MemoryBlobStore, slackFromEnv } from "@artifact-hub/core";
import { FakeSlack } from "@artifact-hub/core/testing/slack";
import { loadConfig } from "../src/config.js";
import { createSlackEvents } from "../src/slack.js";
import { createSlackPosts, type SlackPosts } from "../src/slack-posts.js";
import { baseEnv, type Hub, makeHub } from "./helpers.js";

export type { SlackPosts };
export { FakeSlack };

/**
 * A hub with Slack configured against a started `slack`. Thread replies run only when the test
 * calls `posts.runOnce()` (the kick is a no-op); stop `posts` after the test.
 */
export function makeSlackHub(db: Db, slack: FakeSlack): { hub: Hub; posts: SlackPosts } {
  const quiet = { log: () => {}, warn: () => {}, error: () => {} };
  const env = slack.env();
  const config = loadConfig(baseEnv(env));
  const { api, verifier } = slackFromEnv(env);
  const events = createSlackEvents({ config, db, api, verifier, log: quiet });
  const posts = createSlackPosts({
    config,
    db,
    deps: { db, blobs: new MemoryBlobStore() },
    api,
    events,
    log: quiet,
  });
  const hub = makeHub(
    db,
    { ...env, ORG_NAME: config.orgName },
    { slackEvents: events, slackPosts: { ...posts, kick: () => {} }, log: quiet },
  );
  return { hub, posts };
}
