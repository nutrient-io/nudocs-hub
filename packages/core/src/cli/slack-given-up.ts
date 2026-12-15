// `pnpm --filter @artifact-hub/core slack:given-up`: lists the Slack thread replies the hub could
// not replace and gave up on (S11), newest first, at most 200. Each line is one denied
// `slack.redact` audit row: when, the item, the Slack conversation id, the reply's `ts`, and
// Slack's error code. Such a reply may still show a deleted comment's text, and nothing will try
// again, so a person has to open the conversation and remove it by hand. Reads DATABASE_URL and
// nothing from Slack; changes nothing. Exits 0 when the list could be read (even when it is
// empty), 1 otherwise.

import { connect } from "../db/client.js";
import { slackRepliesGivenUp } from "../services/slack-posts.js";

async function main(): Promise<number> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("slack:given-up: DATABASE_URL is not set");
    return 1;
  }
  const handle = connect(url, { max: 1 });
  try {
    const rows = await slackRepliesGivenUp(handle.db);
    for (const r of rows) {
      const threadPart = r.threadTs ? ` thread=${r.threadTs}` : "";
      console.log(
        `${r.at.toISOString()} item=${r.itemId ?? "-"} channel=${r.channelId ?? "-"} ts=${r.messageTs ?? "-"}${threadPart} reason=${r.reason ?? "-"}`,
      );
    }
    console.log(`slack:given-up: ${rows.length} repl${rows.length === 1 ? "y" : "ies"} given up`);
    return 0;
  } catch {
    // The message of a connection error can carry the database address; say only that it failed.
    console.error("slack:given-up: could not read the audit rows");
    return 1;
  } finally {
    await handle.close().catch(() => {});
  }
}

process.exitCode = await main();
