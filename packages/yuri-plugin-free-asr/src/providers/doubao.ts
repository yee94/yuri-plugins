import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  UpstreamSocket,
  YuriAsrProviderDefinition,
  YuriAsrSessionContext,
  YuriAsrStreamingSession,
} from '../types.js';
import { DOUBAO_CLIENT_DRIVER_CODE } from './client-drivers.js';
import {
  pbEncodeBytes,
  pbEncodeString,
  pbEncodeUInt,
  pbParse,
  randomDigits,
} from './wetype-crypto.js';
import { OPUS_FRAME_BYTES, unpackFramedOpusPackets, WeTypeOpusEncoder } from './wetype-opus.js';

export const DEFAULT_DOUBAO_IME_ENDPOINT = 'wss://frontier-audio-ime-ws.doubao.com/ocean/api/v1/ws';
export const DEFAULT_DOUBAO_IME_APP_ID = '685343';
export const DEFAULT_DOUBAO_IME_APP_KEY = 'OrnqKvSSrs';
export const DOUBAO_IME_INSTALL_URL = 'https://shurufa.doubao.com/';

const STORAGE_DEVICE_ID_KEY = 'doubaoIme.deviceId';

export interface DoubaoImeConfig {
  readonly endpoint: string;
  readonly appId: string;
  readonly appKey: string;
  readonly enablePunctuation: boolean;
  readonly enableTwoPass: boolean;
  readonly enableThreePass: boolean;
  readonly enableTextFilter: boolean;
  readonly removeSpaceBetweenHanNum: boolean;
  readonly removeSpaceBetweenHanEng: boolean;
}

const DEFAULT_CONFIG: DoubaoImeConfig = {
  endpoint: DEFAULT_DOUBAO_IME_ENDPOINT,
  appId: DEFAULT_DOUBAO_IME_APP_ID,
  appKey: DEFAULT_DOUBAO_IME_APP_KEY,
  enablePunctuation: true,
  enableTwoPass: true,
  enableThreePass: true,
  enableTextFilter: true,
  removeSpaceBetweenHanNum: true,
  removeSpaceBetweenHanEng: false,
};

function resolveDoubaoImeConfig(raw: Record<string, unknown>): DoubaoImeConfig {
  const str = (key: string, fallback: string) => {
    const val = raw[key];
    return typeof val === 'string' && val.trim() ? val.trim() : fallback;
  };
  const bool = (key: string, fallback: boolean) =>
    typeof raw[key] === 'boolean' ? raw[key] : fallback;

  return {
    endpoint: str('endpoint', DEFAULT_CONFIG.endpoint),
    appId: str('appId', DEFAULT_CONFIG.appId),
    appKey: str('appKey', DEFAULT_CONFIG.appKey),
    enablePunctuation: bool('enablePunctuation', DEFAULT_CONFIG.enablePunctuation),
    enableTwoPass: bool('enableTwoPass', DEFAULT_CONFIG.enableTwoPass),
    enableThreePass: bool('enableThreePass', DEFAULT_CONFIG.enableThreePass),
    enableTextFilter: bool('enableTextFilter', DEFAULT_CONFIG.enableTextFilter),
    removeSpaceBetweenHanNum: bool(
      'removeSpaceBetweenHanNum',
      DEFAULT_CONFIG.removeSpaceBetweenHanNum,
    ),
    removeSpaceBetweenHanEng: bool(
      'removeSpaceBetweenHanEng',
      DEFAULT_CONFIG.removeSpaceBetweenHanEng,
    ),
  };
}

export interface DoubaoImeRequestParams {
  readonly token?: string;
  readonly appkey: string;
  readonly namespace?: string;
  readonly version?: string;
  readonly event: string;
  readonly payload?: string;
  readonly data?: Uint8Array;
  readonly taskId: string;
  readonly seqId?: number;
  readonly sessionId?: string;
}

/**
 * Serializes `mammon_internal.WebSocketRequest` used by Doubao IME (`DoubaoIme.app`).
 * Field 1: token, 2: appkey, 3: namespace, 4: version, 5: event,
 * 6: payload (JSON), 7: data (PCM), 8: task_id, 9: seq_id, 10: session_id.
 */
