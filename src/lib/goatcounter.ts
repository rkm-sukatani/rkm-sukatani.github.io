const RETRY_MS = 100;
const GIVE_UP_MS = 8000;

const pending: string[] = [];
let lastTrackedPath: string | null = null;
let retryTimer: number | undefined;
let retryStarted = 0;
let gaveUp = false;
let watchingScript = false;

function canTrack(): boolean {
  if (typeof window === "undefined") return false;
  // Vite dev, and GoatCounter's own localhost filter. Preview builds are
  // production mode, so the hostname check covers `vite preview` too.
  if (import.meta.env.DEV) return false;
  const host = window.location.hostname;
  return !(
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "[::1]"
  );
}

function stopRetry(): void {
  if (retryTimer === undefined) return;
  window.clearInterval(retryTimer);
  retryTimer = undefined;
}

function keepLatestPending(): void {
  if (pending.length > 1) pending.splice(0, pending.length - 1);
}

/** Send queued paths if count.js is ready. Never throws if it is missing or broken. */
function flushReady(): boolean {
  const count = window.goatcounter?.count;
  if (typeof count !== "function") return false;

  const batch = pending.splice(0, pending.length);
  stopRetry();
  for (const path of batch) {
    try {
      count({ path });
      lastTrackedPath = path;
    } catch {
      gaveUp = true;
      pending.length = 0;
      return true;
    }
  }
  gaveUp = false;
  return true;
}

function onRetry(): void {
  if (flushReady()) return;
  if (performance.now() - retryStarted < GIVE_UP_MS) return;
  stopRetry();
  keepLatestPending();
  gaveUp = true;
}

function watchScriptLoad(): void {
  if (watchingScript || typeof document === "undefined") return;
  const script = document.querySelector("script[data-goatcounter]");
  if (!script) return;
  watchingScript = true;
  script.addEventListener("load", () => {
    flushReady();
  }, { once: true });
}

function ensureRetry(): void {
  watchScriptLoad();
  if (retryTimer !== undefined) return;
  retryStarted = performance.now();
  retryTimer = window.setInterval(onRetry, RETRY_MS);
}

/**
 * Record one pageview for a client-side route.
 * The script tag uses no_onload, so this is the only place a view is sent.
 * Repeated calls for the same path are ignored, which also collapses React
 * Strict Mode's double-invoked effect into a single count.
 * A path is marked tracked only after count() has actually been called, so a
 * late-loading script can still record the current route after the 8s give-up.
 */
export function trackPageview(path: string): void {
  if (!canTrack()) return;
  if (!path || path === lastTrackedPath) return;
  if (pending[pending.length - 1] === path) return;

  pending.push(path);
  if (flushReady()) return;
  if (gaveUp) {
    keepLatestPending();
    watchScriptLoad();
    return;
  }
  ensureRetry();
}
