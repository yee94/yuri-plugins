import { Command, Contract, Plugin, Registry, SettingsPage, Style } from '@opencode/plugin/gui';
import { createSignal } from 'solid-js';
import { YuriAsrRpc } from './rpc.js';
import type { AsrConfigField, AsrProviderDescriptor } from './types.js';

interface AsrListSnapshot {
  readonly activeProvider: string;
  readonly dictationEnabled: boolean;
  readonly platform: string;
  readonly providers: readonly AsrProviderDescriptor[];
  readonly configs: Readonly<Record<string, Record<string, unknown>>>;
  readonly loadErrors: Readonly<Record<string, string>>;
  readonly revision: string;
}

const YuriPageRegistry = Registry.define<{
  id: string;
  title: string;
  description?: string;
  icon?: string;
  render: () => HTMLElement;
}>('yuri.page');

const YuriPagesContract = Contract.define<{ open(id: string): boolean }, 'yuri.pages'>(
  'yuri.pages',
);

const PAGE_ID = 'asr-channels';

const CSS = `
.yuri-asr-root {
  font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  color: var(--foreground, #111827);
  background: var(--background, transparent);
  padding: 20px;
  max-width: 760px;
  margin: 0 auto;
  box-sizing: border-box;
}
.yuri-asr-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 16px;
}
.yuri-asr-title {
  font-size: 18px;
  font-weight: 600;
  margin: 0;
}
.yuri-asr-sub {
  font-size: 13px;
  color: var(--muted-foreground, #6b7280);
  margin: 4px 0 0;
}
.yuri-asr-actions {
  display: flex;
  gap: 8px;
}
.yuri-asr-btn {
  appearance: none;
  border: 1px solid var(--border, rgba(128,128,128,0.28));
  background: var(--secondary, rgba(128,128,128,0.12));
  color: var(--foreground, inherit);
  border-radius: 8px;
  padding: 7px 12px;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.yuri-asr-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.yuri-asr-btn-primary {
  background: var(--primary, #18181b);
  color: var(--primary-foreground, #ffffff);
  border-color: transparent;
}
.yuri-asr-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.yuri-asr-card {
  border: 1px solid var(--border, rgba(128,128,128,0.24));
  background: var(--card, rgba(128,128,128,0.06));
  border-radius: 12px;
  padding: 14px 16px;
}
.yuri-asr-card-active {
  border-color: var(--primary, #18181b);
}
.yuri-asr-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.yuri-asr-card-name {
  font-size: 15px;
  font-weight: 600;
  margin: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.yuri-asr-badge {
  font-size: 11px;
  font-weight: 500;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--secondary, rgba(128,128,128,0.16));
  color: var(--muted-foreground, #6b7280);
}
.yuri-asr-badge-active {
  background: var(--primary, #18181b);
  color: var(--primary-foreground, #ffffff);
}
.yuri-asr-desc {
  font-size: 12px;
  color: var(--muted-foreground, #6b7280);
  margin: 6px 0 0;
}
.yuri-asr-alert {
  margin-top: 10px;
  padding: 9px 12px;
  border-radius: 8px;
  border: 1px solid rgba(239, 68, 68, 0.32);
  background: rgba(239, 68, 68, 0.08);
  color: var(--destructive, #ef4444);
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.yuri-asr-link {
  color: inherit;
  font-weight: 600;
  text-decoration: underline;
  white-space: nowrap;
}
.yuri-asr-form {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--border, rgba(128,128,128,0.18));
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.yuri-asr-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.yuri-asr-field-row {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
}
.yuri-asr-label {
  font-size: 13px;
  font-weight: 500;
}
.yuri-asr-input, .yuri-asr-select, .yuri-asr-textarea {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--border, rgba(128,128,128,0.3));
  background: var(--background, transparent);
  color: var(--foreground, inherit);
  border-radius: 8px;
  padding: 7px 10px;
  font-size: 13px;
  font-family: inherit;
}
.yuri-asr-textarea {
  min-height: 68px;
  resize: vertical;
}
.yuri-asr-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}
.yuri-asr-empty {
  font-size: 13px;
  color: var(--muted-foreground, #6b7280);
  padding: 20px 0;
}
`;

