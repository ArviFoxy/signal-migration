// Shared ETA estimation and duration formatting for long-running migration work (Saved Messages and Sticker packs,
// each using its own independent EtaEstimator instance).
//
// Throughput is estimated in arbitrary scalar work units per millisecond using continuous-time exponential smoothing:
//   alpha = 1 - exp(-dt / tau)
// which stays well-behaved across irregular update intervals (rapid text bursts mixed with slow video uploads, or
// small vs. large sticker packs). Explicit rate-limit pauses are excluded from active elapsed time so cooldowns do
// not corrupt active transfer speed, while any known wait floor (e.g. a 429 countdown or Signal's 72-minute sticker
// upload interval) is combined with the remaining active work estimate.

/** "41 min", "11 h 30 min": a rounded duration for the user. */
export function formatDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** Human-readable remaining time, or null when no estimate is available yet. */
export function formatEta(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms)) return null;
  if (ms < 50_000) return 'Less than a minute left';
  return `About ${formatDuration(ms)} left`;
}

export type EtaOptions = {
  /** Minimum distinct progress completions before trusting the observed rate. */
  minSamples?: number;
  /** Minimum active elapsed milliseconds before showing an observed-rate estimate. */
  minActiveMs?: number;
  /** Exponential smoothing time constant in milliseconds. */
  tauMs?: number;
};

export type EstimateOptions = {
  /** Remaining milliseconds of an active rate-limit pause (added to active work). */
  currentWaitMs?: number;
  /** Known minimum remaining milliseconds imposed by rate limits (e.g. Signal's upload schedule). */
  minRemainingMs?: number;
};

const DEFAULT_MIN_SAMPLES = 2;
const DEFAULT_MIN_ACTIVE_MS = 3_000;
const DEFAULT_TAU_MS = 20_000;

/**
 * Estimates remaining time for a stream of progress updates `(completedWork, remainingWork)` using one independent
 * instance per migration kind. Tracks only work done during the current run, so resuming mid-migration measures
 * current-run throughput instead of dividing by historical progress.
 */
export class EtaEstimator {
  readonly #minSamples: number;
  readonly #minActiveMs: number;
  readonly #tauMs: number;

  #started = false;
  #paused = false;
  #startWork = 0;
  #lastWork = 0;
  #remainingWork = 0;
  /** Active (non-paused) milliseconds accumulated up to `#activeSinceMs`. */
  #activeMs = 0;
  /** Timestamp when the current active interval began, or null while paused or not started. */
  #activeSinceMs: number | null = null;
  /** Active time at the last progress increase. */
  #lastSampleActiveMs = 0;
  #samples = 0;
  /** Smoothed active throughput in work units per millisecond. */
  #rate: number | null = null;

  constructor(options: EtaOptions = {}) {
    this.#minSamples = options.minSamples ?? DEFAULT_MIN_SAMPLES;
    this.#minActiveMs = options.minActiveMs ?? DEFAULT_MIN_ACTIVE_MS;
    this.#tauMs = options.tauMs ?? DEFAULT_TAU_MS;
  }

  reset(): void {
    this.#started = false;
    this.#paused = false;
    this.#startWork = 0;
    this.#lastWork = 0;
    this.#remainingWork = 0;
    this.#activeMs = 0;
    this.#activeSinceMs = null;
    this.#lastSampleActiveMs = 0;
    this.#samples = 0;
    this.#rate = null;
  }

  /** Pauses or resumes the active throughput clock (call with true while waiting on a rate limit). */
  setPaused(paused: boolean, nowMs: number): void {
    if (paused === this.#paused) return;
    if (this.#started) {
      if (paused) {
        this.#activeMs = this.#activeTimeAt(nowMs);
        this.#activeSinceMs = null;
      } else {
        this.#activeSinceMs = nowMs;
      }
    }
    this.#paused = paused;
  }

  /** Records the latest cumulative completed work and remaining work at `nowMs`. */
  record(completedWork: number, remainingWork: number, nowMs: number): void {
    const completed = Math.max(0, completedWork);
    const remaining = Math.max(0, remainingWork);
    if (!this.#started || completed < this.#lastWork) {
      this.#started = true;
      this.#startWork = completed;
      this.#lastWork = completed;
      this.#remainingWork = remaining;
      this.#activeMs = 0;
      this.#activeSinceMs = this.#paused ? null : nowMs;
      this.#lastSampleActiveMs = 0;
      this.#samples = 0;
      this.#rate = null;
      return;
    }
    this.#remainingWork = remaining;
    const deltaWork = completed - this.#lastWork;
    if (deltaWork <= 0) return;

    const currentActiveMs = this.#activeTimeAt(nowMs);
    const dt = currentActiveMs - this.#lastSampleActiveMs;
    this.#samples++;
    const doneSinceStart = completed - this.#startWork;

    if (dt > 0) {
      if (this.#rate === null) {
        if (currentActiveMs > 0) this.#rate = doneSinceStart / currentActiveMs;
      } else {
        const alpha = 1 - Math.exp(-dt / this.#tauMs);
        this.#rate = alpha * (deltaWork / dt) + (1 - alpha) * this.#rate;
      }
      this.#lastSampleActiveMs = currentActiveMs;
    }
    this.#lastWork = completed;
  }

  /**
   * Returns estimated remaining milliseconds at `nowMs`, or null before warm-up completes (unless a known rate-limit
   * floor `minRemainingMs` applies).
   */
  estimateMs(nowMs: number, options: EstimateOptions = {}): number | null {
    if (!this.#started) return null;
    if (this.#remainingWork <= 0) return 0;

    const currentWaitMs = Math.max(0, options.currentWaitMs ?? 0);
    const minRemainingMs = Math.max(0, options.minRemainingMs ?? 0);
    const currentActiveMs = this.#activeTimeAt(nowMs);

    if (
      this.#rate === null ||
      this.#rate <= 0 ||
      this.#samples < this.#minSamples ||
      currentActiveMs < this.#minActiveMs
    ) {
      return minRemainingMs > 0 ? minRemainingMs : null;
    }

    const sinceLastSample = Math.max(0, currentActiveMs - this.#lastSampleActiveMs);
    const activeRemaining = Math.max(0, this.#remainingWork / this.#rate - sinceLastSample);
    return Math.max(activeRemaining + currentWaitMs, minRemainingMs);
  }

  #activeTimeAt(nowMs: number): number {
    if (this.#activeSinceMs === null) return this.#activeMs;
    return this.#activeMs + Math.max(0, nowMs - this.#activeSinceMs);
  }
}
