// Embed only this literal in converted templates. Binding names are data,
// never JavaScript, selector fragments or references to the source document.
// Keep the authored example in sync, including the first and last LF.
export const designRuntime = `
(() => {
  const fields = new Map();
  for (const input of document.querySelectorAll("input[data-nd-input]")) {
    const name = input.getAttribute("data-nd-input");
    if (input.type !== "range" && input.type !== "number") continue;
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name) || fields.has(name)) continue;
    fields.set(name, { input, updates: [] });
  }

  for (const node of document.querySelectorAll("[data-nd-text]")) {
    if (node.childElementCount || node.matches("script, style")) continue;
    fields.get(node.getAttribute("data-nd-text"))?.updates.push(value => {
      node.textContent = String(value);
    });
  }
  for (const bar of document.querySelectorAll("svg rect[data-nd-width]")) {
    fields.get(bar.getAttribute("data-nd-width"))?.updates.push(value => {
      bar.setAttribute("width", String(Math.max(0, value)));
    });
  }
  for (const bar of document.querySelectorAll("svg rect[data-nd-height]")) {
    const baseline = Number(bar.getAttribute("y")) + Number(bar.getAttribute("height"));
    if (!Number.isFinite(baseline)) continue;
    fields.get(bar.getAttribute("data-nd-height"))?.updates.push(value => {
      const height = Math.max(0, value);
      bar.setAttribute("height", String(height));
      bar.setAttribute("y", String(baseline - height));
    });
  }
  for (const bar of document.querySelectorAll("div[data-nd-percent]")) {
    fields.get(bar.getAttribute("data-nd-percent"))?.updates.push(value => {
      bar.style.width = Math.min(100, Math.max(0, value)) + "%";
    });
  }

  function sync({ input, updates }) {
    const value = input.valueAsNumber;
    for (const update of updates) update(Number.isFinite(value) ? value : 0);
  }
  for (const field of fields.values()) {
    field.input.addEventListener("input", () => sync(field));
    sync(field);
  }
  for (const button of document.querySelectorAll("button[data-nd-reset]")) {
    button.addEventListener("click", () => {
      for (const field of fields.values()) {
        field.input.value = field.input.defaultValue;
        sync(field);
      }
    });
  }
})();
`;

export function isDesignRuntime(source: string): boolean {
  return source === designRuntime;
}