export function buildDoubaoImeRequest(params: DoubaoImeRequestParams): Buffer {
  const parts: Buffer[] = [];
  if (params.token) parts.push(pbEncodeString(1, params.token));
  if (params.appkey) parts.push(pbEncodeString(2, params.appkey));
  const namespace = params.namespace ?? 'ASR';
  if (namespace) parts.push(pbEncodeString(3, namespace));
  if (params.version) parts.push(pbEncodeString(4, params.version));
  if (params.event) parts.push(pbEncodeString(5, params.event));
  if (params.payload) parts.push(pbEncodeString(6, params.payload));
  if (params.data && params.data.length > 0) parts.push(pbEncodeBytes(7, params.data));
  if (params.taskId) parts.push(pbEncodeString(8, params.taskId));
  if (params.seqId && params.seqId > 0) parts.push(pbEncodeUInt(9, params.seqId));
  if (params.sessionId) parts.push(pbEncodeString(10, params.sessionId));
  return Buffer.concat(parts);
}

export interface DoubaoImeResponse {
  readonly taskId: string;
  readonly messageId: string;
  readonly namespace: string;
  readonly event: string;
  readonly statusCode: number;
  readonly statusText: string;
  readonly payload: string;
  readonly data: Buffer;
  readonly seqId: number;
  readonly sessionId: string;
}

/**
 * Deserializes `mammon_internal.WebSocketResponse` used by Doubao IME (`DoubaoIme.app`).
 */
export function parseDoubaoImeResponse(raw: Uint8Array): DoubaoImeResponse {
  let taskId = '';
  let messageId = '';
  let namespace = '';
  let event = '';
  let statusCode = 0;
  let statusText = '';
  let payload = '';
  let data: Buffer = Buffer.alloc(0);
  let seqId = 0;
  let sessionId = '';

  for (const field of pbParse(raw)) {
    if (field.kind === 'varint') {
      if (field.field === 5) {
        statusCode = Number(BigInt.asIntN(32, field.value));
      } else if (field.field === 9) {
        seqId = Number(field.value);
      }
    } else if (field.kind === 'bytes') {
      switch (field.field) {
        case 1:
          taskId = field.value.toString('utf8');
          break;
        case 2:
          messageId = field.value.toString('utf8');
          break;
        case 3:
          namespace = field.value.toString('utf8');
          break;
        case 4:
          event = field.value.toString('utf8');
          break;
        case 6:
          statusText = field.value.toString('utf8');
          break;
        case 7:
          payload = field.value.toString('utf8');
          break;
        case 8:
          data = Buffer.from(field.value);
          break;
        case 10:
          sessionId = field.value.toString('utf8');
          break;
        default:
          break;
      }
    }
  }

  return {
    taskId,
    messageId,
    namespace,
    event,
    statusCode,
    statusText,
    payload,
    data,
    seqId,
    sessionId,
  };
}

function getOrCreateDeviceId(storage: YuriAsrSessionContext['storage']): string {
  const existing = storage.get<string>(STORAGE_DEVICE_ID_KEY);
  if (typeof existing === 'string' && /^\d{16}$/.test(existing)) {
    return existing;
  }
  const generated = `7${randomDigits(15)}`;
  storage.set(STORAGE_DEVICE_ID_KEY, generated);
  return generated;
}

