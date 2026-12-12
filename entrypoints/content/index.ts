import { defineContentScript } from 'wxt/utils/define-content-script';
import { browser } from 'wxt/browser';
import {
  MESSAGE,
  isExtensionMessage,
  type ExtensionMessage,
  type PageGainState,
} from '@/lib/messages';
import { applyPageGain, publishPageGain } from '@/lib/page-gain';
import { hostOf, parseSiteVolumes, SITE_VOLUMES_KEY } from '@/lib/site-volumes';
import { volumeToGain } from '@/lib/volume';

const MEDIA_DEBOUNCE_MS = 150;

export default defineContentScript({
  matches: ['<all_urls>'],
  allFrames: true,
  matchAboutBlank: true,
  runAt: 'document_start',
  main() {
    browser.runtime.onMessage.addListener((raw, _sender, sendResponse) => {
      if (!isExtensionMessage(raw) || raw.type !== MESSAGE.applyGain) return;
      void applyPageGain(raw.gain)
        .then((ok) => sendResponse({ ok }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    });

    const httpPage =
      window.location.protocol === 'http:' || window.location.protocol === 'https:';
    if (!httpPage && window === window.top) return;

    // Set once the background answers with a gain. Its decision (including a manual
    // per-tab volume) wins over the saved-site storage fallback.
    let backgroundGain: number | null = null;

    const publish = (gain: number | null | undefined): void => {
      if (gain == null || !Number.isFinite(gain)) return;
      publishPageGain(gain);
    };

    const requestGain = async (reason: 'load' | 'media'): Promise<number | null> => {
      try {
        const response = (await browser.runtime.sendMessage({
          type: MESSAGE.pageReady,
          reason,
          url: window.location.href,
        } satisfies ExtensionMessage)) as PageGainState | undefined;
        if (response && typeof response.gain === 'number' && Number.isFinite(response.gain)) {
          backgroundGain = response.gain;
          return response.gain;
        }
        return null;
      } catch {
        return null;
      }
    };

    // Run the storage fallback in parallel with the message so a cold service worker
    // cannot leave the page at 100%. It must never override a background answer.
    void browser.storage.local
      .get(SITE_VOLUMES_KEY)
      .then((data) => {
        if (backgroundGain !== null) return;
        const host = hostOf(window.location.href);
        if (!host) return;
        const saved = parseSiteVolumes(data[SITE_VOLUMES_KEY]).get(host);
        if (saved === undefined) return;
        publish(volumeToGain(saved));
      })
      .catch(() => undefined);

    void requestGain('load').then(publish);

    let mediaTimer: ReturnType<typeof setTimeout> | null = null;
    const requestMediaGain = (): void => {
      if (mediaTimer !== null) return;
      mediaTimer = setTimeout(() => {
        mediaTimer = null;
        void requestGain('media').then(publish);
      }, MEDIA_DEBOUNCE_MS);
    };

    document.addEventListener('play', requestMediaGain, true);
    document.addEventListener('playing', requestMediaGain, true);

    window.addEventListener('pageshow', () => {
      // A bfcache restore re-runs the tab sync, so ask for the load decision again.
      void requestGain('load').then(publish);
    });
  },
});
