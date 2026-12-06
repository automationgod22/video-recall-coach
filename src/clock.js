// The clock is injected everywhere a time is needed, so tests and demo mode can
// move time without touching the computer's clock.

export class SystemClock {
  now() {
    return new Date();
  }
}

/** Real time plus an adjustable offset. Used by demo mode ("+1 day"). */
export class OffsetClock {
  constructor(offsetMs = 0, base = new SystemClock()) {
    this.offsetMs = offsetMs;
    this.base = base;
  }
  now() {
    return new Date(this.base.now().getTime() + this.offsetMs);
  }
  advance(ms) {
    this.offsetMs += ms;
  }
  reset() {
    this.offsetMs = 0;
  }
}

/** A clock that only moves when told to. Used by tests. */
export class FixedClock {
  constructor(iso) {
    this.current = new Date(iso);
    if (Number.isNaN(this.current.getTime())) throw new Error(`FixedClock: invalid time "${iso}"`);
  }
  now() {
    return new Date(this.current.getTime());
  }
  set(iso) {
    const next = new Date(iso);
    if (Number.isNaN(next.getTime())) throw new Error(`FixedClock: invalid time "${iso}"`);
    this.current = next;
  }
  advance(ms) {
    this.current = new Date(this.current.getTime() + ms);
  }
}

export const MS = { second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000 };
