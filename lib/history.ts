// A one-minute speed history per running download, for the list's curves.

import { signal } from "nsh";
import type { Item } from "../model";

/** One sample per second, so the curve covers about a minute. */
export const HISTORY_POINTS = 60;

export interface HistoryEntry {
  samples: number[];
  /** The received count the last sample was taken at; a drop means a new attempt. */
  received: number;
}

export type History = Map<string, HistoryEntry>;

/**
 * Fold one tick's items into the previous history and return a new map.
 * Running samples append; a drop in `received` restarts the curve; paused and
 * failed freeze; done and canceled drop the record; ids not present are gone.
 */
export function advance(prev: History, items: Item[]): History {
  const next: History = new Map();
  for (const item of items) {
    const entry = prev.get(item.id);
    if (item.status === "done" || item.status === "canceled") continue;
    if (item.status !== "running") {
      if (entry) next.set(item.id, entry);
      continue;
    }
    if (!entry || item.received < entry.received) {
      next.set(item.id, { samples: [item.speed], received: item.received });
      continue;
    }
    const samples = entry.samples.concat(item.speed);
    if (samples.length > HISTORY_POINTS) samples.splice(0, samples.length - HISTORY_POINTS);
    next.set(item.id, { samples, received: item.received });
  }
  return next;
}

export function samplesFor(history: History, id: string): number[] {
  return history.get(id)?.samples ?? [];
}

const store = signal<History>(new Map());

/** The page samples once a second; the details pane reads the same store. */
export function historyTick(items: Item[]): void {
  store.set(advance(store(), items));
}

export function historySamples(id: string): number[] {
  return samplesFor(store(), id);
}

/** A getter the curves read inside `draw`, so a tick repaints them. */
export function historyVersion(): History {
  return store();
}

export function resetHistory(): void {
  store.set(new Map());
}