export default Plugin.define({
  i18n: {
    en: {
      title: 'ASR Channels',
      description:
        'Configure speech recognition plugins (such as WeType IME and Doubao IME) for this host and connected mobile clients.',
      'cmd.open': 'ASR: Configure speech channels',
      'btn.refresh': 'Refresh',
      'btn.reload': 'Reload Plugins',
      'btn.activate': 'Use Channel',
      'btn.install': 'Download & Install',
      'btn.save': 'Save',
      'btn.saveAndUse': 'Save & Activate',
      'badge.active': 'Active',
      'badge.ready': 'Ready',
      'badge.unconfigured': 'Needs Setup',
      'badge.unavailable': 'Not Installed / Unavailable',
      'secret.configured': 'Configured (leave blank to keep)',
      'host.info': 'Host platform: {platform}',
      'toast.saved': 'ASR channel settings saved',
      'toast.activated': 'Active ASR channel updated',
      'toast.reloaded': 'ASR plugins reloaded',
      'toast.no_server': 'No connected Yuri host',
      'empty.loading': 'Loading ASR channels...',
    },
    zh: {
      title: '语音识别渠道 (ASR)',
      description:
        '配置并切换当前宿主机器的 ASR 插件渠道（如微信输入法、豆包输入法）；移动端连接此实例后自动生效。',
      'cmd.open': '语音识别：配置 ASR 插件渠道',
      'btn.refresh': '刷新',
      'btn.reload': '重载插件',
      'btn.activate': '启用此渠道',
      'btn.install': '前往下载安装',
      'btn.save': '保存配置',
      'btn.saveAndUse': '保存并启用',
      'badge.active': '当前生效',
      'badge.ready': '已就绪',
      'badge.unconfigured': '待配置',
      'badge.unavailable': '未安装 / 不可用',
      'secret.configured': '已配置（留空保持不变）',
      'host.info': '当前宿主平台：{platform}',
      'toast.saved': 'ASR 渠道配置已保存',
      'toast.activated': '已切换当前 ASR 渠道',
      'toast.reloaded': '已重载 ASR 插件',
      'toast.no_server': '未连接到 Yuri 宿主服务',
      'empty.loading': '正在加载 ASR 渠道...',
    },
  },
  setup(ctx) {
    const [snapshot, setSnapshot] = createSignal<AsrListSnapshot | null>(null);
    const [busy, setBusy] = createSignal(false);
    const drafts = new Map<string, Record<string, unknown>>();
    const mountPoints = new Set<HTMLElement>();

    const getRpc = () => ctx.client.rpc(YuriAsrRpc);

    const notify = (title: string, variant: 'default' | 'success' | 'error' = 'default') => {
      ctx.toast.show({ title, variant });
    };

    const getDraft = (
      providerId: string,
      base: Record<string, unknown>,
    ): Record<string, unknown> => {
      let draft = drafts.get(providerId);
      if (!draft) {
        draft = { ...base };
        drafts.set(providerId, draft);
      }
      return draft;
    };

    const rerenderAll = () => {
      for (const el of mountPoints) {
        renderInto(el);
      }
    };

    const refresh = async () => {
      const rpc = getRpc();
      if (!rpc) return;
      setBusy(true);
      rerenderAll();
      try {
        const res = (await rpc.list({}, { signal: ctx.signal })) as unknown as AsrListSnapshot;
        drafts.clear();
        setSnapshot(res);
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        setBusy(false);
        rerenderAll();
      }
    };

    const reloadPlugins = async () => {
      const rpc = getRpc();
      if (!rpc) {
        notify(ctx.t('toast.no_server'), 'error');
        return;
      }
      setBusy(true);
      rerenderAll();
      try {
        await rpc.reload({}, { signal: ctx.signal });
        await refresh();
        notify(ctx.t('toast.reloaded'), 'success');
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), 'error');
        setBusy(false);
        rerenderAll();
      }
    };

    const activateProvider = async (providerId: string) => {
      const rpc = getRpc();
      if (!rpc) {
        notify(ctx.t('toast.no_server'), 'error');
        return;
      }
      setBusy(true);
      rerenderAll();
      try {
        await rpc.activate({ providerId, dictationEnabled: true }, { signal: ctx.signal });
        await refresh();
        notify(ctx.t('toast.activated'), 'success');
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), 'error');
        setBusy(false);
        rerenderAll();
      }
    };

    const saveProviderConfig = async (provider: AsrProviderDescriptor, activate: boolean) => {
      const rpc = getRpc();
      if (!rpc) {
        notify(ctx.t('toast.no_server'), 'error');
        return;
      }
      const current = snapshot()?.configs[provider.id] ?? {};
      const draft = getDraft(provider.id, current);
      const payload: Record<string, unknown> = {};
      for (const field of provider.configSchema ?? []) {
        if (field.type === 'secret') {
          const val = draft[field.key];
          if (typeof val === 'string' && val.trim()) {
            payload[field.key] = val.trim();
          }
        } else if (field.key in draft) {
          payload[field.key] = draft[field.key];
        }
      }

      setBusy(true);
      rerenderAll();
      try {
        await rpc.saveConfig(
          { providerId: provider.id, config: payload, activate },
          { signal: ctx.signal },
        );
        await refresh();
        notify(ctx.t(activate ? 'toast.activated' : 'toast.saved'), 'success');
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), 'error');
        setBusy(false);
        rerenderAll();
      }
    };

    const buildFieldControl = (
      provider: AsrProviderDescriptor,
      field: AsrConfigField,
      publicConfig: Record<string, unknown>,
    ): HTMLElement => {
      const draft = getDraft(provider.id, publicConfig);
      const wrap = document.createElement('div');
      wrap.className =
        field.type === 'boolean' ? 'yuri-asr-field yuri-asr-field-row' : 'yuri-asr-field';

      const label = document.createElement('label');
      label.className = 'yuri-asr-label';
      label.textContent = field.label;
      wrap.appendChild(label);

      if (field.type === 'boolean') {
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = Boolean(draft[field.key] ?? field.defaultValue ?? false);
        input.disabled = busy();
        input.addEventListener('change', () => {
          draft[field.key] = input.checked;
        });
        wrap.appendChild(input);
      } else if (field.type === 'select') {
        const select = document.createElement('select');
        select.className = 'yuri-asr-select';
        select.disabled = busy();
        const currentVal = String(draft[field.key] ?? field.defaultValue ?? '');
        for (const opt of field.options ?? []) {
          const optionEl = document.createElement('option');
          optionEl.value = opt.value;
          optionEl.textContent = opt.label;
          if (opt.value === currentVal) optionEl.selected = true;
          select.appendChild(optionEl);
        }
        select.addEventListener('change', () => {
          draft[field.key] = select.value;
        });
        wrap.appendChild(select);
      } else if (field.type === 'multiline') {
        const textarea = document.createElement('textarea');
        textarea.className = 'yuri-asr-textarea';
        textarea.disabled = busy();
        textarea.placeholder = field.placeholder ?? '';
        textarea.value = String(draft[field.key] ?? field.defaultValue ?? '');
        textarea.addEventListener('input', () => {
          draft[field.key] = textarea.value;
        });
        wrap.appendChild(textarea);
      } else {
        const input = document.createElement('input');
        input.className = 'yuri-asr-input';
        input.disabled = busy();
        input.type =
          field.type === 'secret' ? 'password' : field.type === 'number' ? 'number' : 'text';
        const isConfiguredSecret =
          field.type === 'secret' && Boolean(publicConfig[`${field.key}Configured`]);
        input.placeholder = isConfiguredSecret
          ? ctx.t('secret.configured')
          : (field.placeholder ?? '');
        input.value =
          field.type === 'secret'
            ? String(draft[field.key] ?? '')
            : String(draft[field.key] ?? field.defaultValue ?? '');
        input.addEventListener('input', () => {
          draft[field.key] = field.type === 'number' ? Number(input.value) : input.value;
        });
        wrap.appendChild(input);
      }

      if (field.description) {
        const desc = document.createElement('div');
        desc.className = 'yuri-asr-desc';
        desc.textContent = field.description;
        wrap.appendChild(desc);
      }
      return wrap;
    };

    const renderInto = (root: HTMLElement) => {
      root.innerHTML = '';
      const data = snapshot();

      const header = document.createElement('div');
      header.className = 'yuri-asr-header';

      const titleBox = document.createElement('div');
      const h1 = document.createElement('h2');
      h1.className = 'yuri-asr-title';
      h1.textContent = ctx.t('title');
      const sub = document.createElement('p');
      sub.className = 'yuri-asr-sub';
      sub.textContent = data
        ? `${ctx.t('description')} (${ctx.t('host.info', { platform: data.platform })})`
        : ctx.t('description');
      titleBox.appendChild(h1);
      titleBox.appendChild(sub);

      const actions = document.createElement('div');
      actions.className = 'yuri-asr-actions';

      const reloadBtn = document.createElement('button');
      reloadBtn.className = 'yuri-asr-btn';
      reloadBtn.textContent = ctx.t('btn.reload');
      reloadBtn.disabled = busy();
      reloadBtn.addEventListener('click', () => {
        void reloadPlugins();
      });

      const refreshBtn = document.createElement('button');
      refreshBtn.className = 'yuri-asr-btn';
      refreshBtn.textContent = ctx.t('btn.refresh');
      refreshBtn.disabled = busy();
      refreshBtn.addEventListener('click', () => {
        void refresh();
      });

      actions.appendChild(reloadBtn);
      actions.appendChild(refreshBtn);
      header.appendChild(titleBox);
      header.appendChild(actions);
      root.appendChild(header);

      if (!data) {
        const empty = document.createElement('div');
        empty.className = 'yuri-asr-empty';
        empty.textContent = ctx.t('empty.loading');
        root.appendChild(empty);
        return;
      }

      const list = document.createElement('div');
      list.className = 'yuri-asr-list';

      const pluginProviders = data.providers.filter((p) => p.source === 'plugin');
      for (const provider of pluginProviders) {
        const isActive = data.dictationEnabled && data.activeProvider === provider.id;
        const card = document.createElement('div');
        card.className = isActive ? 'yuri-asr-card yuri-asr-card-active' : 'yuri-asr-card';

        const head = document.createElement('div');
        head.className = 'yuri-asr-card-head';

        const info = document.createElement('div');
        const nameEl = document.createElement('h3');
        nameEl.className = 'yuri-asr-card-name';
        nameEl.textContent = provider.name;

        const statusBadge = document.createElement('span');
        statusBadge.className = isActive
          ? 'yuri-asr-badge yuri-asr-badge-active'
          : 'yuri-asr-badge';
        statusBadge.textContent = isActive
          ? ctx.t('badge.active')
          : !provider.available
            ? ctx.t('badge.unavailable')
            : provider.configured
              ? ctx.t('badge.ready')
              : ctx.t('badge.unconfigured');
        nameEl.appendChild(statusBadge);
        info.appendChild(nameEl);

        if (provider.description) {
          const desc = document.createElement('p');
          desc.className = 'yuri-asr-desc';
          desc.textContent = provider.description;
          info.appendChild(desc);
        }

        const quickBtn = document.createElement('button');
        quickBtn.className = isActive ? 'yuri-asr-btn' : 'yuri-asr-btn yuri-asr-btn-primary';
        quickBtn.textContent = isActive ? ctx.t('badge.active') : ctx.t('btn.activate');
        quickBtn.disabled = busy() || isActive || !provider.available || !provider.configured;
        quickBtn.addEventListener('click', () => {
          void activateProvider(provider.id);
        });

        head.appendChild(info);
        head.appendChild(quickBtn);
        card.appendChild(head);

        if (!provider.available) {
          const alert = document.createElement('div');
          alert.className = 'yuri-asr-alert';
          const reasonSpan = document.createElement('span');
          reasonSpan.textContent = provider.reason || ctx.t('badge.unavailable');
          alert.appendChild(reasonSpan);
          if (provider.installUrl) {
            const link = document.createElement('a');
            link.className = 'yuri-asr-link';
            link.href = provider.installUrl;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = ctx.t('btn.install');
            alert.appendChild(link);
          }
          card.appendChild(alert);
        }

        if (provider.configSchema && provider.configSchema.length > 0) {
          const form = document.createElement('div');
          form.className = 'yuri-asr-form';
          const publicConfig = data.configs[provider.id] ?? {};
          for (const field of provider.configSchema) {
            form.appendChild(buildFieldControl(provider, field, publicConfig));
          }

          const footer = document.createElement('div');
          footer.className = 'yuri-asr-footer';

          const saveBtn = document.createElement('button');
          saveBtn.className = 'yuri-asr-btn';
          saveBtn.textContent = ctx.t('btn.save');
          saveBtn.disabled = busy();
          saveBtn.addEventListener('click', () => {
            void saveProviderConfig(provider, false);
          });

          const saveAndUseBtn = document.createElement('button');
          saveAndUseBtn.className = 'yuri-asr-btn yuri-asr-btn-primary';
          saveAndUseBtn.textContent = ctx.t('btn.saveAndUse');
          saveAndUseBtn.disabled = busy() || !provider.available;
          saveAndUseBtn.addEventListener('click', () => {
            void saveProviderConfig(provider, true);
          });

          footer.appendChild(saveBtn);
          footer.appendChild(saveAndUseBtn);
          form.appendChild(footer);
          card.appendChild(form);
        }

        list.appendChild(card);
      }

      root.appendChild(list);
    };

    const createView = (): HTMLElement => {
      const root = document.createElement('section');
      root.className = 'yuri-asr-root';
      mountPoints.add(root);
      renderInto(root);
      if (!snapshot()) void refresh();
      return root;
    };

    const pages = ctx.use(YuriPagesContract);

    const cleanups = [
      ctx.add(Style, CSS),
      ctx.add(YuriPageRegistry, {
        id: PAGE_ID,
        get title() {
          return ctx.t('title');
        },
        get description() {
          return ctx.t('description');
        },
        icon: 'mic',
        render: createView,
      }),
      ctx.add(Command, {
        id: 'open-asr-channels',
        get title() {
          return ctx.t('cmd.open');
        },
        run() {
          const state = pages();
          if (state.status === 'active') state.value.open(PAGE_ID);
          else ctx.layout.settings(ctx.id);
        },
      }),
      ctx.add(SettingsPage, {
        id: ctx.id,
        get title() {
          return ctx.t('title');
        },
        render: createView,
      }),
    ];

    void refresh();

    return () => {
      mountPoints.clear();
      for (const dispose of cleanups) {
        if (typeof dispose === 'function') dispose();
      }
    };
  },
});
