/** Prometheus metric families, label formatting, and event-loop lag sampling. */

import { monitorEventLoopDelay } from "node:perf_hooks";

/** Seconds; spans a cached local call to a transcription request that runs into its timeout. */
export const DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60,
] as const;

const NS_PER_MS = 1e6;
const NS_PER_S = 1e9;

/** How often the event-loop delay histogram samples; each raw sample includes this interval. */
const LAG_RESOLUTION_MS = 10;
/** The window `quorum_event_loop_lag_seconds` averages over. */
export const LAG_WINDOW_MS = 60_000;

export type Labels = Record<string, string>;

interface Histogram {
  counts: number[];
  sum: number;
  count: number;
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

export function renderLabels(labels: Labels, extra?: Labels): string {
  const all = { ...labels, ...extra };
  const parts = Object.entries(all).map(([k, v]) => `${k}="${escapeLabel(v)}"`);
  return parts.length ? `{${parts.join(",")}}` : "";
}

/** Series key for a label set; label names are always passed in the same order per metric. */
export function keyOf(labels: Labels): string {
  return Object.entries(labels)
    .map(([k, v]) => `${k}\u0000${v}`)
    .join("\u0001");
}

export class CounterFamily {
  private readonly series = new Map<string, { labels: Labels; value: number }>();

  constructor(
    private readonly name: string,
    private readonly help: string,
  ) {}

  /** Creates a series at 0, so a scraper's increase() sees the first event rather than missing it. */
  seed(labels: Labels): void {
    this.add(labels, 0);
  }

  inc(labels: Labels): void {
    this.add(labels, 1);
  }

  private add(labels: Labels, delta: number): void {
    const k = keyOf(labels);
    const s = this.series.get(k);
    if (s) {
      s.value += delta;
    } else {
      this.series.set(k, { labels, value: delta });
    }
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const { labels, value } of this.series.values()) {
      lines.push(`${this.name}${renderLabels(labels)} ${value}`);
    }
    return lines;
  }
}

export class HistogramFamily {
  private readonly series = new Map<string, { labels: Labels; h: Histogram }>();

  constructor(
    private readonly name: string,
    private readonly help: string,
  ) {}

  observe(labels: Labels, value: number): void {
    const k = keyOf(labels);
    let s = this.series.get(k);
    if (!s) {
      s = { labels, h: { counts: DURATION_BUCKETS.map(() => 0), sum: 0, count: 0 } };
      this.series.set(k, s);
    }
    DURATION_BUCKETS.forEach((le, i) => {
      if (value <= le) {
        s.h.counts[i] = (s.h.counts[i] ?? 0) + 1;
      }
    });
    s.h.sum += value;
    s.h.count += 1;
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const { labels, h } of this.series.values()) {
      DURATION_BUCKETS.forEach((le, i) => {
        lines.push(`${this.name}_bucket${renderLabels(labels, { le: String(le) })} ${h.counts[i]}`);
      });
      lines.push(`${this.name}_bucket${renderLabels(labels, { le: "+Inf" })} ${h.count}`);
      lines.push(`${this.name}_sum${renderLabels(labels)} ${h.sum}`);
      lines.push(`${this.name}_count${renderLabels(labels)} ${h.count}`);
    }
    return lines;
  }
}

export class GaugeFamily {
  private readonly series = new Map<string, { labels: Labels; value: number }>();

  constructor(
    private readonly name: string,
    private readonly help: string,
  ) {}

  /** Creates a series at 0, so a scrape reads 0 rather than a missing series before any inc. */
  seed(labels: Labels): void {
    this.add(labels, 0);
  }

  inc(labels: Labels): void {
    this.add(labels, 1);
  }

  dec(labels: Labels): void {
    this.add(labels, -1);
  }

  private add(labels: Labels, delta: number): void {
    const k = keyOf(labels);
    const s = this.series.get(k);
    if (s) {
      s.value += delta;
    } else {
      this.series.set(k, { labels, value: delta });
    }
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    for (const { labels, value } of this.series.values()) {
      lines.push(`${this.name}${renderLabels(labels)} ${value}`);
    }
    return lines;
  }
}

/**
 * Mean event-loop lag over the last completed window (the running one until the first completes).
 * A mean over the process lifetime would bury a few saturated minutes under days of idle, and
 * resetting on read would let one scraper empty another's sample, so a timer rolls the window.
 */
export class EventLoopLag {
  private readonly histogram = monitorEventLoopDelay({ resolution: LAG_RESOLUTION_MS });
  private completed: number | undefined;

  constructor() {
    this.histogram.enable();
    setInterval(() => {
      this.completed = this.running();
      this.histogram.reset();
    }, LAG_WINDOW_MS).unref();
  }

  seconds(): number {
    return this.completed ?? this.running();
  }

  private running(): number {
    // An empty histogram's mean is NaN.
    if (this.histogram.count === 0) {
      return 0;
    }
    return Math.max(0, this.histogram.mean - LAG_RESOLUTION_MS * NS_PER_MS) / NS_PER_S;
  }
}
