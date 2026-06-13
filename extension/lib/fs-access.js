// File System Access layer.
//
// The user picks a destination folder once; we persist its directory handle in
// IndexedDB so it survives panel reloads and browser restarts. Re-granting
// permission on reuse requires a user gesture, which the side panel provides.

const DB_NAME = "docgrab";
const STORE = "handles";
const ROOT_KEY = "rootDir";

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(key, value) {
  const db = await openDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function idbGet(key) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const req = tx.objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

/** Show the OS folder picker (must be called from a user gesture). */
export async function pickDirectory() {
  const handle = await window.showDirectoryPicker({ mode: "readwrite", id: "docgrab-root" });
  await idbPut(ROOT_KEY, handle);
  return handle;
}

export async function getSavedDirectory() {
  return idbGet(ROOT_KEY);
}

export async function forgetDirectory() {
  await idbPut(ROOT_KEY, null);
}

export async function permissionState(handle, mode = "readwrite") {
  if (!handle?.queryPermission) return "prompt";
  return handle.queryPermission({ mode });
}

/** Ensure read/write permission, prompting if needed (needs a user gesture if "prompt"). */
export async function ensurePermission(handle, mode = "readwrite") {
  if ((await handle.queryPermission({ mode })) === "granted") return true;
  return (await handle.requestPermission({ mode })) === "granted";
}

// Cache directory-handle promises by absolute path so concurrent crawl workers
// don't race to create the same subfolder.
let dirCache = new Map();
// Serialize writes that resolve to the same on-disk path (see writeFileTo).
let writeLocks = new Map();

export function resetDirCache() {
  dirCache = new Map();
  writeLocks = new Map();
}

async function getDirectory(root, segments) {
  let current = root;
  let path = "";
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg || seg === "." || seg === "..") continue;
    path += "/" + seg;
    if (dirCache.has(path)) {
      current = await dirCache.get(path);
      continue;
    }
    const parent = current;
    const p = parent.getDirectoryHandle(seg, { create: true });
    // Self-evict on failure so one transient error doesn't permanently poison
    // this folder (and its whole subtree) for the rest of the crawl.
    p.catch(() => {
      if (dirCache.get(path) === p) dirCache.delete(path);
    });
    dirCache.set(path, p);
    current = await p;
  }
  return current;
}

/**
 * Write `contents` (string) to <root>/<segments...>/<filename>, creating folders
 * as needed. Returns the relative path written, for logging.
 *
 * Writes to the SAME path are serialized: two distinct URLs can sanitize to the
 * same filename, and the File System Access lock would reject a second
 * overlapping writable. Chaining turns that into Python-like last-writer-wins.
 */
export async function writeFileTo(root, segments, filename, contents) {
  const key = [...segments, filename].join("/");
  const prev = writeLocks.get(key) || Promise.resolve();
  const run = prev
    .catch(() => {}) // don't inherit a prior write's failure
    .then(async () => {
      const dir = await getDirectory(root, segments);
      const fileHandle = await dir.getFileHandle(filename, { create: true });
      const writable = await fileHandle.createWritable();
      try {
        await writable.write(contents);
      } finally {
        await writable.close();
      }
    });
  writeLocks.set(key, run);
  run.finally(() => {
    if (writeLocks.get(key) === run) writeLocks.delete(key);
  });
  await run;
  return key;
}
