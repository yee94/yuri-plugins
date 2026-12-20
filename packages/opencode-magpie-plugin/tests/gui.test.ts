import type { Context } from '@opencode/plugin/gui';
import { describe, expect, it, vi } from 'vitest';
import { parsePresentation } from '../src/catalog.js';
import guiPlugin from '../src/gui.js';
import { groupProviderIcons } from '../src/icons.js';

const CUSTOM =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>';

describe('magpie group provider icons', () => {
  it('gives every group the Magpie logo in a colour for each theme, unless it names its own icon', () => {
    const icons = groupProviderIcons({
      groups: [
        { prefix: 'combo-', id: 'combo', name: 'Combo' },
        { prefix: 'free-', id: 'free', name: 'Free', icon: CUSTOM },
        { prefix: 'pro-', id: 'pro', name: 'Pro', icon: CUSTOM, lightIcon: '<svg/>' },
      ],
    });
    expect(icons.map((icon) => icon.providerID)).toEqual([
      'magpie-combo',
      'magpie-free',
      'magpie-pro',
    ]);
    const [combo, free, pro] = icons;
    expect(combo.icon).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(combo.icon).toContain('fill="#f2f2f2"');
    expect(combo.lightIcon).toContain('fill="#1f1f1f"');
    expect(combo.icon.length).toBeLessThan(16 * 1024);
    expect(free).toMatchObject({ icon: CUSTOM, lightIcon: CUSTOM });
    expect(pro).toMatchObject({ icon: CUSTOM, lightIcon: '<svg/>' });
  });

  it('names the provider the way the catalog does, and reads groups from every gateway', () => {
    expect(
      groupProviderIcons({
        gateways: [
          { groups: [{ prefix: 'a-', id: 'a/b', name: 'A' }] },
          {
            groups: [
              { prefix: 'c-', id: 'c', name: 'C' },
              { prefix: 'x-', id: 'a/b', name: 'Dup' },
            ],
          },
          {},
        ],
      }).map((icon) => icon.providerID),
    ).toEqual(['magpie-a%2Fb', 'magpie-c']);
  });

  it.each([
    undefined,
    null,
    'x',
    {},
    { groups: 'x' },
    { groups: [null, {}, { id: ' ' }] },
  ])('registers nothing for options without usable groups (%j)', (options) => {
    expect(groupProviderIcons(options)).toEqual([]);
  });

  it('registers one yuri.provider-icon contribution per group and withdraws them on cleanup', () => {
    const added: { id: string; item: unknown }[] = [];
    const cleanup = vi.fn();
    const ctx = {
      options: { groups: [{ prefix: 'combo-', id: 'combo', name: 'Combo' }] },
      add: (registry: { id: string }, item: unknown) => {
        added.push({ id: registry.id, item });
        return cleanup;
      },
    } as unknown as Context;
    const dispose = guiPlugin.setup?.(ctx) as () => void;
    expect(added).toHaveLength(1);
    expect(added[0].id).toBe('yuri.provider-icon');
    expect(added[0].item).toMatchObject({ providerID: 'magpie-combo' });
    dispose();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('lets the server half accept icon and lightIcon on a group, and rejects an empty one', () => {
    expect(
      parsePresentation({
        groups: [{ prefix: 'a-', id: 'a', name: 'A', icon: CUSTOM, lightIcon: CUSTOM }],
      }).groups,
    ).toEqual([{ prefix: 'a-', id: 'a', name: 'A' }]);
    expect(() =>
      parsePresentation({ groups: [{ prefix: 'a-', id: 'a', name: 'A', icon: '' }] }),
    ).toThrow('options.groups[0].icon');
  });
});
