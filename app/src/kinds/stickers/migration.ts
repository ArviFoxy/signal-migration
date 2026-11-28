// The sticker pack migration, in the order of the wizard:
// 1. readTelegram: the user's installed packs in Telegram order. Then, while the user chooses packs,
//    lookUpInIndex finds which are already on Signal and loadPreviews loads up to four preview images per pack.
// 2. readSignal: which packs the Signal account already has.
// 3. run: installs the packs someone already uploaded, then takes the rest pack by pack: download from Telegram,
//    convert, upload to Signal, add to the index, install. Signal's upload limit sets the pace (50 at once, then one
//    every 72 minutes by default), so only the pack being uploaded and the next one are held in memory; the next is
//    downloaded and converted while waiting for the limit.
//
// Minimal metadata (pending uploaded pack IDs/keys, upload cooldown, and index/install status) is persisted between
// visits so closing and reopening the tab never loses an upload quota slot, re-uploads an unlisted pack, or hits
// Signal's upload limit early. Everything else is recomputed from Telegram, the sticker pack index, and Signal.
// The services it uses (clock, conversion, index) are passed in, so that tests can run it against simulations.

import { sameBytes, toHex } from '../../core/bytes';
import type { Clock } from '../../core/clock';
import { errorMessage } from '../../core/errors';
import type { StoredStickerPack } from '../../signal/storage';
import type { SignalAccount } from '../../signal/transport';
import type { ConvertedSticker, ConvertSticker } from './convert';
import { DownloadStalledError } from '../../telegram/download';
import { contentPackKey, type PackIdentity, packIdentity } from './identity';
import { assignPositions, insertPacks } from './order';
import type { PictureComparison } from './compare-pack';
import type { PackIndex } from './pack-index';
import type { TelegramPack, TelegramSource } from './telegram-packs';
import { MAX_STICKERS, RateLimitedError, type StickerFile, uploadStickerPack } from './upload';

/** A sticker pack this browser uploaded to Signal CDN, kept until listed in the index and installed in Signal storage. */
export type PendingUploadedPack = {
  /** Telegram sticker set ID (`entry.pack.setId`). */
  setId: string;
  /** Signal pack ID returned by `uploadStickerPack`. */
  packId: Uint8Array;
  /** Deterministic content pack key (`contentPackKey`). */
  packKey: Uint8Array;
  /** True once `PackIndex.add` accepted the entry. */
  listed: boolean;
};

/** Signal sticker upload rate-limit state scoped to one Signal account (`aci`). */
export type UploadLimitState = {
  aci: string;
  /** When the next upload is allowed (ms since 1970), or null once the cooldown elapsed. */
  allowedAt: number | null;
  /** Observed interval between uploads (ms) once Signal's limit was reached. */
  intervalMs: number;
};

/** Minimal sticker-migration progress kept across tab closes (IDs, timestamps, counts — no user content). */
export type StickerRunProgress = {
  pendingPacks: PendingUploadedPack[];
  uploadLimit: UploadLimitState | null;
  installedFromIndex: string[];
  uploadedPacks: string[];
  addedToIndex: number;
};

export const EMPTY_STICKER_PROGRESS: StickerRunProgress = {
  pendingPacks: [],
  uploadLimit: null,
  installedFromIndex: [],
  uploadedPacks: [],
  addedToIndex: 0,
};

export type PackState =
  /** Looking the pack up in the index. */
  | 'checking'
  /** Installed in the user's Signal. */
  | 'in-signal'
  /**
   * The index lists a copy of it on Signal. The copy is installed only after the pack's stickers were downloaded
   * and the copy was compared with them; when no listed copy passes, the pack is uploaded.
   */
  | 'available'
  | 'to-upload'
  | 'downloading'
  /** Comparing a copy on Signal that someone else uploaded with the pack's stickers. */
  | 'comparing'
  | 'converting'
  | 'uploading'
  | 'installing'
  | 'failed';

/** How converting a pack changed its stickers, for showing what was reduced to fit Signal's limits. */
export type ConversionSummary = {
  animated: number;
  smallestSize: number | null;
  lowestFrameRate: number | null;
  highestSourceFrameRate: number | null;
  reencoded: number;
};

export type PackEntry = {
  pack: TelegramPack;
  /** The pack's place in the user's Telegram order. */
  rank: number;
  identity: PackIdentity;
  selected: boolean;
  state: PackState;
  packId: Uint8Array | null;
  /**
   * The pack's key in Signal, once known: from the account's storage when installed, or computed from the
   * downloaded stickers (identity.ts contentPackKey).
   */
  packKey: Uint8Array | null;
  /** Up to four preview images for the pack list. */
  thumbnails: { data: Uint8Array; mimeType: string }[];
  /** Whether the pack's stickers are downloaded and converted, ready to upload. */
  prepared: boolean;
  progress: { done: number; total: number } | null;
  conversion: ConversionSummary | null;
  error: string | null;
};

export type RunPhase = 'idle' | 'running' | 'done' | 'stopped';

/** The services the migration uses besides Telegram and Signal. */
export type MigrationServices = {
  clock: Clock;
  convert: ConvertSticker;
  index: PackIndex;
  /** Compares a converted sticker on Signal with the Telegram file, for copies that others uploaded. */
  pictures: PictureComparison;
};

/**
 * Signal-Server's default limit on sticker pack uploads per account (RateLimiters.java): 50 at once, then one every
 * 72 minutes. Used only for estimates; the actual waits follow the Retry-After that Signal's server answers with.
 */
