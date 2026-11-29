import { defineContentScript } from 'wxt/utils/define-content-script';
import { installPageEngine } from '@/lib/page-gain';

export default defineContentScript({
  matches: ['<all_urls>'],
  allFrames: true,
  matchAboutBlank: true,
  runAt: 'document_start',
  world: 'MAIN',
  main() {
    installPageEngine();
  },
});
