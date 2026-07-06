"use client";
import { useEffect, useRef } from "react";

/** Fix common LLM mistakes that produce invalid mermaid syntax. */
function sanitizeMermaid(diagram: string): string {
  let result = diagram
    .split("\n")
    .flatMap((line) => {
      const fixed = line.replace(/\|\s*"([^"]*?)"\s*\|/g, "|$1|");
      const m = fixed.match(
        /^(\s*)(\S+)\s*(-->|---|-\.->|==>|<-->|--o|--x|<--\|?[^|]*\|?)\s*(\S+(?:,\s*\S+)+)\s*$/,
      );
      if (m) {
        const [, indent, src, arrow, targets] = m;
        return targets.split(/,\s*/).map((t) => `${indent}${src} ${arrow} ${t}`);
      }
      return [fixed];
    })
    .join("\n");

  // Deduplicate node IDs across subgraphs and resolve node/subgraph collisions
  const subgraphNames = new Set<string>();
  for (const sg of result.matchAll(/^\s*subgraph\s+(\S+)/gm)) {
    subgraphNames.add(sg[1]);
  }

  const globalIds = new Map<string, string>();
  let currentSg: string | null = null;
  const renames = new Map<string, Map<string, string>>();

  for (const line of result.split("\n")) {
    const trimmed = line.trim();
    const sgMatch = trimmed.match(/^subgraph\s+(\S+)/);
    if (sgMatch) { currentSg = sgMatch[1]; continue; }
    if (trimmed === "end") { currentSg = null; continue; }
    if (!currentSg || trimmed.includes("-->") || trimmed.includes("---") || trimmed.includes("==>") || trimmed.startsWith("style ") || !trimmed) continue;
    const idMatch = trimmed.match(/^(\w+)/);
    if (!idMatch) continue;
    const id = idMatch[1];
    if (subgraphNames.has(id) || (globalIds.has(id) && globalIds.get(id) !== currentSg)) {
      const prefix = currentSg.replace(/\s+/g, "");
      if (!renames.has(currentSg)) renames.set(currentSg, new Map());
      renames.get(currentSg)!.set(id, `${prefix}_${id}`);
    }
    if (!globalIds.has(id)) globalIds.set(id, currentSg);
  }

  if (renames.size > 0) {
    const lines = result.split("\n");
    const output: string[] = [];
    currentSg = null;
    for (const line of lines) {
      const trimmed = line.trim();
      const sgMatch = trimmed.match(/^subgraph\s+(\S+)/);
      if (sgMatch) { currentSg = sgMatch[1]; output.push(line); continue; }
      if (trimmed === "end") { currentSg = null; output.push(line); continue; }
      let newLine = line;
      if (currentSg && renames.has(currentSg)) {
        for (const [oldId, newId] of renames.get(currentSg)!) {
          newLine = newLine.replace(new RegExp(`\\b${oldId}\\b`, "g"), newId);
        }
      }
      if (!currentSg) {
        for (const [, map] of renames) {
          for (const [oldId, newId] of map) {
            newLine = newLine.replace(new RegExp(`\\b${oldId}\\b`, "g"), newId);
          }
        }
      }
      output.push(newLine);
    }
    result = output.join("\n");
  }

  return result;
}

interface ArchDiagramProps {
  chart?: string;
  title?: string;
}

export function ArchDiagram({ chart, title }: ArchDiagramProps) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    async function render() {
      if (!containerRef.current) return;
      const normalized = sanitizeMermaid((chart ?? "").trim());
      if (!normalized) {
        containerRef.current.innerHTML =
          '<span style="color: var(--text-muted); font-size:0.85rem">No architecture diagram was generated for this version.</span>';
        return;
      }
      try {
        const mermaid = (await import("mermaid")).default;
        mermaid.initialize({
          theme: "dark",
          startOnLoad: false,
          securityLevel: "loose",
        });
        const id = `mermaid-${Math.random().toString(36).slice(2)}`;
        const { svg } = await mermaid.render(id, normalized);
        if (!cancelled && containerRef.current) {
          containerRef.current.innerHTML = svg;
        }
      } catch (err) {
        console.error("Mermaid render error", err);
        if (!cancelled && containerRef.current) {
          containerRef.current.innerHTML = `<pre style="color: var(--error); font-size:0.8rem">${normalized}</pre>`;
        }
      }
    }
    render();
    return () => {
      cancelled = true;
    };
  }, [chart]);

  return (
    <div>
      {title && (
        <h3
          style={{
            marginBottom: "0.75rem",
            fontSize: "0.9rem",
            color: "var(--text-secondary)",
          }}
        >
          {title}
        </h3>
      )}
      <div className="mermaid-container" ref={containerRef}>
        <span
          className="shimmer"
          style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}
        >
          Rendering diagram…
        </span>
      </div>
    </div>
  );
}