export const UPLOAD_BURST = 50;
/** How many installed packs are told to the other devices in one go, during the migration. */
const ANNOUNCE_BATCH = 10;
export const UPLOAD_INTERVAL_MS = 72 * 60_000;

const THUMBNAILS_PER_PACK = 4;
const CONCURRENT_VERIFICATIONS = 6;
const CONCURRENT_DOWNLOADS = 4;
const CONCURRENT_CONVERSIONS = 2;
/** How long to wait when the index server limits this address. */
const INDEX_BUSY_WAIT_MS = 60_000;
const INDEX_ATTEMPTS = 10;
const STORAGE_WRITE_ATTEMPTS = 5;

/** Signal's display order: by position, then by pack ID as a hex string. */
function signalOrder(a: StoredStickerPack, b: StoredStickerPack): number {
  return a.position - b.position || (toHex(a.packId) < toHex(b.packId) ? -1 : 1);
}

/**
 * `work`, or an AbortError as soon as `cancel` fires. The work itself is not stopped: a request already sent finishes
 * on its own, and its result is no longer awaited.
 */
function untilCancelled<T>(work: Promise<T>, cancel: AbortSignal): Promise<T> {
  if (cancel.aborted) return Promise.reject(cancel.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(cancel.reason);
    cancel.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => cancel.removeEventListener('abort', onAbort));
  });
}

