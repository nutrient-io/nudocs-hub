#!/usr/bin/env node
/**
 * Build (or verify) the standalone interactive roadmap graph HTML from docs/roadmap.json.
 *
 * Usage:
 *   node scripts/build-roadmap-graph.mjs          # writes docs/ROADMAP-GRAPH.html
 *   node scripts/build-roadmap-graph.mjs --check  # exits 1 if docs/ROADMAP-GRAPH.html is stale
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const jsonPath = resolve(root, "docs/roadmap.json");
const htmlPath = resolve(root, "docs/ROADMAP-GRAPH.html");

const VALID_STATUSES = new Set(["live", "in_progress", "proposed", "planned", "upstream", "gated"]);

function loadAndValidate() {
  const raw = readFileSync(jsonPath, "utf8");
  const data = JSON.parse(raw);
  if (!Array.isArray(data.phases) || data.phases.length === 0) {
    throw new Error("docs/roadmap.json: phases must be a non-empty array");
  }
  if (!Array.isArray(data.nodes) || data.nodes.length === 0) {
    throw new Error("docs/roadmap.json: nodes must be a non-empty array");
  }
  // These values enter both inline styles and SVG attributes. Accept only the
  // two color formats used by the roadmap, never arbitrary CSS declarations.
  for (const { color, soft } of data.phases) {
    if (
      typeof color !== "string" ||
      !/^#[0-9a-f]{6}$/i.test(color) ||
      typeof soft !== "string" ||
      !/^rgba\(\d{1,3}, *\d{1,3}, *\d{1,3}, *(?:0(?:\.\d+)?|1)\)$/.test(soft)
    ) {
      throw new Error("docs/roadmap.json: expected #rrggbb and rgba() phase colors");
    }
  }
  const phaseIds = new Set(data.phases.map((p) => p.id));
  const nodeIds = new Set();
  for (const n of data.nodes) {
    if (!n.id || nodeIds.has(n.id)) {
      throw new Error(`docs/roadmap.json: duplicate or missing node id "${n.id}"`);
    }
    nodeIds.add(n.id);
    if (!phaseIds.has(n.phase)) {
      throw new Error(`docs/roadmap.json: node "${n.id}" references unknown phase "${n.phase}"`);
    }
    if (!VALID_STATUSES.has(n.status)) {
      throw new Error(
        `docs/roadmap.json: node "${n.id}" has invalid status "${n.status}" (expected one of ${[...VALID_STATUSES].join(", ")})`,
      );
    }
    for (const field of ["code", "title", "sub", "summary", "invariant"]) {
      if (typeof n[field] !== "string" || n[field].trim() === "") {
        throw new Error(`docs/roadmap.json: node "${n.id}" missing required string "${field}"`);
      }
    }
    if (!Array.isArray(n.deliverables) || !Array.isArray(n.packages)) {
      throw new Error(`docs/roadmap.json: node "${n.id}" must have deliverables[] and packages[]`);
    }
    if (n.shippedIn !== undefined && (typeof n.shippedIn !== "string" || n.shippedIn.trim() === "")) {
      throw new Error(`docs/roadmap.json: node "${n.id}" shippedIn must be a non-empty string when present`);
    }
  }
  for (const e of data.edges ?? []) {
    if (!nodeIds.has(e.from) || !nodeIds.has(e.to)) {
      throw new Error(`docs/roadmap.json: edge "${e.from}" -> "${e.to}" references unknown node`);
    }
  }
  return data;
}

function escapeJsonForScript(obj) {
  // A literal '<' can end a script or begin an HTML comment even inside a string.
  return JSON.stringify(obj, null, 2).replaceAll("<", "\\u003c");
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderHtml(data) {
  const embedded = escapeJsonForScript(data);
  const liveCount = data.nodes.filter((n) => n.status === "live").length;
  const openCount = data.nodes.filter(
    (n) => n.status === "proposed" || n.status === "in_progress" || n.status === "planned",
  ).length;

  return `<!doctype html>
<!-- GENERATED FILE — DO NOT EDIT BY HAND. Edit docs/roadmap.json and run \`pnpm roadmap:build\`. -->
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(data.title)}</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f7f7f8;
      --bg-elev: #ffffff;
      --bg-surface-muted: #f4f4f5;
      --bg-card: #ffffff;
      --bg-card-hover: #f9fafb;
      --bg-topbar: rgba(255, 255, 255, 0.92);
      --bg-inspector: #ffffff;
      --bg-pill-group: #f4f4f5;
      --bg-mini-btn: rgba(255, 255, 255, 0.94);
      --bg-lane: rgba(255, 255, 255, 0.72);
      --bg-node: #ffffff;
      --bg-node-hover: #f9fafb;
      --bg-node-selected: #ffffff;
      --bg-code: #f4f4f5;
      --bg-modal: #ffffff;
      --bg-backdrop: rgba(15, 23, 42, 0.42);
      --bg-hover-subtle: rgba(17, 24, 39, 0.05);
      --bg-active-pill: #18181b;
      --text-active-pill: #ffffff;
      --dot-grid: rgba(17, 24, 39, 0.08);
      --border: #e5e7eb;
      --border-strong: #d1d5db;
      --text: #111827;
      --text-body: #374151;
      --text-muted: #4b5563;
      --text-dim: #6b7280;
      --accent: #2563eb;
      --open: #4f46e5;
      --open-bg: rgba(79, 70, 229, 0.1);
      --open-border: rgba(79, 70, 229, 0.28);
      --live: #047857;
      --live-bg: rgba(5, 150, 105, 0.1);
      --live-border: rgba(5, 150, 105, 0.26);
      --edge-default: rgba(100, 116, 139, 0.42);
      --invariant-bg: #ecfdf5;
      --invariant-border: #a7f3d0;
      --invariant-text: #065f46;
      --banner-bg: #ffffff;
      --banner-border: #e5e7eb;
      --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.05);
      --shadow-lg: 0 20px 50px rgba(0, 0, 0, 0.16);
      --font-sans: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }

    @media (prefers-color-scheme: dark) {
      :root:not([data-theme="light"]) {
        color-scheme: dark;
        --bg: #0c0c0e;
        --bg-elev: #141416;
        --bg-surface-muted: #1e1e22;
        --bg-card: #16181f;
        --bg-card-hover: #1d202a;
        --bg-topbar: rgba(20, 20, 22, 0.92);
        --bg-inspector: #141416;
        --bg-pill-group: #1e1e22;
        --bg-mini-btn: rgba(20, 20, 22, 0.92);
        --bg-lane: rgba(24, 24, 27, 0.56);
        --bg-node: #16181f;
        --bg-node-hover: #1d202a;
        --bg-node-selected: #1f2430;
        --bg-code: #0e1015;
        --bg-modal: #141416;
        --bg-backdrop: rgba(0, 0, 0, 0.72);
        --bg-hover-subtle: rgba(255, 255, 255, 0.06);
        --bg-active-pill: #f4f4f5;
        --text-active-pill: #111827;
        --dot-grid: rgba(148, 163, 184, 0.14);
        --border: #27272a;
        --border-strong: #3f3f46;
        --text: #f4f4f5;
        --text-body: #d4d4d8;
        --text-muted: #a1a1aa;
        --text-dim: #71717a;
        --accent: #38bdf8;
        --open: #a5b4fc;
        --open-bg: rgba(129, 140, 248, 0.18);
        --open-border: rgba(129, 140, 248, 0.4);
        --live: #34d399;
        --live-bg: rgba(16, 185, 129, 0.14);
        --live-border: rgba(16, 185, 129, 0.35);
        --edge-default: rgba(148, 163, 184, 0.28);
        --invariant-bg: rgba(16, 185, 129, 0.1);
        --invariant-border: rgba(16, 185, 129, 0.28);
        --invariant-text: #a7f3d0;
        --banner-bg: linear-gradient(135deg, rgba(56, 189, 248, 0.1), rgba(129, 140, 248, 0.12));
        --banner-border: rgba(129, 140, 248, 0.34);
        --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.3);
        --shadow-lg: 0 28px 80px rgba(0, 0, 0, 0.75);
      }
    }

    :root[data-theme="dark"] {
      color-scheme: dark;
      --bg: #0c0c0e;
      --bg-elev: #141416;
      --bg-surface-muted: #1e1e22;
      --bg-card: #16181f;
      --bg-card-hover: #1d202a;
      --bg-topbar: rgba(20, 20, 22, 0.92);
      --bg-inspector: #141416;
      --bg-pill-group: #1e1e22;
      --bg-mini-btn: rgba(20, 20, 22, 0.92);
      --bg-lane: rgba(24, 24, 27, 0.56);
      --bg-node: #16181f;
      --bg-node-hover: #1d202a;
      --bg-node-selected: #1f2430;
      --bg-code: #0e1015;
      --bg-modal: #141416;
      --bg-backdrop: rgba(0, 0, 0, 0.72);
      --bg-hover-subtle: rgba(255, 255, 255, 0.06);
      --bg-active-pill: #f4f4f5;
      --text-active-pill: #111827;
      --dot-grid: rgba(148, 163, 184, 0.14);
      --border: #27272a;
      --border-strong: #3f3f46;
      --text: #f4f4f5;
      --text-body: #d4d4d8;
      --text-muted: #a1a1aa;
      --text-dim: #71717a;
      --accent: #38bdf8;
      --open: #a5b4fc;
      --open-bg: rgba(129, 140, 248, 0.18);
      --open-border: rgba(129, 140, 248, 0.4);
      --live: #34d399;
      --live-bg: rgba(16, 185, 129, 0.14);
      --live-border: rgba(16, 185, 129, 0.35);
      --edge-default: rgba(148, 163, 184, 0.28);
      --invariant-bg: rgba(16, 185, 129, 0.1);
      --invariant-border: rgba(16, 185, 129, 0.28);
      --invariant-text: #a7f3d0;
      --banner-bg: linear-gradient(135deg, rgba(56, 189, 248, 0.1), rgba(129, 140, 248, 0.12));
      --banner-border: rgba(129, 140, 248, 0.34);
      --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.3);
      --shadow-lg: 0 28px 80px rgba(0, 0, 0, 0.75);
    }

    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: var(--font-sans);
      overflow: hidden;
      -webkit-font-smoothing: antialiased;
    }

    .app {
      display: grid;
      grid-template-rows: auto 1fr;
      width: 100vw;
      height: 100vh;
      background: var(--bg);
    }

    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      padding: 10px 20px;
      border-bottom: 1px solid var(--border);
      background: var(--bg-topbar);
      backdrop-filter: blur(12px);
      z-index: 20;
      flex-wrap: wrap;
    }

    .brand { display: flex; align-items: center; gap: 12px; min-width: 0; }
    .logo {
      width: 30px; height: 30px; border-radius: 8px;
      background: var(--bg-active-pill);
      display: grid; place-items: center; font-weight: 800; font-size: 12px; color: var(--text-active-pill);
      flex-shrink: 0;
    }
    .brand-title {
      font-size: 14px; font-weight: 700; letter-spacing: -0.02em;
      display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
    }
    .baseline-chip {
      font-family: var(--font-mono); font-size: 11px; font-weight: 600;
      color: var(--live); background: var(--live-bg);
      border: 1px solid var(--live-border); padding: 2px 8px; border-radius: 999px;
    }
    .open-chip {
      font-family: var(--font-mono); font-size: 11px; font-weight: 600;
      color: var(--open); background: var(--open-bg);
      border: 1px solid var(--open-border); padding: 2px 8px; border-radius: 999px;
    }
    .brand-sub { font-size: 12px; color: var(--text-muted); margin-top: 2px; }
    .brand-sub code {
      font-family: var(--font-mono); font-size: 11px; padding: 1px 4px;
      border-radius: 4px; background: var(--bg-surface-muted); color: var(--text);
    }

    .controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .pill-group {
      display: inline-flex; background: var(--bg-pill-group);
      border: 1px solid var(--border); border-radius: 9px; padding: 2px; gap: 2px; flex-wrap: wrap;
    }
    .filter-btn {
      border: 0; background: transparent; color: var(--text-muted); font-size: 12px; font-weight: 600;
      padding: 5px 9px; border-radius: 7px; cursor: pointer; transition: all 0.14s ease;
      display: inline-flex; align-items: center; gap: 6px; font-family: var(--font-sans);
    }
    .filter-btn:hover { color: var(--text); background: var(--bg-hover-subtle); }
    .filter-btn.active {
      color: var(--text-active-pill); background: var(--bg-active-pill);
    }
    .cta-btn {
      border: 1px solid var(--border-strong);
      background: var(--bg-elev);
      color: var(--text); font-size: 12px; font-weight: 600;
      padding: 6px 11px; border-radius: 8px; cursor: pointer; font-family: var(--font-sans);
      transition: background 0.14s, border-color 0.14s;
    }
    .cta-btn:hover { background: var(--bg-surface-muted); }

    .dot { width: 7px; height: 7px; border-radius: 999px; display: inline-block; flex-shrink: 0; }

    .workspace {
      position: relative; display: grid; grid-template-columns: 1fr 370px;
      min-height: 0; overflow: hidden;
    }
    @media (max-width: 1040px) {
      .workspace { grid-template-columns: minmax(0, 1fr); grid-template-rows: 3fr 2fr; }
      .workspace .inspector { border-left: none; border-top: 1px solid var(--border-strong); }
    }

    .canvas-shell {
      position: relative; overflow: hidden;
      background-image: radial-gradient(var(--dot-grid) 1px, transparent 1px);
      background-size: 24px 24px; cursor: grab;
    }
    .canvas-shell:active { cursor: grabbing; }
    .canvas-shell.hidden { display: none; }

    .canvas-toolbar {
      position: absolute; top: 14px; left: 16px; display: flex; align-items: center;
      gap: 6px; z-index: 10; flex-wrap: wrap;
    }
    .mini-btn {
      background: var(--bg-mini-btn); border: 1px solid var(--border); color: var(--text);
      font-size: 12px; font-weight: 600; padding: 5px 10px; border-radius: 7px;
      cursor: pointer; backdrop-filter: blur(8px); font-family: var(--font-sans);
      box-shadow: var(--shadow-sm);
    }
    .mini-btn:hover { border-color: var(--border-strong); background: var(--bg-card-hover); }

    .legend {
      position: absolute; bottom: 16px; left: 16px; display: flex; align-items: center;
      gap: 12px; padding: 8px 14px; border-radius: 10px; background: var(--bg-mini-btn);
      border: 1px solid var(--border); backdrop-filter: blur(10px);
      font-size: 11px; color: var(--text-muted); z-index: 10; flex-wrap: wrap; max-width: calc(100% - 32px);
      box-shadow: var(--shadow-sm);
    }
    .legend-item { display: inline-flex; align-items: center; gap: 6px; }
    .legend-line { width: 16px; height: 0; border-top: 2px solid var(--text-dim); }
    .legend-line.dashed { border-top-style: dashed; border-top-color: #d97706; }

    #graph-svg { width: 100%; height: 100%; display: block; user-select: none; }

    .lane-rect { fill: var(--bg-lane); stroke: var(--border); stroke-width: 1; rx: 14; }
    .lane-title { font-size: 11px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; }
    .lane-sub { font-size: 11px; fill: var(--text-dim); }

    .edge-path {
      fill: none; stroke: var(--edge-default); stroke-width: 1.75;
      transition: stroke 0.18s ease, stroke-width 0.18s ease, opacity 0.18s ease;
    }
    .edge-path.dashed { stroke-dasharray: 5 5; stroke: rgba(217, 119, 6, 0.5); }
    .edge-path.highlighted { stroke: var(--accent); stroke-width: 2.4; opacity: 1; }
    .edge-path.highlighted.upstream { stroke: #10b981; }
    .edge-path.highlighted.downstream { stroke: #7c3aed; }
    .edge-path.dimmed { opacity: 0.14; }

    .node-group { cursor: pointer; transition: opacity 0.18s ease; }
    .node-group.dimmed { opacity: 0.22; }
    .node-bg {
      fill: var(--bg-node); stroke: var(--border-strong); stroke-width: 1.2; rx: 10;
      transition: fill 0.15s, stroke 0.15s, stroke-width 0.15s;
    }
    .node-group:hover .node-bg { fill: var(--bg-node-hover); stroke: var(--text-dim); }
    .node-group.selected .node-bg { fill: var(--bg-node-selected); stroke-width: 2.2; }
    .node-open-ring {
      fill: none; stroke: var(--open); stroke-width: 1.5; stroke-dasharray: 4 3; rx: 13; opacity: 0.8;
    }
    .node-code { font-family: var(--font-mono); font-size: 10.5px; font-weight: 700; }
    .node-title { font-size: 13px; font-weight: 700; fill: var(--text); }
    .node-sub { font-size: 11px; fill: var(--text-muted); }
    .node-foot { font-family: var(--font-mono); font-size: 10.5px; font-weight: 600; fill: var(--text-dim); }
    .node-badge-text { font-family: var(--font-mono); font-size: 9.5px; font-weight: 700; }
    .node-shipped-bg { fill: var(--live-bg); stroke: var(--live-border); stroke-width: 1; }
    .node-shipped-text { font-family: var(--font-mono); font-size: 9.5px; font-weight: 700; fill: var(--live); }

    .matrix-view { display: none; height: 100%; overflow-y: auto; padding: 20px 24px 88px; }
    .matrix-view.visible { display: block; }

    .sprint-banner {
      background: var(--banner-bg);
      border: 1px solid var(--banner-border); border-radius: 12px; padding: 16px 20px;
      margin-bottom: 20px; display: flex; justify-content: space-between; align-items: center;
      gap: 16px; flex-wrap: wrap; box-shadow: var(--shadow-sm);
    }
    .sprint-banner h2 { margin: 0 0 4px; font-size: 15px; }
    .sprint-banner p { margin: 0; font-size: 13px; color: var(--text-muted); line-height: 1.45; }

    .phase-section { margin-bottom: 24px; }
    .phase-header { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; flex-wrap: wrap; }
    .phase-header h3 { margin: 0; font-size: 14px; font-weight: 700; }
    .phase-header span { font-size: 12px; color: var(--text-muted); }

    .card-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(265px, 1fr)); gap: 12px; }
    .wave-card {
      background: var(--bg-card); border: 1px solid var(--border); border-radius: 10px;
      padding: 14px 16px; cursor: pointer; transition: transform 0.14s, border-color 0.14s, background 0.14s;
      box-shadow: var(--shadow-sm);
    }
    .wave-card:hover { transform: translateY(-1px); background: var(--bg-card-hover); border-color: var(--border-strong); }
    .wave-card.selected { border-color: var(--text); box-shadow: 0 0 0 1px var(--text); }
    .wave-card-top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; gap: 8px; }
    .wave-card h4 { margin: 0 0 6px; font-size: 14px; }
    .wave-card p { margin: 0 0 10px; font-size: 12px; color: var(--text-muted); line-height: 1.45; }
    .tag-row { display: flex; flex-wrap: wrap; gap: 6px; }
    .tag {
      font-family: var(--font-mono); font-size: 10.5px; padding: 2px 7px; border-radius: 6px;
      background: var(--bg-surface-muted); color: var(--text-muted); border: 1px solid var(--border);
    }
    .tag.shipped-tag {
      color: var(--live); background: var(--live-bg); border-color: var(--live-border); font-weight: 700;
    }

    .inspector {
      border-left: 1px solid var(--border); background: var(--bg-inspector);
      display: flex; flex-direction: column; min-height: 0; overflow: hidden;
    }
    .inspector-scroll { flex: 1; overflow-y: auto; padding: 20px 20px 88px; }
    .insp-kicker { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; }
    .insp-kicker-badges { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .insp-id { font-family: var(--font-mono); font-size: 12px; font-weight: 700; padding: 3px 8px; border-radius: 6px; }
    .status-pill {
      font-family: var(--font-mono); font-size: 10.5px; font-weight: 700;
      padding: 3px 8px; border-radius: 999px; text-transform: uppercase; letter-spacing: 0.04em;
    }
    .shipped-pill {
      font-family: var(--font-mono); font-size: 10.5px; font-weight: 700;
      padding: 3px 8px; border-radius: 999px; letter-spacing: 0.02em;
      color: var(--live); background: var(--live-bg); border: 1px solid var(--live-border);
    }
    .insp-title { margin: 0 0 6px; font-size: 18px; line-height: 1.25; letter-spacing: -0.02em; }
    .insp-summary { margin: 0 0 18px; font-size: 13px; line-height: 1.55; color: var(--text-muted); }

    .stat-strip { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 18px; }
    .stat-box {
      background: var(--bg-surface-muted); border: 1px solid var(--border); border-radius: 8px; padding: 9px 10px;
    }
    .stat-label {
      font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--text-dim); margin-bottom: 3px;
    }
    .stat-val { font-family: var(--font-mono); font-size: 11.5px; font-weight: 700; color: var(--text); word-break: break-word; }

    .insp-section { margin-bottom: 18px; }
    .insp-section h4 {
      margin: 0 0 8px; font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--text-dim);
    }
    .check-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 7px; }
    .check-list li { font-size: 12.5px; line-height: 1.45; color: var(--text-body); padding-left: 18px; position: relative; }
    .check-list li::before { content: "▸"; position: absolute; left: 2px; color: var(--accent); font-weight: 700; }

    .dep-chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .dep-chip {
      border: 1px solid var(--border); background: var(--bg-surface-muted); color: var(--text);
      font-family: var(--font-mono); font-size: 11px; padding: 4px 9px; border-radius: 7px; cursor: pointer;
    }
    .dep-chip:hover { border-color: var(--border-strong); background: var(--bg-card-hover); }

    .invariant-box {
      background: var(--invariant-bg); border: 1px solid var(--invariant-border);
      border-radius: 8px; padding: 10px 12px; font-size: 12px; line-height: 1.5; color: var(--invariant-text);
    }

    .kpi-bar { display: flex; align-items: center; gap: 14px; font-size: 12px; color: var(--text-muted); flex-wrap: wrap; }
    .kpi-bar strong { color: var(--text); font-family: var(--font-mono); }

    /* Contribute / Agent Workflow Modal */
    .modal-backdrop {
      position: fixed; inset: 0; background: var(--bg-backdrop); backdrop-filter: blur(6px);
      display: none; align-items: center; justify-content: center; z-index: 60; padding: 20px;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      width: min(640px, 100%); max-height: 86vh; overflow-y: auto;
      background: var(--bg-modal); border: 1px solid var(--border-strong); border-radius: 14px;
      padding: 22px 24px; box-shadow: var(--shadow-lg);
    }
    .modal-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 12px; }
    .modal-head h2 { margin: 0; font-size: 17px; }
    .modal p { font-size: 13px; color: var(--text-muted); line-height: 1.55; margin: 0 0 12px; }
    .modal ol { padding-left: 18px; margin: 0 0 14px; font-size: 13px; color: var(--text-body); line-height: 1.6; }
    .modal code {
      font-family: var(--font-mono); font-size: 11.5px; background: var(--bg-surface-muted);
      padding: 1px 5px; border-radius: 5px; color: var(--text);
    }
    .modal pre {
      margin: 8px 0 14px; padding: 12px 14px; border-radius: 8px;
      background: var(--bg-code); border: 1px solid var(--border); overflow-x: auto;
      font-family: var(--font-mono); font-size: 11.5px; line-height: 1.5; color: var(--text-body);
    }
  </style>
