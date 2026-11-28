// Visual double-check guide shown on "Done and logged out": two side-by-side cards (Telegram and Signal) showing
// where to check active sessions / linked devices in each app, the exact entry name this migration uses, and how to
// remove it if it were ever still listed.

import { html, svg } from 'lit';
import { DEFAULT_DEVICE_NAME } from '../signal/device-name';
import { DEFAULT_TELEGRAM_SESSION, type TelegramSessionLabel } from '../telegram/client';

export { DEFAULT_TELEGRAM_SESSION, type TelegramSessionLabel };

const navPath = (steps: readonly string[]) =>
  html`<div class="flex flex-wrap items-center gap-1 text-[11.5px] text-muted">
    ${steps.map(
      (step, index) =>
        html`${index > 0 ? html`<span class="text-[#9CA0AA]" aria-hidden="true">›</span>` : null}<span
            class="rounded-md bg-white px-1.5 py-0.5 text-[11px] leading-[1.35] font-medium text-ink ring-1 ring-card-line ring-inset"
            >${step}</span
          >`,
    )}
  </div>`;

const telegramPreview = (session: TelegramSessionLabel) => html`
  <div
    class="flex flex-1 flex-col overflow-hidden rounded-xl border border-[#DFE2E8] shadow-[0_1px_3px_rgba(20,20,30,0.05)]"
    aria-hidden="true"
  >
    <div class="flex flex-1 flex-col gap-2 bg-[#EEF1F5] p-2.5">
      <!-- Faded "This device" card (real Telegram Devices structure) -->
      <div class="flex flex-col gap-2 rounded-xl bg-white px-2.5 py-2.5 shadow-[0_1px_2px_rgba(0,0,0,0.04)]">
        <span class="text-[11.5px] leading-tight font-semibold text-[#2481CC]">This device</span>
        <div class="flex items-center gap-2.5 opacity-45">
          <span class="flex size-9 flex-none items-center justify-center rounded-full bg-[#67C351] text-white">
            <svg width="21" height="21" viewBox="0 0 24 24" fill="currentColor">
              ${svg`<path d="M5 16.5h14a7 7 0 0 0-3.1-5.8l1.3-2.2a.6.6 0 1 0-1.04-.6l-1.35 2.3a7.2 7.2 0 0 0-5.62 0L7.84 7.9a.6.6 0 1 0-1.04.6l1.3 2.2A7 7 0 0 0 5 16.5Zm4.2-3a1 1 0 1 1 0 2 1 1 0 0 1 0-2Zm5.6 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2Z"></path>`}
            </svg>
          </span>
          <span class="flex min-w-0 flex-1 flex-col gap-0.5">
            <span class="truncate text-[12.5px] leading-tight font-semibold text-ink">Your phone</span>
            <span class="truncate text-[11px] leading-tight text-[#2B2E35]">Telegram</span>
            <span class="truncate text-[10.5px] leading-tight text-[#848A94]">Your location · online</span>
          </span>
        </div>
      </div>

      <!-- Active sessions card with Telegram's pink globe icon -->
      <div class="flex flex-col gap-2 rounded-xl bg-white px-2.5 py-2.5 shadow-[0_1px_2px_rgba(0,0,0,0.04)]">
        <span class="text-[11.5px] leading-tight font-semibold text-[#2481CC]">Active sessions</span>
        <div class="flex items-center gap-2.5">
          <span class="flex size-9 flex-none items-center justify-center rounded-full bg-[#EC5E8C] text-white">
            <svg
              width="19"
              height="19"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.9"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              ${svg`<circle cx="12" cy="12" r="8.5"></circle>
                <path d="M3.8 12h16.4M5 8.5h14M5 15.5h14M12 3.5a11.5 11.5 0 0 1 0 17M12 3.5a11.5 11.5 0 0 0 0 17"></path>`}
            </svg>
          </span>
          <span class="flex min-w-0 flex-1 flex-col gap-0.5">
            <span class="truncate text-[12.5px] leading-tight font-semibold text-ink">${session.deviceModel}</span>
            <span class="truncate text-[11px] leading-tight text-[#2B2E35]" title=${session.appLine}
              >${session.appLine}</span
            >
            <span class="truncate text-[10.5px] leading-tight text-[#848A94]">Your location · Today</span>
          </span>
        </div>
      </div>

      <!-- Tap-to-terminate popover with Telegram's red raised-hand icon -->
      <div class="relative mt-0.5">
        <span class="absolute -top-[4.5px] left-6 size-2 rotate-45 border-t border-l border-[#E2E6EC] bg-white"></span>
        <div
          class="flex items-center gap-2 rounded-[10px] border border-[#E2E6EC] bg-white px-3 py-1.5 text-[12px] font-semibold text-[#D94343] shadow-[0_3px_10px_rgba(20,20,30,0.08)]"
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            ${svg`<path d="M18 11V6a1.5 1.5 0 0 0-3 0v4"></path>
              <path d="M15 10V4.5a1.5 1.5 0 0 0-3 0V10"></path>
              <path d="M12 10V5.5a1.5 1.5 0 0 0-3 0V12"></path>
              <path d="M9 12v-1.5a1.5 1.5 0 0 0-3 0V15a6 6 0 0 0 6 6h1.5a5.5 5.5 0 0 0 5.5-5.5V11a1.5 1.5 0 0 0-1-1.4"></path>`}
          </svg>
          <span>Terminate Session</span>
        </div>
      </div>
    </div>
  </div>
`;

