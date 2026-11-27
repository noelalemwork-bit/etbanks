"use client";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

// Citations the agent writes as [awash-2024 p.87] (or several, ; separated)
// become chips linking to that page of the stored PDF.
const CITE_GROUP = /\[((?:[a-z0-9]+(?:-[a-z0-9]+)*-\d{4}\s+p(?:p|age)?\.?\s*\d+(?:\s*[-–,]\s*\d+)*\s*[;,]?\s*)+)\]/gi;
const CITE_ONE = /([a-z0-9]+(?:-[a-z0-9]+)*-\d{4})\s+p(?:p|age)?\.?\s*(\d+)/gi;

export function linkCitations(md: string): string {
  // Some models typeset with non-breaking hyphens and narrow no-break spaces
  // ("[cbe‑2025 p.61]"), and some wrap a citation in backticks; normalise both.
  md = md
    .replace(/[‐‑‒]/g, "-")
    .replace(/[    ]/g, " ")
    .replace(/`\[?([a-z0-9]+(?:-[a-z0-9]+)*-\d{4}\s+p\.?\s*\d+)\]?`/gi, "[$1]");
  return md.replace(CITE_GROUP, (_m, inner: string) => {
    const parts: string[] = [];
    for (const c of inner.matchAll(CITE_ONE)) parts.push(`[${c[1]} p.${c[2]}](#cite/${c[1]}/${c[2]})`);
    return parts.join(" ");
  });
}

export function Markdown({ text }: { text: string }) {
  return (
    <div className="prose-chat">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a({ href, children }) {
            const m = href?.match(/^#cite\/([^/]+)\/(\d+)$/);
            if (m)
              return (
                <a
                  href={`/reports/${m[1]}.pdf#page=${m[2]}`}
                  target="_blank"
                  rel="noreferrer"
                  className="cite"
                  title={`Open ${m[1]} at page ${m[2]}`}
                >
                  {children}
                </a>
              );
            return (
              <a href={href} target="_blank" rel="noreferrer">
                {children}
              </a>
            );
          },
        }}
      >
        {linkCitations(text)}
      </ReactMarkdown>
    </div>
  );
}
