export type AsrConfigFieldType =
  | 'string'
  | 'boolean'
  | 'number'
  | 'select'
  | 'secret'
  | 'multiline';

export interface AsrConfigFieldOption {
  readonly value: string;
  readonly label: string;
}

export interface AsrConfigField {
  readonly key: string;
  readonly label: string;
  readonly type: AsrConfigFieldType;
  readonly description?: string;
  readonly placeholder?: string;
  readonly defaultValue?: string | number | boolean;
  readonly options?: readonly AsrConfigFieldOption[];
  readonly required?: boolean;
  readonly min?: number;
  readonly max?: number;
}

export interface AsrProviderDescriptor {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly source: 'builtin' | 'plugin';
  readonly pluginId?: string;
  readonly streaming: boolean;
  readonly available: boolean;
  readonly configured: boolean;
  readonly reason?: string;
  readonly installUrl?: string;
  readonly platforms?: readonly string[];
  readonly configSchema?: readonly AsrConfigField[];
}

export interface UpstreamSocket {
  readonly send: (data: string | Uint8Array) => void;
  readonly close: (code?: number, reason?: string) => void;
  readonly isOpen: () => boolean;
  readonly bufferedAmount?: () => number;
  readonly ping?: () => void;
}

export interface UpstreamSocketEvents {
  readonly open: (protocol: string) => void;
  readonly message: (data: string | Uint8Array) => void;
  readonly close: (code: number, reason: string) => void;
}

export type DialUpstreamSocket = (
  url: string,
  options: { readonly headers: Record<string, string>; readonly protocols?: string[] },
  events: UpstreamSocketEvents,
) => UpstreamSocket;

export interface YuriAsrStorage {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown): void;
  delete(key: string): void;
}

export interface YuriAsrPluginContext {
  readonly platform: NodeJS.Platform;
  readonly fetch: typeof fetch;
  readonly dial: DialUpstreamSocket;
  readonly storage: YuriAsrStorage;
  readonly env: NodeJS.ProcessEnv;
  readonly dataDir: string;
}

export interface YuriAsrSessionContext extends YuriAsrPluginContext {
  readonly language?: string;
}

export interface YuriAsrStreamingSession {
  readonly requiredSampleRate?: number;
  readonly autoCommitSeconds?: number;
  connect(): Promise<void>;
  appendPcm16(chunk: Buffer): void;
  appendOpusFrames?(framedPackets: Buffer): void;
  commit(): void;
  clear?(): void;
  close(): void;
  on(event: 'partial', listener: (ev: { text: string }) => void): unknown;
  on(event: 'final', listener: (ev: { text: string }) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  removeAllListeners?(): unknown;
}

export type YuriAsrClientAudioFormat = 'opus-20ms' | 'pcm16-16k';

export interface YuriAsrClientDriver {
  readonly hash?: string;
  readonly audioFormat: YuriAsrClientAudioFormat;
  readonly code: string;
}

export interface YuriAsrDirectTicket {
  readonly ticket: Record<string, unknown>;
  readonly expiresAt: number;
  readonly allowedOrigins: readonly string[];
}

export interface YuriAsrProviderDefinition {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly installUrl?: string;
  readonly platforms?: readonly NodeJS.Platform[];
  readonly streaming?: boolean;
  readonly acceptsOpusFrames?: boolean;
  readonly sampleRate?: number;
  readonly autoCommitSeconds?: number;
  readonly configSchema?: readonly AsrConfigField[];
  readonly secretFields?: readonly string[];
  readonly isConfigured?: (
    config: Record<string, unknown>,
    ctx: YuriAsrPluginContext,
  ) => boolean | Promise<boolean>;
  readonly checkAvailability?: (
    ctx: YuriAsrPluginContext,
  ) =>
    | { available: boolean; reason?: string; installUrl?: string }
    | Promise<{ available: boolean; reason?: string; installUrl?: string }>;
  readonly createStreamingSession?: (
    config: Record<string, unknown>,
    ctx: YuriAsrSessionContext,
  ) => YuriAsrStreamingSession | Promise<YuriAsrStreamingSession>;
  readonly transcribe?: (
    input: { audio: Buffer; contentType: string; language?: string },
    config: Record<string, unknown>,
    ctx: YuriAsrPluginContext,
  ) => Promise<{ transcript: string }>;
  readonly getClientDriver?: (
    ctx: YuriAsrPluginContext,
  ) => YuriAsrClientDriver | null | Promise<YuriAsrClientDriver | null>;
  readonly issueDirectTicket?: (
    config: Record<string, unknown>,
    ctx: YuriAsrSessionContext & { readonly forceRefresh?: boolean },
  ) => YuriAsrDirectTicket | null | Promise<YuriAsrDirectTicket | null>;
}
