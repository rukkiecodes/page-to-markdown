// Generic bounded, concurrent BFS — the orchestration half of crawl_docs.py.
//
// It owns the queue, the seen-set, the worker pool, the page limit, the
// per-worker delay, and the stop flag. It knows nothing about tabs or HTML:
// the caller supplies `processUrl(url, workerId)`, which fetches + converts +
// writes one page and returns the internal links discovered on it.
//
// Concurrency safety: JavaScript is single-threaded, and the only mutations to
// `queue`/`seen` happen synchronously (no await in between the dequeue check and
// the shift), so two workers can never claim the same URL.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Crawler {
  /**
   * @param {object} o
   * @param {string} o.startUrl
   * @param {number} o.concurrency
   * @param {number} o.delay            seconds each worker waits between requests
   * @param {?number} o.limit           max pages to save (null = unlimited)
   * @param {(url:string, workerId:number)=>Promise<{ok:boolean, links?:string[]}>} o.processUrl
   * @param {(s:{saved,queued,active})=>void} [o.onProgress]
   * @param {(e:{level,url?,message})=>void} [o.onLog]
   */
  constructor(o) {
    this.startUrl = o.startUrl.replace(/\/+$/, "");
    this.concurrency = Math.max(1, o.concurrency | 0);
    this.delay = Math.max(0, o.delay || 0);
    this.limit = o.limit || null;
    this.processUrl = o.processUrl;
    this.onProgress = o.onProgress || (() => {});
    this.onLog = o.onLog || (() => {});

    this.queue = [];
    this.seen = new Set();
    this.saved = 0;
    this.active = 0;
    this.stopped = false;
  }

  stop() {
    this.stopped = true;
  }

  enqueue(links) {
    let added = 0;
    for (const link of links) {
      if (!this.seen.has(link)) {
        this.seen.add(link);
        this.queue.push(link);
        added++;
      }
    }
    return added;
  }

  async run() {
    this.queue = [this.startUrl];
    this.seen = new Set([this.startUrl]);
    this.saved = 0;
    this.active = 0;
    this.stopped = false;

    const workers = Array.from({ length: this.concurrency }, (_, i) =>
      this.#worker(i)
    );
    await Promise.all(workers);

    return { saved: this.saved, stopped: this.stopped, seen: this.seen.size };
  }

  async #worker(workerId) {
    while (true) {
      if (this.stopped) return;
      if (this.limit && this.saved >= this.limit) {
        this.stopped = true;
        return;
      }

      let url = null;
      if (this.queue.length > 0) {
        url = this.queue.shift();
        this.active++;
      } else if (this.active === 0) {
        // No work queued and nobody else is fetching → crawl is complete.
        return;
      } else {
        await sleep(100);
        continue;
      }

      try {
        const result = await this.processUrl(url, workerId);
        if (result && result.ok) {
          this.saved++;
          const added = this.enqueue(result.links || []);
          this.onProgress({
            saved: this.saved,
            queued: this.queue.length,
            active: this.active,
            lastUrl: url,
            added,
          });
        }
      } catch (err) {
        this.onLog({ level: "error", url, message: String(err && err.message ? err.message : err) });
      } finally {
        this.active--;
      }

      if (this.delay > 0 && !this.stopped) await sleep(this.delay * 1000);
    }
  }
}
