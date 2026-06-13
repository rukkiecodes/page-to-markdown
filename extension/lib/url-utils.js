// URL helpers — ports of the Python `url_to_filename` / crawl-scope logic, plus
// path-mirroring used to lay a crawled site out as nested folders.

/** Flat filename from a URL, e.g. https://x.com/a/b -> x_com_a_b.<ext> */
export function urlToFilename(url, ext = "md") {
  let name = url.replace(/^https?:\/\//, "");
  name = name.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return name.slice(0, 120) + "." + ext.replace(/^\./, "");
}

/**
 * The crawl scope: links are only followed if they start with this prefix.
 * Mirrors crawl_docs.py — scheme://host + path of the start URL, no trailing slash.
 */
export function allowedPrefixOf(startUrl) {
  const u = new URL(startUrl);
  return `${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, "");
}

/** Resolve a possibly-relative href against a base, drop the fragment, trim trailing slash. */
export function normalizeLink(href, baseUrl) {
  try {
    const u = new URL(href, baseUrl);
    u.hash = "";
    return u.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * From a list of (already absolute, e.g. anchor.href) links, keep the unique
 * internal ones under `allowedPrefix`, excluding the page itself.
 */
export function filterInternalLinks(hrefs, baseUrl, allowedPrefix) {
  const base = baseUrl.replace(/\/+$/, "");
  const out = new Set();
  for (const href of hrefs) {
    const n = normalizeLink(href, baseUrl);
    if (!n) continue;
    if (n === base) continue;
    if (!isHttp(n)) continue;
    if (n.startsWith(allowedPrefix)) out.add(n);
  }
  return [...out];
}

export function isHttp(url) {
  return /^https?:\/\//i.test(url);
}

/** Sanitize one path segment for use as a file/folder name. */
function sanitizeSegment(seg) {
  const cleaned = seg.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || "_";
}

/**
 * Map a URL onto [folderSegments, filename] so a crawled site mirrors its URL
 * tree on disk, e.g.
 *   https://paystack.com/docs/api/charge -> [["paystack.com","docs","api"], "charge.md"]
 *   https://paystack.com/docs/           -> [["paystack.com","docs"], "index.md"]
 */
export function sitePathForUrl(url, ext = "md") {
  const u = new URL(url);
  const host = sanitizeSegment(u.host);
  const parts = u.pathname.split("/").filter(Boolean);
  const qSuffix = u.search ? "_" + sanitizeSegment(u.search).slice(0, 40) : "";

  // Root, or a directory URL ("…/foo/") → an index file inside the folder.
  if (parts.length === 0 || /\/$/.test(u.pathname)) {
    const dirs = parts.map(sanitizeSegment);
    return [[host, ...dirs], `index${qSuffix}.${ext}`];
  }

  const last = parts[parts.length - 1].replace(/\.(x?html?|php|aspx?|jsp)$/i, "");
  const dirs = parts.slice(0, -1).map(sanitizeSegment);
  const file = sanitizeSegment(last) + qSuffix;

  return [[host, ...dirs], `${file}.${ext}`];
}
