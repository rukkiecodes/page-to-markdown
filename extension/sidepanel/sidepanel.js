// DocGrab side panel controller.
//
// Owns the UI and wires together: folder selection (File System Access),
// in-page extraction (chrome.scripting), HTML→Markdown / HTML→JSON conversion,
// file writing, and the crawl (a tab pool driven by the Crawler).

import { extractPageData } from "../lib/extractor.js";
import { buildMarkdownDocument } from "../lib/html-to-markdown.js";
import { buildJsonDocument } from "../lib/html-to-json.js";
import {
  pickDirectory,
  getSavedDirectory,
  forgetDirectory,
  permissionState,
  ensurePermission,
  writeFileTo,
  resetDirCache,
} from "../lib/fs-access.js";
import { Crawler } from "../lib/crawler.js";
import {
  urlToFilename,
  allowedPrefixOf,
  filterInternalLinks,
  sitePathForUrl,
  isHttp,
} from "../lib/url-utils.js";

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// chrome.tabs/scripting can't expose the HTTP status of a loaded page, so we
// record 200 for any page we successfully render + extract (failed loads are
// skipped). Documented limitation; see README.
const ASSUMED_STATUS = 200;

// ── State ────────────────────────────────────────────────────────────────────
const state = {
  dir: null, // FileSystemDirectoryHandle
  crawler: null,
  crawling: false,
  userStopped: false,
};

const els = {
  folderDot: $("folder-dot"),
  folderPath: $("folder-path"),
  pickBtn: $("pick-folder-btn"),
  changeBtn: $("change-folder-btn"),
  reconnectBtn: $("reconnect-btn"),
  reconnectName: $("reconnect-name"),
  fmtMd: $("fmt-md"),
  fmtJson: $("fmt-json"),
  stripAds: $("strip-ads"),
  tabPage: $("tab-page"),
  tabCrawl: $("tab-crawl"),
  panelPage: $("panel-page"),
  panelCrawl: $("panel-crawl"),
  currentUrl: $("current-url"),
  downloadPageBtn: $("download-page-btn"),
  crawlUrl: $("crawl-url"),
  scopeHint: $("scope-hint"),
  concurrency: $("crawl-concurrency"),
  delay: $("crawl-delay"),
  limit: $("crawl-limit"),
  startCrawlBtn: $("start-crawl-btn"),
  stopCrawlBtn: $("stop-crawl-btn"),
  progress: $("crawl-progress"),
  statSaved: $("stat-saved"),
  statQueued: $("stat-queued"),
  statActive: $("stat-active"),
  barFill: $("bar-fill"),
  status: $("status"),
  log: $("log"),
};

// ── Status + log helpers ───────────────────────────────────────────────────
function setStatus(msg, kind = "") {
  els.status.textContent = msg;
  els.status.className = "status" + (kind ? " " + kind : "");
}

function logLine(msg) {
  const time = new Date().toLocaleTimeString();
  els.log.textContent += `[${time}] ${msg}\n`;
  els.log.scrollTop = els.log.scrollHeight;
}

// ── Settings persistence ─────────────────────────────────────────────────────
async function loadSettings() {
  const s = await chrome.storage.local.get([
    "fmtMd", "fmtJson", "stripAds", "concurrency", "delay", "limit", "lastCrawlUrl",
  ]);
  if (s.fmtMd !== undefined) els.fmtMd.checked = s.fmtMd;
  if (s.fmtJson !== undefined) els.fmtJson.checked = s.fmtJson;
  if (s.stripAds !== undefined) els.stripAds.checked = s.stripAds;
  if (s.concurrency) els.concurrency.value = s.concurrency;
  if (s.delay !== undefined) els.delay.value = s.delay;
  if (s.limit !== undefined) els.limit.value = s.limit;
  if (s.lastCrawlUrl) els.crawlUrl.value = s.lastCrawlUrl;
}

function saveSettings() {
  chrome.storage.local.set({
    fmtMd: els.fmtMd.checked,
    fmtJson: els.fmtJson.checked,
    stripAds: els.stripAds.checked,
    concurrency: els.concurrency.value,
    delay: els.delay.value,
    limit: els.limit.value,
    lastCrawlUrl: els.crawlUrl.value,
  });
}

