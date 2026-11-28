// The saved messages step: a timeline histogram of Telegram's Saved Messages with an individual-day cutoff slider
// for choosing which messages are copied into Signal's Note to Self.
//
// What is copied is everything from a day on, because Signal's apps list a conversation in arrival order
// (kinds/saved/copy.ts). The cutoff starts at all messages (from === null).

import { html, nothing, svg } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { SavedState } from '../../../app/workflow';
import {
  LightElement,
  primaryButton,
  progressBar,
  secondaryButton,
  stepHeader,
  type StepPosition,
  stickyFooter,
} from '../../../ui/layout';
import { type LeftOut, leftOutFrom, mediaSummaryFrom, messagesToCopy } from '../copy';
import type { SavedMessage } from '../messages';
import {
  axisTicks,
  buildTimeline,
  dayOffsetForFrom,
  formatDay,
  formatMonthDay,
  fromForDayOffset,
  type LocalDay,
  localDayAt,
  localDayOf,
  presetsFor,
  type Timeline,
  UNIT_LABEL,
} from '../timeline';

// One screen in every state: the same title and description, with the progress of the reading where the timeline will be.
const TITLE = 'Saved Messages';
const DESCRIPTION = 'Select which messages to copy to Note to Self in Signal.';
const messages = (count: number) => `${count.toLocaleString('en')} message${count === 1 ? '' : 's'}`;

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

const CHART_HEIGHT = 136;
const PAD_X = 8;
const TOP_Y = 28;
const BASE_Y = 102;
const BAR_AREA = BASE_Y - TOP_Y;

let nextClipId = 0;

@customElement('saved-step')
export class SavedStep extends LightElement {
  @property({ attribute: false }) saved: SavedState = { kind: 'none' };
  /** The cutoff timestamp (seconds since 1970); null copies all messages. */
  @property({ attribute: false }) from: number | null = null;
  /** For the committed cutoff: how many messages are copied, how many carry media, and how many are left out. */
  @property({ attribute: false }) copy: {
    toCopy: number;
    withMedia: number;
    mediaBytes: number;
    leftOut: LeftOut;
  } | null = null;
  @property({ attribute: false }) position: StepPosition | null = null;

  /** Uncommitted day offset while the user is dragging the handle, so dragging does not spam storage writes. */
  @state() private draftDay: number | null = null;
  /** Measured width of the timeline stage in CSS pixels. */
  @state() private stageWidth = 640;

