import type { SyncContext, SyncState } from "@roughdraft/rfm";
import { browserBasePath } from "./browser-base-path";
import type { ComparisonReviewData } from "./comparison-types";
import { receiveSyncState } from "./revision-sync-transfer";

const LIVE_TRANSPORT_PROTOCOL = 2;
export interface ReviewVersionHint {
  reviewId?: string;
  revision?: number;
  diskVersion?: string | null;
  registryGeneration?: string;
  operationId?: string;
  operationContext?: SyncContext;
  reason?: string;
}
export interface ReviewChangeNotice {
  reason: "changed" | "foreground" | "reconnected" | "fallback" | "heartbeat";
  state?: SyncState<ComparisonReviewData>;
  hint?: ReviewVersionHint;
  operationContext?: SyncContext;
  error?: string;
}
interface Subscription {
  listeners: Set<(notice: ReviewChangeNotice) => void>;
  state?: SyncState<ComparisonReviewData>;
  etag?: string;
  timer: ReturnType<typeof setTimeout> | null;
  request: AbortController | null;
  failed: boolean;
}
export interface ReviewLiveTransportOptions {
  basePath?: string;
  authNamespace?: string;
  /** The controller's completed first read seeds conditional polling. */
  initialState?: SyncState<ComparisonReviewData>;
}
const hubs = new Map<string, ReviewLiveHub>();
function namespaceHash(value: string) {
  let hash = 2166136261;
  for (let n = 0; n < value.length; n++) {
    hash ^= value.charCodeAt(n);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}
function report(event: string, reason: string) {
  console.warn(
    JSON.stringify({
      severity: "warn",
      component: "revision-live-transport",
      event,
      reason,
    }),
  );
}
function contextFrom(value: unknown): SyncContext | undefined {
  if (!value || typeof value !== "object") return;
  const c = value as Partial<SyncContext>;
  if (
    typeof c.owner === "string" &&
    typeof c.epoch === "string" &&
    typeof c.acceptUntil === "number"
  )
    return c as SyncContext;
}
function changed(
  a: SyncState<ComparisonReviewData> | undefined,
  b: SyncState<ComparisonReviewData>,
) {
  return (
    !a ||
    a.revision !== b.revision ||
    a.signature !== b.signature ||
    a.registryGeneration !== b.registryGeneration ||
    a.disk?.version !== b.disk?.version ||
    a.disk?.availability !== b.disk?.availability
  );
}

class ReviewLiveHub {
  readonly subscriptions = new Map<string, Subscription>();
  private worker: SharedWorker | null = null;
  private fallback = false;
  private disposed = false;
  private suspended = false;
  private handshake: ReturnType<typeof setTimeout> | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private workerRetry: ReturnType<typeof setTimeout> | null = null;
  private workerRetryDelay = 1000;
  private lastPong = 0;
  private readonly baseURL: URL;
  private readonly namespace: string;
  private readonly visibility = () => this.foreground();
  private readonly online = () => {
    if (this.disposed || this.suspended) return;
    for (const subscription of this.subscriptions.values())
      this.stopPolling(subscription);
    this.foreground();
    try {
      this.worker?.port.postMessage({ type: "reconnect" });
    } catch {
      this.startPollingFallback("worker-reconnect-failed");
    }
  };
  private readonly pagehide = (event: PageTransitionEvent) => {
    if (!event.persisted) {
      this.dispose();
      return;
    }
    this.suspended = true;
    this.clearWorkerRetry();
    this.disconnectWorker();
    for (const subscription of this.subscriptions.values())
      this.stopPolling(subscription);
  };
  private readonly pageshow = (event: PageTransitionEvent) => {
    if (event.persisted && this.suspended) {
      this.suspended = false;
      this.foreground();
    }
  };

  constructor(
    private readonly key: string,
    basePath: string,
    authNamespace: string,
  ) {
    this.baseURL = new URL(basePath, window.location.origin);
    if (!this.baseURL.pathname.endsWith("/")) this.baseURL.pathname += "/";
    this.namespace = `${this.baseURL.href}|${authNamespace}|${LIVE_TRANSPORT_PROTOCOL}`;
    document.addEventListener("visibilitychange", this.visibility);
    window.addEventListener("online", this.online);
    window.addEventListener("pagehide", this.pagehide);
    window.addEventListener("pageshow", this.pageshow);
  }
  add(
    id: string,
    listener: (notice: ReviewChangeNotice) => void,
    initialState?: SyncState<ComparisonReviewData>,
  ): () => void {
    let subscription = this.subscriptions.get(id);
    if (!subscription) {
      subscription = {
        listeners: new Set(),
        timer: null,
        request: null,
        failed: false,
        ...(initialState?.review.id === id
          ? {
              state: initialState,
              etag: JSON.stringify(initialState.registryGeneration),
            }
          : {}),
      };
      this.subscriptions.set(id, subscription);
    }
    subscription.listeners.add(listener);
    if (!this.worker && !this.fallback) this.connect();
    if (this.fallback) this.beginPolling(id);
    else this.sendSubscriptions();
    const registered = subscription;
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      registered.listeners.delete(listener);
      if (!registered.listeners.size) {
        this.stopPolling(registered);
        this.subscriptions.delete(id);
        this.sendSubscriptions();
      }
      if (!this.subscriptions.size) this.dispose();
    };
  }
  private emit(id: string, notice: ReviewChangeNotice) {
    const subscription = this.subscriptions.get(id);
    if (!subscription) return;
    for (const listener of [...subscription.listeners]) {
      try {
        listener(notice);
      } catch {
        report("listener-failed", "callback");
      }
    }
  }
  private all(notice: ReviewChangeNotice) {
    for (const id of this.subscriptions.keys()) this.emit(id, notice);
  }
  private connect() {
    if (this.disposed || this.suspended || this.worker) return;
    if (typeof SharedWorker === "undefined") {
      this.startPollingFallback("worker-unavailable", false, false);
      return;
    }
    try {
      // Keep this constructor form: Vite recognizes and bundles the module-worker URL.
      const worker = new SharedWorker(
        new URL("./shared-live-worker.ts", import.meta.url),
        {
          type: "module",
          name: `roughdraft-live-v${LIVE_TRANSPORT_PROTOCOL}-${namespaceHash(`${this.namespace}|${import.meta.url}`)}`,
        },
      );
      this.worker = worker;
      this.lastPong = Date.now();
      worker.port.start();
      worker.port.onmessage = (event) => {
        if (this.worker !== worker || this.disposed) return;
        const message = event.data as {
          type?: string;
          protocol?: number;
          namespace?: string;
          reason?: ReviewChangeNotice["reason"];
          recoverable?: boolean;
          streaming?: boolean;
          hint?: ReviewVersionHint;
        };
        if (message.type === "ready") {
          if (
            message.protocol !== LIVE_TRANSPORT_PROTOCOL ||
            message.namespace !== this.namespace
          ) {
            this.startPollingFallback("protocol-mismatch", false, false);
            return;
          }
          if (this.handshake) clearTimeout(this.handshake);
          this.handshake = null;
          this.lastPong = Date.now();
          if (message.streaming) this.resumeStreaming();
        } else if (message.type === "pong") this.lastPong = Date.now();
        else if (message.type === "ping") {
          this.lastPong = Date.now();
          try {
            worker.port.postMessage({ type: "heartbeat" });
          } catch {
            this.startPollingFallback("worker-heartbeat-failed");
          }
        } else if (message.type === "fallback")
          this.startPollingFallback(
            message.recoverable ? "stream-unavailable" : "worker-unavailable",
            message.recoverable === true,
            false,
          );
        else if (message.type === "notice") {
          if (message.reason === "reconnected") this.resumeStreaming();
          const hint = message.hint;
          const operationContext = contextFrom(hint?.operationContext);
          const notice: ReviewChangeNotice = {
            reason: message.reason ?? "changed",
            ...(hint ? { hint } : {}),
            ...(operationContext ? { operationContext } : {}),
          };
          if (hint?.reviewId) this.emit(hint.reviewId, notice);
          else this.all(notice);
        }
      };
      worker.port.onmessageerror = () => {
        if (this.worker === worker)
          this.startPollingFallback("worker-message-error");
      };
      worker.onerror = () => {
        if (this.worker === worker) this.startPollingFallback("worker-error");
      };
      this.handshake = setTimeout(
        () => this.startPollingFallback("worker-handshake-timeout"),
        2000,
      );
      this.heartbeat = setInterval(() => {
        if (!this.worker) return;
        if (
          document.visibilityState === "visible" &&
          Date.now() - this.lastPong > 6500
        ) {
          this.startPollingFallback("worker-heartbeat-timeout");
          return;
        }
        try {
          this.worker.port.postMessage({ type: "heartbeat" });
        } catch {
          this.startPollingFallback("worker-heartbeat-failed");
        }
      }, 2000);
    } catch {
      this.startPollingFallback("worker-constructor-failed");
    }
  }
  private sendSubscriptions() {
    if (!this.worker) return;
    try {
      this.worker.port.postMessage({
        type: "subscribe",
        protocol: LIVE_TRANSPORT_PROTOCOL,
        namespace: this.namespace,
        baseURL: this.baseURL.href,
        reviewIds: [...this.subscriptions.keys()],
      });
      if (
        typeof document !== "undefined" &&
        document.visibilityState !== "visible"
      ) {
        this.worker.port.postMessage({ type: "visibility", hidden: true });
      }
    } catch {
      this.startPollingFallback("worker-port-failed");
    }
  }
  private disconnectWorker() {
    if (this.handshake) clearTimeout(this.handshake);
    this.handshake = null;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      worker.onerror = null;
      worker.port.onmessage = null;
      worker.port.onmessageerror = null;
      try {
        worker.port.postMessage({ type: "unsubscribe" });
      } catch {
        /* A terminated worker has no live stream to release. */
      }
      worker.port.close();
    }
  }
  private clearWorkerRetry() {
    if (this.workerRetry) clearTimeout(this.workerRetry);
    this.workerRetry = null;
  }
  private resumeStreaming() {
    this.clearWorkerRetry();
    this.workerRetryDelay = 1000;
    this.fallback = false;
    for (const subscription of this.subscriptions.values())
      this.stopPolling(subscription);
  }
  private retryWorker() {
    if (
      this.workerRetry ||
      this.worker ||
      this.disposed ||
      this.suspended ||
      typeof SharedWorker === "undefined"
    )
      return;
    this.workerRetry = setTimeout(() => {
      this.workerRetry = null;
      if (
        this.disposed ||
        this.suspended ||
        document.visibilityState !== "visible"
      )
        return;
      this.connect();
      this.sendSubscriptions();
    }, this.workerRetryDelay);
    this.workerRetryDelay = Math.min(30_000, this.workerRetryDelay * 2);
  }
  private startPollingFallback(
    reason: string,
    keepWorker = false,
    retryWorker = true,
  ) {
    if (this.disposed || this.suspended) return;
    if (!keepWorker) this.disconnectWorker();
    const first = !this.fallback;
    this.fallback = true;
    if (first) {
      report("fallback", reason);
      for (const id of this.subscriptions.keys()) this.beginPolling(id);
    }
    if (!keepWorker && retryWorker) this.retryWorker();
  }
  private beginPolling(id: string) {
    const subscription = this.subscriptions.get(id);
    if (!subscription || subscription.timer || subscription.request) return;
    if (!subscription.state) {
      void this.poll(id);
      return;
    }
    // A newly mounted controller has just read this state. Its next fallback
    // check belongs at the ordinary interval, with a conditional request.
    subscription.timer = setTimeout(() => {
      subscription.timer = null;
      void this.poll(id);
    }, 1000);
  }
  private async poll(id: string) {
    const subscription = this.subscriptions.get(id);
    if (
      !subscription ||
      subscription.request ||
      this.disposed ||
      this.suspended ||
      !this.fallback ||
      document.visibilityState !== "visible"
    )
      return;
    if (subscription.timer) clearTimeout(subscription.timer);
    subscription.timer = null;
    const controller = new AbortController();
    subscription.request = controller;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 5000);
    try {
      const url = new URL(
        `api/comparisons/${encodeURIComponent(id)}/state`,
        this.baseURL,
      );
      const previous = subscription.state;
      if (previous) {
        url.searchParams.set("knownRevision", String(previous.revision));
        url.searchParams.set("knownDisk", previous.disk?.version ?? "");
        url.searchParams.set("knownRegistry", previous.registryGeneration);
      }
      const response = await fetch(url.href, {
        cache: "no-store",
        credentials: "same-origin",
        signal: controller.signal,
        headers: {
          ...(subscription.etag ? { "If-None-Match": subscription.etag } : {}),
          ...(previous?.review.referenceVersion
            ? {
                "X-Roughdraft-Sync": "compact-v2",
                "X-Roughdraft-Reference": previous.review.referenceVersion,
              }
            : {}),
        },
      });
      if (
        this.subscriptions.get(id) !== subscription ||
        subscription.request !== controller ||
        controller.signal.aborted ||
        this.disposed ||
        this.suspended
      )
        return;
      const headerContext = response.headers.get(
        "X-Roughdraft-Operation-Context",
      );
      if (response.status === 304 || response.status === 204) {
        let context: SyncContext | undefined;
        if (headerContext) {
          try {
            context = contextFrom(JSON.parse(headerContext));
            if (context)
              this.emit(id, { reason: "heartbeat", operationContext: context });
          } catch {
            /* The next full state response refreshes context. */
          }
        }
        if (subscription.failed && previous)
          this.emit(id, {
            reason: "reconnected",
            state: context
              ? { ...previous, operationContext: context }
              : previous,
            ...(context ? { operationContext: context } : {}),
          });
        subscription.failed = false;
        return;
      }
      if (!response.ok) throw new Error("Live state request failed");
      const payload = await response.json();
      if (payload?.unchanged) return;
      const incoming = payload?.state ?? payload;
      const state = previous?.review.referenceVersion
        ? receiveSyncState(incoming, previous.review)
        : (incoming as SyncState<ComparisonReviewData>);
      if (
        typeof state.revision !== "number" ||
        !state.draft ||
        !state.operationContext
      )
        throw new Error("Invalid live state response");
      const wasFailed = subscription.failed;
      subscription.failed = false;
      subscription.etag = response.headers.get("ETag") ?? undefined;
      subscription.state = state;
      if (changed(previous, state))
        this.emit(id, {
          reason: wasFailed ? "reconnected" : "fallback",
          state,
          operationContext: state.operationContext,
        });
      else
        this.emit(id, {
          reason: "heartbeat",
          operationContext: state.operationContext,
        });
    } catch {
      if (
        (!controller.signal.aborted || timedOut) &&
        !subscription.failed &&
        !this.disposed &&
        !this.suspended &&
        this.subscriptions.get(id) === subscription
      ) {
        subscription.failed = true;
        this.emit(id, {
          reason: "fallback",
          error: "Live updates are unavailable. Retrying.",
        });
      }
    } finally {
      clearTimeout(timeout);
      const stillCurrent = subscription.request === controller;
      if (stillCurrent) subscription.request = null;
      if (
        stillCurrent &&
        !this.disposed &&
        !this.suspended &&
        this.subscriptions.get(id) === subscription &&
        this.fallback &&
        document.visibilityState === "visible"
      )
        subscription.timer = setTimeout(() => {
          subscription.timer = null;
          void this.poll(id);
        }, 1000);
    }
  }
  private stopPolling(subscription: Subscription) {
    if (subscription.timer) clearTimeout(subscription.timer);
    subscription.timer = null;
    subscription.request?.abort();
    subscription.request = null;
  }
  private foreground() {
    if (this.disposed) return;
    if (document.visibilityState !== "visible") {
      this.clearWorkerRetry();
      for (const subscription of this.subscriptions.values())
        this.stopPolling(subscription);
      try {
        this.worker?.port.postMessage({ type: "visibility", hidden: true });
      } catch {
        this.startPollingFallback("worker-port-failed");
      }
      return;
    }
    if (this.fallback) {
      if (!this.worker) {
        this.clearWorkerRetry();
        this.connect();
        this.sendSubscriptions();
      } else {
        try {
          this.worker.port.postMessage({ type: "visibility", hidden: false });
          this.worker.port.postMessage({ type: "reconnect" });
        } catch {
          this.startPollingFallback("worker-reconnect-failed");
        }
      }
      for (const id of this.subscriptions.keys()) void this.poll(id);
    } else {
      // The fallback's state request already delivers updates directly. Only
      // hint-only streaming needs a controller read when the tab returns.
      this.all({ reason: "foreground" });
      this.disconnectWorker();
      this.connect();
      this.sendSubscriptions();
    }
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.clearWorkerRetry();
    this.disconnectWorker();
    for (const subscription of this.subscriptions.values())
      this.stopPolling(subscription);
    this.subscriptions.clear();
    document.removeEventListener("visibilitychange", this.visibility);
    window.removeEventListener("online", this.online);
    window.removeEventListener("pagehide", this.pagehide);
    window.removeEventListener("pageshow", this.pageshow);
    hubs.delete(this.key);
  }
}

/** One shared stream where supported; otherwise visible-only conditional short requests. */
export function subscribeReviewChanges(
  reviewId: string,
  onChange: (notice: ReviewChangeNotice) => void,
  options: ReviewLiveTransportOptions = {},
): () => void {
  const basePath = options.basePath ?? browserBasePath();
  const authNamespace = options.authNamespace ?? "";
  const key = `${new URL(basePath, window.location.origin).href}|${authNamespace}`;
  let hub = hubs.get(key);
  if (!hub) {
    hub = new ReviewLiveHub(key, basePath, authNamespace);
    hubs.set(key, hub);
  }
  return hub.add(reviewId, onChange, options.initialState);
}