function selectedFormats() {
  const fmts = [];
  if (els.fmtMd.checked) fmts.push("md");
  if (els.fmtJson.checked) fmts.push("json");
  return fmts;
}

// ── Folder UI ────────────────────────────────────────────────────────────────
function renderFolder(connected) {
  if (state.dir && connected) {
    els.folderDot.className = "dot ok";
    els.folderPath.textContent = state.dir.name + "/";
    els.pickBtn.hidden = true;
    els.changeBtn.hidden = false;
    els.reconnectBtn.hidden = true;
  } else if (state.dir && !connected) {
    els.folderDot.className = "dot warn";
    els.folderPath.textContent = state.dir.name + "/ — needs reconnect";
    els.pickBtn.hidden = true;
    els.changeBtn.hidden = false;
    els.reconnectBtn.hidden = false;
    els.reconnectName.textContent = state.dir.name;
  } else {
    els.folderDot.className = "dot";
    els.folderPath.textContent = "No folder chosen yet.";
    els.pickBtn.hidden = false;
    els.changeBtn.hidden = true;
    els.reconnectBtn.hidden = true;
  }
}

async function restoreFolder() {
  try {
    const saved = await getSavedDirectory();
    if (!saved) return renderFolder(false);
    state.dir = saved;
    const perm = await permissionState(saved, "readwrite");
    renderFolder(perm === "granted");
  } catch (err) {
    logLine("Could not restore folder: " + err);
    renderFolder(false);
  }
}

async function onPickFolder() {
  try {
    state.dir = await pickDirectory();
    renderFolder(true);
    setStatus(`Folder set to "${state.dir.name}".`, "ok");
  } catch (err) {
    if (err?.name !== "AbortError") setStatus("Folder selection failed: " + err.message, "err");
  }
}

async function onReconnect() {
  if (!state.dir) return;
  const ok = await ensurePermission(state.dir, "readwrite");
  renderFolder(ok);
  setStatus(ok ? "Folder reconnected." : "Permission denied.", ok ? "ok" : "err");
}

/** Make sure we have a writable folder, prompting for permission if needed. */
async function ensureWritableDir() {
  if (!state.dir) {
    setStatus("Choose a destination folder first.", "err");
    return false;
  }
  const ok = await ensurePermission(state.dir, "readwrite");
  renderFolder(ok);
  if (!ok) setStatus("Folder permission denied.", "err");
  return ok;
}

// ── Extraction ───────────────────────────────────────────────────────────────
async function extractFromTab(tabId, opts) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: extractPageData,
    args: [opts],
  });
  const result = results && results[0] && results[0].result;
  if (!result) throw new Error("Extraction returned no data (page may be protected).");
  return result;
}

/** Build the requested file payloads from extracted page data. */
function buildOutputs(data, status, formats) {
  const outputs = [];
  if (formats.includes("md")) {
    outputs.push({
      ext: "md",
      contents: buildMarkdownDocument({
        url: data.url,
        title: data.title,
        description: data.description,
        status,
        contentHTML: data.contentHTML,
      }),
    });
  }
  if (formats.includes("json")) {
    const json = buildJsonDocument({
      url: data.url,
      title: data.title,
      description: data.description,
      status,
      fullHTML: data.fullHTML,
      textLines: data.textLines,
    });
    outputs.push({ ext: "json", contents: JSON.stringify(json, null, 2) });
  }
  return outputs;
}

// ── Single page ──────────────────────────────────────────────────────────────
async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

async function refreshActiveTab() {
  const tab = await getActiveTab();
  if (tab && isHttp(tab.url || "")) {
    els.currentUrl.textContent = tab.url;
    els.currentUrl.title = tab.url;
    els.downloadPageBtn.disabled = false;
  } else {
    els.currentUrl.textContent = tab ? "This page can't be captured (not http/https)." : "No active tab.";
    els.downloadPageBtn.disabled = true;
  }
}

