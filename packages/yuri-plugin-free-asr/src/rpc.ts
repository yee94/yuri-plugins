import { Rpc } from '@opencode/plugin/rpc';

export const PLUGIN_ID = 'yuri-plugin-free-asr';
export const YURI_ASR_RPC_ID = 'yuri.asr';

const emptyObjectSchema = {
  type: 'object',
  properties: {},
  additionalProperties: true,
} as const;

const anyObjectSchema = {
  type: 'object',
  additionalProperties: true,
} as const;

/**
 * Shared RPC contract handled directly by Yuri Gateway (`POST /api/rpc/yuri.asr/:method`).
 * Allows GUI plugins across macOS, Windows, iOS, Android, and Web to inspect/configure
 * ASR plugins and switch the connected Host's active ASR channel.
 */
export const YuriAsrRpc = Rpc.define({
  id: YURI_ASR_RPC_ID,
  methods: {
    list: {
      input: emptyObjectSchema,
      output: anyObjectSchema,
    },
    getConfig: {
      input: {
        type: 'object',
        properties: {
          providerId: { type: 'string' },
        },
        required: ['providerId'],
        additionalProperties: false,
      },
      output: anyObjectSchema,
    },
    saveConfig: {
      input: {
        type: 'object',
        properties: {
          providerId: { type: 'string' },
          config: anyObjectSchema,
          activate: { type: 'boolean' },
        },
        required: ['providerId', 'config'],
        additionalProperties: false,
      },
      output: anyObjectSchema,
    },
    activate: {
      input: {
        type: 'object',
        properties: {
          providerId: { type: 'string' },
          dictationEnabled: { type: 'boolean' },
        },
        required: ['providerId'],
        additionalProperties: false,
      },
      output: anyObjectSchema,
    },
    reload: {
      input: emptyObjectSchema,
      output: anyObjectSchema,
    },
  },
  events: {},
});
