import { Plugin, Registry } from '@opencode/plugin/gui';
import { groupProviderIcons, type ProviderIcon } from './icons.js';

const ProviderIconRegistry = Registry.define<ProviderIcon>('yuri.provider-icon');

export default Plugin.define({
  setup(ctx) {
    const cleanups = groupProviderIcons(ctx.options).map((entry) =>
      ctx.add(ProviderIconRegistry, entry),
    );
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  },
});
