"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import { Panel } from "@/components/ui";

const key = "option-trader:legacy-engine-monitoring";
const changed = "option-trader:monitoring-changed";
let fallback = false;

export function monitoringEnabled() {
  try {
    return window.localStorage.getItem(key) === "on";
  } catch {
    return fallback;
  }
}

function setMonitoring(enabled: boolean) {
  fallback = enabled;
  try {
    if (enabled) window.localStorage.setItem(key, "on");
    else window.localStorage.removeItem(key);
  } catch {
    // Private browsing may only allow an in-memory preference.
  }
  window.dispatchEvent(new Event(changed));
}

function subscribe(notify: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === key || event.key === null) notify();
  };
  window.addEventListener(changed, notify);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(changed, notify);
    window.removeEventListener("storage", onStorage);
  };
}

export function useMonitoring() {
  return useSyncExternalStore(subscribe, monitoringEnabled, () => false);
}

export function MonitoringSetting() {
  const enabled = useMonitoring();
  return (
    <Panel title="Legacy engine">
      <label className="inline-flex cursor-pointer items-center gap-2 font-medium">
        <input
          type="checkbox"
          checked={enabled}
          onChange={event => setMonitoring(event.target.checked)}
          className="size-4 accent-accent"
        />
        Monitor the legacy engine
      </label>
      <p className="mt-1 text-muted">
        Enables status updates, live trading alerts, Engine, Strategies, Activity and Pulse in this browser.
        Turning monitoring off leaves server trading, market recording and Paper spreads running.
      </p>
    </Panel>
  );
}

// These screens also poll their own endpoints outside the shared telemetry stream.
export function LegacyEnginePage({ children }: { children: ReactNode }) {
  const enabled = useMonitoring();
  if (enabled) return children;
  return <div className="p-3"><MonitoringSetting /></div>;
}
