"use client";

import { useCallback, useSyncExternalStore } from "react";
import type { FeedHealth } from "@/lib/live/feed/monitor";
import type {
  EngineStatus,
  LogEntry,
  MetricsSnapshot,
  TelemetryGap,
  TelemetryHello,
  TelemetryMessage,
  TelemetryTopic,
} from "@/lib/engine/protocol";
import type { TradingStatus, TradingUpdate } from "@/lib/engine/trading";
import { monitoringEnabled, useMonitoring } from "./monitoring";

const BASE = "/api/engine/v1";
const MAX_LOGS = 2_000;
const RETRY_MS = 2_000;
const SLOW_RETRY_MS = 15_000;

export type EngineLink = "disabled" | "connecting" | "open" | "offline" | "unconfigured";

export interface EngineTelemetry {
  link: EngineLink;
  /** Why the engine can't be reached, from the proxy. */
  error: string | null;
  status: EngineStatus | null;
  /** Wall-clock ms in this browser when the last status arrived. */
  statusReceivedAt: number | null;
  metrics: MetricsSnapshot | null;
  /** The engine's Dhan feed: sockets, instruments, tick flow. */
  feed: FeedHealth | null;
  /** Paper trading: run, positions, trades, decisions. */
  trading: TradingStatus | null;
  logs: LogEntry[];
  /** Messages the engine dropped because this tab fell behind. */
  dropped: number;
}

type Action =
  | { type: "link"; link: EngineLink; error?: string | null }
  | { type: "status"; status: EngineStatus; at: number }
  | { type: "metrics"; metrics: MetricsSnapshot }
  | { type: "feed"; feed: FeedHealth }
  | { type: "trading"; update: TradingUpdate }
  | { type: "logs"; entries: LogEntry[] }
  | { type: "gap"; dropped: number };

const INITIAL: EngineTelemetry = {
  link: "connecting",
  error: null,
  status: null,
  statusReceivedAt: null,
  metrics: null,
  feed: null,
  trading: null,
  logs: [],
  dropped: 0,
};

const DISABLED: EngineTelemetry = { ...INITIAL, link: "disabled" };

function reduce(state: EngineTelemetry, action: Action): EngineTelemetry {
  switch (action.type) {
    case "link":
      return { ...state, link: action.link, error: action.error ?? null };
    case "status": {
      // A different start time means the engine restarted: its old log lines are history.
      const restarted = state.status !== null && state.status.startedAt !== action.status.startedAt;
      return {
        ...state,
        link: "open",
        error: null,
        status: action.status,
        statusReceivedAt: action.at,
        logs: restarted ? [] : state.logs,
        metrics: restarted ? null : state.metrics,
        feed: restarted ? null : state.feed,
        trading: restarted ? null : state.trading,
      };
    }
    case "metrics":
      return { ...state, metrics: action.metrics };
    case "feed":
      return { ...state, feed: action.feed };
    case "trading": {
      const update = action.update;
      // A message with the lists is the whole status.
      if (update.trades && update.orders && update.intents && update.decisions && update.events) return { ...state, trading: update as TradingStatus };
      // Without them: fresh numbers on the lists already held. When those are out of date the
      // whole status is on its way (see the listener), so their revision is left as it was.
      if (!state.trading) return state;
      return { ...state, trading: { ...state.trading, ...update, listsRevision: state.trading.listsRevision } };
    }
    case "logs": {
      const logs = state.logs.concat(action.entries);
      return { ...state, logs: logs.length > MAX_LOGS ? logs.slice(-MAX_LOGS) : logs };
    }
    case "gap":
      return { ...state, dropped: state.dropped + action.dropped };
  }
}

// One telemetry stream per topic set, shared by every component in the tab that asks for it.
// The dev server speaks HTTP/1.1, where a browser opens at most six connections to one
// origin; one EventSource per component held all six, so page navigations queued forever.
interface Channel {
  state: EngineTelemetry;
  listeners: Set<() => void>;
  close: () => void;
  closeTimer?: ReturnType<typeof setTimeout>;
}

// Keep a stream open briefly after its last component unmounts, so a remount (a navigation
// to a page with the same component, or StrictMode's double mount) reuses it.
const CLOSE_DELAY_MS = 2_000;

const channels = new Map<string, Channel>();

