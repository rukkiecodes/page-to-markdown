#!/usr/bin/env python3
"""
page_to_markdown.py - Deep extraction of a single page into a Markdown file.

Loads a page in a real headless browser, waits for code blocks to render,
scrolls to trigger lazy-loaded content, expands <details> and hidden tab
panels, then converts the resulting DOM to clean Markdown with language-
tagged code fences.

Usage:
    python page_to_markdown.py <url>
    python page_to_markdown.py <url> --output result.md
    python page_to_markdown.py            # interactive: paste URLs one by one
"""

import sys
import argparse
import re
import os
from datetime import datetime, timezone

MD_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "markdown")

try:
    from playwright.sync_api import sync_playwright
    from bs4 import BeautifulSoup
    from markdownify import MarkdownConverter
except ImportError:
    print(
        "Missing dependencies. Run: "
        "pip install playwright beautifulsoup4 markdownify "
        "&& python -m playwright install chromium"
    )
    sys.exit(1)


USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/120.0.0.0 Safari/537.36"
)

# Order matters: most specific / most likely to be the real content first.
CONTENT_SELECTORS = [
    "main article",
    "article",
    "main",
    "[role='main']",
    ".markdown-body",
    ".docs-content",
    ".doc-content",
    ".documentation",
    ".prose",
    ".main-content",
    "#main-content",
    ".content",
    "#content",
    "#main",
]

# JS that tries to surface as much content as possible before serialization.
PREP_PAGE_JS = r"""
async () => {
    // 1. Scroll to the bottom in stages so lazy-loaded sections render.
    await new Promise(resolve => {
        let lastHeight = 0;
        let stable = 0;
        const tick = () => {
            window.scrollTo(0, document.body.scrollHeight);
            const h = document.body.scrollHeight;
            if (h === lastHeight) {
                if (++stable >= 3) return resolve();
            } else {
                stable = 0;
                lastHeight = h;
            }
            setTimeout(tick, 200);
        };
        tick();
    });
    window.scrollTo(0, 0);

    // 2. Open every <details> so its content is in the rendered tree.
    document.querySelectorAll('details').forEach(d => { d.open = true; });

    // 3. Reveal hidden tab panels (cURL / Python / Node code samples etc).
    document.querySelectorAll('[role="tabpanel"]').forEach(el => {
        el.removeAttribute('hidden');
        el.removeAttribute('aria-hidden');
        el.style.display = 'block';
    });
    document.querySelectorAll(
        '.tab-panel, .tab-content, .tabs__panel, [data-tab-panel]'
    ).forEach(el => {
        el.removeAttribute('hidden');
        el.style.display = 'block';
    });
}
"""


# ── Fetch ────────────────────────────────────────────────────────────────────

def fetch_rendered_html(url: str) -> tuple[str, int]:
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(user_agent=USER_AGENT, viewport={"width": 1280, "height": 1800})
        response = page.goto(url, wait_until="networkidle", timeout=45000)
        status = response.status if response else 0

        # Best-effort: wait briefly for code blocks to appear.
        try:
            page.wait_for_selector("pre, code", timeout=4000)
        except Exception:
            pass

        try:
            page.evaluate(PREP_PAGE_JS)
        except Exception:
            pass

        # Settle anything kicked off by scrolling / panel reveal.
        try:
            page.wait_for_load_state("networkidle", timeout=5000)
        except Exception:
            pass

        html = page.content()
        browser.close()
    return html, status


# ── Code language detection ──────────────────────────────────────────────────

_LANG_CLASS_RE = re.compile(r"(?:language|lang|brush)[-:]([A-Za-z0-9+#_]+)", re.I)
_GH_LANG_RE = re.compile(r"highlight-source-([A-Za-z0-9+#_]+)", re.I)


def _lang_from_classes(classes) -> str:
    if not classes:
        return ""
    if isinstance(classes, str):
        classes = classes.split()
    for c in classes:
        m = _LANG_CLASS_RE.match(c)
        if m:
            lang = m.group(1).lower()
            if lang not in ("none", "plaintext", "text", "highlight"):
                return lang
        m = _GH_LANG_RE.match(c)
        if m:
            return m.group(1).lower()
    return ""


def _detect_code_language(pre_el) -> str:
    """Inspect a <pre> element (and its child <code>) for a language hint."""
    lang = _lang_from_classes(pre_el.get("class"))
    if lang:
        return lang
    code = pre_el.find("code")
    if code is not None:
        lang = _lang_from_classes(code.get("class"))
        if lang:
            return lang
        data_lang = code.get("data-lang") or code.get("data-language")
        if data_lang:
            return data_lang.lower()
    data_lang = pre_el.get("data-lang") or pre_el.get("data-language")
    if data_lang:
        return data_lang.lower()
    return ""


class DocsConverter(MarkdownConverter):
    """Markdownify converter that preserves code language hints."""

    def convert_pre(self, el, text, parent_tags):
        if not text:
            return ""
        lang = _detect_code_language(el)
        # Strip leading/trailing newlines from the captured text, then re-wrap.
        code = text.strip("\n")
        return f"\n\n```{lang}\n{code}\n```\n\n"