  readonly #clipPrefix = `saved-tl-${++nextClipId}`;
  #cachedMessages: readonly SavedMessage[] | null = null;
  #cachedTimeline: Timeline | null = null;
  #dragPointerId: number | null = null;
  #observer: ResizeObserver | null = null;
  #observedStage: Element | null = null;

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.#observer?.disconnect();
    this.#observer = null;
    this.#observedStage = null;
  }

  protected updated(): void {
    const stage = this.querySelector('[data-timeline-stage]');
    if (stage === this.#observedStage) return;
    this.#observer?.disconnect();
    this.#observedStage = stage;
    if (!stage) return;
    const width = Math.round(stage.getBoundingClientRect().width);
    if (width > 0 && Math.abs(width - this.stageWidth) >= 2) this.stageWidth = width;
    if (typeof ResizeObserver === 'undefined') return;
    this.#observer = new ResizeObserver(([entry]) => {
      const next = Math.round(entry.contentRect.width);
      if (next > 0 && Math.abs(next - this.stageWidth) >= 2) this.stageWidth = next;
    });
    this.#observer.observe(stage);
  }

  private timelineOf(all: readonly SavedMessage[]): Timeline {
    if (this.#cachedMessages !== all || !this.#cachedTimeline) {
      this.#cachedMessages = all;
      this.#cachedTimeline = buildTimeline(all);
    }
    return this.#cachedTimeline;
  }

  private dayFromPointer(timeline: Timeline, stage: Element, clientX: number): number {
    const rect = stage.getBoundingClientRect();
    const plotW = Math.max(1, rect.width - 2 * PAD_X);
    const fraction = Math.min(1, Math.max(0, (clientX - rect.left - PAD_X) / plotW));
    return Math.round(fraction * timeline.spanDays);
  }

  private commitDay(timeline: Timeline, dayOffset: number): void {
    const clamped = Math.min(timeline.spanDays, Math.max(0, dayOffset));
    this.draftDay = null;
    this.emit('copy-from', { from: fromForDayOffset(timeline, clamped) });
  }

  private footer(next: unknown) {
    return stickyFooter(
      html`<button type="button" class=${secondaryButton} @click=${() => this.emit('back')}>Back</button>${next}`,
    );
  }

  private reading(read: number) {
    const label = 'Reading your Saved Messages';
    return html`${stepHeader(this.position, TITLE, DESCRIPTION)}
      <div class="flex flex-col gap-1.5">
        <div class="flex justify-between gap-3 text-sm">
          <span class="font-semibold">${label}</span>
          <span class="flex-none whitespace-nowrap text-muted tabular-nums">${messages(read)} read</span>
        </div>
        <div class="animate-pulse">${progressBar(label, 1, 1)}</div>
      </div>
      ${this.footer(html`<button type="button" class=${primaryButton} disabled>Continue</button>`)}`;
  }

  private renderTimeline(timeline: Timeline, dayOffset: number, selectedTotal: number) {
    const width = Math.max(260, this.stageWidth);
    const plotW = width - 2 * PAD_X;
    const xOf = (offset: number) => PAD_X + (offset / timeline.spanDays) * plotW;
    const cutoffX = xOf(dayOffset);
    const isAll = dayOffset <= 0;
    const isNone = dayOffset >= timeline.spanDays;
    const cutoffText = isNone ? 'None' : formatDay(localDayAt(timeline, dayOffset));
    const presets = presetsFor(timeline);
    const ticks = axisTicks(timeline, plotW);

    const beforeId = `${this.#clipPrefix}-before`;
    const afterId = `${this.#clipPrefix}-after`;
    const midY = TOP_Y + BAR_AREA / 2;

    const bars = timeline.buckets
      .filter((bucket) => bucket.total > 0)
      .map((bucket) => {
        const rawX = xOf(bucket.startDay);
        const spanW = xOf(bucket.endDay) - rawX;
        const gap = spanW > 4 ? 1.5 : spanW > 2.5 ? 0.8 : 0;
        const barW = Math.max(2, spanW - gap);
        const barX = Math.min(PAD_X + plotW - barW, Math.max(PAD_X, rawX + (spanW - barW) / 2));
        const totalH = Math.max(2, (bucket.total / timeline.maxBucket) * BAR_AREA);
        const copyableH = (bucket.copyable / bucket.total) * totalH;
        const leftOutH = totalH - copyableH;
        return { x: barX, w: barW, totalH, copyableH, leftOutH };
      });

    // Clamp the floating date pill so it stays inside the chart width at both edges.
    const pillHalf = Math.max(36, cutoffText.length * 3.6 + 12);
    const pillX = Math.min(width - pillHalf, Math.max(pillHalf, cutoffX));

    return html`<section
      aria-label="Message timeline"
      class="flex flex-col gap-3 rounded-2xl bg-panel p-4 ring-1 ring-line ring-inset sm:p-5"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-col gap-0.5 text-sm sm:flex-row sm:flex-wrap sm:items-baseline sm:gap-1.5">
          <span class="flex items-baseline gap-1.5">
            ${
              isNone
                ? html`<span class="text-muted">Selection:</span><strong class="font-semibold text-ink">None</strong>`
                : html`<span class="text-muted">Copy from</span>
                    <strong class="font-semibold text-ink tabular-nums">${cutoffText}</strong>`
            }
          </span>
          <span aria-hidden="true" class="hidden text-muted sm:inline">·</span>
          <span class="text-muted tabular-nums">
            ${isAll ? `all ${messages(timeline.totalMessages)}` : `${selectedTotal.toLocaleString('en')} of ${messages(timeline.totalMessages)}`}
          </span>
        </div>
        <div role="group" aria-label="Quick selection" class="inline-flex gap-1 rounded-[10px] bg-segment p-1">
          ${presets.map((preset) => {
            const active = dayOffset === preset.dayOffset;
            return html`<button
              type="button"
              aria-pressed=${active}
              class="min-h-8 cursor-pointer rounded-lg px-2.5 text-[13px] font-medium ${
                active ? 'bg-white text-ink shadow-[0_1px_2px_rgba(20,20,30,0.12)]' : 'text-muted hover:text-ink'
              }"
              @click=${() => this.commitDay(timeline, preset.dayOffset)}
            >
              ${preset.label}
            </button>`;
          })}
        </div>
      </div>

      <div class="group relative select-none">
        <input
          type="range"
          class="peer sr-only"
          min="0"
          max=${timeline.spanDays}
          step="1"
          .value=${String(dayOffset)}
          aria-label="Copy messages starting from"
          aria-valuetext=${cutoffText}
          @input=${(event: Event) => {
            this.draftDay = Number((event.target as HTMLInputElement).value);
          }}
          @change=${(event: Event) => {
            this.commitDay(timeline, Number((event.target as HTMLInputElement).value));
          }}
        />
        <div
          data-timeline-stage
          class="relative h-[136px] cursor-ew-resize touch-none peer-focus-visible:[&_[data-knob]]:ring-2 peer-focus-visible:[&_[data-knob]]:ring-accent peer-focus-visible:[&_[data-knob]]:ring-offset-2"
          @pointerdown=${(event: PointerEvent) => {
            if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
            const stage = event.currentTarget as HTMLElement;
            this.#dragPointerId = event.pointerId;
            stage.setPointerCapture(event.pointerId);
            this.draftDay = this.dayFromPointer(timeline, stage, event.clientX);
            this.querySelector<HTMLInputElement>('input[type="range"]')?.focus({ preventScroll: true });
          }}
          @pointermove=${(event: PointerEvent) => {
            if (this.#dragPointerId !== event.pointerId) return;
            this.draftDay = this.dayFromPointer(timeline, event.currentTarget as HTMLElement, event.clientX);
          }}
          @pointerup=${(event: PointerEvent) => {
            if (this.#dragPointerId !== event.pointerId) return;
            this.#dragPointerId = null;
            const day = this.dayFromPointer(timeline, event.currentTarget as HTMLElement, event.clientX);
            this.commitDay(timeline, day);
          }}
          @pointercancel=${(event: PointerEvent) => {
            if (this.#dragPointerId !== event.pointerId) return;
            this.#dragPointerId = null;
            this.commitDay(timeline, this.draftDay ?? dayOffset);
          }}
        >
          <svg
            class="block h-[136px] w-full overflow-visible"
            viewBox="0 0 ${width} ${CHART_HEIGHT}"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            ${svg`<defs>
              <clipPath id=${beforeId}>
                <rect x="0" y="0" width=${Math.max(0, cutoffX).toFixed(1)} height=${CHART_HEIGHT}></rect>
              </clipPath>
              <clipPath id=${afterId}>
                <rect
                  x=${cutoffX.toFixed(1)}
                  y="0"
                  width=${Math.max(0, width - cutoffX).toFixed(1)}
                  height=${CHART_HEIGHT}
                ></rect>
              </clipPath>
            </defs>`}
            ${
              !isNone
                ? svg`<rect
                    x=${cutoffX.toFixed(1)}
                    y=${TOP_Y}
                    width=${Math.max(0, PAD_X + plotW - cutoffX).toFixed(1)}
                    height=${BAR_AREA}
                    fill="var(--color-accent)"
                    fill-opacity="0.07"
                    rx="2"
                  ></rect>`
                : nothing
            }
            ${svg`<line
              x1=${PAD_X}
              y1=${TOP_Y}
              x2=${PAD_X + plotW}
              y2=${TOP_Y}
              stroke="var(--color-line)"
              stroke-width="1"
              stroke-dasharray="2 3"
            ></line>
            <line
              x1=${PAD_X}
              y1=${midY.toFixed(1)}
              x2=${PAD_X + plotW}
              y2=${midY.toFixed(1)}
              stroke="var(--color-line)"
              stroke-width="1"
              stroke-dasharray="2 3"
            ></line>`}
            ${svg`<g clip-path=${`url(#${beforeId})`}>
              ${bars.map(
                (bar) => svg`<rect
                  x=${bar.x.toFixed(1)}
                  y=${(BASE_Y - bar.totalH).toFixed(1)}
                  width=${bar.w.toFixed(1)}
                  height=${bar.totalH.toFixed(1)}
                  fill="var(--color-line-strong)"
                  fill-opacity="0.55"
                  rx="1"
                ></rect>`,
              )}
            </g>`}
            ${svg`<g clip-path=${`url(#${afterId})`}>
              ${bars.map(
                (bar) =>
                  svg`${
                    bar.leftOutH > 0.5
                      ? svg`<rect
                        x=${bar.x.toFixed(1)}
                        y=${(BASE_Y - bar.totalH).toFixed(1)}
                        width=${bar.w.toFixed(1)}
                        height=${bar.leftOutH.toFixed(1)}
                        fill="var(--color-line-strong)"
                        rx="1"
                      ></rect>`
                      : nothing
                  }${
                    bar.copyableH > 0.5
                      ? svg`<rect
                        x=${bar.x.toFixed(1)}
                        y=${(BASE_Y - bar.copyableH).toFixed(1)}
                        width=${bar.w.toFixed(1)}
                        height=${bar.copyableH.toFixed(1)}
                        fill="var(--color-accent)"
                        rx="1"
                      ></rect>`
                      : nothing
                  }`,
              )}
            </g>`}
            ${svg`<text
              x=${PAD_X + 4}
              y=${TOP_Y + 12}
              font-size="10"
              fill="var(--color-muted)"
              paint-order="stroke"
              stroke="var(--color-panel)"
              stroke-width="4"
              stroke-linejoin="round"
            >${timeline.maxBucket.toLocaleString('en')} / ${UNIT_LABEL[timeline.unit]}</text>`}
            ${svg`<line
              x1=${PAD_X}
              y1=${BASE_Y}
              x2=${PAD_X + plotW}
              y2=${BASE_Y}
              stroke="var(--color-line-strong)"
              stroke-width="2"
              stroke-linecap="round"
            ></line>`}
            ${
              !isNone
                ? svg`<line
                    x1=${cutoffX.toFixed(1)}
                    y1=${BASE_Y}
                    x2=${PAD_X + plotW}
                    y2=${BASE_Y}
                    stroke="var(--color-accent)"
                    stroke-width="2.5"
                    stroke-linecap="round"
                  ></line>`
                : nothing
            }
            ${ticks.map((tick) => {
              const tx = xOf(tick.dayOffset);
              return svg`<line
                x1=${tx.toFixed(1)}
                y1=${BASE_Y}
                x2=${tx.toFixed(1)}
                y2=${BASE_Y + (tick.edge ? 7 : 5)}
                stroke="var(--color-muted)"
                stroke-opacity=${tick.edge ? '0.6' : '0.35'}
                stroke-width="1"
              ></line>
              <text
                x=${tx.toFixed(1)}
                y=${BASE_Y + 21}
                text-anchor=${tick.align}
                font-size="11"
                font-weight=${tick.edge ? '600' : '400'}
                fill=${tick.edge ? 'var(--color-ink)' : 'var(--color-muted)'}
              >${tick.label}</text>`;
            })}
            ${svg`<line
              x1=${cutoffX.toFixed(1)}
              y1="20"
              x2=${cutoffX.toFixed(1)}
              y2=${BASE_Y}
              stroke="var(--color-accent)"
              stroke-width="2"
            ></line>`}
          </svg>

          <span
            aria-hidden="true"
            class="pointer-events-none absolute top-0 -translate-x-1/2 rounded-full bg-accent px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap text-white tabular-nums shadow-[0_2px_6px_rgba(20,20,30,0.2)]"
            style="left: ${pillX.toFixed(1)}px"
          >
            ${cutoffText}
          </span>
          <span
            data-knob
            aria-hidden="true"
            class="pointer-events-none absolute flex size-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-[2.5px] border-accent bg-white shadow-[0_1px_4px_rgba(20,20,30,0.25)]"
            style="top: ${BASE_Y}px; left: ${cutoffX.toFixed(1)}px"
          >
            <span class="size-1.5 rounded-full bg-accent"></span>
          </span>
        </div>
      </div>
    </section>`;
  }

  private renderOrderPreview(timeline: Timeline, selectedCopyable: readonly SavedMessage[], hasMedia: boolean) {
    const oldest = selectedCopyable[0] ?? null;
    const newest = selectedCopyable.length > 1 ? selectedCopyable[selectedCopyable.length - 1] : null;
    const middle =
      selectedCopyable.length >= 3
        ? (selectedCopyable.slice(1, -1).find((item) => item.media !== undefined) ??
          selectedCopyable[Math.floor(selectedCopyable.length / 2)])
        : null;

    const sameDay = (a: LocalDay, b: LocalDay) => a.year === b.year && a.month === b.month && a.day === b.day;
    const oldestDay = oldest ? localDayOf(oldest.date) : null;
    const midDay = middle ? localDayOf(middle.date) : null;
    const newestDay = newest ? localDayOf(newest.date) : null;

    // Pick a compact date for the illustrative "Previously migrated" bubble that stays inside the user's timeline
    // without colliding with any of the dates shown on the newly added bubbles below.
    let priorLabel: string | null = null;
    if (timeline.spanDays > 1) {
      const candidates = [
        localDayAt(timeline, Math.max(0, timeline.spanDays - 1)),
        localDayAt(timeline, Math.max(0, timeline.spanDays - 4)),
        localDayAt(timeline, Math.max(0, Math.floor(timeline.spanDays * 0.75))),
      ];
      const used = [oldestDay, midDay, newestDay].filter((d): d is LocalDay => d !== null);
      const distinct = candidates.find((day) => !used.some((other) => sameDay(day, other)));
      if (distinct) priorLabel = formatMonthDay(distinct);
    }

    const noteIcon = html`<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="3" y="2.2" width="10" height="11.6" rx="1.8" stroke="currentColor" stroke-width="1.5"></rect>
      <path d="M5.5 6h5M5.5 8.8h5M5.5 11.4h3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"></path>
    </svg>`;
    const photoIcon = html`<svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="3" width="12" height="10" rx="1.8" stroke="currentColor" stroke-width="1.5"></rect>
      <circle cx="6" cy="6.6" r="1.2" fill="currentColor"></circle>
      <path
        d="M2.6 11.5l3.2-3 2.5 2.2 2-1.8 3.1 2.6"
        stroke="currentColor"
        stroke-width="1.3"
        stroke-linecap="round"
        stroke-linejoin="round"
      ></path>
    </svg>`;

    return html`<section
      aria-label="How messages appear in Note to Self"
      class="flex flex-col gap-2 rounded-2xl bg-panel p-3.5 ring-1 ring-line ring-inset sm:px-4"
    >
      <div class="flex min-h-[22px] items-center gap-2 border-b border-line pb-2.5">
        <span
          class="flex size-[22px] flex-none items-center justify-center rounded-full bg-accent-chip text-accent-chip-text"
          aria-hidden="true"
        >
          ${noteIcon}
        </span>
        <span class="text-[13px] font-semibold text-ink">Note to Self in Signal</span>
      </div>

      <div class="flex flex-col gap-1.5 pt-0.5">
        <div class="flex items-center justify-end gap-1.5">
          <span
            class="inline-flex items-center gap-1.5 rounded-[10px] rounded-br-[3px] bg-line px-2.5 py-1 text-[11px] leading-tight text-[#464954]"
          >
            <span>Existing note</span>
            <span class="text-[10px] text-muted tabular-nums">Today</span>
          </span>
        </div>
        <div class="flex flex-wrap items-center justify-end gap-x-1.5 gap-y-1">
          <span class="text-[10px] whitespace-nowrap text-ended">not duplicated</span>
          <span
            class="inline-flex items-center gap-1.5 rounded-[10px] rounded-br-[3px] bg-line px-2.5 py-1 text-[11px] leading-tight text-[#464954]"
          >
            <span>Previously migrated</span>
            ${priorLabel ? html`<span class="text-[10px] text-muted tabular-nums">${priorLabel}</span>` : nothing}
          </span>
        </div>
      </div>

      <div class="my-0.5 flex items-center gap-1.5">
        <span aria-hidden="true" class="flex-1 border-t border-dashed border-line-strong"></span>
        <span
          class="rounded-full border border-[#E0E0F8] bg-accent-soft px-2.5 py-0.5 text-[10.5px] font-semibold whitespace-nowrap text-accent-chip-text"
        >
          ↓ Messages added below
        </span>
        <span aria-hidden="true" class="flex-1 border-t border-dashed border-line-strong"></span>
      </div>

      ${
        selectedCopyable.length === 0
          ? html`<div class="flex justify-end py-2">
              <span class="rounded-[10px] border border-dashed border-line-strong px-3 py-1.5 text-[11px] text-muted">
                No messages selected
              </span>
            </div>`
          : html`<div class="flex flex-col gap-1.5">
              <div class="flex flex-wrap items-center justify-end gap-x-1.5 gap-y-1">
                <span class="text-[10px] whitespace-nowrap text-ended">original date kept</span>
                <span
                  class="inline-flex items-center gap-1.5 rounded-[10px] rounded-br-[3px] bg-accent px-2.5 py-1 text-[11px] leading-tight text-white"
                >
                  <span>${selectedCopyable.length === 1 ? 'Selected message' : 'Oldest selected'}</span>
                  <span class="text-[10px] opacity-80 tabular-nums">${formatDay(oldestDay!)}</span>
                </span>
              </div>
              ${
                midDay
                  ? html`<div class="flex items-center justify-end gap-1.5">
                      <span
                        class="inline-flex items-center gap-1.5 rounded-[10px] rounded-br-[3px] bg-accent px-2.5 py-1 text-[11px] leading-tight text-white"
                      >
                        ${hasMedia ? photoIcon : nothing}
                        <span>${hasMedia ? 'Media & notes' : 'More messages'}</span>
                        <span class="text-[10px] opacity-80 tabular-nums">${formatDay(midDay)}</span>
                      </span>
                    </div>`
                  : nothing
              }
              ${
                newestDay
                  ? html`<div class="flex items-center justify-end gap-1.5">
                      <span
                        class="inline-flex items-center gap-1.5 rounded-[10px] rounded-br-[3px] bg-accent px-2.5 py-1 text-[11px] leading-tight text-white"
                      >
                        <span>Newest added</span>
                        <span class="text-[10px] opacity-80 tabular-nums">${formatDay(newestDay)}</span>
                      </span>
                    </div>`
                  : nothing
              }
            </div>`
      }
    </section>`;
  }

  render() {
    const saved = this.saved;
    if (saved.kind === 'none') return this.reading(0);
    if (saved.kind === 'reading') return this.reading(saved.read);
    if (saved.kind === 'failed') {
      return html`${stepHeader(this.position, TITLE, DESCRIPTION)}
      ${this.footer(
        html`<button type="button" class=${primaryButton} @click=${() => this.emit('try-again')}>Try again</button>`,
      )}`;
    }

    const all = saved.messages;
    const next = (count: number) =>
      html`<span class="flex items-center gap-4">
        <span class="text-sm text-muted tabular-nums"
          >${count === 0 ? 'Nothing to copy' : `${messages(count)} to copy`}</span
        >
        <button type="button" class=${primaryButton} @click=${() => this.emit('next')}>Continue</button>
      </span>`;
    if (all.length === 0) {
      return html`${stepHeader(this.position, TITLE, DESCRIPTION)}
        <p class="text-sm text-muted">Your Saved Messages are empty.</p>
        ${this.footer(next(0))}`;
    }

    const timeline = this.timelineOf(all);
    const dayOffset = this.draftDay ?? dayOffsetForFrom(timeline, this.from);
    const effectiveFrom = this.draftDay === null ? this.from : fromForDayOffset(timeline, this.draftDay);
    const selectedCopyable = messagesToCopy(all, effectiveFrom);
    const useCommitted = this.draftDay === null && this.copy !== null;
    const toCopy = useCommitted ? this.copy!.toCopy : selectedCopyable.length;
    const leftOut = useCommitted ? this.copy!.leftOut : leftOutFrom(all, effectiveFrom);
    const media = useCommitted
      ? { withMedia: this.copy!.withMedia, mediaBytes: this.copy!.mediaBytes }
      : mediaSummaryFrom(all, effectiveFrom);
    const textOnly = Math.max(0, toCopy - media.withMedia);
    const selectedTotal = toCopy + leftOut.tooLarge + leftOut.other;

    const leftOutRows: [number, string][] = [
      [leftOut.tooLarge, 'Too large for Signal'],
      [leftOut.other, 'Other kinds'],
    ];

    return html`${stepHeader(this.position, TITLE, DESCRIPTION)}
      ${this.renderTimeline(timeline, dayOffset, selectedTotal)}
      <div class="grid grid-cols-1 items-stretch gap-3.5 sm:grid-cols-[1.24fr_0.96fr]">
        ${this.renderOrderPreview(timeline, selectedCopyable, media.withMedia > 0)}
        <section
          aria-label="What is copied"
          class="flex flex-col rounded-2xl bg-white p-3.5 ring-1 ring-card-line ring-inset sm:px-4"
        >
          <div class="flex min-h-[22px] items-center justify-between gap-2 border-b border-line pb-2.5">
            <span class="flex items-center gap-2 text-[13px] font-semibold text-ink">
              <span aria-hidden="true" class="size-2 flex-none rounded-[2px] bg-accent"></span>
              <span>Messages to copy</span>
            </span>
            <span class="text-sm font-bold text-ink tabular-nums">${toCopy.toLocaleString('en')}</span>
          </div>
          <ul class="flex flex-col">
            <li
              class="flex items-baseline justify-between gap-3 border-b border-[#F0F0EC] py-2.5 text-[13px] last:border-b-0 last:pb-0.5"
            >
              <span class="text-muted">Text only</span>
              <span class="font-semibold text-ink tabular-nums">${textOnly.toLocaleString('en')}</span>
            </li>
            <li
              class="flex items-baseline justify-between gap-3 border-b border-[#F0F0EC] py-2.5 text-[13px] last:border-b-0 last:pb-0.5"
            >
              <span class="text-muted">With media</span>
              <span class="font-semibold text-ink tabular-nums">${media.withMedia.toLocaleString('en')}</span>
            </li>
            ${
              media.withMedia > 0 && media.mediaBytes > 0
                ? html`<li
                    class="flex items-baseline justify-between gap-3 border-b border-[#F0F0EC] py-2.5 text-[13px] last:border-b-0 last:pb-0.5"
                  >
                    <span class="text-muted">Media size</span>
                    <span class="font-semibold text-ink tabular-nums">${formatBytes(media.mediaBytes)}</span>
                  </li>`
                : nothing
            }
            ${leftOutRows
              .filter(([count]) => count > 0)
              .map(
                ([count, label]) =>
                  html`<li
                    class="flex items-baseline justify-between gap-3 border-b border-[#F0F0EC] py-2.5 text-[13px] last:border-b-0 last:pb-0.5"
                  >
                    <span class="flex items-center gap-2 text-muted">
                      <span aria-hidden="true" class="size-2 flex-none rounded-[2px] bg-line-strong"></span>
                      <span>${label} <span class="text-xs text-ended">· skipped</span></span>
                    </span>
                    <span class="font-medium text-muted tabular-nums">${count.toLocaleString('en')}</span>
                  </li>`,
              )}
          </ul>
        </section>
      </div>
      ${this.footer(next(toCopy))}`;
  }
}
