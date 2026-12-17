// A single conversion per worker. Keep parsing, rendering and output capping off the Hub event loop.
import { parentPort, workerData } from "node:worker_threads";
import { capUtf8, convertHtml, HtmlNestingLimit } from "./html-markdown.ts";

try {
  const html = new TextDecoder().decode(workerData.bytes);
  const { markdown: full, tableCut } = convertHtml(html);
  const markdown = capUtf8(full, workerData.maxOutputBytes);
  const bytes = new TextEncoder().encode(markdown);
  parentPort.postMessage(
    {
      bytes,
      mediaType: "text/markdown; charset=utf-8",
      ...(markdown !== full || tableCut ? { truncated: true } : {}),
    },
    [bytes.buffer],
  );
} catch (error) {
  if (!(error instanceof HtmlNestingLimit)) throw error;
  parentPort.postMessage(null);
}
