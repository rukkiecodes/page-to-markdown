# DocGrab — Chrome extension

Download documentation pages — or whole docs sites — as clean **Markdown** or
structured **JSON**, straight into a folder you choose on your PC.

This is the browser-native successor to the Python scripts in the parent folder.
Because the extension reads the page **the browser has already rendered**, it
handles JavaScript-rendered docs without needing Playwright/Chromium installed
separately.

## What it does

- **This page** — convert the currently open tab to Markdown and/or JSON.
- **Crawl site** — point it at a docs root (e.g. `https://docs.example.com/`);
  it follows every link under that path, rendering each page in a background tab
  and saving it. Mirrors the original `crawl_docs.py` scope rules.
- **Pick any folder** — uses the File System Access API, so files are written
  directly into a folder you choose (and it's remembered between sessions).
- **Remove ads & noise** (on by default) — strips ad slots, cookie/consent
  banners, and popup overlays from the output so the saved doc is clean.

## Install (load unpacked)

1. Open `chrome://extensions` in Chrome/Edge/Brave (Chrome 116+).
2. Toggle **Developer mode** on (top-right).
3. Click **Load unpacked** and select this `extension/` folder.
4. Pin **DocGrab** and click its toolbar icon to open the side panel.

## Use

1. Click **Choose folder…** and pick a destination. (You'll be asked to allow
   write access. The choice is remembered; after a browser restart you may need
   to click **Reconnect** once — a browser security requirement.)
2. Pick **Markdown**, **JSON**, or both. Leave **Remove ads & noise** on unless a
   page you're capturing is *about* ads/cookies and you want every element kept.
3. Either:
   - On a docs page, click **Download this page**, or
   - Open the **Crawl site** tab, paste a start URL, set parallel tabs / delay /
     page limit, and click **Start crawl**.

### Crawl options

| Option | Meaning |
|---|---|
| **Parallel tabs** | How many background tabs render pages at once (1–8). |
| **Delay (s)** | Pause each tab waits between its own page loads. Be polite. |
| **Page limit** | Max pages to save. `0` = unlimited. Start small to sanity-check. |

The crawl only follows links that **start with the start URL's path**, so
`https://site.com/docs` stays inside `/docs` and won't wander into the marketing
site or other domains.

## Output

**Single page** is saved with a flat filename derived from the URL. **Crawls**
mirror the URL path as nested folders under a per-host directory, e.g.

```
<your folder>/
  docs.example.com/
    guide/
      getting-started.md
    api/
      charge.json
```

Markdown files carry YAML front matter (`url`, `fetched_at`, `status_code`,
`title`, `description`) followed by the cleaned content. JSON files contain
`headings`, `paragraphs`, `code_blocks`, `links`, `tables`, and `full_text_lines`.

## How it works

| Concern | Implementation |
|---|---|
| UI surface | Side panel (`chrome.sidePanel`) — stays open during long crawls. |
| Page rendering | The live tab DOM (browser already ran the page's JS). |
| Extraction | `chrome.scripting.executeScript` injects `lib/extractor.js` into the tab: scrolls to load lazy content, opens `<details>`, reveals hidden code tabs, strips ads/consent/popup noise, then returns cleaned HTML + links. |
| Ad/noise removal | High-precision selectors (ad-network signatures + class-token/boundary matches), with guards that never strip an element containing the page's real content — so docs *about* ads/cookies/modals aren't gutted. |
| HTML → Markdown | `lib/html-to-markdown.js` — DOM walker with code-language fences, GitHub tables, blockquotes. |
| HTML → JSON | `lib/html-to-json.js`. |
| Crawl | `lib/crawler.js` — bounded concurrent BFS over a pool of background tabs. |
| Saving | `lib/fs-access.js` — File System Access API; the directory handle is stored in IndexedDB. |

### Notes & limitations

- `status_code` is recorded as `200` for successfully rendered pages — the
  `chrome.tabs` API doesn't expose the HTTP status, and pages that fail to load
  are skipped.
- Crawl link discovery follows `<a href>` only. Purely JS-driven navigation
  (no real href) can't be followed, same as the original Python crawler.
- Background tabs throttle timers, so crawl pages use a quick render pass. For a
  single page (the active tab) the full staged-scroll pass runs.
- Pages the browser can't inject into (`chrome://`, the Web Store, PDF viewer)
  are skipped.

## Files

```
extension/
  manifest.json
  background/service-worker.js   # opens the side panel on toolbar click
  sidepanel/                     # UI: folder, format, this-page, crawl
  lib/
    extractor.js                 # injected into the page (self-contained)
    html-to-markdown.js
    html-to-json.js
    url-utils.js
    fs-access.js                 # File System Access + IndexedDB persistence
    crawler.js                   # concurrent BFS engine
  icons/
```
