#!/usr/bin/env python3
"""
crawl_docs.py - Concurrently crawls a documentation site and saves every page as Markdown.

Usage:
    python crawl_docs.py <start_url>
    python crawl_docs.py https://paystack.com/docs
    python crawl_docs.py https://paystack.com/docs --concurrency 8 --delay 0.5
"""

import sys
import argparse
import asyncio
import re
import os
from collections import deque
from urllib.parse import urljoin, urlparse
from datetime import datetime, timezone

try:
    from playwright.async_api import async_playwright
    from bs4 import BeautifulSoup
    from markdownify import markdownify as md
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


# ── Parsing ──────────────────────────────────────────────────────────────────

def html_to_markdown(html: str, url: str, status: int) -> tuple[str, int]:
    """Convert an HTML page into a Markdown document. Returns (markdown, line_count)."""
    soup = BeautifulSoup(html, "html.parser")

    for tag in soup(["script", "style", "noscript", "svg", "iframe",
                     "nav", "header", "footer", "aside", "form"]):
        tag.decompose()

    title = soup.title.get_text(strip=True) if soup.title else ""

    meta_description = ""
    meta_tag = soup.find("meta", attrs={"name": "description"})
    if meta_tag:
        meta_description = meta_tag.get("content", "") or ""

    main = (
        soup.find("main")
        or soup.find("article")
        or soup.find(attrs={"role": "main"})
        or soup.body
        or soup
    )

    body_md = md(
        str(main),
        heading_style="ATX",
        bullets="-",
        code_language="",
        strip=["img"],
    ).strip()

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
    document = f"{chr(10).join(front_matter)}\n\n{heading}{body_md}\n"
    return document, document.count("\n")


def extract_internal_links(html: str, base_url: str, allowed_prefix: str) -> list[str]:
    """Return all unique internal links that start with allowed_prefix."""
    soup = BeautifulSoup(html, "html.parser")
    found = set()
    for a in soup.find_all("a", href=True):
        href = a["href"].strip()
        full = urljoin(base_url, href)
        full = full.split("#")[0].rstrip("/")
        if full.startswith(allowed_prefix) and full != base_url.rstrip("/"):
            found.add(full)
    return list(found)


# ── File helpers ─────────────────────────────────────────────────────────────

def url_to_filename(url: str) -> str:
    name = re.sub(r"https?://", "", url)
    name = re.sub(r"[^a-zA-Z0-9]+", "_", name).strip("_")
    return name[:120] + ".md"


# ── Concurrent crawler ───────────────────────────────────────────────────────

async def crawl(start_url: str, output_dir: str, delay: float,
                limit: int | None, concurrency: int) -> None:
    os.makedirs(output_dir, exist_ok=True)

    parsed = urlparse(start_url)
    allowed_prefix = f"{parsed.scheme}://{parsed.netloc}{parsed.path}".rstrip("/")

    start = start_url.rstrip("/")
    queue: deque[str] = deque([start])
    seen: set[str] = {start}  # URLs ever queued (prevents re-enqueue)

    state = {"saved": 0, "in_flight": 0, "stop": False}
    state_lock = asyncio.Lock()

    print(f"\nCrawling: {start_url}")
    print(f"Saving to: {os.path.abspath(output_dir)}")
    print(f"Allowed prefix: {allowed_prefix}")
    print(f"Concurrency: {concurrency} | Delay: {delay}s")
    print("-" * 60)

    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        context = await browser.new_context(user_agent=USER_AGENT)

        async def worker(worker_id: int) -> None:
            page = await context.new_page()
            try:
                while True:
                    async with state_lock:
                        if state["stop"]:
                            return
                        if limit and state["saved"] >= limit:
                            state["stop"] = True
                            return
                        if queue:
                            url = queue.popleft()
                            state["in_flight"] += 1
                        else:
                            # No work right now. If nobody else is working
                            # either, the crawl is genuinely complete.
                            if state["in_flight"] == 0:
                                return
                            url = None

                    if url is None:
                        await asyncio.sleep(0.1)
                        continue

                    try:
                        async with state_lock:
                            idx = state["saved"] + 1
                        print(f"[w{worker_id}][{idx}] Fetching: {url}", flush=True)

                        try:
                            response = await page.goto(
                                url, wait_until="networkidle", timeout=30000
                            )
                            status = response.status if response else 0
                            html = await page.content()
                        except Exception as e:
                            print(f"[w{worker_id}] FAILED {url} ({e})")
                            continue

                        if status >= 400:
                            print(f"[w{worker_id}] SKIPPED {url} (HTTP {status})")
                            continue

                        markdown, line_count = html_to_markdown(html, url, status)
                        filepath = os.path.join(output_dir, url_to_filename(url))
                        with open(filepath, "w", encoding="utf-8") as f:
                            f.write(markdown)

                        async with state_lock:
                            state["saved"] += 1
                            saved_now = state["saved"]
                        print(f"[w{worker_id}] saved {url} ({line_count} lines, total {saved_now})")

                        # Discover and enqueue new internal links
                        new_links = extract_internal_links(html, url, allowed_prefix)
                        added = 0
                        async with state_lock:
                            for link in new_links:
                                if link not in seen:
                                    seen.add(link)
                                    queue.append(link)
                                    added += 1
                            queue_size = len(queue)
                        if added:
                            print(
                                f"[w{worker_id}]   +{added} new URLs queued "
                                f"(queue size: {queue_size})"
                            )

                        if delay > 0:
                            await asyncio.sleep(delay)
                    finally:
                        async with state_lock:
                            state["in_flight"] -= 1
            finally:
                await page.close()

        workers = [asyncio.create_task(worker(i + 1)) for i in range(concurrency)]
        await asyncio.gather(*workers)
        await browser.close()

    print(f"\nDone. {state['saved']} pages saved to '{output_dir}/'")


# ── Entry point ──────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(
        description="Concurrently crawl a documentation site and save every page as Markdown."
    )
    parser.add_argument("url", help="The starting URL (e.g. https://paystack.com/docs)")
    parser.add_argument(
        "--output-dir", "-o",
        default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "documentation"),
        help="Folder to save Markdown files (default: ./documentation)",
    )
    parser.add_argument(
        "--concurrency", "-c", type=int, default=5,
        help="Number of pages fetched in parallel (default: 5)",
    )
    parser.add_argument(
        "--delay", "-d", type=float, default=0.5,
        help="Seconds each worker waits between its own requests (default: 0.5)",
    )
    parser.add_argument(
        "--limit", "-l", type=int, default=None,
        help="Max number of pages to download (default: unlimited)",
    )
    args = parser.parse_args()

    if args.concurrency < 1:
        parser.error("--concurrency must be >= 1")

    asyncio.run(crawl(args.url, args.output_dir, args.delay, args.limit, args.concurrency))


if __name__ == "__main__":
    main()