function buildDoubaoWsUrl(config: DoubaoImeConfig, deviceId: string): string {
  const url = new URL(config.endpoint);
  const params: ReadonlyArray<readonly [string, string]> = [
    ['aid', config.appId],
    ['device_id', deviceId],
    ['app_name', 'oime_macos'],
    ['channel', 'release'],
    ['device_platform', 'mac'],
    ['device_type', 'mac'],
    ['device_brand', 'Apple'],
    ['os', 'macOS'],
    ['os_version', '15.6.0'],
    ['version_code', '1.0.2'],
    ['version_name', '1.0.2'],
    ['update_version_code', '1'],
    ['build_number', '1.0.2'],
    ['app_version', '1.0.2'],
  ];
  for (const [key, value] of params) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

export class DoubaoAsrSession extends EventEmitter implements YuriAsrStreamingSession {
  readonly requiredSampleRate = 16_000;
  readonly autoCommitSeconds = 0;

  private readonly config: DoubaoImeConfig;
  private readonly taskId: string;
  private deviceId = '';
  private ws: UpstreamSocket | null = null;
  private opus: WeTypeOpusEncoder | null = null;
  private seqId = 0;
  private pcmCarry: Buffer = Buffer.alloc(0);
  private committedSegments: string[] = [];
  private activeSegmentText = '';
  private lastEmittedPartial = '';
  private committed = false;
  private finalEmitted = false;
  private closed = false;

  constructor(
    rawConfig: Record<string, unknown>,
    private readonly ctx: YuriAsrSessionContext,
  ) {
    super();
    this.config = resolveDoubaoImeConfig(rawConfig);
    this.taskId = randomUUID().replaceAll('-', '').toLowerCase();
  }

  async connect(): Promise<void> {
    this.deviceId = getOrCreateDeviceId(this.ctx.storage);
    const url = buildDoubaoWsUrl(this.config, this.deviceId);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.ws?.close(1000, 'connect timeout');
          reject(new Error('Doubao IME ASR connection timed out'));
        }
      }, 15_000);

      this.ws = this.ctx.dial(
        url,
        {
          headers: {
            'proto-version': 'v2',
            'sdk-version': '2',
            'x-tt-token': '',
            'x-tt-e-k': `${this.deviceId}+W`,
            'x-custom-keepalive': 'true',
          },
        },
        {
          open: () => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              try {
                this.sendStartHandshake();
                resolve();
              } catch (err) {
                reject(err instanceof Error ? err : new Error(String(err)));
              }
            }
          },
          message: (data) => {
            if (typeof data === 'string') return;
            this.handleServerFrame(Buffer.from(data));
          },
          close: (code, reason) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(new Error(`Doubao IME ASR closed before open (${code}): ${reason}`));
              return;
            }
            if (!this.closed) {
              if (this.committed && !this.finalEmitted) {
                this.emitFinalOnce(this.composeFullText());
              } else if (!this.committed && code !== 1000) {
                this.emit(
                  'error',
                  new Error(`Doubao IME ASR closed unexpectedly (${code}): ${reason}`),
                );
              }
              this.closed = true;
              this.ws = null;
              this.emit('close');
            }
          },
        },
      );
    });
  }

  appendPcm16(chunk: Buffer): void {
    if (this.closed || !chunk.length) return;
    this.pcmCarry = this.pcmCarry.length
      ? Buffer.concat([this.pcmCarry, chunk])
      : Buffer.from(chunk);
    const fullBytes = Math.floor(this.pcmCarry.length / OPUS_FRAME_BYTES) * OPUS_FRAME_BYTES;
    if (fullBytes === 0) return;
    const toEncode = this.pcmCarry.subarray(0, fullBytes);
    this.pcmCarry = this.pcmCarry.subarray(fullBytes);
    this.opus ??= new WeTypeOpusEncoder();
    for (const packet of this.opus.encodeRawPackets(toEncode)) {
      this.sendAudioPacket(packet);
    }
  }

  /**
   * Zero-transcode Opus passthrough: unpacks `[uint16_le(len) + rawOpusPacket]...` chunks
   * sent by native clients over Relay/LAN and forwards each raw 20 ms Opus packet directly
   * to Doubao IME's `speech_opus` stream.
   */
  appendOpusFrames(framedPackets: Buffer): void {
    if (this.closed || !framedPackets.length) return;
    for (const packet of unpackFramedOpusPackets(framedPackets)) {
      this.sendAudioPacket(packet);
    }
  }

  commit(): void {
    if (this.closed || this.committed) return;
    this.committed = true;
    if (this.pcmCarry.length > 0) {
      const tail = this.pcmCarry;
      this.pcmCarry = Buffer.alloc(0);
      this.opus ??= new WeTypeOpusEncoder();
      for (const packet of this.opus.encodeRawPackets(tail)) {
        this.sendAudioPacket(packet);
      }
    }
    this.sendRequest({
      appkey: this.config.appKey,
      event: 'FinishSession',
      taskId: this.taskId,
    });
  }

  clear(): void {
    this.pcmCarry = Buffer.alloc(0);
    this.committedSegments = [];
    this.activeSegmentText = '';
    this.lastEmittedPartial = '';
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.opus?.close();
    this.opus = null;
    const ws = this.ws;
    this.ws = null;
    if (ws?.isOpen()) {
      try {
        ws.send(
          new Uint8Array(
            buildDoubaoImeRequest({
              appkey: this.config.appKey,
              event: 'FinishTask',
              taskId: this.taskId,
            }),
          ),
        );
      } catch {
        // Ignore send errors during teardown
      }
      ws.close(1000, 'client close');
    }
    this.emit('close');
  }

  private sendStartHandshake(): void {
    this.sendRequest({
      appkey: this.config.appKey,
      event: 'StartTask',
      taskId: this.taskId,
    });

    const startPayload = JSON.stringify({
      audio_info: {
        channel: 1,
        format: 'speech_opus',
        sample_rate: 16_000,
      },
      enable_punctuation: this.config.enablePunctuation,
      enable_speech_rejection: false,
      extra: {
        app_name: 'oime_macos',
        app_version: '1.0.2',
        cell_compress_rate: 8,
        device_brand: 'Apple',
        device_id: this.deviceId,
        device_model: 'Mac',
        disable_user_words: false,
        enable_asr_format: true,
        enable_asr_threepass: this.config.enableThreePass,
        enable_asr_twopass: this.config.enableTwoPass,
        enable_print_chinese: true,
        enable_text_filter: this.config.enableTextFilter,
        finish_wait_offline_time: 1000,
        format_space_at_newline: false,
        input_mode: 'wave',
        join_user_experience_improve_program: false,
        max_wait_switch_offline_time: 4000,
        offline_wait_online_interval_time: 200,
        offline_wait_online_time: 1000,
        os: 'macOS',
        os_version: '15.6.0',
        remove_space_between_han_eng: this.config.removeSpaceBetweenHanEng,
        remove_space_between_han_num: this.config.removeSpaceBetweenHanNum,
        retry_server_code: [],
        strong_ddc: true,
        use_twopass_retry: true,
      },
    });

    this.sendRequest({
      appkey: this.config.appKey,
      event: 'StartSession',
      payload: startPayload,
      taskId: this.taskId,
    });
  }

  private sendAudioPacket(opusPacket: Buffer): void {
    this.seqId += 1;
    this.sendRequest({
      appkey: this.config.appKey,
      event: 'TaskRequest',
      payload: JSON.stringify({ timestamp_ms: Date.now() }),
      data: opusPacket,
      taskId: this.taskId,
      seqId: this.seqId,
    });
  }

  private sendRequest(params: DoubaoImeRequestParams): void {
    const ws = this.ws;
    if (!ws?.isOpen()) return;
    const frame = buildDoubaoImeRequest(params);
    ws.send(new Uint8Array(frame));
  }

  private composeFullText(): string {
    const parts = this.activeSegmentText
      ? [...this.committedSegments, this.activeSegmentText]
      : [...this.committedSegments];
    return parts.join('');
  }

  private emitFinalOnce(text: string): void {
    if (this.finalEmitted) return;
    this.finalEmitted = true;
    this.emit('final', { text });
  }

  private handleServerFrame(raw: Buffer): void {
    if (this.closed) return;
    const res = parseDoubaoImeResponse(raw);

    if (res.event === 'TaskStarted' || res.event === 'SessionStarted') {
      return;
    }

    if (res.event === 'SessionFailed' || res.event === 'TaskFailed') {
      const detail = res.statusText || 'unknown error';
      this.emit(
        'error',
        new Error(`Doubao IME ASR error (${res.event}, code ${res.statusCode}): ${detail}`),
      );
      this.close();
      return;
    }

    if (res.event === 'SessionFinished' || res.event === 'TaskFinished') {
      this.emitFinalOnce(this.composeFullText());
      this.close();
      return;
    }

    if (res.statusCode !== 0 && res.statusCode !== 20_000_000) {
      const detail = res.statusText || res.event || 'server error';
      this.emit('error', new Error(`Doubao IME ASR error (code ${res.statusCode}): ${detail}`));
      this.close();
      return;
    }

    if (!res.payload) return;

    let parsed: {
      results?: Array<{
        text?: string;
        is_interim?: boolean;
        is_vad_finished?: boolean;
      }>;
    };
    try {
      parsed = JSON.parse(res.payload) as typeof parsed;
    } catch {
      return;
    }

    const first = parsed.results?.[0];
    if (!first) return;

    const text = typeof first.text === 'string' ? first.text : '';
    const isInterim = first.is_interim ?? true;
    const isVadFinished = first.is_vad_finished ?? false;

    if (!isInterim || isVadFinished) {
      if (text) {
        if (this.committed) {
          this.activeSegmentText = text;
        } else {
          // A mid-utterance VAD boundary finished while user is still recording:
          // lock this utterance so subsequent speech appends cleanly instead of overwriting.
          this.committedSegments.push(text);
          this.activeSegmentText = '';
        }
      }
      const fullText = this.composeFullText();
      if (fullText && fullText !== this.lastEmittedPartial) {
        this.lastEmittedPartial = fullText;
        this.emit('partial', { text: fullText });
      }
      return;
    }

    if (text) {
      this.activeSegmentText = text;
      const fullText = this.composeFullText();
      if (fullText && fullText !== this.lastEmittedPartial) {
        this.lastEmittedPartial = fullText;
        this.emit('partial', { text: fullText });
      }
    }
  }
}

