// HTML → structured JSON, ported from page_to_json.py (parse_html).
//
// Produces the same shape: url, fetched_at, status_code, title, meta_description,
// headings[], paragraphs[], code_blocks[], links[], tables[], full_text_lines[].

// Readable text for prose fields: normalize whitespace to single spaces.
// (This intentionally differs from page_to_json.py's get_text(strip=True),
// which jams text across inline boundaries together, e.g. "Getstartednow".)
function textOf(el) {
  return (el.textContent || "").replace(/\s+/g, " ").trim();
}

// Raw text for code blocks: preserve internal newlines/indentation (which are
// formatting-significant), trimming only the outer edges — matching what
// page_to_json.py's code.get_text(strip=True) yields for code.
function rawTextOf(el) {
  return (el.textContent || "").replace(/^\s+|\s+$/g, "");
}

/**
 * @param {{url,title,description,status,fullHTML,textLines?:string[]}} input
 * @returns {object}
 */
export function buildJsonDocument({ url, title, description, status, fullHTML, textLines }) {
  const doc = new DOMParser().parseFromString(fullHTML || "", "text/html");
  doc.querySelectorAll("script,style,noscript,svg,img").forEach((n) => n.remove());

  // Headings — grouped by level 1..6, matching the Python loop order.
  const headings = [];
  for (let level = 1; level <= 6; level++) {
    for (const h of doc.querySelectorAll(`h${level}`)) {
      const text = textOf(h);
      if (text) headings.push({ level, text });
    }
  }

  const paragraphs = Array.from(doc.querySelectorAll("p"))
    .map(textOf)
    .filter(Boolean);

  const code_blocks = Array.from(doc.querySelectorAll("code, pre"))
    .map(rawTextOf)
    .filter(Boolean);

  const links = [];
  for (const a of doc.querySelectorAll("a[href]")) {
    const text = textOf(a);
    const href = a.getAttribute("href") || "";
    if (text || href) links.push({ text, href });
  }

  const tables = [];
  for (const table of doc.querySelectorAll("table")) {
    const rows = [];
    for (const tr of table.querySelectorAll("tr")) {
      const cells = Array.from(tr.querySelectorAll("th, td")).map(textOf);
      if (cells.length) rows.push(cells);
    }
    if (rows.length) tables.push(rows);
  }

  // full_text_lines: prefer the layout-aware lines captured in-page; otherwise
  // fall back to a text-node walk of the parsed body.
  let full_text_lines = textLines;
  if (!full_text_lines) {
    full_text_lines = [];
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const t = node.textContent.replace(/\s+/g, " ").trim();
      if (t) full_text_lines.push(t);
    }
  }

  return {
    url,
    fetched_at: new Date().toISOString(),
    status_code: status,
    title: title || "",
    meta_description: description || "",
    headings,
    paragraphs,
    code_blocks,
    links,
    tables,
    full_text_lines,
  };
}