async function onDownloadPage() {
  const formats = selectedFormats();
  if (!formats.length) return setStatus("Pick at least one output format.", "err");
  if (!(await ensureWritableDir())) return;

  const tab = await getActiveTab();
  if (!tab || !isHttp(tab.url || "")) return setStatus("Active tab is not a web page.", "err");

  els.downloadPageBtn.disabled = true;
  setStatus("Capturing page…", "busy");
  try {
    const data = await extractFromTab(tab.id, {
      wantContent: formats.includes("md"),
      wantFull: formats.includes("json"),
      prep: "full",
      stripAds: els.stripAds.checked,
    });
    const outputs = buildOutputs(data, ASSUMED_STATUS, formats);
    const names = [];
    for (const o of outputs) {
      const filename = urlToFilename(data.url, o.ext);
      await writeFileTo(state.dir, [], filename, o.contents);
      names.push(filename);
    }
    setStatus(`Saved ${names.join(" + ")} to "${state.dir.name}".`, "ok");
    logLine(`Saved ${names.join(", ")} (${tab.url})`);
  } catch (err) {
    setStatus("Failed: " + err.message, "err");
    logLine("ERROR " + (tab.url || "") + " — " + err.message);
  } finally {
    els.downloadPageBtn.disabled = false;
  }
}

// ── Crawl: background tab pool ───────────────────────────────────────────────
const PAGE_LOAD_TIMEOUT_MS = 30000;
const SETTLE_MS = 1200;

/** Navigate a tab to `url` and resolve when it finishes loading (or times out). */
function loadUrlInTab(tabId, url) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve();
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === "complete") finish();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    const timer = setTimeout(finish, PAGE_LOAD_TIMEOUT_MS);
    chrome.tabs.update(tabId, { url }).catch(() => finish());
  });
}

async function createTabPool(size) {
  const pool = [];
  for (let i = 0; i < size; i++) {
    const tab = await chrome.tabs.create({ url: "about:blank", active: false });
    pool.push(tab.id);
  }
  return pool;
}

async function closeTabPool(pool) {
  for (const id of pool) {
    try {
      await chrome.tabs.remove(id);
    } catch {
      /* tab may already be gone */
    }
  }
}

async function onStartCrawl() {
  const formats = selectedFormats();
  if (!formats.length) return setStatus("Pick at least one output format.", "err");

  const startUrl = els.crawlUrl.value.trim();
  if (!isHttp(startUrl)) return setStatus("Enter a valid http(s) start URL.", "err");
  if (!(await ensureWritableDir())) return;

  const concurrency = Math.min(8, Math.max(1, parseInt(els.concurrency.value, 10) || 3));
  const delay = Math.max(0, parseFloat(els.delay.value) || 0);
  const limitRaw = parseInt(els.limit.value, 10);
  const limit = limitRaw && limitRaw > 0 ? limitRaw : null;
  const allowedPrefix = allowedPrefixOf(startUrl);
  const stripAds = els.stripAds.checked;

  saveSettings();
  resetDirCache();

  // UI → crawling state
  state.crawling = true;
  state.userStopped = false;
  els.startCrawlBtn.hidden = true;
  els.stopCrawlBtn.hidden = false;
  els.progress.hidden = false;
  els.statSaved.textContent = "0";
  els.statQueued.textContent = "0";
  els.statActive.textContent = "0";
  els.barFill.style.width = "0%";
  setStatus("Starting crawl…", "busy");
  logLine(`Crawl start: ${startUrl}  (scope: ${allowedPrefix}, ${concurrency} tabs, delay ${delay}s, limit ${limit ?? "∞"})`);

  let pool = [];
  try {
    pool = await createTabPool(concurrency);

    const processUrl = async (url, workerId) => {
      const tabId = pool[workerId];
      await loadUrlInTab(tabId, url);
      await sleep(SETTLE_MS);

      let data;
      try {
        data = await extractFromTab(tabId, {
          wantContent: formats.includes("md"),
          wantFull: formats.includes("json"),
          prep: "quick",
          stripAds,
        });
      } catch (err) {
        logLine(`SKIP ${url} — ${err.message}`);
        return { ok: false };
      }

      // Write each requested format, mirroring the URL path into folders.
      try {
        for (const o of buildOutputs(data, ASSUMED_STATUS, formats)) {
          const [segments, filename] = sitePathForUrl(url, o.ext);
          await writeFileTo(state.dir, segments, filename, o.contents);
        }
      } catch (err) {
        logLine(`WRITE-FAIL ${url} — ${err.message}`);
        return { ok: false };
      }

      const links = filterInternalLinks(data.links || [], url, allowedPrefix);
      return { ok: true, links };
    };

    state.crawler = new Crawler({
      startUrl,
      concurrency,
      delay,
      limit,
      processUrl,
      onProgress: ({ saved, queued, active, lastUrl }) => {
        els.statSaved.textContent = String(saved);
        els.statQueued.textContent = String(queued);
        els.statActive.textContent = String(active);
        if (limit) {
          els.barFill.style.width = Math.min(100, (saved / limit) * 100) + "%";
        } else {
          const total = saved + queued;
          els.barFill.style.width = (total ? (saved / total) * 100 : 0) + "%";
        }
        if (lastUrl) logLine(`saved (${saved}) ${lastUrl}`);
        setStatus(`Crawling… ${saved} saved, ${queued} queued`, "busy");
      },
      onLog: ({ url, message }) => logLine(`ERROR ${url || ""} — ${message}`),
    });

    const result = await state.crawler.run();
    let reason = "Crawl complete.";
    if (state.userStopped) reason = "Crawl stopped.";
    else if (limit && result.saved >= limit) reason = "Reached page limit.";
    setStatus(`${reason} ${result.saved} pages saved to "${state.dir.name}".`, "ok");
    logLine(`Done. ${result.saved} pages saved.`);
  } catch (err) {
    setStatus("Crawl error: " + err.message, "err");
    logLine("FATAL " + err.message);
  } finally {
    await closeTabPool(pool);
    state.crawling = false;
    state.crawler = null;
    els.startCrawlBtn.hidden = false;
    els.stopCrawlBtn.hidden = true;
  }
}