const signalDeviceIcon = () => html`
  <svg
    width="18"
    height="18"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.75"
    stroke-linecap="round"
    stroke-linejoin="round"
  >
    ${svg`<path d="M12.5 18H2.5a.5.5 0 0 1 0-1H4V7a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v1"></path>
      <rect x="14.5" y="10" width="6.5" height="10" rx="1.6"></rect>`}
  </svg>
`;

const dotsIcon = () => html`
  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
    ${svg`<circle cx="12" cy="5.5" r="1.7"></circle>
      <circle cx="12" cy="12" r="1.7"></circle>
      <circle cx="12" cy="18.5" r="1.7"></circle>`}
  </svg>
`;

const signalPreview = (deviceName: string) => html`
  <div
    class="flex flex-1 flex-col overflow-hidden rounded-xl border border-[#DFE2E8] bg-white shadow-[0_1px_3px_rgba(20,20,30,0.05)]"
    aria-hidden="true"
  >
    <div class="flex items-center gap-3.5 px-3.5 pt-2.5 pb-2 text-[13.5px] font-medium text-ink">
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        ${svg`<path d="M19 12H5M12 19l-7-7 7-7"></path>`}
      </svg>
      <span>Linked devices</span>
    </div>
    <div class="h-px bg-[#ECEEF2]"></div>
    <div class="flex flex-1 flex-col gap-2.5 px-3 py-2.5">
      <span class="text-[12px] font-semibold text-ink">My linked devices</span>

      <div class="flex items-start gap-2.5 opacity-45">
        <span class="mt-0.5 flex size-9 flex-none items-center justify-center rounded-full bg-[#ECEEF2] text-ink">
          ${signalDeviceIcon()}
        </span>
        <span class="flex min-w-0 flex-1 flex-col gap-0.5">
          <span class="truncate text-[12.5px] leading-tight font-medium text-ink">macOS</span>
          <span class="truncate text-[11px] leading-tight text-muted">Linked 11/11/26</span>
          <span class="truncate text-[11px] leading-tight text-muted">Last active Today</span>
        </span>
        <span class="-mt-0.5 flex size-[22px] flex-none items-center justify-center rounded-full text-[#3A3D45]">
          ${dotsIcon()}
        </span>
      </div>

      <div class="flex items-start gap-2.5">
        <span class="mt-0.5 flex size-9 flex-none items-center justify-center rounded-full bg-[#ECEEF2] text-ink">
          ${signalDeviceIcon()}
        </span>
        <span class="flex min-w-0 flex-1 flex-col gap-0.5">
          <span class="truncate text-[12.5px] leading-tight font-medium text-ink" title=${deviceName}
            >${deviceName}</span
          >
          <span class="truncate text-[11px] leading-tight text-muted">Linked Today</span>
          <span class="truncate text-[11px] leading-tight text-muted">Last active Today</span>
        </span>
        <span class="-mt-0.5 flex size-[22px] flex-none items-center justify-center rounded-full bg-[#ECEEF2] text-ink">
          ${dotsIcon()}
        </span>
      </div>

      <div class="-mt-1.5 flex justify-end">
        <div
          class="min-w-[126px] rounded-[10px] border border-[#E4E6EC] bg-white p-[3px] shadow-[0_4px_14px_rgba(20,20,30,0.12)]"
        >
          <div
            class="flex items-center gap-2 rounded-[7px] bg-[#F1F3F8] px-2.5 py-1.5 text-[12px] font-semibold text-ink"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              ${svg`<path d="m18.84 12.25 1.72-1.71a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path>
                <path d="m5.17 11.75-1.71 1.71a5 5 0 0 0 7.07 7.07l1.71-1.71"></path>
                <line x1="2" y1="2" x2="22" y2="22"></line>`}
            </svg>
            <span>Unlink</span>
          </div>
          <div class="flex items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-[12px] text-[#8A8E96]">
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              ${svg`<path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"></path>`}
            </svg>
            <span>Edit name</span>
          </div>
        </div>
      </div>
    </div>
  </div>