async function forEachConcurrently<T>(
  items: T[],
  limit: number,
  action: (item: T) => Promise<void>,
  cancel?: AbortSignal,
): Promise<void> {
  let next = 0;
  const work = async () => {
    while (next < items.length) {
      cancel?.throwIfAborted();
      await action(items[next++]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, work));
}

function summarize(converted: ConvertedSticker[]): ConversionSummary {
  const animations = converted.flatMap((sticker) => (sticker.animation ? [sticker.animation] : []));
  const minimum = (values: number[]) => (values.length > 0 ? Math.min(...values) : null);
  const sourceRates = animations.flatMap((animation) =>
    animation.sourceFrameRate === null ? [] : [animation.sourceFrameRate],
  );
  return {
    animated: animations.length,
    smallestSize: minimum(animations.map((animation) => animation.size)),
    lowestFrameRate: minimum(animations.map((animation) => animation.frameRate)),
    highestSourceFrameRate: sourceRates.length > 0 ? Math.max(...sourceRates) : null,
    reencoded: converted.filter((sticker) => sticker.reencoded).length,
  };
}

/** The estimated wait for `uploads` pack uploads under Signal's default limit, from a full allowance. */
export function estimatedUploadWaitMs(uploads: number): number {
  return Math.max(0, uploads - UPLOAD_BURST) * UPLOAD_INTERVAL_MS;
}

/** Relative work weight of a pack already uploaded by someone else (compare + install) vs. a full upload. */
const INDEX_PACK_WEIGHT_FACTOR = 0.25;

function packProgressFraction(entry: PackEntry): number {
  const frac =
    entry.progress && entry.progress.total > 0
      ? Math.min(1, Math.max(0, entry.progress.done / entry.progress.total))
      : 0;
  switch (entry.state) {
    case 'in-signal':
      return 1;
    case 'checking':
      return 0.02;
    case 'downloading':
      return 0.05 + 0.25 * frac;
    case 'comparing':
      return 0.3 + 0.6 * frac;
    case 'converting':
      return 0.3 + 0.35 * frac;
    case 'uploading':
      return 0.65 + 0.3 * frac;
    case 'installing':
      return 0.96;
    case 'available':
    case 'to-upload':
    case 'failed':
      return 0;
  }
}

/**
 * Weighted completed and remaining work for selected sticker packs in `migration`, for ETA estimation.
 * Packs already in Signal before the run and failed packs add zero remaining work and never inflate throughput.
 */
export function stickerWorkProgress(
  migration: Pick<StickerMigration, 'selected' | 'wasOnSignal' | 'wasAlreadyInSignal'>,
): { completedWork: number; remainingWork: number } {
  let completedWork = 0;
  let remainingWork = 0;
  for (const entry of migration.selected) {
    if (migration.wasAlreadyInSignal(entry) || entry.state === 'failed') continue;
    const stickers = Math.max(1, entry.pack.stickers.length);
    const weight =
      entry.state === 'available' || migration.wasOnSignal(entry)
        ? Math.max(1, stickers * INDEX_PACK_WEIGHT_FACTOR)
        : stickers;
    const done = weight * packProgressFraction(entry);
    completedWork += done;
    remainingWork += weight - done;
  }
  return { completedWork, remainingWork };
}

class IndexUnavailableError extends Error {
  constructor() {
    super('the sticker pack index kept limiting requests from this address; try again later');
  }
}

/** Internal signal that a persisted upload cooldown is still active before calling `uploadStickerPack`. */
class CooldownActiveError extends Error {}

export class StickerMigration extends EventTarget {
  entries: PackEntry[] = [];
  readProgress: { done: number; total: number } | null = null;
  phase: RunPhase = 'idle';
  /** Every pack was looked up in the index (lookUpInIndex finished). */
  lookedUp = false;
  /** The Signal account whose installed packs were last read (readSignal). */
  signalReadFrom: SignalAccount | null = null;
  stopReason: string | null = null;
  /** While waiting for Signal's upload limit: when the next upload is allowed (ms since the epoch). */
  uploadAllowedAt: number | null = null;
  /**
   * The time between uploads under Signal's limit: the wait Signal reported when the limit was first reached, when
   * the allowance had just run out; Signal-Server's default until then.
   */
  uploadIntervalMs = UPLOAD_INTERVAL_MS;
  #limitReached = false;
  /** Why telling the account's other devices about installed packs failed, until it works. */
  announceError: string | null = null;
  /** Installed packs that the account's other devices were not told about yet. */
  #unannounced = new Set<PackEntry>();
  /** Packs uploaded, packs added to the index and packs installed during this visit. */
  uploaded = 0;
  addedToIndex = 0;
  installed = 0;
  #services: MigrationServices;
  #converted = new Map<PackEntry, StickerFile[]>();
  /** Downloaded sticker files, waiting to be converted. */
  #originals = new Map<PackEntry, Uint8Array[]>();
  /**
   * Packs whose copy on Signal (`packId`) was chosen in this visit: a copy that someone else uploaded and that was
   * compared with the pack, or the copy this page uploaded. When a later step fails, the next attempt goes on from
   * the chosen copy and uploads nothing again.
   */
  #copyChosen = new Set<PackEntry>();
  /** Packs this page uploaded in this visit that the index does not list yet. */
  #notListed = new Set<PackEntry>();
  /** Packs uploaded by this browser that are not yet installed in Signal storage, persisted across closes. */
  #pendingPacks = new Map<string, PendingUploadedPack>();
  /** Packs uploaded by this migration (including across tab closes). */
  #uploadedPacks = new Set<PackEntry>();
  /** Packs already installed in the user's Signal before this migration started. */
  #alreadyInSignal = new Set<PackEntry>();
  /** Signal account ACI from the last `readSignal`, used to scope persisted upload cooldowns. */
  #signalAci: string | null = null;
  /** Cooldown restored from IndexedDB, applied once `readSignal` confirms the Signal account ACI. */
  #restoredUploadLimit: UploadLimitState | null = null;
  #lookup: Promise<void> | null = null;
  #previewStop: AbortController | null = null;
  /** The packs each run set out to install from the index, and to upload; for progress across runs of a visit. */
  #plannedInstalls = new Set<PackEntry>();
  #plannedUploads = new Set<PackEntry>();

  constructor(services: MigrationServices) {
    super();
    this.#services = services;
  }

  #changed(): void {
    this.dispatchEvent(new Event('change'));
  }

  get selected(): PackEntry[] {
    return this.entries.filter((entry) => entry.selected);
  }

  /** Packs to install that someone already uploaded: how many are in Signal now, of how many. */
  get installProgress(): { done: number; total: number } {
    const planned = [...this.#plannedInstalls];
    return { done: planned.filter((entry) => entry.state === 'in-signal').length, total: planned.length };
  }

  /** Whether the pack was on Signal already when the migration started (installed, not uploaded). */
  wasOnSignal(entry: PackEntry): boolean {
    return this.#plannedInstalls.has(entry);
  }

  /** Whether the pack was already installed in the user's Signal before this migration started. */
  wasAlreadyInSignal(entry: PackEntry): boolean {
    return this.#alreadyInSignal.has(entry);
  }

  /** Restores minimal persisted progress (pending uploads, cooldown, status sets) after reading Telegram packs. */
  restoreProgress(progress: StickerRunProgress): void {
    const bySetId = new Map(this.entries.map((entry) => [entry.pack.setId, entry]));
    for (const pending of progress.pendingPacks) {
      const entry = bySetId.get(pending.setId);
      if (!entry) continue;
      entry.packId = pending.packId.slice();
      entry.packKey = pending.packKey.slice();
      this.#copyChosen.add(entry);
      this.#uploadedPacks.add(entry);
      if (!pending.listed) this.#notListed.add(entry);
      this.#pendingPacks.set(entry.pack.setId, {
        setId: pending.setId,
        packId: pending.packId.slice(),
        packKey: pending.packKey.slice(),
        listed: pending.listed,
      });
    }
    for (const setId of progress.installedFromIndex) {
      const entry = bySetId.get(setId);
      if (entry && !this.#pendingPacks.has(setId)) this.#plannedInstalls.add(entry);
    }
    for (const setId of progress.uploadedPacks) {
      const entry = bySetId.get(setId);
      if (entry) this.#uploadedPacks.add(entry);
    }
    this.addedToIndex = Math.max(this.addedToIndex, progress.addedToIndex);
    this.#restoredUploadLimit = progress.uploadLimit ? { ...progress.uploadLimit } : null;
  }

  /** Returns an immutable snapshot of minimal sticker progress to persist in IndexedDB. */
  snapshotProgress(): StickerRunProgress {
    const now = this.#services.clock.now();
    const allowedAt = this.uploadAllowedAt !== null && this.uploadAllowedAt > now ? this.uploadAllowedAt : null;
    const uploadLimit: UploadLimitState | null = this.#signalAci
      ? allowedAt !== null || this.#limitReached
        ? { aci: this.#signalAci, allowedAt, intervalMs: this.uploadIntervalMs }
        : null
      : this.#restoredUploadLimit
        ? { ...this.#restoredUploadLimit }
        : null;
    return {
      pendingPacks: [...this.#pendingPacks.values()].map((pack) => ({
        setId: pack.setId,
        packId: pack.packId.slice(),
        packKey: pack.packKey.slice(),
        listed: pack.listed,
      })),
      uploadLimit,
      installedFromIndex: [...this.#plannedInstalls]
        .filter((entry) => entry.state === 'in-signal')
        .map((entry) => entry.pack.setId),
      uploadedPacks: [...this.#uploadedPacks].map((entry) => entry.pack.setId),
      addedToIndex: this.addedToIndex,
    };
  }

  /** The pack the migration is working on or waiting with: the first selected one not yet in Signal or failed. */
  get current(): PackEntry | null {
    return this.selected.find((entry) => entry.state !== 'in-signal' && entry.state !== 'failed') ?? null;
  }

  /** Packs to upload, in the order they are uploaded. */
  get uploadQueue(): PackEntry[] {
    return [...this.#plannedUploads];
  }

  get uploadProgress(): { done: number; total: number } {
    const planned = this.uploadQueue;
    return { done: planned.filter((entry) => entry.state === 'in-signal').length, total: planned.length };
  }

  /** Reads the list of installed Telegram packs. Their states stay "checking" until lookUpInIndex. */
  async readTelegram(telegram: TelegramSource, cancel?: AbortSignal): Promise<void> {
    const packs = await telegram.readPacks((done, total) => {
      if (cancel?.aborted) return;
      this.readProgress = { done, total };
      this.#changed();
    }, cancel);
    cancel?.throwIfAborted();
    this.entries = await Promise.all(
      packs.map(async (pack, rank) => ({
        pack,
        rank,
        identity: await packIdentity({
          title: pack.title,
          stickers: pack.stickers.map(({ uniqueId, emoji }) => ({ uniqueId, emoji })),
        }),
        selected: pack.stickers.length > 0 && pack.stickers.length <= MAX_STICKERS,
        state: 'checking' as PackState,
        packId: null,
        packKey: null,
        thumbnails: [],
        prepared: false,
        progress: null,
        conversion: null,
        error: null,
      })),
    );
    cancel?.throwIfAborted();
    this.#changed();
  }

  /** Looks every pack up in the index: "available" when someone uploaded it, "to-upload" otherwise. Runs once. */
  lookUpInIndex(cancel?: AbortSignal): Promise<void> {
    this.#lookup ??= (async () => {
      await this.#services.index.refresh(cancel);
      cancel?.throwIfAborted();
      for (const entry of this.entries) {
        entry.state = this.#services.index.candidates(entry.identity.lookupKey).length > 0 ? 'available' : 'to-upload';
      }
      this.lookedUp = true;
      this.#changed();
    })();
    this.#lookup.catch(() => (this.#lookup = null));
    return this.#lookup;
  }

  /**
   * Loads up to four preview images per pack, in Telegram order, until cancelled or stopPreviews. A preview that
   * fails to load is left out; the pack shows placeholders instead.
   */
  async loadPreviews(telegram: TelegramSource, cancel?: AbortSignal): Promise<void> {
    const controller = new AbortController();
    this.#previewStop?.abort();
    this.#previewStop = controller;
    const onOuterAbort = () => controller.abort(cancel?.reason);
    if (cancel?.aborted) controller.abort(cancel.reason);
    else cancel?.addEventListener('abort', onOuterAbort, { once: true });
    const signal = controller.signal;
    try {
      await forEachConcurrently(
        this.entries,
        CONCURRENT_DOWNLOADS,
        async (entry) => {
          if (signal.aborted || entry.thumbnails.length > 0) return;
          const previews = entry.pack.stickers
            .flatMap((sticker) => (sticker.thumbnail ? [sticker.thumbnail] : []))
            .slice(0, THUMBNAILS_PER_PACK);
          try {
            const loaded = await Promise.all(
              previews.map(async (thumbnail) => ({
                data: await telegram.readFile(thumbnail.fileId, signal),
                mimeType: thumbnail.mimeType,
              })),
            );
            if (signal.aborted) return;
            entry.thumbnails = loaded;
          } catch {
            if (signal.aborted) return;
            entry.thumbnails = [];
          }
          this.#changed();
        },
        signal,
      ).catch(() => undefined);
    } finally {
      cancel?.removeEventListener('abort', onOuterAbort);
      if (this.#previewStop === controller) this.#previewStop = null;
    }
  }

  /** Stops the currently running preview load; later calls to loadPreviews can start fresh. */
  stopPreviews(): void {
    this.#previewStop?.abort();
  }

  /**
   * Marks the packs the Signal account already has installed: an installed pack that the index lists for a Telegram
   * pack, and whose manifest, decrypted with the key in the account, has that pack's title and its stickers' emoji
   * in order. Anyone can add an index entry, so the entry alone does not show that the installed pack is this one.
   */
  async readSignal(signal: SignalAccount, cancel?: AbortSignal, aci?: string): Promise<void> {
    cancel?.throwIfAborted();
    const switchedAccount = this.#signalAci !== null && aci !== undefined && this.#signalAci !== aci;
    if (this.signalReadFrom !== null && this.signalReadFrom !== signal) {
      this.#unannounced.clear();
      this.#copyChosen.clear();
      this.#notListed.clear();
      this.announceError = null;
      if (switchedAccount) {
        this.uploadAllowedAt = null;
        this.uploadIntervalMs = UPLOAD_INTERVAL_MS;
        this.#limitReached = false;
        this.#restoredUploadLimit = null;
        this.#plannedInstalls.clear();
        this.#uploadedPacks.clear();
      }
    }
    if (aci !== undefined && this.#restoredUploadLimit) {
      if (this.#restoredUploadLimit.aci === aci) {
        this.uploadIntervalMs = this.#restoredUploadLimit.intervalMs;
        this.#limitReached = true;
        this.uploadAllowedAt =
          this.#restoredUploadLimit.allowedAt !== null &&
          this.#restoredUploadLimit.allowedAt > this.#services.clock.now()
            ? this.#restoredUploadLimit.allowedAt
            : null;
      }
      this.#restoredUploadLimit = null;
    }
    const { packs } = await (await signal.storage()).readStickerPacks();
    cancel?.throwIfAborted();
    const { index } = this.#services;
    this.#alreadyInSignal.clear();
    for (const entry of this.entries) {
      if (entry.state === 'in-signal') {
        const fallback: PackState = index.candidates(entry.identity.lookupKey).length > 0 ? 'available' : 'to-upload';
        Object.assign(entry, { state: fallback, packId: null, packKey: null, error: null });
      }
    }
    await forEachConcurrently(
      this.entries,
      CONCURRENT_VERIFICATIONS,
      async (entry) => {
        cancel?.throwIfAborted();
        const pending = this.#pendingPacks.get(entry.pack.setId);
        if (pending) {
          const alreadyInstalled = packs.find(
            (stored) => sameBytes(stored.packId, pending.packId) && sameBytes(stored.packKey, pending.packKey),
          );
          if (alreadyInstalled) {
            Object.assign(entry, {
              state: 'in-signal',
              packId: alreadyInstalled.packId,
              packKey: alreadyInstalled.packKey,
              error: null,
            });
            this.#pendingPacks.delete(entry.pack.setId);
            this.#notListed.delete(entry);
            return;
          }
        }
        const candidates = new Set(index.candidates(entry.identity.lookupKey).map(toHex));
        for (const stored of packs.filter((pack) => candidates.has(toHex(pack.packId)))) {
          const manifest = await index.manifest(stored.packId, stored.packKey, cancel);
          cancel?.throwIfAborted();
          const stickers = entry.pack.stickers;
          if (
            manifest?.title === entry.pack.title &&
            manifest.stickers.length === stickers.length &&
            manifest.stickers.every((sticker, i) => sticker.emoji === stickers[i].emoji)
          ) {
            Object.assign(entry, { state: 'in-signal', packId: stored.packId, packKey: stored.packKey, error: null });
            this.#pendingPacks.delete(entry.pack.setId);
            this.#notListed.delete(entry);
            if (!this.#plannedInstalls.has(entry) && !this.#uploadedPacks.has(entry)) this.#alreadyInSignal.add(entry);
            return;
          }
        }
        if (pending) {
          entry.packId = pending.packId.slice();
          entry.packKey = pending.packKey.slice();
          this.#copyChosen.add(entry);
          if (!pending.listed) this.#notListed.add(entry);
        }
      },
      cancel,
    );
    cancel?.throwIfAborted();
    if (aci !== undefined) this.#signalAci = aci;
    this.signalReadFrom = signal;
    this.#changed();
  }

  setSelected(entry: PackEntry, selected: boolean): void {
    entry.selected = selected && entry.pack.stickers.length > 0 && entry.pack.stickers.length <= MAX_STICKERS;
    if (!entry.selected) {
      this.#originals.delete(entry);
      this.#converted.delete(entry);
      entry.prepared = false;
    }
    this.#changed();
  }

  /** How many installed packs the account's other devices were not told about yet. */
  get unannounced(): number {
    return this.#unannounced.size;
  }

  /**
   * Tells the account's other devices about installed packs (SignalAccount.announceStickerPacks), so that they
   * show them. Packs are told in batches, to stay within Signal's rate limit for messages: `force` sends whatever
   * is waiting, otherwise a batch goes once it holds ANNOUNCE_BATCH packs. A failure keeps the packs waiting.
   */
  async #announce(signal: SignalAccount, installed: PackEntry[], force: boolean, cancel?: AbortSignal): Promise<void> {
    for (const entry of installed) if (entry.packId) this.#unannounced.add(entry);
    if (this.#unannounced.size === 0 || (!force && this.#unannounced.size < ANNOUNCE_BATCH)) return;
    const batch = [...this.#unannounced];
    try {
      await signal.announceStickerPacks(
        batch.map((entry) => ({ packId: entry.packId!, packKey: entry.packKey! })),
        cancel,
      );
      for (const entry of batch) this.#unannounced.delete(entry);
      this.announceError = null;
    } catch (error) {
      if (cancel?.aborted) throw error;
      this.announceError = errorMessage(error);
    }
    this.#changed();
  }

  /** Puts the packs that failed back in line, for the next run. */
  retryFailed(): void {
    this.announceError = null;
    for (const entry of this.selected) {
      if (entry.state === 'failed') {
        Object.assign(entry, {
          state: this.#plannedInstalls.has(entry) ? 'available' : 'to-upload',
          error: null,
          progress: null,
        });
      }
    }
    this.#changed();
  }

  /**
   * Installs packs into the Signal account's storage service, each at its place in the order (order.ts). Other
   * devices can change the storage meanwhile; the write then fails with a conflict and is computed again.
   * A record left by uninstalling the same pack earlier is replaced rather than kept beside the new one.
   */
  async #install(signal: SignalAccount, adding: PackEntry[], cancel: AbortSignal): Promise<void> {
    const rankByKey = new Map(
      this.entries.flatMap((entry) => (entry.packKey ? [[toHex(entry.packKey), entry.rank] as const] : [])),
    );
    for (let attempt = 0; attempt < STORAGE_WRITE_ATTEMPTS; attempt++) {
      cancel.throwIfAborted();
      const storage = await signal.storage();
      cancel.throwIfAborted();
      const snapshot = await storage.readStickerPacks();
      cancel.throwIfAborted();
      const installed = new Set(snapshot.packs.map((stored) => toHex(stored.packKey)));
      const missing = adding.filter((entry) => !installed.has(toHex(entry.packKey!)));
      if (missing.length === 0) {
        for (const entry of adding) {
          Object.assign(entry, { state: 'in-signal', progress: null, error: null });
          if (entry.packId) this.#unannounced.add(entry);
        }
        return;
      }
      type Placed = { stored: StoredStickerPack } | { entry: PackEntry };
      const existing = [...snapshot.packs]
        .sort(signalOrder)
        .map((stored) => ({ item: { stored } as Placed, rank: rankByKey.get(toHex(stored.packKey)) ?? null }));
      const order = insertPacks(
        existing,
        missing.map((entry) => ({ item: { entry } as Placed, rank: entry.rank })),
      );
      const positions = assignPositions(order.map((placed) => ('stored' in placed ? placed.stored.position : null)));
      const writes = order.flatMap((placed, i) => {
        if ('entry' in placed) {
          const packId = placed.entry.packId!;
          const removed = snapshot.removed.find((record) => sameBytes(record.packId, packId));
          return [{ packId, packKey: placed.entry.packKey!, position: positions[i], replaces: removed?.recordId }];
        }
        const { stored } = placed;
        return stored.position === positions[i]
          ? []
          : [{ packId: stored.packId, packKey: stored.packKey, position: positions[i], replaces: stored.recordId }];
      });
      if (await storage.writeStickerPacks(snapshot, writes)) {
        this.installed += missing.length;
        for (const entry of adding) {
          Object.assign(entry, { state: 'in-signal', progress: null, error: null });
          if (entry.packId) this.#unannounced.add(entry);
        }
        return;
      }
    }
    throw new Error('the Signal account kept changing while installing packs; try again');
  }

  async #addToIndex(entry: PackEntry, cancel: AbortSignal): Promise<void> {
    for (let attempt = 0; attempt < INDEX_ATTEMPTS; attempt++) {
      cancel.throwIfAborted();
      if ((await this.#services.index.add(entry.identity.lookupKey, entry.packId!)) === 'added') {
        this.addedToIndex++;
        return;
      }
      await untilCancelled(this.#services.clock.sleep(INDEX_BUSY_WAIT_MS), cancel);
    }
    throw new IndexUnavailableError();
  }

  /**
   * Downloads a pack's stickers from Telegram and computes its pack key from them. The files wait in memory for
   * the conversion.
   */
  async #download(telegram: TelegramSource, entry: PackEntry, cancel: AbortSignal): Promise<void> {
    if (this.#originals.has(entry) || this.#converted.has(entry)) return;
    cancel.throwIfAborted();
    const stickers = entry.pack.stickers;
    let done = 0;
    Object.assign(entry, { state: 'downloading', progress: { done, total: stickers.length } });
    this.#changed();
    const files: Uint8Array[] = new Array(stickers.length);
    try {
      await forEachConcurrently(
        stickers.map((_, i) => i),
        CONCURRENT_DOWNLOADS,
        async (i) => {
          files[i] = await telegram.readFile(stickers[i].fileId, cancel).catch((error: unknown) => {
            if (!(error instanceof DownloadStalledError)) throw error;
            throw new Error(`sticker ${i + 1}: ${error.message}`, { cause: error });
          });
          cancel.throwIfAborted();
          entry.progress = { done: ++done, total: stickers.length };
          this.#changed();
        },
        cancel,
      );
    } catch (error) {
      if (cancel.aborted) throw error;
      if ((error as Error).cause instanceof DownloadStalledError) throw error;
      throw new Error(`downloading from Telegram failed: ${errorMessage(error)}`);
    }
    cancel.throwIfAborted();
    const packKey = await contentPackKey({
      title: entry.pack.title,
      stickers: files.map((file, i) => ({ file, emoji: stickers[i].emoji })),
    });
    cancel.throwIfAborted();
    entry.packKey = packKey;
    this.#originals.set(entry, files);
  }

  /** Downloads a pack's stickers and converts them; the result waits in memory for the upload. */
  async #prepare(telegram: TelegramSource, entry: PackEntry, cancel: AbortSignal): Promise<void> {
    if (this.#converted.has(entry)) return;
    cancel.throwIfAborted();
    await this.#download(telegram, entry, cancel);
    cancel.throwIfAborted();
    const stickers = entry.pack.stickers;
    const step = async <T>(
      state: PackState,
      work: (index: number) => Promise<T>,
      concurrency: number,
    ): Promise<T[]> => {
      const results: T[] = new Array(stickers.length);
      let done = 0;
      Object.assign(entry, { state, progress: { done, total: stickers.length } });
      this.#changed();
      await forEachConcurrently(
        stickers.map((_, i) => i),
        concurrency,
        async (i) => {
          results[i] = await work(i);
          cancel.throwIfAborted();
          entry.progress = { done: ++done, total: stickers.length };
          this.#changed();
        },
        cancel,
      );
      return results;
    };
    const files = this.#originals.get(entry)!;
    const converted = await step(
      'converting',
      (i) =>
        this.#services.convert(files[i], stickers[i].format).catch((error: unknown) => {
          if (cancel.aborted) throw error;
          throw new Error(`sticker ${i + 1} (${stickers[i].format}): ${errorMessage(error)}`);
        }),
      CONCURRENT_CONVERSIONS,
    );
    cancel.throwIfAborted();
    entry.conversion = summarize(converted);
    this.#converted.set(
      entry,
      converted.map((sticker, i) => ({ image: sticker.image, emoji: stickers[i].emoji })),
    );
    Object.assign(entry, { prepared: true, progress: null });
    this.#changed();
  }

  /**
   * A copy of the pack that someone else uploaded and that this page compared with the downloaded stickers and
   * found faithful: its pack ID, or null. The index is read again first, for entries added since the last read.
   */
  async #faithfulCopy(entry: PackEntry, cancel: AbortSignal): Promise<Uint8Array | null> {
    cancel.throwIfAborted();
    const { index, pictures } = this.#services;
    Object.assign(entry, { state: 'checking', progress: null });
    this.#changed();
    await index.refresh(cancel);
    cancel.throwIfAborted();
    const stickers = entry.pack.stickers;
    const original = {
      title: entry.pack.title,
      stickers: this.#originals.get(entry)!.map((file, i) => ({
        file,
        emoji: stickers[i].emoji,
        format: stickers[i].format,
      })),
    };
    const pack = { lookupKey: entry.identity.lookupKey, packKey: entry.packKey!, original };
    try {
      const found = await index.findFaithful(
        pack,
        pictures,
        (done, total) => {
          if (cancel.aborted) return;
          Object.assign(entry, { state: 'comparing', progress: { done, total } });
          this.#changed();
        },
        cancel,
      );
      cancel.throwIfAborted();
      return found;
    } finally {
      if (!cancel.aborted) entry.progress = null;
    }
  }

  /**
   * Chooses the copy of a pack to install: a copy that someone else uploaded, after comparing it with the stickers
   * from Telegram, or else the page's own upload. The index is asked again right before the upload, for a copy
   * that someone uploaded meanwhile.
   */
  async #chooseCopy(
    signal: SignalAccount,
    telegram: TelegramSource,
    entry: PackEntry,
    cancel: AbortSignal,
    checkpoint?: () => Promise<void>,
  ): Promise<void> {
    // The pack key comes from the stickers themselves, and a copy is compared with them, so they are downloaded
    // before the index is asked.
    await this.#download(telegram, entry, cancel);
    entry.packId = await this.#faithfulCopy(entry, cancel);
    if (!entry.packId) {
      cancel.throwIfAborted();
      this.#plannedInstalls.delete(entry);
      this.#plannedUploads.add(entry);
      await this.#prepare(telegram, entry, cancel);
      entry.packId = await this.#faithfulCopy(entry, cancel);
    }
    let uploadedNow = false;
    if (!entry.packId) {
      cancel.throwIfAborted();
      if (this.uploadAllowedAt !== null && this.uploadAllowedAt > this.#services.clock.now()) {
        throw new CooldownActiveError();
      }
      entry.state = 'uploading';
      this.#changed();
      const content = { title: entry.pack.title, stickers: this.#converted.get(entry)! };
      entry.packId = await signal.withChat((chat) =>
        uploadStickerPack(
          chat,
          content,
          entry.packKey!,
          (done, total) => {
            if (cancel.aborted) return;
            entry.progress = { done, total };
            this.#changed();
          },
          signal.https,
          cancel,
        ),
      );
      uploadedNow = true;
      this.uploaded++;
      this.#uploadedPacks.add(entry);
      this.#notListed.add(entry);
      this.#pendingPacks.set(entry.pack.setId, {
        setId: entry.pack.setId,
        packId: entry.packId.slice(),
        packKey: entry.packKey!.slice(),
        listed: false,
      });
    } else if (this.#plannedUploads.delete(entry)) {
      // Uploaded by someone else while this page converted it: an install after all.
      this.#plannedInstalls.add(entry);
    }
    this.#copyChosen.add(entry);
    this.#converted.delete(entry);
    this.#originals.delete(entry);
    if (uploadedNow) {
      this.#changed();
      await checkpoint?.();
    }
  }

  /** Migrates one pack that is not installed: chooses its copy on Signal, lists an own upload, and installs it. */
  async #migrateOne(
    signal: SignalAccount,
    telegram: TelegramSource,
    entry: PackEntry,
    cancel: AbortSignal,
    checkpoint?: () => Promise<void>,
  ): Promise<void> {
    cancel.throwIfAborted();
    if (!this.#copyChosen.has(entry)) await this.#chooseCopy(signal, telegram, entry, cancel, checkpoint);
    cancel.throwIfAborted();
    if (this.#notListed.has(entry)) {
      await this.#addToIndex(entry, cancel);
      this.#notListed.delete(entry);
      const pending = this.#pendingPacks.get(entry.pack.setId);
      if (pending) pending.listed = true;
      this.#changed();
      await checkpoint?.();
    }
    cancel.throwIfAborted();
    entry.state = 'installing';
    this.#changed();
    await this.#install(signal, [entry], cancel);
    this.#pendingPacks.delete(entry.pack.setId);
    Object.assign(entry, { state: 'in-signal', progress: null, error: null });
    this.#changed();
    await checkpoint?.();
  }

  /**
   * Waits until `this.uploadAllowedAt`, pre-preparing the next upload when `entry` is already prepared (live 429 hit).
   * Preserves `this.uploadAllowedAt` if the wait ends early (tab closed, Back to start, PageClosed).
   */
  async #waitUploadCooldown(
    entry: PackEntry,
    queue: PackEntry[],
    telegram: TelegramSource,
    cancel: AbortSignal,
    checkpoint?: () => Promise<void>,
  ): Promise<void> {
    const { clock } = this.#services;
    const allowedAt = this.uploadAllowedAt!;
    const next = entry.prepared
      ? queue.find((other) => other !== entry && other.state === 'to-upload' && !other.prepared)
      : undefined;
    try {
      await untilCancelled(
        Promise.all([
          clock.sleep(Math.max(0, allowedAt - clock.now())),
          next &&
            this.#prepare(telegram, next, cancel).then(
              () => {
                if (cancel.aborted) return;
                next.state = 'to-upload';
                this.#changed();
              },
              () => {
                if (cancel.aborted) return;
                Object.assign(next, { state: 'to-upload', progress: null });
                this.#changed();
              },
            ),
        ]),
        cancel,
      );
    } finally {
      if (this.uploadAllowedAt !== null && clock.now() >= this.uploadAllowedAt) {
        this.uploadAllowedAt = null;
      }
      if (next && next.state !== 'to-upload' && next.state !== 'in-signal')
        Object.assign(next, { state: 'to-upload', progress: null });
      this.#changed();
    }
    if (!cancel.aborted) await checkpoint?.();
  }

  /**
   * Installs every selected pack: first already-uploaded pending packs, then those already uploaded by others, then
   * the rest pack by pack, reading their stickers from `telegram`.
   */
  async run(
    signal: SignalAccount,
    telegram: TelegramSource,
    cancel: AbortSignal = new AbortController().signal,
    checkpoint?: () => Promise<void>,
  ): Promise<void> {
    const { clock } = this.#services;
    Object.assign(this, { phase: 'running', stopReason: null });
    this.#changed();
    // Packs installed before this run (an earlier visit, or by the user) may not have reached the other devices.
    cancel.throwIfAborted();
    await this.#announce(
      signal,
      this.selected.filter((entry) => entry.state === 'in-signal'),
      false,
      cancel,
    );
    const selectedSet = new Set(this.selected);
    for (const entry of this.#plannedInstalls) {
      if (!selectedSet.has(entry) && entry.state !== 'in-signal') this.#plannedInstalls.delete(entry);
    }
    for (const entry of this.#plannedUploads) {
      if (!selectedSet.has(entry) && entry.state !== 'in-signal') this.#plannedUploads.delete(entry);
    }
    for (const entry of this.selected) {
      if (entry.state === 'available' && !this.#pendingPacks.has(entry.pack.setId)) this.#plannedInstalls.add(entry);
    }
    // Order: (1) already-uploaded pending packs (only need index/install), (2) packs with a listed copy (install
    // without upload quota), (3) packs to upload.
    const priority = (entry: PackEntry) => (this.#copyChosen.has(entry) ? 2 : entry.state === 'available' ? 1 : 0);
    const queue = this.selected
      .filter((entry) => entry.state === 'available' || entry.state === 'to-upload' || entry.state === 'failed')
      .sort((a, b) => priority(b) - priority(a));
    for (const entry of queue) {
      if (!this.#plannedInstalls.has(entry) || this.#pendingPacks.has(entry.pack.setId))
        this.#plannedUploads.add(entry);
    }
    this.#changed();
    while (queue.length > 0) {
      cancel.throwIfAborted();
      if (!signal.isLinked) break;
      const entry = queue.shift()!;
      entry.error = null;
      // If a persisted upload cooldown is still active and this pack needs an upload slot, wait it out before
      // downloading/converting or requesting an upload form from Signal.
      if (!this.#copyChosen.has(entry) && entry.state !== 'available' && this.uploadAllowedAt !== null) {
        if (this.uploadAllowedAt > clock.now()) {
          entry.state = 'to-upload';
          queue.unshift(entry);
          await this.#announce(signal, [], true, cancel);
          this.#changed();
          await checkpoint?.();
          await this.#waitUploadCooldown(entry, queue, telegram, cancel, checkpoint);
          continue;
        }
        this.uploadAllowedAt = null;
        this.#changed();
        await checkpoint?.();
      }
      try {
        await untilCancelled(this.#migrateOne(signal, telegram, entry, cancel, checkpoint), cancel);
        cancel.throwIfAborted();
        await this.#announce(signal, [entry], false, cancel);
      } catch (error) {
        // A cancelled run leaves the pack as it was; the next run takes it up again.
        if (cancel.aborted) {
          if (entry.state !== 'in-signal')
            Object.assign(entry, {
              state: this.#plannedInstalls.has(entry) ? 'available' : 'to-upload',
              progress: null,
            });
          throw error;
        }
        if (error instanceof CooldownActiveError) {
          entry.state = 'to-upload';
          queue.unshift(entry);
          await this.#announce(signal, [], true, cancel);
          this.#changed();
          await checkpoint?.();
          if (this.uploadAllowedAt !== null && this.uploadAllowedAt > clock.now()) {
            await this.#waitUploadCooldown(entry, queue, telegram, cancel, checkpoint);
          }
        } else if (error instanceof RateLimitedError) {
          entry.state = 'to-upload';
          queue.unshift(entry);
          const waitMs = (error.retryAfterSeconds ?? UPLOAD_INTERVAL_MS / 1000) * 1000;
          if (!this.#limitReached) this.uploadIntervalMs = waitMs;
          this.#limitReached = true;
          // The packs installed so far reach the phone before the wait.
          await this.#announce(signal, [], true, cancel);
          this.uploadAllowedAt = clock.now() + waitMs;
          this.#changed();
          await checkpoint?.();
          await this.#waitUploadCooldown(entry, queue, telegram, cancel, checkpoint);
        } else {
          this.#originals.delete(entry);
          this.#converted.delete(entry);
          Object.assign(entry, { state: 'failed', prepared: false, error: errorMessage(error), progress: null });
        }
      }
      this.#changed();
    }
    cancel.throwIfAborted();
    if (signal.isLinked) await this.#announce(signal, [], true, cancel);
    if (!signal.isLinked)
      Object.assign(this, { phase: 'stopped', stopReason: 'Signal was unlinked before the migration finished' });
    else this.phase = 'done';
    this.#changed();
  }
}
