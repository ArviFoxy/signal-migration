// Shared ETA estimator (core/eta.ts) and domain work-unit helpers (savedWorkProgress, stickerWorkProgress).

import { describe, expect, it } from 'vitest';
import { EtaEstimator, formatDuration, formatEta } from '../src/core/eta';
import { SAVED_BYTES_PER_MESSAGE_UNIT, savedMessageWork, savedWorkProgress } from '../src/kinds/saved/copy';
import type { SavedMessage } from '../src/kinds/saved/messages';
import { type PackEntry, stickerWorkProgress } from '../src/kinds/stickers/migration';

describe('formatDuration and formatEta', () => {
  it('formats durations across minutes and hours', () => {
    expect(formatDuration(10_000)).toBe('1 min');
    expect(formatDuration(41 * 60_000)).toBe('41 min');
    expect(formatDuration(60 * 60_000)).toBe('1 h');
    expect(formatDuration((11 * 60 + 30) * 60_000)).toBe('11 h 30 min');
  });

  it('formats ETAs with sub-minute floor and null passthrough', () => {
    expect(formatEta(null)).toBeNull();
    expect(formatEta(Number.NaN)).toBeNull();
    expect(formatEta(0)).toBe('Less than a minute left');
    expect(formatEta(49_999)).toBe('Less than a minute left');
    expect(formatEta(50_000)).toBe('About 1 min left');
    expect(formatEta(4 * 60_000)).toBe('About 4 min left');
    expect(formatEta(90 * 60_000)).toBe('About 1 h 30 min left');
  });
});

describe('EtaEstimator', () => {
  // Detects: noisy premature ETA flickering during the first few seconds before enough progress is observed.
  it('waits for warm-up unless a known rate-limit floor applies', () => {
    const eta = new EtaEstimator({ minSamples: 2, minActiveMs: 3_000 });
    eta.record(0, 100, 0);
    expect(eta.estimateMs(0)).toBeNull();
    eta.record(10, 90, 2_000);
    // Only 1 sample and 2s elapsed: still warming up.
    expect(eta.estimateMs(2_000)).toBeNull();
    // Known rate-limit floor still surfaces during warm-up.
    expect(eta.estimateMs(2_000, { minRemainingMs: 120_000 })).toBe(120_000);

    eta.record(20, 80, 4_000);
    // Steady rate: 20 work / 4s = 5 work/s => 80 remaining = 16s.
    expect(eta.estimateMs(4_000)).toBeCloseTo(16_000, -1);
  });

  // Detects: reload-resume dividing elapsed time by historical already-completed work instead of current-run work.
  it('measures only current-run throughput when resuming mid-migration', () => {
    const eta = new EtaEstimator({ minSamples: 2, minActiveMs: 3_000 });
    // Resuming with 500 units already done before this visit, 100 left.
    eta.record(500, 100, 10_000);
    eta.record(510, 90, 12_000);
    eta.record(520, 80, 14_000);
    // Current-run rate is 20 / 4s = 5/s (not 520 / 4s!), so 80 remaining = 16s.
    expect(eta.estimateMs(14_000)).toBeCloseTo(16_000, -1);
    // Counts down smoothly between progress samples.
    expect(eta.estimateMs(19_000)).toBeCloseTo(11_000, -1);
  });

  // Detects: explicit 429 rate-limit waits corrupting active throughput or being dropped from total remaining time.
  it('excludes paused rate-limit waits from active throughput and adds current wait to ETA', () => {
    const eta = new EtaEstimator({ minSamples: 2, minActiveMs: 3_000 });
    eta.record(0, 100, 0);
    eta.record(10, 90, 2_000);
    eta.record(20, 80, 4_000);
    expect(eta.estimateMs(4_000)).toBeCloseTo(16_000, -1);

    // Pause for a 60s rate limit; 30s into the pause, active ETA stays 16s and total adds 30s wait.
    eta.setPaused(true, 4_000);
    expect(eta.estimateMs(34_000, { currentWaitMs: 30_000 })).toBeCloseTo(46_000, -1);

    // Resume at t=64s; next 10 work completes in 2s active time => rate stays 5/s (uncorrupted by the 60s pause!).
    eta.setPaused(false, 64_000);
    eta.record(30, 70, 66_000);
    expect(eta.estimateMs(66_000)).toBeCloseTo(14_000, -1);
  });

  // Detects: continuous-time EWMA adapting smoothly when media-heavy messages slow throughput down.
  it('adapts smoothly to throughput shifts and resets cleanly when work restarts', () => {
    const eta = new EtaEstimator({ minSamples: 2, minActiveMs: 2_000, tauMs: 10_000 });
    eta.record(0, 100, 0);
    eta.record(20, 80, 2_000); // 10 work/s
    eta.record(40, 60, 4_000); // 10 work/s
    const fastEta = eta.estimateMs(4_000)!;
    expect(fastEta).toBeCloseTo(6_000, -1);

    // Next 10 work takes 10s (1 work/s): smoothed rate drops so ETA increases significantly.
    eta.record(50, 50, 14_000);
    const slowerEta = eta.estimateMs(14_000)!;
    expect(slowerEta).toBeGreaterThan(10_000);

    // Resetting (or completedWork decreasing on retry) clears warm-up cleanly.
    eta.record(0, 50, 20_000);
    expect(eta.estimateMs(20_000)).toBeNull();
  });
});

describe('domain work weighting', () => {
  it('weights Saved Messages by message overhead plus media bytes', () => {
    const messages: SavedMessage[] = [
      { id: 1, date: 100, kind: 'text', body: 'hi', styles: [] },
      {
        id: 2,
        date: 200,
        kind: 'photo',
        body: '',
        styles: [],
        media: {
          file: { run: 1, fileId: 1, remoteId: 'r1' },
          size: SAVED_BYTES_PER_MESSAGE_UNIT * 4,
          contentType: 'image/jpeg',
        },
      },
      { id: 3, date: 300, kind: 'text', body: 'bye', styles: [] },
    ];
    expect(savedMessageWork(messages[0])).toBe(1);
    expect(savedMessageWork(messages[1])).toBe(5);
    expect(savedWorkProgress(messages, null)).toEqual({ completedWork: 0, remainingWork: 7 });
    expect(savedWorkProgress(messages, 1)).toEqual({ completedWork: 1, remainingWork: 6 });
    expect(savedWorkProgress(messages, 2)).toEqual({ completedWork: 6, remainingWork: 1 });
  });

  it('weights Sticker packs by sticker count, discounts index copies, and excludes pre-existing and failed packs', () => {
    const entry = (
      setId: string,
      stickers: number,
      state: PackEntry['state'],
      progress: PackEntry['progress'] = null,
    ) =>
      ({
        pack: { setId, title: setId, stickers: Array.from({ length: stickers }) },
        state,
        progress,
      }) as unknown as PackEntry;

    const existing = entry('pre', 20, 'in-signal');
    const fromIndex = entry('idx', 40, 'available');
    const uploading = entry('up', 20, 'uploading', { done: 10, total: 20 });
    const failed = entry('bad', 30, 'failed');

    const progress = stickerWorkProgress({
      selected: [existing, fromIndex, uploading, failed],
      wasAlreadyInSignal: (e) => e === existing,
      wasOnSignal: () => false,
    });
    // existing & failed ignored; fromIndex weight = 40 * 0.25 = 10 (0 done);
    // uploading weight = 20, fraction = 0.65 + 0.30 * 0.5 = 0.80 => 16 done, 4 remaining.
    expect(progress.completedWork).toBeCloseTo(16, 5);
    expect(progress.remainingWork).toBeCloseTo(14, 5);
  });
});