/** Detects whether Doubao IME (`DoubaoIme.app` / DoubaoIme) is installed on the host machine. */
export function detectDoubaoImeInstalled(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
  existsSync: (target: string) => boolean = fs.existsSync,
): boolean {
  const override = env.YURI_DOUBAO_IME_PATH?.trim();
  if (override) {
    return existsSync(override);
  }
  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (platform === 'darwin') {
    const candidates = [
      '/Library/Input Methods/DoubaoIme.app',
      path.join(home, 'Library/Input Methods/DoubaoIme.app'),
      '/Applications/DoubaoIme.app',
      path.join(home, 'Applications/DoubaoIme.app'),
    ];
    return candidates.some((candidate) => existsSync(candidate));
  }
  if (platform === 'win32') {
    const roots = [
      env.ProgramFiles,
      env['ProgramFiles(x86)'],
      env.LOCALAPPDATA,
      env.APPDATA,
    ].filter((dir): dir is string => typeof dir === 'string' && dir.trim().length > 0);
    const candidates: string[] = [];
    for (const root of roots) {
      candidates.push(path.win32.join(root, 'DoubaoIme'));
      candidates.push(path.win32.join(root, 'ByteDance', 'DoubaoIme'));
      candidates.push(path.win32.join(root, 'Programs', 'DoubaoIme'));
      candidates.push(path.win32.join(root, 'Programs', 'ByteDance', 'DoubaoIme'));
    }
    return candidates.some((candidate) => existsSync(candidate));
  }
  return false;
}

