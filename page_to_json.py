#!/usr/bin/env python3
"""
page_to_json.py - Fetches a webpage (with JS rendering) and converts its content to JSON.

Usage:
    python page_to_json.py <url>
    python page_to_json.py <url> --output result.json
"""

import sys
import json
import argparse
import re
import os
from datetime import datetime

JSON_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "json")

try:
    from playwright.sync_api import sync_playwright
    from bs4 import BeautifulSoup
except ImportError:
    print("Missing dependencies. Run: pip install playwright beautifulsoup4 && python -m playwright install chromium")
    sys.exit(1)


def fetch_rendered_html(url: str) -> tuple[str, int]:
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(
            user_agent=(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/120.0.0.0 Safari/537.36"
            )
        )
        response = page.goto(url, wait_until="networkidle", timeout=30000)
        status = response.status if response else 0
        html = page.content()
        browser.close()
    return html, status


def parse_html(html: str, url: str, status: int) -> dict:
    soup = BeautifulSoup(html, "html.parser")

    # Remove noise elements
    for tag in soup(["script", "style", "noscript", "svg", "img"]):
        tag.decompose()

    # Metadata
    title = soup.title.get_text(strip=True) if soup.title else ""

    meta_description = ""
    meta_tag = soup.find("meta", attrs={"name": "description"})
    if meta_tag:
        meta_description = meta_tag.get("content", "")

    # Headings
    headings = []
    for level in range(1, 7):
        for h in soup.find_all(f"h{level}"):
            text = h.get_text(strip=True)
            if text:
                headings.append({"level": level, "text": text})

    # Paragraphs
    paragraphs = [
        p.get_text(strip=True)
        for p in soup.find_all("p")
        if p.get_text(strip=True)
    ]

    # Code blocks
    code_blocks = [
        code.get_text(strip=True)
        for code in soup.find_all(["code", "pre"])
        if code.get_text(strip=True)
    ]

    # Links
    links = []
    for a in soup.find_all("a", href=True):
        text = a.get_text(strip=True)
        href = a["href"]
        if text or href:
            links.append({"text": text, "href": href})

    # Tables
    tables = []
    for table in soup.find_all("table"):
        rows = []
        for tr in table.find_all("tr"):
            cells = [td.get_text(strip=True) for td in tr.find_all(["th", "td"])]
            if cells:
                rows.append(cells)
        if rows:
            tables.append(rows)

    # Full plain text (cleaned)
    full_text = soup.get_text(separator="\n", strip=True)
    lines = [line for line in full_text.splitlines() if line.strip()]

    return {
        "url": url,
        "fetched_at": datetime.utcnow().isoformat() + "Z",
        "status_code": status,
        "title": title,
        "meta_description": meta_description,
        "headings": headings,
        "paragraphs": paragraphs,
        "code_blocks": code_blocks,
        "links": links,
        "tables": tables,
        "full_text_lines": lines,
    }


def url_to_filename(url: str) -> str:
    # Strip scheme, replace non-alphanumeric with underscores, trim trailing underscores
    name = re.sub(r"https?://", "", url)
    name = re.sub(r"[^a-zA-Z0-9]+", "_", name).strip("_")
    return name[:100] + ".json"


def process_url(url: str, output: str | None, indent: int) -> None:
    print(f"\nFetching: {url}", file=sys.stderr)
    print("Launching headless browser...", file=sys.stderr)
    try:
        html, status = fetch_rendered_html(url)
        data = parse_html(html, url, status)
        result = json.dumps(data, indent=indent, ensure_ascii=False)
        if output is None:
            os.makedirs(JSON_DIR, exist_ok=True)
            output = os.path.join(JSON_DIR, url_to_filename(url))
        with open(output, "w", encoding="utf-8") as f:
            f.write(result)
        print(f"Saved to {output}", file=sys.stderr)
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)


def main():
    parser = argparse.ArgumentParser(
        description="Fetch a JS-rendered webpage and convert its content to JSON."
    )
    parser.add_argument("url", nargs="?", help="URL to fetch (omit to enter interactive mode)")
    parser.add_argument(
        "--output", "-o", help="Save JSON to this file instead of printing to stdout"
    )
    parser.add_argument(
        "--indent", type=int, default=2, help="JSON indentation level (default: 2)"
    )
    args = parser.parse_args()

    if args.url:
        process_url(args.url, args.output, args.indent)
    else:
        print("Interactive mode — enter a URL to fetch (or 'quit' to exit).", file=sys.stderr)
        print("Optionally suffix with  >>filename.json  to save output to a file.", file=sys.stderr)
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

            # Support:  https://example.com >>output.json
            output = args.output
            if ">>" in raw:
                parts = raw.split(">>", 1)
                raw = parts[0].strip()
                output = parts[1].strip()

            process_url(raw, output, args.indent)


if __name__ == "__main__":
    main()
