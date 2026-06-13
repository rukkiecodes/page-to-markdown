# page-to-markdown

> **🧩 Now available as a Chrome extension** — see [`extension/`](extension/). It does
> everything below (single page + full-site crawl, Markdown/JSON) right inside the
> browser, saves into a folder you pick via the File System Access API, and strips
> ads/cookie-banner noise. No Python or Playwright needed — the browser already
> renders the page. The Python scripts below remain for CLI/automation use.

Download any documentation website as clean Markdown using a real headless browser (Playwright + Chromium), so JavaScript-rendered pages work too.

Two scripts:

- **`page_to_markdown.py`** — fetch one URL at a time, save as `.md`.
- **`crawl_docs.py`** — concurrently crawl an entire docs site and save every page as `.md`.

---

## Setup

Install dependencies once:

```bash
pip install playwright beautifulsoup4 markdownify
python -m playwright install chromium
```

---

## `page_to_markdown.py` — single page

Fetch one URL and convert to Markdown.

### Usage

```bash
# Direct: pass URL as argument
python page_to_markdown.py https://docs.python.org/3/library/json.html

# Save to a specific file
python page_to_markdown.py https://example.com/page --output result.md

# Interactive: paste URLs one by one
python page_to_markdown.py
```

### Interactive mode

Run with no arguments to enter interactive mode. Paste URLs one at a time:

```
URL> https://docs.python.org/3/library/json.html
URL> https://docs.python.org/3/library/csv.html >>csv_docs.md
URL> quit
```

Suffix any URL with `>>filename.md` to override the default save location.

### Output location

By default, files are saved to `./markdown/` with auto-generated filenames based on the URL.

### Flags

| Flag | Default | Description |
|---|---|---|
| `--output`, `-o` | `./markdown/<auto>.md` | Save to a specific file path |

---

## `crawl_docs.py` — full-site crawler

Concurrently crawls every page under a starting URL and saves each as Markdown. Uses a worker pool sharing a single Chromium browser.

### Usage

```bash
# Default: 5 workers, 0.5s per-worker delay
python crawl_docs.py https://paystack.com/docs

# Faster: 10 workers, no delay, cap at 200 pages
python crawl_docs.py https://paystack.com/docs -c 10 -d 0 -l 200

# Polite: 2 workers, slow
python crawl_docs.py https://paystack.com/docs -c 2 -d 2.0

# Custom output folder
python crawl_docs.py https://paystack.com/docs -o paystack_docs
```

### How crawl scope is determined

The crawler only follows links that **start with the same path** as the start URL.

- Start at `https://paystack.com/docs` → it follows everything under `/docs` (e.g. `/docs/api/...`, `/docs/guides/...`).
- It will **not** escape into the marketing site or other domains.
- Pick the broadest URL that still scopes the crawl correctly. `https://site.com/docs` is usually right; `https://site.com/docs/intro` would only fetch that one page.

### Flags

| Flag | Default | Description |
|---|---|---|
| `--output-dir`, `-o` | `./documentation` | Folder to save Markdown files |
| `--concurrency`, `-c` | `5` | Number of pages fetched in parallel |
| `--delay`, `-d` | `0.5` | Seconds each worker waits between its own requests |
| `--limit`, `-l` | unlimited | Max number of pages to download |

**Effective request rate** ≈ `concurrency / delay` requests per second.
- `-c 5 -d 0.5` → ~10 req/s
- `-c 10 -d 0` → as fast as the network allows (be respectful)
- `-c 2 -d 2.0` → ~1 req/s (very polite)

### Tips

- **Test small first.** Use `--limit 5` to verify the output looks right before crawling hundreds of pages.
- **Be respectful.** Many docs sites are fine with moderate crawl rates, but cranking concurrency up high on a small site can look like an attack. Start polite, increase only if needed.
- **Output is resumable-ish.** Files are written as they're crawled, so if you cancel partway through, what's already saved stays saved. (There's no built-in resume, but re-running with the same start URL will re-fetch everything.)

---

## Output format

Every saved Markdown file has YAML front matter followed by the page content:

```markdown
---
url: https://example.com/page
fetched_at: 2026-05-10T15:33:23.977685+00:00
status_code: 200
title: "Example Page Title"
description: "Page meta description, if any"
---

# Example Page Title

Page content as clean Markdown — headings, code blocks, lists, tables,
and links are all preserved.
```

Noise elements (`<nav>`, `<header>`, `<footer>`, `<aside>`, `<script>`, `<style>`, etc.) are stripped before conversion. The crawler prefers `<main>`, `<article>`, or `[role="main"]` content regions when the site marks them.

---

## Troubleshooting

**`Missing dependencies`** — run the install commands at the top of this README.

**Crawler only saves 1 page** — your start URL's path is too narrow. If you start at `https://site.com/docs/intro/getting-started`, only that exact page matches the prefix. Back off to `https://site.com/docs`.

**Pages skipped with `HTTP 404`** — the start URL itself returned 404. Check the URL in a browser; some sites redirect `/docs` → `/docs/index.html` and only the latter actually responds.

**Crawler hangs on `networkidle`** — some pages have long-polling or analytics that never settle. The script has a 30s timeout per page; failed pages are logged and skipped.