export const doubaoAsrProvider: YuriAsrProviderDefinition = {
  id: 'doubao',
  name: '豆包输入法',
  description:
    '通过豆包输入法协议实时流式语音识别转写，支持二遍/三遍语义纠错、自动标点与客户端直连，无需配置 API Key',
  installUrl: DOUBAO_IME_INSTALL_URL,
  platforms: ['darwin', 'win32', 'linux'],
  streaming: true,
  acceptsOpusFrames: true,
  sampleRate: 16_000,
  autoCommitSeconds: 0,
  configSchema: [
    {
      key: 'enablePunctuation',
      label: '自动标点',
      type: 'boolean',
      defaultValue: true,
      description: '识别结果自动添加标点符号',
    },
    {
      key: 'enableTwoPass',
      label: '二遍语义纠错',
      type: 'boolean',
      defaultValue: true,
      description: '启用豆包输入法二遍上下文纠错',
    },
    {
      key: 'enableThreePass',
      label: '三遍精修纠错',
      type: 'boolean',
      defaultValue: true,
      description: '启用豆包输入法三遍语义精修',
    },
    {
      key: 'endpoint',
      label: '服务端地址',
      type: 'string',
      defaultValue: DEFAULT_DOUBAO_IME_ENDPOINT,
      placeholder: DEFAULT_DOUBAO_IME_ENDPOINT,
    },
  ],
  checkAvailability: (ctx) => {
    if (ctx.platform === 'linux' && !ctx.env.YURI_DOUBAO_IME_PATH?.trim()) {
      return { available: true };
    }
    if (!detectDoubaoImeInstalled(ctx.platform, ctx.env)) {
      return {
        available: false,
        reason: '当前宿主电脑未安装豆包输入法，请先安装后重试',
        installUrl: DOUBAO_IME_INSTALL_URL,
      };
    }
    return { available: true };
  },
  isConfigured: () => true,
  createStreamingSession: (config, ctx) => new DoubaoAsrSession(config, ctx),
  getClientDriver: () => ({
    audioFormat: 'opus-20ms',
    code: DOUBAO_CLIENT_DRIVER_CODE,
  }),
  issueDirectTicket: (rawConfig, ctx) => {
    const cfg = resolveDoubaoImeConfig(rawConfig);
    let origin: string;
    try {
      const parsed = new URL(cfg.endpoint);
      if (parsed.protocol !== 'wss:') return null;
      origin = `${parsed.protocol}//${parsed.host}`;
    } catch {
      return null;
    }
    const deviceId = getOrCreateDeviceId(ctx.storage);
    return {
      ticket: {
        endpoint: cfg.endpoint,
        appId: cfg.appId,
        appKey: cfg.appKey,
        deviceId,
        enablePunctuation: cfg.enablePunctuation,
        enableTwoPass: cfg.enableTwoPass,
        enableThreePass: cfg.enableThreePass,
        enableTextFilter: cfg.enableTextFilter,
        removeSpaceBetweenHanNum: cfg.removeSpaceBetweenHanNum,
        removeSpaceBetweenHanEng: cfg.removeSpaceBetweenHanEng,
      },
      expiresAt: Date.now() + 12 * 3600 * 1000,
      allowedOrigins: [origin],
    };
  },
};
