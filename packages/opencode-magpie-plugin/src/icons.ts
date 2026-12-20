import { magpieLogo } from './logo.js';

export type ProviderIcon = { providerID: string; icon: string; lightIcon: string };

const DARK_LOGO = magpieLogo('#f2f2f2');
const LIGHT_LOGO = magpieLogo('#1f1f1f');

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined;

/**
 * One icon per routing group, for the `magpie-<id>` provider the server half creates from the same
 * `options.groups` (or each gateway's `groups`). A group without `icon` keeps the Magpie logo.
 */
export const groupProviderIcons = (options: unknown): ProviderIcon[] => {
  if (!isRecord(options)) return [];
  const lists = Array.isArray(options.gateways)
    ? options.gateways.map((gateway) => (isRecord(gateway) ? gateway.groups : undefined))
    : [options.groups];
  const icons = new Map<string, ProviderIcon>();
  for (const groups of lists) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      const id = isRecord(group) ? text(group.id) : undefined;
      if (!isRecord(group) || !id) continue;
      const providerID = `magpie-${encodeURIComponent(id)}`;
      if (icons.has(providerID)) continue;
      const icon = text(group.icon);
      icons.set(providerID, {
        providerID,
        icon: icon ?? DARK_LOGO,
        lightIcon: text(group.lightIcon) ?? icon ?? LIGHT_LOGO,
      });
    }
  }
  return Array.from(icons.values());
};
