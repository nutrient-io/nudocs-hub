import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesignComparison } from "./DesignComparison";
import { designPng, staticDesign } from "./design-image";

const example = (body: string) =>
  `<!doctype html><html lang="en"><head><style>svg{margin:10px}</style></head><body>${body}</body></html>`;
const candidate = example(
  '<p aria-label="Option one = 20 &gt; 10">Fictional</p><svg><rect width="8"/></svg>',
);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("static design previews", () => {
  it("isolates both reconstructed pages and denies scripts and resource loads before style or content", () => {
    const doc = staticDesign(candidate);
    expect(doc).toContain('<head><meta http-equiv="Content-Security-Policy"');
    expect(doc).toContain(
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    );
    expect(doc).toContain("Option one = 20 &gt; 10");
    const html = renderToStaticMarkup(
      createElement(DesignComparison, { original: example("Source"), candidate }),
    );
    expect(html.match(/<iframe /g)).toHaveLength(2);
    expect(html.match(/sandbox=""/g)).toHaveLength(2);
    expect(html.match(/referrerpolicy="no-referrer"/gi)).toHaveLength(2);
    expect(html).not.toContain("allow-scripts");
    expect(html).not.toContain("allow-same-origin");
  });

  it("refuses to display or rasterize live packages and unexpected active elements", async () => {
    for (const fragment of [
      "<script>void 0</script>",
      '<input onclick="void 0">',
      '<link rel="stylesheet">',
      "<iframe></iframe>",
      "<svg><foreignObject/></svg>",
      '<img src="file.png">',
    ]) {
      expect(staticDesign(example(fragment))).toBeNull();
      await expect(designPng(example(fragment))).rejects.toThrow("static template");
    }
    expect(staticDesign("<p>Unconverted</p>")).toBeNull();
    expect(staticDesign(example("a".repeat(2_097_152)))).toBeNull();
  });

  it("bounds a stalled local image decoder and does not disclose content on failure", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal(
      "DOMParser",
      class {
        parseFromString() {
          return { querySelector: () => null };
        }
      },
    );
    vi.stubGlobal(
      "XMLSerializer",
      class {
        serializeToString() {
          return "<html/>";
        }
      },
    );
    vi.stubGlobal(
      "Image",
      class {
        decode() {
          return new Promise(() => {});
        }
      },
    );
    const result = expect(designPng(candidate)).rejects.toThrow("Could not render the design locally");
    await vi.advanceTimersByTimeAsync(4000);
    await result;
    expect(vi.getTimerCount()).toBe(0);
  });
});
