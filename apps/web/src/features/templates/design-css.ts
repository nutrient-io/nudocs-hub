// Reconstruct a small CSS subset from text only. Never give a source sheet to
// a browser, DOM or resource loader. Unknown declarations are discarded whole.
type Names = { classes: ReadonlyMap<string, string>; ids: ReadonlyMap<string, string> };
const words = (text: string) => new Set(text.trim().split(/\s+/));

const tags = words(`
  html body main article header footer section div span aside nav h1 h2 h3 h4 h5 h6
  p b i strong em small mark code pre blockquote time abbr sup sub br hr a
  dl dt dd ol ul li table thead tbody tfoot tr th td caption col colgroup
  label input button output meter progress fieldset legend select option details summary
  figure figcaption svg g path rect circle ellipse line polyline polygon text tspan
`);
const states = words(`
  root hover active focus focus-within focus-visible checked disabled enabled
  first-child last-child only-child first-of-type last-of-type only-of-type empty
`);
const properties = words(`
  box-sizing display position top right bottom left inset z-index float clear
  overflow overflow-x overflow-y overflow-wrap word-break white-space text-overflow
  width min-width max-width height min-height max-height aspect-ratio
  margin margin-inline margin-block padding padding-inline padding-block
  border border-width border-style border-color border-radius border-collapse border-spacing
  outline outline-offset outline-width outline-style outline-color box-shadow text-shadow
  background background-color background-image background-size background-position background-repeat
  color color-scheme opacity accent-color cursor appearance
  font font-family font-size font-style font-weight font-variant-numeric line-height letter-spacing
  text-align text-transform text-wrap text-decoration text-decoration-color vertical-align
  table-layout list-style-type columns column-count gap row-gap column-gap
  align-items align-self align-content justify-items justify-self justify-content
  place-items place-self place-content flex flex-basis flex-direction flex-flow flex-wrap flex-grow flex-shrink order
  grid grid-template-columns grid-template-rows grid-auto-columns grid-auto-rows grid-auto-flow
  grid-column grid-column-start grid-column-end grid-row grid-row-start grid-row-end
  fill fill-opacity stroke stroke-width stroke-linecap stroke-linejoin stroke-dasharray
  stroke-dashoffset stroke-opacity text-anchor dominant-baseline transform transform-origin
`);
for (const side of ["top", "bottom", "left", "right"]) {
  for (const prefix of ["margin", "padding", "border"]) properties.add(`${prefix}-${side}`);
  for (const part of ["width", "style", "color"]) properties.add(`border-${side}-${part}`);
}

const colors = words(`
  transparent currentcolor black white red orange yellow green teal navy blue purple pink
  lime aqua cyan gray grey silver maroon olive fuchsia magenta indigo coral gold tomato
  lightgray lightgrey darkgray darkgrey whitesmoke ivory steelblue rebeccapurple
`);
const keywords = words(`
  auto none inherit initial unset normal hidden visible clip scroll ellipsis anywhere
  break-word break-all keep-all nowrap pre-wrap pre-line pre balance pretty
  block inline inline-block flex inline-flex grid inline-grid contents table table-cell table-row
  table-row-group table-header-group table-footer-group list-item collapse separate fixed
  content-box border-box fill-box absolute relative static sticky both
  solid dashed dotted double inset outset thin medium thick
  center baseline start end space-around space-between space-evenly stretch self-start self-end
  left right top bottom middle justify flex-start flex-end row row-reverse column column-reverse
  wrap wrap-reverse min-content max-content fit-content auto-fill auto-fit span dense
  bold bolder lighter italic oblique smaller larger small large x-small x-large xx-large
  tabular-nums lining-nums proportional-nums uppercase lowercase capitalize underline
  line-through sub super circle square disc decimal round bevel butt miter central
  light dark pointer default help grab grabbing not-allowed text crosshair
  to at ellipse cover contain repeat no-repeat closest-side farthest-side
`);
const fonts = words(`
  system-ui ui-sans-serif ui-serif ui-monospace monospace sans-serif serif
  -apple-system blinkmacsystemfont arial helvetica verdana tahoma georgia inter
  roboto menlo monaco consolas cambria calibri garamond courier
`);
const functions = words(`
  calc clamp min max minmax repeat fit-content rgb rgba hsl hsla linear-gradient
  radial-gradient conic-gradient repeating-linear-gradient repeating-radial-gradient
  translate translatex translatey scale scalex scaley rotate
`);

const multiFont =
  /^(?:segoe ui|times new roman|helvetica neue|courier new|sf pro text|sf pro display|trebuchet ms|open sans|dm sans)$/i;