def to_markdown(node) -> str:
    return DocsConverter(
        heading_style="ATX",
        bullets="-",
        strip=["img", "button"],
    ).convert_soup(node)


# ── HTML → Markdown ──────────────────────────────────────────────────────────

def _pick_content_node(soup: BeautifulSoup):
    """Choose the most content-rich region of the page."""
    body = soup.body or soup
    best = None
    best_len = 0
    for sel in CONTENT_SELECTORS:
        node = soup.select_one(sel)
        if node is None:
            continue
        text_len = len(node.get_text(strip=True))
        if text_len > best_len:
            best, best_len = node, text_len
    body_len = len(body.get_text(strip=True))
    # If our best candidate captures < 40% of body text, the body probably has
    # important content outside the chosen container — fall back to body.
    if best is None or best_len < max(500, body_len * 0.4):
        return body
    return best


def html_to_markdown(html: str, url: str, status: int) -> str:
    soup = BeautifulSoup(html, "html.parser")

    # Drop true page chrome and non-content elements globally.
    for tag in soup(["script", "style", "noscript", "svg", "iframe", "form"]):
        tag.decompose()

    title = soup.title.get_text(strip=True) if soup.title else ""

    meta_description = ""
    meta_tag = soup.find("meta", attrs={"name": "description"})
    if meta_tag:
        meta_description = meta_tag.get("content", "") or ""

    content = _pick_content_node(soup)

    # Within the content region, drop site nav / header / footer / "edit this
    # page" widgets and on-page TOC sidebars — but keep <aside> for callouts.
    for tag in content.find_all(["nav", "header", "footer"]):
        tag.decompose()
    for tag in content.select(
        '[role="navigation"], [role="banner"], [role="contentinfo"], '
        '.toc, .table-of-contents, .breadcrumbs, .breadcrumb, '
        '.edit-page, .edit-this-page, .pagination-nav'
    ):
        tag.decompose()

    body_md = to_markdown(content).strip()
    body_md = re.sub(r"\n{3,}", "\n\n", body_md)

    front_matter = [
        "---",
        f"url: {url}",
        f"fetched_at: {datetime.now(timezone.utc).isoformat()}",
        f"status_code: {status}",
        f'title: "{title.replace(chr(34), chr(39))}"',
    ]
    if meta_description:
        front_matter.append(f'description: "{meta_description.replace(chr(34), chr(39))}"')
    front_matter.append("---")

    needs_heading = title and not re.match(r"^\s*#\s", body_md)
    heading = f"# {title}\n\n" if needs_heading else ""
    return f"{chr(10).join(front_matter)}\n\n{heading}{body_md}\n"


# ── File helpers ─────────────────────────────────────────────────────────────

def url_to_filename(url: str) -> str:
    name = re.sub(r"https?://", "", url)
    name = re.sub(r"[^a-zA-Z0-9]+", "_", name).strip("_")
    return name[:100] + ".md"


# ── Driver ───────────────────────────────────────────────────────────────────

def process_url(url: str, output: str | None) -> None:
    print(f"\nFetching: {url}", file=sys.stderr)
    print("Launching headless browser, scrolling, expanding code tabs...", file=sys.stderr)
    try:
        html, status = fetch_rendered_html(url)
        markdown = html_to_markdown(html, url, status)
        if output is None:
            os.makedirs(MD_DIR, exist_ok=True)
            output = os.path.join(MD_DIR, url_to_filename(url))
        with open(output, "w", encoding="utf-8") as f:
            f.write(markdown)
        size_kb = len(markdown) / 1024
        print(f"Saved {size_kb:.1f} KB to {output}", file=sys.stderr)
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)


def main():
    parser = argparse.ArgumentParser(
        description="Deep-extract a single webpage into a Markdown file."
    )
    parser.add_argument("url", nargs="?", help="URL to fetch (omit to enter interactive mode)")
    parser.add_argument(
        "--output", "-o", help="Save Markdown to this file instead of the default location"
    )
    args = parser.parse_args()

    if args.url:
        process_url(args.url, args.output)
    else:
        print("Interactive mode - paste a URL to extract (or 'quit' to exit).", file=sys.stderr)
        print("Optionally suffix with  >>filename.md  to choose the output path.", file=sys.stderr)
        print("-" * 60, file=sys.stderr)
        while True:
            try:
                raw = input("\nURL> ").strip()
            except (EOFError, KeyboardInterrupt):
                print("\nGoodbye.", file=sys.stderr)
                break

            if not raw or raw.lower() in ("quit", "exit", "q"):
                print("Goodbye.", file=sys.stderr)
                break

            output = args.output
            if ">>" in raw:
                parts = raw.split(">>", 1)
                raw = parts[0].strip()
                output = parts[1].strip()

            process_url(raw, output)


if __name__ == "__main__":
    main()
