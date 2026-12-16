import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Command, type Context, SettingsPage, Style } from '@opencode/plugin/gui';
import { describe, expect, it, vi } from 'vitest';
import guiPlugin from '../src/gui.js';
import { YuriAsrRpc } from '../src/rpc.js';

function createMockGuiContext() {
  const contributions = new Map<string, unknown[]>();
  const openSettings = vi.fn();
  const showToast = vi.fn(() => ({ dismiss: vi.fn() }));
  const rpcHandlers = {
    list: vi.fn(async () => ({
      activeProvider: 'plugin:yuri-plugin-free-asr:wetype',
      dictationEnabled: true,
      platform: 'darwin',
      providers: [],
      configs: {},
      loadErrors: {},
      revision: '1',
    })),
    getConfig: vi.fn(async () => ({})),
    saveConfig: vi.fn(async () => ({})),
    activate: vi.fn(async () => ({})),
    reload: vi.fn(async () => ({})),
  };

  const serverRef = {
    id: 'sidecar',
    name: 'Local',
    url: 'http://127.0.0.1:4096',
    local: true,
    builtin: true,
    compatible: true,
    connected: true,
    client: {
      rpc: vi.fn((def: unknown) => {
        expect(def).toBe(YuriAsrRpc);
        return rpcHandlers;
      }),
    },
  };

  const ctx = {
    id: 'yuri-plugin-free-asr',
    signal: new AbortController().signal,
    client: serverRef.client,
    t: (key: string) => key,
    add: (registry: { id: string }, item: unknown) => {
      const list = contributions.get(registry.id) ?? [];
      list.push(item);
      contributions.set(registry.id, list);
      return () => {};
    },
    servers: {
      list: () => ['sidecar'],
      get: (id: string) => (id === 'sidecar' ? serverRef : undefined),
    },
    toast: {
      show: showToast,
    },
    layout: {
      settings: openSettings,
    },
  };

  return {
    ctx: ctx as unknown as Context,
    contributions,
    openSettings,
    rpcHandlers,
  };
}

describe('yuri-plugin-free-asr GUI registration', () => {
  it('registers SettingsPage and Command without registering a standalone yuri.page tab entry', () => {
    const mock = createMockGuiContext();
    const cleanup = guiPlugin.setup?.(mock.ctx as never);

    expect(cleanup && typeof (cleanup as { then?: unknown }).then).not.toBe('function');
    expect(mock.contributions.get('yuri.page')).toBeUndefined();
    expect(mock.contributions.get(Style.id)).toHaveLength(1);
    expect(mock.contributions.get(SettingsPage.id)).toHaveLength(1);

    const commands = (mock.contributions.get(Command.id) ?? []) as {
      id: string;
      run: () => void;
    }[];
    expect(commands).toHaveLength(1);
    commands[0]?.run();
    expect(mock.openSettings).toHaveBeenCalledWith('yuri-plugin-free-asr');

    if (typeof cleanup === 'function') cleanup();
  });

  it('built gui-experimental bundle does not register yuri.page', () => {
    const bundlePath = resolve(import.meta.dirname, '../dist/gui-experimental.cjs');
    if (!existsSync(bundlePath)) return;
    const bundle = readFileSync(bundlePath, 'utf8');
    expect(bundle).not.toContain('yuri.page');
    expect(bundle).not.toContain('yuri.pages');
  });
});