`;

/** Two-column visual verification card for Telegram and Signal on "Done and logged out". */
export function logoutCheckSection(signalDeviceName: string, telegramSession: TelegramSessionLabel | null = null) {
  const device = signalDeviceName.trim() || DEFAULT_DEVICE_NAME;
  const tg = telegramSession ?? DEFAULT_TELEGRAM_SESSION;
  return html`<section aria-label="Double-check both apps" class="flex flex-none flex-col gap-3">
    <div class="flex flex-col gap-0.5">
      <h2 class="text-sm font-semibold text-ink">Double-check</h2>
      <p class="text-[13px] leading-snug text-muted">
        Both sessions should already be gone. If you still see the entry below in either app, remove it:
      </p>
    </div>
    <div class="grid grid-cols-1 items-stretch gap-3 sm:grid-cols-2">
      <!-- Telegram -->
      <article
        aria-label="Double-check Telegram"
        class="flex min-w-0 flex-col gap-2.5 rounded-[14px] bg-panel p-3 ring-1 ring-card-line ring-inset"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <span
              class="flex size-[22px] flex-none items-center justify-center rounded-md bg-[#2AABEE] text-white"
              aria-hidden="true"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
                ${svg`<path d="M21.8 4.2 2.9 11.5c-1.3.5-1.3 1.3-.2 1.6l4.8 1.5 11.2-7c.5-.3 1-.1.6.2l-9.1 8.2-.3 5c.5 0 .7-.2 1-.5l2.4-2.3 5 3.7c.9.5 1.6.2 1.8-.9l3.3-15.4c.3-1.4-.5-2-1.6-1.4Z"></path>`}
              </svg>
            </span>
            <span class="text-[13.5px] font-semibold text-ink">Telegram</span>
          </div>
          ${navPath(['Settings', 'Devices'])}
        </div>
        ${telegramPreview(tg)}
        <p class="px-0.5 text-[12px] leading-snug text-muted">
          Tap <strong class="font-semibold text-ink">${tg.deviceModel}</strong> →
          <strong class="font-semibold text-ink">Terminate Session</strong>
        </p>
      </article>

      <!-- Signal -->
      <article
        aria-label="Double-check Signal"
        class="flex min-w-0 flex-col gap-2.5 rounded-[14px] bg-panel p-3 ring-1 ring-card-line ring-inset"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <span
              class="flex size-[22px] flex-none items-center justify-center rounded-md bg-[#3A76F0] text-white"
              aria-hidden="true"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
                ${svg`<circle cx="12" cy="12" r="9.5" stroke="currentColor" stroke-width="1.5" stroke-dasharray="3.2 2.4" opacity="0.88"></circle>
                  <path d="M12 5.5a6.5 6.5 0 0 1 0 13c-1.05 0-2.04-.25-2.92-.7L6 18.6l.85-2.95A6.47 6.47 0 0 1 5.5 12 6.5 6.5 0 0 1 12 5.5Z" fill="currentColor"></path>`}
              </svg>
            </span>
            <span class="text-[13.5px] font-semibold text-ink">Signal</span>
          </div>
          ${navPath(['Settings', 'Linked devices'])}
        </div>
        ${signalPreview(device)}
        <p class="px-0.5 text-[12px] leading-snug text-muted">
          Tap <strong class="font-semibold text-ink">⋮</strong> →
          <strong class="font-semibold text-ink">Unlink</strong> (or swipe on iOS)
        </p>
      </article>
    </div>
  </section>`;
}
