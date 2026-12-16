import { doubaoAsrProvider } from './providers/doubao.js';
import { wetypeAsrProvider } from './providers/wetype.js';
import { PLUGIN_ID } from './rpc.js';
import type { YuriAsrProviderDefinition } from './types.js';

export const pluginId = PLUGIN_ID;

export const providers: readonly YuriAsrProviderDefinition[] = [
  wetypeAsrProvider,
  doubaoAsrProvider,
];

export default {
  pluginId,
  providers,
};

export {
  buildDoubaoImeRequest,
  DoubaoAsrSession,
  detectDoubaoImeInstalled,
  doubaoAsrProvider,
  parseDoubaoImeResponse,
} from './providers/doubao.js';
export { detectWeTypeInstalled, WeTypeAsrSession, wetypeAsrProvider } from './providers/wetype.js';
export type * from './types.js';
