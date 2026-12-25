import { useState } from "react";
import { ActionButton } from "../../components/ui";
import type { TemplateFiles } from "./draft";
import styles from "./TemplateDialog.module.css";

const fileNames = ["template.html", "manifest.json", "listing.json", "preview.png"] as const;
type Name = (typeof fileNames)[number];

function download(name: Name, content: string) {
  const bytes =
    name === "preview.png"
      ? Uint8Array.from(atob(content), (c) => c.charCodeAt(0))
      : new TextEncoder().encode(content);
  const href = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.download = name;
  link.href = href;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(href), 30000);
}

export function PackageFiles({ files, generated = false }: { files: TemplateFiles; generated?: boolean }) {
  const [selected, select] = useState<Name>("preview.png");
  return (
    <section className={styles.files} aria-label="Proposed files">
      <div className={styles.options}>
        {fileNames.map((name) => (
          <button key={name} type="button" aria-pressed={selected === name} onClick={() => select(name)}>
            {name}
          </button>
        ))}
      </div>
      {selected === "preview.png" ? (
        generated ? (
          <img
            src={`data:image/png;base64,${files[selected]}`}
            alt="Starting values of the fictional example"
          />
        ) : (
          <p>Download the submitted PNG for offline inspection. This page does not render submitted files.</p>
        )
      ) : (
        <textarea
          readOnly
          rows={10}
          className={styles.source}
          aria-label={`${selected} content`}
          value={files[selected]}
        />
      )}
      <ActionButton
        size="sm"
        label={`Download ${selected}`}
        onPress={() => download(selected, files[selected])}
      />
    </section>
  );
}