</head>
<body>
  <div class="app">
    <header class="topbar">
      <div class="brand">
        <div class="logo">AH</div>
        <div>
          <div class="brand-title">
            ${escapeHtml(data.title)}
            <span class="baseline-chip">${escapeHtml(data.release)}</span>
            <span class="open-chip">${liveCount} Live · ${openCount} Open</span>
          </div>
          <div class="brand-sub">${escapeHtml(data.subtitle)} Source: <code>${escapeHtml(data.repoSource)}</code> · Updated ${escapeHtml(data.updatedAt)}</div>
        </div>
      </div>

      <div class="controls">
        <div class="pill-group" id="phase-filters" role="group" aria-label="Phase filter"></div>
        <div class="pill-group" role="group" aria-label="View mode">
          <button class="filter-btn active" id="btn-graph-view">DAG Graph</button>
          <button class="filter-btn" id="btn-matrix-view">Cards</button>
        </div>
        <button class="cta-btn" id="btn-theme" title="Toggle light or dark theme" aria-label="Toggle theme">Theme</button>
        <button class="cta-btn" id="btn-contribute">+ Propose / Pick Up</button>
      </div>
    </header>

    <div class="workspace">
      <div class="canvas-shell" id="canvas-shell">
        <div class="canvas-toolbar">
          <button class="mini-btn" id="zoom-in" title="Zoom in">＋</button>
          <button class="mini-btn" id="zoom-out" title="Zoom out">－</button>
          <button class="mini-btn" id="zoom-fit" title="Reset view">Fit Graph</button>
          <span class="mini-btn" style="cursor:default;color:var(--text-muted);font-weight:500;">Click any node to inspect lineage &amp; PRs · Drag to pan</span>
        </div>

        <svg id="graph-svg" preserveAspectRatio="xMidYMid meet">
          <defs>
            <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="rgba(148,163,184,0.45)" />
            </marker>
            <marker id="arrow-up" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
              <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#10b981" />
            </marker>
            <marker id="arrow-down" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
              <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#a78bfa" />
            </marker>
            <marker id="arrow-dashed" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="rgba(245,158,11,0.55)" />
            </marker>
          </defs>
          <g id="viewport-group">
            <g id="lanes-layer"></g>
            <g id="edges-layer"></g>
            <g id="nodes-layer"></g>
          </g>
        </svg>

        <div class="legend" id="legend"></div>
      </div>

      <div class="matrix-view" id="matrix-view"></div>

      <aside class="inspector" id="inspector">
        <div class="inspector-scroll" id="inspector-content"></div>
      </aside>
    </div>
  </div>

  <div class="modal-backdrop" id="contribute-modal" role="dialog" aria-modal="true" aria-labelledby="contribute-title">
    <div class="modal">
      <div class="modal-head">
        <h2 id="contribute-title">Single Source of Truth: Propose or Pick Up Work</h2>
        <button class="mini-btn" id="btn-close-modal">Close</button>
      </div>
      <p>
        This graph is generated directly from <code>docs/roadmap.json</code> in <code>nutrient-io/nudocs-hub</code>.
        Both humans and coding agents use it to coordinate roadmap proposals, claim open work, and record shipped PRs.
      </p>
      <ol>
        <li><strong>Propose a feature:</strong> Open a PR adding a node with <code>"status": "proposed"</code> to <code>docs/roadmap.json</code>.</li>
        <li><strong>Pick up an open node:</strong> Check the <strong>Open / Proposed</strong> filter, claim the node (<code>"status": "in_progress"</code>, set <code>"owner"</code>), and build on a feature branch following the node's invariant.</li>
        <li><strong>Record a release:</strong> Set the node to <code>"status": "live"</code> with its PR number, then regenerate and check the graph. Include the source and the generated HTML in the same pull request.</li>
      </ol>
      <pre>pnpm roadmap:build