function onStopCrawl() {
  if (state.crawler) {
    state.userStopped = true;
    state.crawler.stop();
    setStatus("Stopping…", "busy");
    logLine("Stop requested.");
  }
}

// ── Tabs (UI) ────────────────────────────────────────────────────────────────
function showTab(which) {
  const onPage = which === "page";
  els.tabPage.classList.toggle("active", onPage);
  els.tabCrawl.classList.toggle("active", !onPage);
  els.tabPage.setAttribute("aria-selected", String(onPage));
  els.tabCrawl.setAttribute("aria-selected", String(!onPage));
  els.panelPage.hidden = !onPage;
  els.panelCrawl.hidden = onPage;
}

// ── Wire up ──────────────────────────────────────────────────────────────────
function init() {
  els.pickBtn.addEventListener("click", onPickFolder);
  els.changeBtn.addEventListener("click", onPickFolder);
  els.reconnectBtn.addEventListener("click", onReconnect);
  els.downloadPageBtn.addEventListener("click", onDownloadPage);
  els.startCrawlBtn.addEventListener("click", onStartCrawl);
  els.stopCrawlBtn.addEventListener("click", onStopCrawl);
  els.tabPage.addEventListener("click", () => showTab("page"));
  els.tabCrawl.addEventListener("click", () => showTab("crawl"));

  for (const el of [els.fmtMd, els.fmtJson, els.stripAds, els.concurrency, els.delay, els.limit]) {
    el.addEventListener("change", saveSettings);
  }
  els.crawlUrl.addEventListener("input", () => {
    const v = els.crawlUrl.value.trim();
    els.scopeHint.textContent = isHttp(v)
      ? `Scope: only pages under ${allowedPrefixOf(v)}`
      : "Only pages under this path are followed.";
  });

  // Keep "this page" URL fresh as the user switches tabs.
  chrome.tabs.onActivated.addListener(refreshActiveTab);
  chrome.tabs.onUpdated.addListener((_id, info, tab) => {
    if (info.status === "complete" && tab.active) refreshActiveTab();
  });

  loadSettings();
  restoreFolder();
  refreshActiveTab();
}

init();