function openChannel(topicKey: string): Channel {
  const controller = new AbortController();
  let source: EventSource | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let lastSeq = 0;
  let disposed = false;
  // Log lines arrive in bursts (the backlog on connect); batch them into one render.
  let pendingLogs: LogEntry[] = [];
  let flushScheduled = false;

  const channel: Channel = {
    state: INITIAL,
    listeners: new Set(),
    close() {
      disposed = true;
      controller.abort();
      clearTimeout(retry);
      source?.close();
      source = null;
    },
  };

  const dispatch = (action: Action) => {
    if (disposed) return;
    channel.state = reduce(channel.state, action);
    for (const listener of channel.listeners) listener();
  };

  // The trading stream sends its lists only when they change. A tab that joins between
  // changes, or missed one, reads the whole status once.
  let heldLists: number | null = null;
  let loadingTrading = false;
  async function loadTrading() {
    if (loadingTrading || disposed) return;
    loadingTrading = true;
    try {
      const response = await fetch(`${BASE}/trading`, { cache: "no-store", signal: controller.signal });
      if (response.ok && !disposed) {
        const full = (await response.json()) as TradingStatus;
        heldLists = full.listsRevision;
        dispatch({ type: "trading", update: full });
      }
    } catch {
      // The next message tries again.
    } finally {
      loadingTrading = false;
    }
  }

  const flushLogs = () => {
    flushScheduled = false;
    if (pendingLogs.length === 0) return;
    dispatch({ type: "logs", entries: pendingLogs });
    pendingLogs = [];
  };

  const read = <T,>(event: Event) => {
    const message = JSON.parse((event as MessageEvent<string>).data) as TelemetryMessage;
    lastSeq = Math.max(lastSeq, message.seq);
    return message.data as T;
  };

  // EventSource can't see the HTTP status, so ask the proxy why the stream failed.
  async function diagnose() {
    try {
      const response = await fetch(`${BASE}/status`, { cache: "no-store", signal: controller.signal });
      if (response.ok) return { link: "offline" as const, error: "Telemetry stream dropped", retryMs: RETRY_MS };
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      if (response.status === 501) return { link: "unconfigured" as const, error: body.error ?? null, retryMs: SLOW_RETRY_MS };
      if (response.status === 401) return { link: "offline" as const, error: "Signed out", retryMs: SLOW_RETRY_MS };
      return { link: "offline" as const, error: body.error ?? `Engine returned HTTP ${response.status}`, retryMs: RETRY_MS };
    } catch {
      return { link: "offline" as const, error: "Web server unreachable", retryMs: RETRY_MS };
    }
  }

  function connect() {
    if (disposed) return;
    // A new EventSource doesn't resend Last-Event-ID, so pass the last seq explicitly.
    const stream = new EventSource(`${BASE}/telemetry?topics=${topicKey}${lastSeq ? `&since=${lastSeq}` : ""}`);
    source = stream;
    stream.addEventListener("hello", (event) => {
      const hello = JSON.parse((event as MessageEvent<string>).data) as TelemetryHello;
      // The engine restarted with a lower seq: forget ours so nothing is skipped next time.
      if (hello.seq < lastSeq) lastSeq = 0;
      dispatch({ type: "link", link: "open" });
    });
    stream.addEventListener("status", (event) =>
      dispatch({ type: "status", status: read<EngineStatus>(event), at: Date.now() }),
    );
    stream.addEventListener("metrics", (event) => dispatch({ type: "metrics", metrics: read<MetricsSnapshot>(event) }));
    stream.addEventListener("feed", (event) => dispatch({ type: "feed", feed: read<FeedHealth>(event) }));
    stream.addEventListener("trading", (event) => {
      const update = read<TradingUpdate>(event);
      dispatch({ type: "trading", update });
      if (update.trades) heldLists = update.listsRevision;
      else if (update.listsRevision !== heldLists) void loadTrading();
    });
    stream.addEventListener("log", (event) => {
      pendingLogs.push(read<LogEntry>(event));
      if (!flushScheduled) {
        flushScheduled = true;
        requestAnimationFrame(flushLogs);
      }
    });
    stream.addEventListener("gap", (event) =>
      dispatch({ type: "gap", dropped: (JSON.parse((event as MessageEvent<string>).data) as TelemetryGap).dropped }),
    );
    stream.addEventListener("error", () => {
      if (source !== stream) return;
      if (stream.readyState !== EventSource.CLOSED) return dispatch({ type: "link", link: "connecting" });
      source = null;
      void diagnose().then(({ link, error, retryMs }) => {
        if (disposed) return;
        dispatch({ type: "link", link, error });
        retry = setTimeout(connect, retryMs);
      });
    });
  }

  connect();
  return channel;
}

function subscribeChannel(topicKey: string, listener: () => void) {
  let channel = channels.get(topicKey);
  if (!channel) {
    channel = openChannel(topicKey);
    channels.set(topicKey, channel);
  }
  clearTimeout(channel.closeTimer);
  channel.listeners.add(listener);

  const subscribed = channel;
  return () => {
    subscribed.listeners.delete(listener);
    if (subscribed.listeners.size > 0) return;
    const close = () => {
      if (subscribed.listeners.size > 0 || channels.get(topicKey) !== subscribed) return;
      subscribed.close();
      channels.delete(topicKey);
    };
    if (monitoringEnabled()) subscribed.closeTimer = setTimeout(close, CLOSE_DELAY_MS);
    else close();
  };
}

const serverSnapshot = () => DISABLED;
const noSubscription = () => () => {};

/**
 * Streams the engine's telemetry through the signed-in proxy. Components asking for the same
 * topics share one EventSource per tab.
 */
export function useEngineTelemetry(topics: readonly TelemetryTopic[]): EngineTelemetry {
  const enabled = useMonitoring();
  const topicKey = topics.join(",");
  const subscribe = useCallback((listener: () => void) => subscribeChannel(topicKey, listener), [topicKey]);
  const snapshot = useCallback(() => channels.get(topicKey)?.state ?? INITIAL, [topicKey]);
  return useSyncExternalStore(enabled ? subscribe : noSubscription, enabled ? snapshot : serverSnapshot, serverSnapshot);
}

/** True when the stream is open but no status arrived for a while: the engine is hung or gone. */
export function isStale(telemetry: EngineTelemetry, now: number | null) {
  return (
    telemetry.link === "open" &&
    now !== null &&
    telemetry.statusReceivedAt !== null &&
    now - telemetry.statusReceivedAt > 5_000
  );
}