function selector(source: string, names: Names): string {
  const part =
    /([.#])([\w-]+)|:nth-(?:child|of-type)\((?:odd|even|\d{1,3})\)|:[a-z-]+|\[(?:open|type=(?:range|number|checkbox|radio|button)|aria-(?:expanded|pressed)=(?:true|false))\]|[a-z][\w-]*|[>+~*]|\s+/iy;
  let result = "";
  while (part.lastIndex < source.length) {
    const match = part.exec(source);
    if (!match) return "";
    const token = match[0].toLowerCase();
    if (match[1]) {
      const name = (match[1] === "." ? names.classes : names.ids).get(match[2] ?? "");
      if (!name || !/^[a-z][a-z0-9_-]*$/i.test(name)) return "";
      result += match[1] + name;
    } else {
      if (token.startsWith(":") && !token.endsWith(")") && !states.has(token.slice(1))) return "";
      if (/^[a-z]/.test(token) && !tags.has(token)) return "";
      result += token.trim() ? token : " ";
    }
  }
  return result.trim();
}

// Require complete tokens, including units and function names. Permit neither
// arbitrary identifiers nor escapes, even inside a gradient or calculation.
function safeValue(property: string, raw: string, variables: ReadonlyMap<string, string>) {
  if (!raw || raw.length > 1024) return "";
  const value = raw.replace(/\s+/g, " ");
  if (property === "position" && !/^(?:static|relative|absolute|sticky)$/i.test(value)) return "";
  const part =
    /var\((--[\w-]+)\)|#[a-f0-9]+|[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[a-z]+|%)?|(?:-?[a-z][a-z-]*)\(?|[ ,/+*)-]/iy;
  const font = property === "font" || property === "font-family";
  let depth = 0;
  let result = "";
  while (part.lastIndex < value.length) {
    if (font) {
      const family = value.slice(part.lastIndex).split(",", 1)[0]?.trimEnd() ?? "";
      if (multiFont.test(family)) {
        result += family.toLowerCase();
        part.lastIndex += family.length;
        continue;
      }
    }
    const match = part.exec(value);
    if (!match) return "";
    const token = match[0].toLowerCase();
    // Do not reinterpret arbitrary digit sequences as adjacent lengths.
    if (/^[+.\d-]/.test(token) && /\d/.test(token) && /[\w%.]-?$/.test(result)) return "";
    if (match[1]) {
      const variable = variables.get(match[1]);
      if (!variable) return "";
      result += `var(${variable})`;
      continue;
    }
    if (token.endsWith("(")) {
      if (!functions.has(token.slice(0, -1)) || ++depth > 6) return "";
    } else if (token === ")") {
      if (--depth < 0) return "";
    } else if (token.startsWith("#")) {
      if (![4, 5, 7, 9].includes(token.length)) return "";
    } else if (/\d/.test(token)) {
      if (
        !/^[+-]?(?:\d{1,4}(?:\.\d{1,5})?|\.\d{1,5})(?:%|px|rem|em|fr|vw|vh|dvh|svh|vmin|vmax|ch|deg|turn|pt)?$/.test(
          token,
        )
      )
        return "";
    } else if (
      !/^[ ,/+*-]$/.test(token) &&
      !colors.has(token) &&
      !keywords.has(token) &&
      !(font && fonts.has(token))
    )
      return "";
    result += token;
  }
  return depth === 0 && !result.includes("/*") ? result : "";
}

function mediaQuery(source: string) {
  const match =
    /^@media\s*(?:screen\s+and\s*)?\(\s*((?:min|max)-(?:width|height))\s*:\s*(\d{1,4}(?:\.\d{1,3})?(?:px|rem|em))\s*\)$/i.exec(
      source,
    );
  return match ? `@media (${match[1]}:${match[2]})`.toLowerCase() : "";
}

// Only names from fixed vocabularies can reach the review summary. These
// additional familiar properties are reportable, never accepted as styles.
const reportable = words(`
  animation animation-name transition transition-property filter backdrop-filter clip-path
  mask mask-image background-attachment list-style list-style-image pointer-events visibility
  object-fit object-position grid-template grid-template-areas grid-area font-feature-settings
`);

function rejectedDeclaration(text: string) {
  const split = text.indexOf(":");
  if (split < 1) return "unsupported declaration";
  const key = text.slice(0, split).trim().toLowerCase();
  if (key.startsWith("--")) return "custom property";
  if (key === "content") return "generated content";
  return properties.has(key) || reportable.has(key) ? key : "unsupported declaration";
}

function rejectedRule(text: string) {
  if (/^@media\b/i.test(text)) return "media rule";
  if (/^@font-face\b/i.test(text)) return "font";
  if (/^@import\b/i.test(text)) return "URL";
  return "unsupported rule";
}

export function designCss(
  source: string,
  names: Names,
  inline = false,
): { css: string; removed: number; losses?: string[] } {
  if (source.length > (inline ? 8192 : 262144)) return { css: "", removed: 1, losses: ["style size limit"] };
  let removed = 0;
  const losses = new Set<string>();
  function drop(category: string) {
    removed++;
    losses.add(category);
  }
  const variables = new Map<string, string>();
  // Consume quoted strings before looking for block or declaration boundaries.
  // A disallowed literal invalidates its selector or declaration.
  const clean = source.replace(
    /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|\\[\s\S]/g,
    (literal) => {
      if (literal.startsWith("/*")) {
        drop("comment");
        return " ";
      }
      const name = literal.slice(1, -1).toLowerCase();
      if (
        fonts.has(name) ||
        multiFont.test(name) ||
        /^(?:true|false|range|number|checkbox|radio|button)$/.test(name)
      )
        return name;
      return "?";
    },
  );

  function declaration(text: string) {
    const split = text.indexOf(":");
    if (split < 1) return "";
    const key = text.slice(0, split).trim();
    const raw = text.slice(split + 1).trim();
    if (!inline && /^--[\w-]{1,64}$/.test(key)) {
      // Only reference previously accepted design constants in this sheet.
      // No source variable names, references to other sheets or nested variables.
      if (
        raw.length > 32 ||
        (!colors.has(raw.toLowerCase()) &&
          !/^(?:#[a-f0-9]+|(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em|%))$/i.test(raw))
      )
        return "";
      const value = safeValue(key, raw, variables);
      if (!value) return "";
      if (!variables.has(key)) variables.set(key, `--v${variables.size + 1}`);
      return `${variables.get(key)}:${value}`;
    }
    const property = key.toLowerCase();
    if (!properties.has(property)) return "";
    const value = safeValue(property, raw, variables);
    if (inline && (property === "width" || property === "height") && /^\+?[\d.]+%$/.test(value)) {
      return `${property}:${Number.parseFloat(value)}%`;
    }
    return value ? `${property}:${value}` : "";
  }

  // Do not treat semicolons or braces inside a discarded function (for
  // example a data URL) as independent declarations or selectors.
  let parentheses = 0;
  const parts = clean
    .replace(/[();{}]/g, (token) => {
      if (token === "(") parentheses++;
      else if (token === ")") parentheses = Math.max(0, parentheses - 1);
      else if (parentheses) return "?";
      return token;
    })
    .split(/([{};])/);

  // Read flat rules and one level of responsive groups. Skip unsupported
  // blocks whole, even when they contain nested rules.
  let cursor = 0;
  function collect(mode: "sheet" | "media" | "rule", nested = false): string {
    const output: string[] = [];
    while (cursor < parts.length) {
      const text = parts[cursor++]?.trim() ?? "";
      const end = parts[cursor++];
      if (end === "{") {
        const media = mode === "sheet" && mediaQuery(text);
        const selectors: string[] = [];
        if (!media && mode !== "rule" && !text.startsWith("@") && text.length <= 2048) {
          for (const item of text.split(",")) {
            const mapped = selector(item, names);
            if (mapped) selectors.push(mapped);
            else drop(/::?(?:before|after)\b/i.test(item) ? "generated content" : "selector");
          }
        } else if (!media) {
          drop(rejectedRule(text));
        }
        if (!media && !selectors.length) {
          let depth = 1;
          while (cursor < parts.length && depth > 0) {
            const token = parts[cursor++];
            if (token === "{") depth++;
            if (token === "}") depth--;
          }
          continue;
        }
        const body = collect(media ? "media" : "rule", true);
        if (body) output.push(`${media || selectors.join(",")}{${body}}`);
        continue;
      }
      if (text) {
        const kept = mode === "rule" ? declaration(text) : "";
        // Bind at most one percentage per axis on each inline chart bar.
        const axis = /^(width|height):/.exec(kept)?.[1];
        if (inline && axis) {
          const duplicate = output.findIndex((line) => line.startsWith(`${axis}:`));
          if (duplicate !== -1) {
            output.splice(duplicate, 1);
            drop(axis);
          }
        }
        if (kept) output.push(kept);
        else {
          drop(mode === "rule" ? rejectedDeclaration(text) : rejectedRule(text));
          if (/\burl\s*\(/i.test(text)) losses.add("URL");
        }
      }
      if (end === "}") {
        if (nested) return output.join(mode === "rule" ? ";" : "");
        drop("unmatched brace");
      }
    }
    if (nested) {
      drop("incomplete rule");
      return "";
    }
    return output.join(mode === "rule" ? ";" : "");
  }
  const css = collect(inline ? "rule" : "sheet");
  return losses.size ? { css, removed, losses: [...losses] } : { css, removed };
}
