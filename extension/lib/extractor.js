// In-page extraction.
//
// `extractPageData` is injected into the target tab via chrome.scripting.executeScript,
// so it MUST be completely self-contained — no imports, no references to module
// scope. It mirrors the Playwright "prep page" step from page_to_markdown.py
// (scroll to load lazy content, open <details>, reveal hidden tab panels), then
// returns cleaned HTML + metadata + links. The browser has already run the page's
// JavaScript, which is exactly what the Python version needed Chromium for.

/**
 * @param {{wantContent?: boolean, wantFull?: boolean, prep?: "full"|"quick"|"none"}} opts
 *   prep="full"  staged scroll loop (active tab — timers run normally)
 *   prep="quick" single scroll + short wait (background crawl tab — timers are
 *                throttled, so we avoid a long loop and cap total wait)
 * @returns {Promise<{url,title,description,links:string[],contentHTML:?string,fullHTML:?string,textLines:?string[]}>}
 */
export async function extractPageData(opts) {
  const { wantContent = true, wantFull = false, prep = "full", stripAds = true } = opts || {};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ── 1. Surface as much content as possible ──────────────────────────────
  if (prep === "quick") {
    // Background tabs throttle setTimeout; do one pass with a tight cap.
    window.scrollTo(0, document.body.scrollHeight);
    await sleep(400);
    window.scrollTo(0, 0);
  } else if (prep === "full") {
    // Scroll the page in stages so lazy-loaded sections render. Bounded by a
    // wall-clock budget so a never-settling page can't hang extraction.
    const deadline = Date.now() + 8000;
    await new Promise((resolve) => {
      let lastHeight = 0;
      let stable = 0;
      const tick = () => {
        if (Date.now() > deadline) return resolve();
        window.scrollTo(0, document.body.scrollHeight);
        const h = document.body.scrollHeight;
        if (h === lastHeight) {
          if (++stable >= 3) return resolve();
        } else {
          stable = 0;
          lastHeight = h;
        }
        setTimeout(tick, 150);
      };
      tick();
    });
    window.scrollTo(0, 0);
  }

  // Open every <details> so its content is in the rendered tree.
  document.querySelectorAll("details").forEach((d) => {
    d.open = true;
  });

  // Reveal hidden tab panels (cURL / Python / Node code samples, etc.).
  document.querySelectorAll('[role="tabpanel"]').forEach((el) => {
    el.removeAttribute("hidden");
    el.removeAttribute("aria-hidden");
    el.style.display = "block";
  });
  document
    .querySelectorAll(".tab-panel, .tab-content, .tabs__panel, [data-tab-panel]")
    .forEach((el) => {
      el.removeAttribute("hidden");
      el.style.display = "block";
    });

  // ── 2. Metadata ─────────────────────────────────────────────────────────
  const title = (document.title || "").trim();
  const metaDesc = document.querySelector('meta[name="description"]');
  const description = metaDesc ? (metaDesc.getAttribute("content") || "") : "";
  const url = location.href;

  // Anchor `.href` is already absolute — the crawler filters these by scope.
  const links = Array.from(document.querySelectorAll("a[href]")).map((a) => a.href);

  // ── 3. Pick the most content-rich region (mirrors _pick_content_node) ────
  const CONTENT_SELECTORS = [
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
  ];

  const textLen = (el) => ((el.innerText || el.textContent || "").trim().length);

  function pickContentNode() {
    const body = document.body;
    let best = null;
    let bestLen = 0;
    for (const sel of CONTENT_SELECTORS) {
      let node;
      try {
        node = document.querySelector(sel);
      } catch {
        continue;
      }
      if (!node) continue;
      const len = textLen(node);
      if (len > bestLen) {
        best = node;
        bestLen = len;
      }
    }
    const bodyLen = textLen(body);
    // If the best candidate holds < 40% of body text, important content lives
    // outside it — fall back to the whole body.
    if (!best || bestLen < Math.max(500, bodyLen * 0.4)) return body;
    return best;
  }

  const GLOBAL_NOISE = "script,style,noscript,svg,iframe,form";
  // For JSON we keep the broader body (matches page_to_json.py, which removed
  // only these). Note: <form>/<iframe> content is preserved so search/feedback
  // forms still contribute links etc., as in the Python port.
  const JSON_NOISE = "script,style,noscript,svg,img";

  // ── 4. Strip ads & obvious page noise (cookie/consent/popup) ─────────────
  // High-precision selectors only: ad-network signatures + class-token/boundary
  // matches, never broad substrings like [id*='ad'] (would hit "header",
  // "download", "gadget"). Guards skip anything that holds the real content, so
  // a docs page that documents ads/cookies/modals isn't gutted.
  function removeAdsAndNoise(root) {
    const AD_SELECTORS = [
      // Programmatic ad networks (very high precision)
      "ins.adsbygoogle", ".adsbygoogle",
      "[data-ad-client]", "[data-ad-slot]", "[data-adunit]", "[data-ad]",
      "[id^='google_ads_iframe']", "[id*='div-gpt-ad']", ".google-auto-placed",
      ".GoogleActiveViewElement", "[id^='taboola']", "[class*='taboola']",
      "[id^='outbrain']", "[class*='outbrain']", ".OUTBRAIN", "[class*='trc_related']",
      "iframe[src*='doubleclick']", "iframe[src*='googlesyndication']",
      "iframe[src*='/ads/']", "iframe[src*='adservice']", "iframe[src*='amazon-adsystem']",
      // Generic ad containers — token / boundary matched to avoid false hits
      "[class~='ad']", "[class~='ads']", "[class~='advert']",
      "[class~='advertisement']", "[class~='advertising']",
      "[class^='ad-']", "[class*=' ad-']", "[class^='ads-']", "[class*=' ads-']",
      "[class^='ad_']", "[class*=' ad_']", "[class*='-ads-']", "[class*='_ad_']",
      "[class*='advert']", "[class~='sponsored']", "[class*='-sponsored']",
      "[id='ad']", "[id^='ad-']", "[id^='ad_']", "[id*='-ad-']", "[id*='advert']",
      "[aria-label*='advertisement' i]",
    ];
    const NOISE_SELECTORS = [
      // Cookie / consent / GDPR banners
      "#onetrust-banner-sdk", "#onetrust-consent-sdk", ".onetrust-pc-dark-filter",
      "#CybotCookiebotDialog", "[id*='cookie-banner']", "[class*='cookie-banner']",
      "[class*='cookie-consent']", "[class*='cookieconsent']", "[id*='cookieconsent']",
      "[class*='cookie-notice']", "[class*='gdpr']", "[id*='gdpr']",
      "[aria-label*='cookie' i][role='dialog']",
      // Newsletter / subscribe / generic popup overlays
      "[class*='newsletter-popup']", "[class*='newsletter-signup']",
      "[class*='subscribe-popup']", "[class*='signup-popup']",
      "[class*='popup-overlay']", "[class*='modal-overlay']", "[class*='lightbox']",
      "[role='dialog'][aria-modal='true']",
    ];
    const holdsRealContent = (el) =>
      (el.querySelector && el.querySelector("h1, main, article")) ||
      (el.textContent || "").length > 1500;
    const sweep = (selectors) => {
      for (const sel of selectors) {
        let nodes;
        try {
          nodes = root.querySelectorAll(sel);
        } catch {
          continue;
        }
        for (const el of nodes) {
          if (el === root) continue;
          if (holdsRealContent(el)) continue;
          el.remove();
        }
      }
    };
    sweep(AD_SELECTORS);
    sweep(NOISE_SELECTORS);
  }

  let contentHTML = null;
  if (wantContent) {
    const node = pickContentNode().cloneNode(true);
    node
      .querySelectorAll(
        'nav,header,footer,[role="navigation"],[role="banner"],' +
          '[role="contentinfo"],.toc,.table-of-contents,.breadcrumbs,' +
          ".breadcrumb,.edit-page,.edit-this-page,.pagination-nav," +
          GLOBAL_NOISE
      )
      .forEach((n) => n.remove());
    if (stripAds) removeAdsAndNoise(node);
    contentHTML = node.outerHTML;
  }

  // textLines are computed here because innerText needs layout, which a
  // side-panel DOMParser doesn't have.
  let fullHTML = null;
  let textLines = null;
  if (wantFull) {
    const node = document.body.cloneNode(true);
    node.querySelectorAll(JSON_NOISE).forEach((n) => n.remove());
    if (stripAds) removeAdsAndNoise(node);
    fullHTML = node.outerHTML;
    const text = document.body.innerText || document.body.textContent || "";
    textLines = text
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
  }

  return { url, title, description, links, contentHTML, fullHTML, textLines };
}
