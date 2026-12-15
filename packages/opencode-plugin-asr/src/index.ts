import { Plugin } from '@opencode/plugin';
import { PLUGIN_ID } from './rpc.js';

export default Plugin.define({
  id: PLUGIN_ID,
  async setup() {
    // Server-side ASR execution is loaded by Yuri Gateway via the `./yuri-asr` export.
  },
});

export { PLUGIN_ID, YURI_ASR_RPC_ID, YuriAsrRpc } from './rpc.js';
