import React from "react";

// Small, safe markdown renderer for agent output and inbox bodies.
// It never injects HTML: every piece of text becomes a React text node, so
// React escapes it. Links are only rendered for http(s) and mailto targets.

export function Markdown({ text, className }: { text: string | null | undefined; className?: string }) {
  if (!text || !text.trim()) return null;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return <div className={["md", className].filter(Boolean).join(" ")}>{renderBlocks(lines, "b")}</div>;
}

const FENCE_RE = /^\s*(```+|~~~+)\s*([\w+-]*)\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE_RE = /^\s{0,3}>\s?/;
const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function indentOf(line: string): number {
  const m = /^[ \t]*/.exec(line);
  return m ? m[0].replace(/\t/g, "  ").length : 0;
}

function isBlank(line: string): boolean {
  return !line.trim();
}

function startsBlock(lines: string[], i: number): boolean {
  const line = lines[i];
  return FENCE_RE.test(line)
    || HEADING_RE.test(line)
    || HR_RE.test(line)
    || QUOTE_RE.test(line)
    || LIST_RE.test(line)
    || isTableStart(lines, i);
}

function isTableStart(lines: string[], i: number): boolean {
  return lines[i].includes("|") && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]) && lines[i + 1].includes("-");
}

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function dedent(lines: string[]): string[] {
  const indents = lines.filter((l) => !isBlank(l)).map(indentOf);
  const min = indents.length ? Math.min(...indents) : 0;
  return lines.map((l) => l.replace(/\t/g, "  ").slice(Math.min(min, indentOf(l))));
}

function renderBlocks(lines: string[], keyPrefix: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let i = 0;
  let n = 0;
  const key = () => `${keyPrefix}-${n++}`;

  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) { i++; continue; }

    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[1];
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(marker)) {
        body.push(lines[i]);
        i++;
      }
      i++; // closing fence (or end of input)
      out.push(
        <pre key={key()} className="md-code" data-lang={fence[2] || undefined}>
          <code>{body.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = Math.min(6, heading[1].length);
      const Tag = `h${level}` as "h1";
      out.push(<Tag key={key()}>{renderInline(heading[2], key())}</Tag>);
      i++;
      continue;
    }

    if (HR_RE.test(line)) {
      out.push(<hr key={key()} />);
      i++;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && !isBlank(lines[i]) && (QUOTE_RE.test(lines[i]) || body.length)) {
        if (!QUOTE_RE.test(lines[i]) && startsBlock(lines, i)) break;
        body.push(lines[i].replace(QUOTE_RE, ""));
        i++;
      }
      out.push(<blockquote key={key()}>{renderBlocks(body, key())}</blockquote>);
      continue;
    }

    if (isTableStart(lines, i)) {
      const header = splitRow(lines[i]);
      const aligns = splitRow(lines[i + 1]).map((cell) => {
        const left = cell.startsWith(":");
        const right = cell.endsWith(":");
        if (left && right) return "center" as const;
        if (right) return "right" as const;
        return undefined;
      });
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && !isBlank(lines[i]) && lines[i].includes("|")) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      const tk = key();
      out.push(
        <div key={tk} className="md-table">
          <table>
            <thead>
              <tr>{header.map((cell, c) => <th key={c} style={{ textAlign: aligns[c] }}>{renderInline(cell, `${tk}-h${c}`)}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((row, r) => (
                <tr key={r}>
                  {header.map((_, c) => <td key={c} style={{ textAlign: aligns[c] }}>{renderInline(row[c] || "", `${tk}-${r}-${c}`)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    if (LIST_RE.test(line)) {
      const [node, next] = renderList(lines, i, key());
      out.push(node);
      i = next;
      continue;
    }

    // Paragraph: consecutive non-blank lines that do not start another block.
    const para: string[] = [];
    while (i < lines.length && !isBlank(lines[i]) && (para.length === 0 || !startsBlock(lines, i))) {
      para.push(lines[i].trim());
      i++;
    }
    const pk = key();
    out.push(
      <p key={pk}>
        {para.map((p, idx) => (
          <React.Fragment key={idx}>
            {idx > 0 ? <br /> : null}
            {renderInline(p, `${pk}-${idx}`)}
          </React.Fragment>
        ))}
      </p>,
    );
  }
  return out;
}

interface ListItem {
  text: string;
  sub: string[];
}

function renderList(lines: string[], start: number, keyPrefix: string): [React.ReactNode, number] {
  const first = LIST_RE.exec(lines[start])!;
  const baseIndent = indentOf(first[1]);
  const ordered = /\d/.test(first[2]);
  const startNum = ordered ? parseInt(first[2], 10) : undefined;
  const items: ListItem[] = [];
  let i = start;

  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      // Continue the list only if the next content belongs to it.
      let j = i + 1;
      while (j < lines.length && isBlank(lines[j])) j++;
      if (j >= lines.length) { i = j; break; }
      const nextIndent = indentOf(lines[j]);
      const nextItem = LIST_RE.exec(lines[j]);
      if (nextIndent > baseIndent || (nextItem && indentOf(nextItem[1]) === baseIndent && /\d/.test(nextItem[2]) === ordered)) {
        if (items.length) items[items.length - 1].sub.push("");
        i = j;
        continue;
      }
      i = j;
      break;
    }
    const item = LIST_RE.exec(line);
    const indent = indentOf(line);
    if (item && indent <= baseIndent + 1 && indent >= baseIndent) {
      if (/\d/.test(item[2]) !== ordered) break;
      items.push({ text: item[3], sub: [] });
      i++;
      continue;
    }
    if (indent > baseIndent && items.length) {
      items[items.length - 1].sub.push(line);
      i++;
      continue;
    }
    if (item && indent < baseIndent) break;
    // Lazy continuation of the previous item's text.
    if (items.length && !startsBlock(lines, i) && items[items.length - 1].sub.length === 0) {
      items[items.length - 1].text += `\n${line.trim()}`;
      i++;
      continue;
    }
    break;
  }

  const children = items.map((item, idx) => {
    const ik = `${keyPrefix}-${idx}`;
    let text = item.text;
    let check: boolean | null = null;
    const task = /^\[([ xX])\]\s+/.exec(text);
    if (task) {
      check = task[1].toLowerCase() === "x";
      text = text.slice(task[0].length);
    }
    const sub = item.sub.some((l) => !isBlank(l)) ? renderBlocks(dedent(item.sub), `${ik}-s`) : null;
    return (
      <li key={ik} className={check != null ? "md-task" : undefined}>
        {check != null ? <span className={`md-check ${check ? "done" : ""}`} aria-hidden>{check ? "✓" : ""}</span> : null}
        {text.split("\n").map((part, p) => (
          <React.Fragment key={p}>
            {p > 0 ? <br /> : null}
            {renderInline(part, `${ik}-${p}`)}
          </React.Fragment>
        ))}
        {sub}
      </li>
    );
  });

  const node = ordered
    ? <ol key={keyPrefix} start={startNum !== 1 ? startNum : undefined}>{children}</ol>
    : <ul key={keyPrefix}>{children}</ul>;
  return [node, i];
}

const INLINE_RE = new RegExp(
  [
    "`([^`]+)`", // 1 code
    "\\[([^\\]]+)\\]\\(\\s*<?([^)\\s>]+)>?(?:\\s+\"[^\"]*\")?\\s*\\)", // 2 text, 3 url
    "\\*\\*(?=\\S)([\\s\\S]*?\\S)\\*\\*", // 4 bold
    "(?<![A-Za-z0-9_])__(?=\\S)([\\s\\S]*?\\S)__(?![A-Za-z0-9_])", // 5 bold
    "~~(?=\\S)([\\s\\S]*?\\S)~~", // 6 strike
    "(?<![*\\w])\\*(?=[^\\s*])([^*]*?[^\\s*])\\*(?![*\\w])", // 7 italic
    "(?<![A-Za-z0-9_])_(?=[^\\s_])([^_]*?[^\\s_])_(?![A-Za-z0-9_])", // 8 italic
    "(https?:\\/\\/[^\\s<>()]*[^\\s<>().,;:!?'\"\\]])", // 9 bare url
  ].join("|"),
  "g",
);

export function safeHref(url: string): string | null {
  const trimmed = url.trim();
  if (/^(https?:\/\/|mailto:)/i.test(trimmed)) return trimmed;
  return null;
}

function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const re = new RegExp(INLINE_RE.source, "g");
  let last = 0;
  let m: RegExpExecArray | null;
  let n = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${keyPrefix}-i${n++}`;
    if (m[1] != null) {
      out.push(<code key={k}>{m[1]}</code>);
    } else if (m[2] != null) {
      const href = safeHref(m[3]);
      out.push(href
        ? <a key={k} href={href} target="_blank" rel="noreferrer noopener">{renderInline(m[2], k)}</a>
        : <span key={k}>{renderInline(m[2], k)} <code>{m[3]}</code></span>);
    } else if (m[4] != null || m[5] != null) {
      out.push(<strong key={k}>{renderInline(m[4] ?? m[5], k)}</strong>);
    } else if (m[6] != null) {
      out.push(<del key={k}>{renderInline(m[6], k)}</del>);
    } else if (m[7] != null || m[8] != null) {
      out.push(<em key={k}>{renderInline(m[7] ?? m[8], k)}</em>);
    } else if (m[9] != null) {
      out.push(<a key={k} href={m[9]} target="_blank" rel="noreferrer noopener">{m[9]}</a>);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