pnpm roadmap:check</pre>
      <p style="margin-bottom:6px;"><strong>Minimal node template for <code>docs/roadmap.json</code>:</strong></p>
      <pre>{
  "id": "N5",
  "phase": "next",
  "status": "proposed",
  "code": "N5 · OPEN",
  "title": "Your Feature Title",
  "sub": "Short one-line highlight",
  "owner": "Open for pickup",
  "pr": "Propose PR",
  "migrations": "0",
  "packages": ["core", "hub", "web"],
  "summary": "Why this matters and what it unlocks.",
  "deliverables": ["Concrete deliverable 1", "Concrete deliverable 2"],
  "invariant": "Key security or architecture constraint to preserve."
}</pre>
    </div>
  </div>

  <script>
    const ROADMAP = ${embedded};

    const STATUS_META_LIGHT = {
      live:        { label: "Live", short: "LIVE", color: "#047857", bg: "rgba(5,150,105,0.12)" },
      in_progress: { label: "In Progress", short: "ACTIVE", color: "#0e7490", bg: "rgba(14,116,144,0.12)" },
      proposed:    { label: "Proposed · Open", short: "OPEN", color: "#4338ca", bg: "rgba(67,56,202,0.12)" },
      planned:     { label: "Planned", short: "PLANNED", color: "#4b5563", bg: "rgba(107,114,128,0.12)" },
      upstream:    { label: "Upstream PR", short: "UPSTREAM", color: "#b45309", bg: "rgba(217,119,6,0.12)" },
      gated:       { label: "Security Gate", short: "GATED", color: "#be123c", bg: "rgba(225,29,72,0.12)" },
    };

    const STATUS_META_DARK = {
      live:        { label: "Live", short: "LIVE", color: "#34d399", bg: "rgba(16,185,129,0.16)" },
      in_progress: { label: "In Progress", short: "ACTIVE", color: "#22d3ee", bg: "rgba(34,211,238,0.16)" },
      proposed:    { label: "Proposed · Open", short: "OPEN", color: "#a5b4fc", bg: "rgba(129,140,248,0.22)" },
      planned:     { label: "Planned", short: "PLANNED", color: "#a1a1aa", bg: "rgba(161,161,170,0.16)" },
      upstream:    { label: "Upstream PR", short: "UPSTREAM", color: "#fbbf24", bg: "rgba(245,158,11,0.18)" },
      gated:       { label: "Security Gate", short: "GATED", color: "#fb7185", bg: "rgba(251,113,133,0.18)" },
    };

    const darkMq = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)");
    function isDarkMode() {
      const explicit = document.documentElement.getAttribute("data-theme");
      if (explicit === "dark") return true;
      if (explicit === "light") return false;
      return Boolean(darkMq && darkMq.matches);
    }
    function statusMeta(status) {
      const map = isDarkMode() ? STATUS_META_DARK : STATUS_META_LIGHT;
      return map[status] || map.planned;
    }

    const PHASE_MAP = new Map(ROADMAP.phases.map((p) => [p.id, p]));
    const EDGES = ROADMAP.edges || [];

    // Deterministic auto-layout so contributors never hand-edit pixel coordinates.
    const LANE_W = 286;
    const BASELINE_W = 232;
    const LANE_GAP = 26;
    const NODE_PAD_X = 18;
    const NODE_H = 114;
    const NODE_GAP_Y = 18;
    const LANE_TOP = 32;
    const LANE_HEADER_H = 74;

    const nodesByPhase = new Map(ROADMAP.phases.map((p) => [p.id, []]));
    for (const n of ROADMAP.nodes) {
      nodesByPhase.get(n.phase)?.push(n);
    }

    const maxNodesInLane = Math.max(1, ...[...nodesByPhase.values()].map((list) => list.length));
    const LANE_HEIGHT = Math.max(760, LANE_HEADER_H + maxNodesInLane * NODE_H + (maxNodesInLane - 1) * NODE_GAP_Y + 28);

    const LANES = [];
    const NODES = [];
    let cursorX = 24;
    for (const phase of ROADMAP.phases) {
      const width = phase.id === "v1" ? BASELINE_W : LANE_W;
      LANES.push({ id: phase.id, x: cursorX, y: LANE_TOP, width, height: LANE_HEIGHT });
      const list = nodesByPhase.get(phase.id) || [];
      const totalH = list.length * NODE_H + Math.max(0, list.length - 1) * NODE_GAP_Y;
      const availH = LANE_HEIGHT - LANE_HEADER_H - 20;
      const startY = LANE_TOP + LANE_HEADER_H + Math.max(0, Math.floor((availH - totalH) / 2));
      list.forEach((n, idx) => {
        NODES.push({
          ...n,
          x: cursorX + NODE_PAD_X,
          y: startY + idx * (NODE_H + NODE_GAP_Y),
          w: width - NODE_PAD_X * 2,
          h: NODE_H,
        });
      });
      cursorX += width + LANE_GAP;
    }

    const CANVAS_W = cursorX + 12;
    const CANVAS_H = LANE_TOP + LANE_HEIGHT + 36;

    const nodeMap = new Map(NODES.map((n) => [n.id, n]));
    let selectedId = NODES.find((n) => n.status === "proposed")?.id || NODES[0]?.id || "";
    let activeFilter = "all";
    let currentView = "graph";

    let scale = 1;
    let tx = 0;
    let ty = 0;
    let isPanning = false;
    let startX = 0;
    let startY = 0;

    const svg = document.getElementById("graph-svg");
    svg.setAttribute("viewBox", \`0 0 \${CANVAS_W} \${CANVAS_H}\`);
    const viewportGroup = document.getElementById("viewport-group");
    const lanesLayer = document.getElementById("lanes-layer");
    const edgesLayer = document.getElementById("edges-layer");
    const nodesLayer = document.getElementById("nodes-layer");
    const inspectorEl = document.getElementById("inspector-content");
    const matrixEl = document.getElementById("matrix-view");
    const canvasShell = document.getElementById("canvas-shell");
    const filtersEl = document.getElementById("phase-filters");
    const legendEl = document.getElementById("legend");

    function esc(s) {
      return String(s ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");
    }

    function svgEl(tag, attrs = {}) {
      const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
      return el;
    }

    function isOpenNode(n) {
      return n.status === "proposed" || n.status === "in_progress" || n.status === "planned";
    }

    function getAncestors(id, acc = new Set()) {
      for (const e of EDGES) {
        if (e.to === id && !acc.has(e.from)) {
          acc.add(e.from);
          getAncestors(e.from, acc);
        }
      }
      return acc;
    }

    function getDescendants(id, acc = new Set()) {
      for (const e of EDGES) {
        if (e.from === id && !acc.has(e.to)) {
          acc.add(e.to);
          getDescendants(e.to, acc);
        }
      }
      return acc;
    }

    function matchesFilter(node) {
      if (activeFilter === "all") return true;
      if (activeFilter === "open") return isOpenNode(node);
      return node.phase === activeFilter;
    }

    function renderFiltersAndLegend() {
      const openCount = NODES.filter(isOpenNode).length;
      const buttons = [
        { id: "all", label: \`All (\${NODES.length})\`, color: null },
        { id: "open", label: \`Open / Proposed (\${openCount})\`, color: "#818cf8" },
        ...ROADMAP.phases.filter((p) => p.id !== "v1" && p.id !== "next").map((p) => ({
          id: p.id,
          label: p.shortLabel || p.label,
          color: p.color,
        })),
      ];
      filtersEl.innerHTML = buttons
        .map((b) => \`<button class="filter-btn\${activeFilter === b.id ? " active" : ""}" data-filter="\${esc(b.id)}">\${b.color ? \`<span class="dot" style="background:\${b.color}"></span>\` : ""}\${esc(b.label)}</button>\`)
        .join("");

      filtersEl.querySelectorAll(".filter-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          activeFilter = btn.getAttribute("data-filter");
          renderFiltersAndLegend();
          renderGraph();
          if (currentView === "matrix") renderMatrix();
        });
      });

      legendEl.innerHTML =
        ROADMAP.phases
          .map((p) => \`<span class="legend-item"><span class="dot" style="background:\${p.color}"></span>\${esc(p.shortLabel || p.label)}</span>\`)
          .join("") +
        \`<span class="legend-item"><span class="legend-line"></span>Depends on</span>\` +
        \`<span class="legend-item"><span class="legend-line dashed"></span>Optional / Ops</span>\` +
        \`<span class="legend-item"><span style="display:inline-block;width:12px;height:10px;border:1.5px dashed #818cf8;border-radius:3px;"></span>Open for Pickup</span>\`;
    }

    function renderGraph() {
      lanesLayer.innerHTML = "";
      edgesLayer.innerHTML = "";
      nodesLayer.innerHTML = "";

      for (const lane of LANES) {
        const meta = PHASE_MAP.get(lane.id);
        const g = svgEl("g");
        g.appendChild(svgEl("rect", {
          x: lane.x, y: lane.y, width: lane.width, height: lane.height,
          class: "lane-rect", style: \`stroke: \${meta.color}33;\`
        }));
        g.appendChild(svgEl("rect", {
          x: lane.x + 14, y: lane.y + 14, width: 28, height: 3, rx: 2, fill: meta.color
        }));
        const title = svgEl("text", { x: lane.x + 14, y: lane.y + 34, class: "lane-title", style: \`fill:\${meta.color}\` });
        title.textContent = meta.label;
        g.appendChild(title);
        const sub = svgEl("text", { x: lane.x + 14, y: lane.y + 50, class: "lane-sub" });
        sub.textContent = meta.sub;
        g.appendChild(sub);
        lanesLayer.appendChild(g);
      }

      const ancestors = selectedId ? getAncestors(selectedId) : new Set();
      const descendants = selectedId ? getDescendants(selectedId) : new Set();
      const related = new Set([selectedId, ...ancestors, ...descendants]);

      for (const edge of EDGES) {
        const a = nodeMap.get(edge.from);
        const b = nodeMap.get(edge.to);
        if (!a || !b) continue;

        const sameCol = Math.abs(a.x - b.x) < 40;
        let d;
        if (sameCol) {
          const x1 = a.x + a.w / 2;
          const y1 = a.y + a.h;
          const x2 = b.x + b.w / 2;
          const y2 = b.y;
          d = \`M \${x1} \${y1} C \${x1} \${y1 + 22}, \${x2} \${y2 - 22}, \${x2} \${y2}\`;
        } else {
          const forward = a.x < b.x;
          const x1 = forward ? a.x + a.w : a.x;
          const y1 = a.y + a.h / 2;
          const x2 = forward ? b.x : b.x + b.w;
          const y2 = b.y + b.h / 2;
          const dx = Math.max(40, Math.abs(x2 - x1) * 0.42) * (forward ? 1 : -1);
          d = \`M \${x1} \${y1} C \${x1 + dx} \${y1}, \${x2 - dx} \${y2}, \${x2} \${y2}\`;
        }

        const isUp = (edge.to === selectedId || ancestors.has(edge.to)) && ancestors.has(edge.from);
        const isDown = (edge.from === selectedId || descendants.has(edge.from)) && descendants.has(edge.to);
        const visibleByFilter = matchesFilter(a) && matchesFilter(b);

        const classes = ["edge-path"];
        if (edge.dashed) classes.push("dashed");
        let marker = edge.dashed ? "url(#arrow-dashed)" : "url(#arrow)";

        if (!visibleByFilter) {
          classes.push("dimmed");
        } else if (isUp) {
          classes.push("highlighted", "upstream");
          marker = "url(#arrow-up)";
        } else if (isDown) {
          classes.push("highlighted", "downstream");
          marker = "url(#arrow-down)";
        } else if (selectedId && activeFilter === "all") {
          classes.push("dimmed");
        }

        edgesLayer.appendChild(svgEl("path", { d, class: classes.join(" "), "marker-end": marker }));
      }

      for (const n of NODES) {
        const meta = PHASE_MAP.get(n.phase);
        const status = statusMeta(n.status);
        const isSel = n.id === selectedId;
        const filterHit = matchesFilter(n);
        const isRelated = related.has(n.id);

        const g = svgEl("g", {
          class: \`node-group\${isSel ? " selected" : ""}\${(!filterHit || (activeFilter === "all" && selectedId && !isRelated)) ? " dimmed" : ""}\`,
          transform: \`translate(\${n.x}, \${n.y})\`,
          role: "button", tabindex: "0", "aria-label": \`\${n.code}: \${n.title}\`
        });

        if (isOpenNode(n)) {
          g.appendChild(svgEl("rect", { x: -4, y: -4, width: n.w + 8, height: n.h + 8, class: "node-open-ring" }));
        }

        g.appendChild(svgEl("rect", {
          x: 0, y: 0, width: n.w, height: n.h, class: "node-bg",
          style: isSel ? \`stroke: \${meta.color};\` : ""
        }));

        g.appendChild(svgEl("rect", { x: 0, y: 12, width: 4, height: n.h - 24, rx: 2, fill: meta.color }));

        const codeText = svgEl("text", { x: 14, y: 24, class: "node-code", fill: meta.color });
        codeText.textContent = n.code;
        g.appendChild(codeText);

        const badgeW = Math.max(52, status.short.length * 7 + 16);
        g.appendChild(svgEl("rect", { x: n.w - badgeW - 10, y: 11, width: badgeW, height: 18, rx: 9, fill: status.bg }));
        const badgeText = svgEl("text", {
          x: n.w - badgeW / 2 - 10, y: 23, "text-anchor": "middle", class: "node-badge-text", fill: status.color
        });
        badgeText.textContent = status.short;
        g.appendChild(badgeText);

        const title = svgEl("text", { x: 14, y: 49, class: "node-title" });
        title.textContent = n.title;
        g.appendChild(title);

        const sub = svgEl("text", { x: 14, y: 69, class: "node-sub" });
        sub.textContent = n.sub;
        g.appendChild(sub);

        const foot = svgEl("text", { x: 14, y: n.h - 14, class: "node-foot" });
        const mig = n.migrations === "0" ? "0 mig" : \`mig \${n.migrations}\`;
        let footText = \`\${n.pr || n.owner || ""}  ·  \${mig}\`;
        if (n.shippedIn) {
          const shippedW = Math.max(44, n.shippedIn.length * 6.4 + 14);
          const availW = Math.max(40, n.w - shippedW - 30);
          const maxChars = Math.max(6, Math.floor(availW / 6.3));
          if (footText.length > maxChars) {
            footText = \`\${footText.slice(0, maxChars - 1).trimEnd()}…\`;
          }
          g.appendChild(svgEl("rect", {
            x: n.w - shippedW - 10, y: n.h - 26, width: shippedW, height: 17, rx: 5, class: "node-shipped-bg"
          }));
          const shippedText = svgEl("text", {
            x: n.w - shippedW / 2 - 10, y: n.h - 14.5, "text-anchor": "middle", class: "node-shipped-text"
          });
          shippedText.textContent = n.shippedIn;
          g.appendChild(shippedText);
        }
        foot.textContent = footText;
        g.appendChild(foot);

        g.addEventListener("click", (e) => { e.stopPropagation(); selectNode(n.id); });
        g.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectNode(n.id); }
        });

        nodesLayer.appendChild(g);
      }

      applyTransform();
    }

    function renderInspector() {
      const n = nodeMap.get(selectedId) || NODES[0];
      if (!n) return;
      const meta = PHASE_MAP.get(n.phase);
      const status = statusMeta(n.status);
      const directUps = EDGES.filter((e) => e.to === n.id).map((e) => ({ id: e.from, dashed: !!e.dashed }));
      const directDowns = EDGES.filter((e) => e.from === n.id).map((e) => ({ id: e.to, dashed: !!e.dashed }));

      inspectorEl.innerHTML = \`
        <div class="insp-kicker">
          <span class="insp-id" style="color:\${meta.color};background:\${meta.soft};border:1px solid \${meta.color}44;">\${esc(n.code)}</span>
          <span class="insp-kicker-badges">
            \${n.shippedIn ? \`<span class="shipped-pill">\${esc(n.shippedIn)}</span>\` : ""}
            <span class="status-pill" style="color:\${status.color};background:\${status.bg};">\${esc(status.label)}</span>
          </span>
        </div>
        <h2 class="insp-title">\${esc(n.title)}</h2>
        <p class="insp-summary">\${esc(n.summary)}</p>

        <div class="stat-strip">
          <div class="stat-box">
            <div class="stat-label">Owner</div>
            <div class="stat-val" style="color:\${meta.color}">\${esc(n.owner || "Unassigned")}</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">PR / Ref</div>
            <div class="stat-val">\${esc(n.pr || "—")}</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">Migrations</div>
            <div class="stat-val">\${esc(n.migrations || "0")}</div>
          </div>
        </div>

        <div class="insp-section">
          <h4>Packages Touched</h4>
          <div class="tag-row">
            \${(n.packages || []).map((p) => \`<span class="tag">\${esc(p)}</span>\`).join("")}
          </div>
        </div>

        <div class="insp-section">
          <h4>Deliverables</h4>
          <ul class="check-list">
            \${(n.deliverables || []).map((d) => \`<li>\${esc(d)}</li>\`).join("")}
          </ul>
        </div>

        <div class="insp-section">
          <h4>Security &amp; Architecture Invariant</h4>
          <div class="invariant-box">\${esc(n.invariant)}</div>
        </div>

        <div class="insp-section">
          <h4>Upstream Dependencies (\${directUps.length})</h4>
          <div class="dep-chips">
            \${directUps.length ? directUps.map((d) => {
              const target = nodeMap.get(d.id);
              return \`<button class="dep-chip" data-jump="\${esc(d.id)}">← \${esc(d.id)}: \${esc(target ? target.title : d.id)}\${d.dashed ? " (opt)" : ""}</button>\`;
            }).join("") : \`<span style="font-size:12px;color:var(--text-dim);">None (root baseline)</span>\`}
          </div>
        </div>

        <div class="insp-section">
          <h4>Unlocks Downstream (\${directDowns.length})</h4>
          <div class="dep-chips">
            \${directDowns.length ? directDowns.map((d) => {
              const target = nodeMap.get(d.id);
              return \`<button class="dep-chip" data-jump="\${esc(d.id)}">→ \${esc(d.id)}: \${esc(target ? target.title : d.id)}\${d.dashed ? " (opt)" : ""}</button>\`;
            }).join("") : \`<span style="font-size:12px;color:var(--text-dim);">Terminal milestone</span>\`}
          </div>
        </div>
      \`;

      inspectorEl.querySelectorAll("[data-jump]").forEach((btn) => {
        btn.addEventListener("click", () => selectNode(btn.getAttribute("data-jump")));
      });
    }

    function renderMatrix() {
      const liveCount = NODES.filter((n) => n.status === "live").length;
      const openNodes = NODES.filter(isOpenNode);
      matrixEl.innerHTML = \`
        <div class="sprint-banner">
          <div>
            <h2>Living Roadmap — Single Source of Truth (\${esc(ROADMAP.repoSource)})</h2>
            <p>Edit <strong>docs/roadmap.json</strong> via PR to propose new workstreams, claim open proposals, or record shipped PRs.</p>
          </div>
          <div class="kpi-bar">
            <span>Live: <strong>\${liveCount}</strong></span>
            <span>Open / Proposed: <strong>\${openNodes.length}</strong></span>
            <span>Total Nodes: <strong>\${NODES.length}</strong></span>
          </div>
        </div>

        \${ROADMAP.phases.filter((p) => p.id !== "v1").map((meta) => {
          const items = NODES.filter((n) => n.phase === meta.id && matchesFilter(n));
          if (!items.length) return "";
          return \`
            <section class="phase-section">
              <div class="phase-header">
                <span class="dot" style="background:\${meta.color};width:9px;height:9px;"></span>
                <h3 style="color:\${meta.color}">\${esc(meta.label)}</h3>
                <span>\${esc(meta.sub)}</span>
              </div>
              <div class="card-grid">
                \${items.map((n) => {
                  const st = statusMeta(n.status);
                  return \`
                    <article class="wave-card\${n.id === selectedId ? " selected" : ""}" data-card="\${esc(n.id)}">
                      <div class="wave-card-top">
                        <span class="node-code" style="color:\${meta.color}">\${esc(n.code)}</span>
                        <span class="status-pill" style="color:\${st.color};background:\${st.bg};font-size:9.5px;">\${esc(st.label)}</span>
                      </div>
                      <h4>\${esc(n.title)}</h4>
                      <p>\${esc(n.summary)}</p>
                      <div class="tag-row">
                        \${n.shippedIn ? \`<span class="tag shipped-tag">\${esc(n.shippedIn)}</span>\` : ""}
                        <span class="tag">\${esc(n.owner || "Unassigned")}</span>
                        <span class="tag">\${esc(n.pr || "—")}</span>
                        \${(n.packages || []).map((p) => \`<span class="tag">\${esc(p)}</span>\`).join("")}
                      </div>
                    </article>
                  \`;
                }).join("")}
              </div>
            </section>
          \`;
        }).join("")}
      \`;

      matrixEl.querySelectorAll("[data-card]").forEach((card) => {
        card.addEventListener("click", () => selectNode(card.getAttribute("data-card")));
      });
    }

    function selectNode(id) {
      if (!nodeMap.has(id)) return;
      selectedId = id;
      renderGraph();
      renderInspector();
      if (currentView === "matrix") renderMatrix();
    }

    function applyTransform() {
      viewportGroup.setAttribute("transform", \`translate(\${tx}, \${ty}) scale(\${scale})\`);
    }

    const btnGraph = document.getElementById("btn-graph-view");
    const btnMatrix = document.getElementById("btn-matrix-view");
    btnGraph.addEventListener("click", () => {
      currentView = "graph";
      btnGraph.classList.add("active");
      btnMatrix.classList.remove("active");
      canvasShell.classList.remove("hidden");
      matrixEl.classList.remove("visible");
    });
    btnMatrix.addEventListener("click", () => {
      currentView = "matrix";
      btnMatrix.classList.add("active");
      btnGraph.classList.remove("active");
      canvasShell.classList.add("hidden");
      matrixEl.classList.add("visible");
      renderMatrix();
    });

    const modal = document.getElementById("contribute-modal");
    document.getElementById("btn-contribute").addEventListener("click", () => modal.classList.add("open"));
    document.getElementById("btn-close-modal").addEventListener("click", () => modal.classList.remove("open"));
    modal.addEventListener("click", (e) => { if (e.target === modal) modal.classList.remove("open"); });
    window.addEventListener("keydown", (e) => { if (e.key === "Escape") modal.classList.remove("open"); });

    document.getElementById("zoom-in").addEventListener("click", () => {
      scale = Math.min(2.2, +(scale * 1.16).toFixed(3)); applyTransform();
    });
    document.getElementById("zoom-out").addEventListener("click", () => {
      scale = Math.max(0.5, +(scale / 1.16).toFixed(3)); applyTransform();
    });
    document.getElementById("zoom-fit").addEventListener("click", () => {
      scale = 1; tx = 0; ty = 0; applyTransform();
    });

    canvasShell.addEventListener("mousedown", (e) => {
      if (e.target.closest(".node-group") || e.target.closest(".canvas-toolbar") || e.target.closest(".legend")) return;
      isPanning = true; startX = e.clientX - tx; startY = e.clientY - ty;
    });
    window.addEventListener("mousemove", (e) => {
      if (!isPanning) return;
      tx = e.clientX - startX; ty = e.clientY - startY; applyTransform();
    });
    window.addEventListener("mouseup", () => { isPanning = false; });

    canvasShell.addEventListener("wheel", (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.08 : 0.92;
      scale = Math.min(2.2, Math.max(0.5, +(scale * factor).toFixed(3)));
      applyTransform();
    }, { passive: false });

    const btnTheme = document.getElementById("btn-theme");
    function syncThemeButton() {
      btnTheme.textContent = isDarkMode() ? "Light" : "Dark";
    }
    btnTheme.addEventListener("click", () => {
      document.documentElement.setAttribute("data-theme", isDarkMode() ? "light" : "dark");
      syncThemeButton();
      renderGraph();
      renderInspector();
      if (currentView === "matrix") renderMatrix();
    });
    if (darkMq && darkMq.addEventListener) {
      darkMq.addEventListener("change", () => {
        if (!document.documentElement.getAttribute("data-theme")) {
          syncThemeButton();
          renderGraph();
          renderInspector();
          if (currentView === "matrix") renderMatrix();
        }
      });
    }

    syncThemeButton();
    renderFiltersAndLegend();
    renderGraph();
    renderInspector();
  </script>
</body>
</html>
`;
}

const data = loadAndValidate();
const html = renderHtml(data);

if (process.argv.includes("--check")) {
  let existing = "";
  try {
    existing = readFileSync(htmlPath, "utf8");
  } catch {
    console.error("docs/ROADMAP-GRAPH.html is missing. Run `pnpm roadmap:build`.");
    process.exit(1);
  }
  if (existing !== html) {
    console.error("docs/ROADMAP-GRAPH.html is out of sync with docs/roadmap.json. Run `pnpm roadmap:build`.");
    process.exit(1);
  }
  console.log(`Roadmap graph OK (${data.nodes.length} nodes, ${(data.edges ?? []).length} edges).`);
} else {
  writeFileSync(htmlPath, html, "utf8");
  console.log(`Wrote docs/ROADMAP-GRAPH.html (${data.nodes.length} nodes, ${(data.edges ?? []).length} edges).`);
}
