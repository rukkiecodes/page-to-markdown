// HTML → Markdown, ported from page_to_markdown.py (markdownify + DocsConverter).
//
// Runs in the side panel (which has DOMParser). The extractor has already picked
// and cleaned the content region in-page; here we walk that fragment's DOM and
// emit clean Markdown: ATX headings, "-" bullets, language-tagged code fences,
// GitHub tables, blockquotes, links resolved to absolute URLs.

const LANG_CLASS_RE = /^(?:language|lang|brush)[-:]([A-Za-z0-9+#_.]+)/i;
const GH_LANG_RE = /^highlight-source-([A-Za-z0-9+#_]+)/i;
const SKIP_LANGS = new Set(["none", "plaintext", "text", "highlight"]);

// A whitespace-free private-use sentinel for <br>. It survives whitespace
// collapsing/trimming and is materialized into a CommonMark hard break ("  \n")
// at the very end — except in headings and table cells, where newlines are
// illegal and it is replaced by a space.
const BR_SENTINEL = String.fromCharCode(0xe000); // U+E000 private-use
const stripBreaks = (s) => s.split(BR_SENTINEL).join(" ");

const INLINE_TAGS = new Set([
  "A", "ABBR", "B", "BDI", "BDO", "CITE", "CODE", "DATA", "DFN", "EM", "I",
  "KBD", "MARK", "Q", "S", "SAMP", "SMALL", "SPAN", "STRONG", "SUB", "SUP",
  "TIME", "U", "VAR", "WBR", "DEL", "INS", "BR",
]);

function langFromClassList(classList) {
  for (const c of classList) {
    let m = c.match(LANG_CLASS_RE);
    if (m) {
      const lang = m[1].toLowerCase();
      if (!SKIP_LANGS.has(lang)) return lang;
    }
    m = c.match(GH_LANG_RE);
    if (m) return m[1].toLowerCase();
  }
  return "";
}

function detectCodeLanguage(pre) {
  let lang = langFromClassList(pre.classList);
  if (lang) return lang;
  const code = pre.querySelector("code");
  if (code) {
    lang = langFromClassList(code.classList);
    if (lang) return lang;
    const dl = code.getAttribute("data-lang") || code.getAttribute("data-language");
    if (dl) return dl.toLowerCase();
  }
  const dl = pre.getAttribute("data-lang") || pre.getAttribute("data-language");
  if (dl) return dl.toLowerCase();
  return "";
}

function isInlineNode(node) {
  if (node.nodeType === Node.TEXT_NODE) return true;
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  return INLINE_TAGS.has(node.tagName);
}

function collapseWs(s) {
  return s.replace(/\s+/g, " ");
}

function resolveHref(href, pageUrl) {
  if (!href) return "";
  try {
    return new URL(href, pageUrl).toString();
  } catch {
    return href;
  }
}

// ── Inline rendering ─────────────────────────────────────────────────────────

function renderInline(node, ctx) {
  if (node.nodeType === Node.TEXT_NODE) {
    return collapseWs(node.textContent);
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return "";

  const tag = node.tagName;
  if (tag === "BR") return BR_SENTINEL;
  if (tag === "WBR") return "";

  // Inline code never contains nested markup we care about.
  if (tag === "CODE") {
    const text = node.textContent.replace(/\n/g, " ");
    if (!text) return "";
    // Use enough backticks to wrap content that itself contains backticks.
    const longest = (text.match(/`+/g) || []).reduce((n, r) => Math.max(n, r.length), 0);
    const fence = "`".repeat(longest + 1);
    const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
    return `${fence}${pad}${text}${pad}${fence}`;
  }

  const inner = renderInlineChildren(node, ctx);

  switch (tag) {
    case "STRONG":
    case "B": {
      const t = inner.trim();
      return t ? `**${t}**` : "";
    }
    case "EM":
    case "I": {
      const t = inner.trim();
      return t ? `*${t}*` : "";
    }
    case "DEL":
    case "S": {
      const t = inner.trim();
      return t ? `~~${t}~~` : "";
    }
    case "A": {
      const href = resolveHref(node.getAttribute("href"), ctx.pageUrl);
      const text = inner.trim();
      if (!href || /^javascript:/i.test(href)) return text;
      if (!text) return ""; // drop empty-text/icon links (matches markdownify)
      const title = node.getAttribute("title");
      const titlePart = title ? ` "${title.replace(/"/g, "'")}"` : "";
      return `[${text}](${href}${titlePart})`;
    }
    case "Q":
      return `"${inner.trim()}"`;
    default:
      return inner;
  }
}

function renderInlineChildren(node, ctx) {
  let out = "";
  for (const child of node.childNodes) out += renderInline(child, ctx);
  return out;
}

/** Tidy an inline run: trim each line, collapse intra-line spaces, drop blank edges. */
function tidyInline(text) {
  return text
    .split("\n")
    .map((l) => l.replace(/ {2,}/g, " ").trim())
    .join("\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

// ── Block rendering ──────────────────────────────────────────────────────────

function renderChildren(node, ctx) {
  const blocks = [];
  let inlineBuf = [];

  const flushInline = () => {
    if (!inlineBuf.length) return;
    const text = tidyInline(inlineBuf.join(""));
    if (text) blocks.push(text);
    inlineBuf = [];
  };

  for (const child of node.childNodes) {
    if (isInlineNode(child)) {
      inlineBuf.push(renderInline(child, ctx));
    } else {
      flushInline();
      const block = renderBlock(child, ctx);
      if (block && block.trim()) blocks.push(block.replace(/^\n+|\n+$/g, ""));
    }
  }
  flushInline();
  return blocks.join("\n\n");
}

function renderBlock(node, ctx) {
  if (node.nodeType === Node.TEXT_NODE) {
    return tidyInline(collapseWs(node.textContent));
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return "";

  const tag = node.tagName;

  switch (tag) {
    case "H1": case "H2": case "H3":
    case "H4": case "H5": case "H6": {
      const level = Number(tag[1]);
      const text = stripBreaks(tidyInline(renderInlineChildren(node, ctx))).replace(/\n/g, " ");
      return text ? `${"#".repeat(level)} ${text}` : "";
    }

    case "P": {
      const text = tidyInline(renderInlineChildren(node, ctx));
      return text;
    }

    case "PRE": {
      const lang = detectCodeLanguage(node);
      const code = node.textContent.replace(/\n+$/g, "").replace(/^\n+/g, "");
      return "```" + lang + "\n" + code + "\n```";
    }

    case "HR":
      return "---";

    case "BLOCKQUOTE": {
      const inner = renderChildren(node, ctx).trim();
      if (!inner) return "";
      return inner.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n");
    }

    case "UL":
      return renderList(node, ctx, false);
    case "OL":
      return renderList(node, ctx, true);

    case "TABLE":
      return renderTable(node, ctx);

    case "DL":
      return renderDefinitionList(node, ctx);

    case "FIGURE":
    case "FIGCAPTION":
    case "DIV":
    case "SECTION":
    case "ARTICLE":
    case "MAIN":
    case "ASIDE":
    case "HEADER":
    case "FOOTER":
    case "DETAILS":
    case "SUMMARY":
    case "FORM":
    case "FIELDSET":
    case "ADDRESS":
      return renderChildren(node, ctx);

    case "IMG":
    case "BUTTON":
    case "SCRIPT":
    case "STYLE":
    case "NOSCRIPT":
    case "SVG":
    case "IFRAME":
    case "INPUT":
    case "SELECT":
    case "TEXTAREA":
      return ""; // stripped, mirroring strip=["img","button"] + global noise removal

    default:
      // Unknown block-ish element: recurse, but if it only holds inline content
      // treat it as a paragraph.
      return renderChildren(node, ctx);
  }
}

function renderList(listEl, ctx, ordered) {
  const items = Array.from(listEl.children).filter((c) => c.tagName === "LI");
  const lines = [];
  const startAttr = listEl.getAttribute("start");
  const parsedStart =
    startAttr != null && startAttr.trim() !== "" ? Number(startAttr) : NaN;
  let n = Number.isFinite(parsedStart) ? parsedStart : 1; // preserve start="0"

  for (const li of items) {
    const marker = ordered ? `${n}. ` : "- ";
    const indent = " ".repeat(marker.length);
    const content = renderChildren(li, ctx).trim();
    if (!content && !ordered) {
      lines.push("-");
    } else {
      const block = content
        .split("\n")
        .map((line, i) => (i === 0 ? marker + line : line ? indent + line : ""))
        .join("\n");
      lines.push(block);
    }
    n++;
  }
  return lines.join("\n");
}

function renderDefinitionList(dl, ctx) {
  const out = [];
  for (const child of dl.children) {
    if (child.tagName === "DT") {
      out.push(`**${tidyInline(renderInlineChildren(child, ctx))}**`);
    } else if (child.tagName === "DD") {
      const text = renderChildren(child, ctx).trim();
      out.push(text.split("\n").map((l) => (l ? `: ${l}` : ":")).join("\n"));
    }
  }
  return out.join("\n");
}

function renderTable(table, ctx) {
  // Use renderChildren so cells holding block content (<p>, lists) keep word
  // separation; newlines and <br> sentinels are then flattened to spaces since
  // a Markdown table cell can't span lines.
  const cellText = (cell) =>
    stripBreaks(tidyInline(renderChildren(cell, ctx)))
      .replace(/\n+/g, " ")
      .replace(/\|/g, "\\|")
      .trim();

  const rowEls = Array.from(table.querySelectorAll("tr")).filter((tr) =>
    Array.from(tr.children).some((c) => c.tagName === "TH" || c.tagName === "TD")
  );
  const allRows = rowEls.map((tr) =>
    Array.from(tr.children)
      .filter((c) => c.tagName === "TH" || c.tagName === "TD")
      .map(cellText)
  );

  if (!allRows.length) return "";

  const cols = allRows.reduce((m, r) => Math.max(m, r.length), 0);
  const pad = (r) => {
    const c = r.slice();
    while (c.length < cols) c.push("");
    return c;
  };

  // Only treat the first row as a header if it actually contains <th> cells;
  // otherwise emit an empty header and keep every row as data (markdownify default).
  const hasHeader = Array.from(rowEls[0].children).some((c) => c.tagName === "TH");

  const out = [];
  if (hasHeader) {
    const header = pad(allRows[0]);
    out.push("| " + header.join(" | ") + " |");
    out.push("| " + header.map(() => "---").join(" | ") + " |");
    for (const r of allRows.slice(1).map(pad)) out.push("| " + r.join(" | ") + " |");
  } else {
    out.push("| " + Array(cols).fill("").join(" | ") + " |");
    out.push("| " + Array(cols).fill("---").join(" | ") + " |");
    for (const r of allRows.map(pad)) out.push("| " + r.join(" | ") + " |");
  }
  return out.join("\n");
}

// ── Public API ───────────────────────────────────────────────────────────────

/** Convert a content-fragment HTML string to a Markdown body. */
export function convertContentHtmlToMarkdown(html, pageUrl) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  // Defensive cleanup (extractor already removed most of this in-page).
  doc
    .querySelectorAll("script,style,noscript,svg,iframe,form,img,button,input,select,textarea")
    .forEach((n) => n.remove());

  const ctx = { pageUrl };
  let md = renderChildren(doc.body, ctx);
  md = md.replace(/[ \t]+\n/g, "\n"); // strip trailing spaces
  md = md.replace(/\n{3,}/g, "\n\n"); // collapse blank-line runs
  md = md.trim();
  // Materialize surviving <br> sentinels as CommonMark hard breaks, then
  // re-collapse any newline runs that introduces (without touching the two
  // trailing spaces that define the hard break).
  md = md.split(BR_SENTINEL).join("  \n");
  md = md.replace(/\n{3,}/g, "\n\n");
  return md;
}

/** Build the full Markdown document (YAML front matter + heading + body). */
export function buildMarkdownDocument({ url, title, description, status, contentHTML }) {
  const body = convertContentHtmlToMarkdown(contentHTML || "", url);

  const esc = (s) => (s || "").replace(/"/g, "'");
  const frontMatter = [
    "---",
    `url: ${url}`,
    `fetched_at: ${new Date().toISOString()}`,
    `status_code: ${status}`,
    `title: "${esc(title)}"`,
  ];
  if (description) frontMatter.push(`description: "${esc(description)}"`);
  frontMatter.push("---");

  const needsHeading = title && !/^\s*#\s/.test(body);
  const heading = needsHeading ? `# ${title}\n\n` : "";
  return `${frontMatter.join("\n")}\n\n${heading}${body}\n`;
}
