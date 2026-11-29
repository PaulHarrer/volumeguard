import { defineUnlistedScript } from 'wxt/utils/define-unlisted-script';
import { installPageEngine } from '@/lib/page-gain';

export default defineUnlistedScript(() => {
  installPageEngine();
});
