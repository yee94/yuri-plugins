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
import { WETYPE_CLIENT_DRIVER_CODE } from './client-drivers.js';
import {
  aes256EcbDecrypt,
  aes256EcbEncrypt,
  deriveSecp128r1AesKey,
  generateSecp128r1KeyPair,
  generateWeTypeDeviceCode,
  md5Upper,
  pbEncodeBytes,
  pbEncodeString,
  pbEncodeUInt,
  pbParse,
  randomDigits,
  randomLowercase,
  sha256Upper,
  snappyCompress,
  snappyDecompress,
  WETYPE_HANDSHAKE_AES_KEY,
  WETYPE_SIGN_KEY,
} from './wetype-crypto.js';
import { WETYPE_OPUS_HEADER, WeTypeOpusEncoder } from './wetype-opus.js';

export interface WeTypeConfig {
  readonly host: string;
  readonly deviceName: string;
  readonly clientVersion: string;
  readonly systemVersion: string;
  readonly preferRefinedText: boolean;
}

const DEFAULT_WETYPE_CONFIG: WeTypeConfig = {
  host: 'wetype.weixin.qq.com',
  deviceName: 'Mac17,8',
  clientVersion: '3.0.0(670)',
  systemVersion: '27.0.0',
  preferRefinedText: true,
};

const CHUNK_BYTES = 3200; // 100 ms of 16 kHz 16-bit mono PCM (5 x 20 ms Opus frames)
const STORAGE_UIN_KEY = 'wetype.uin';
const STORAGE_AES_KEY = 'wetype.aesKey';

interface TunnelResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
}

interface PendingWaiter {
  readonly resolve: (value: TunnelResponse) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function resolveWeTypeConfig(raw: Record<string, unknown>): WeTypeConfig {
  const str = (key: string, fallback: string) => {
    const val = raw[key];
    return typeof val === 'string' && val.trim() ? val.trim() : fallback;
  };
  return {
    host: str('host', DEFAULT_WETYPE_CONFIG.host),
    deviceName: str('deviceName', DEFAULT_WETYPE_CONFIG.deviceName),
    clientVersion: str('clientVersion', DEFAULT_WETYPE_CONFIG.clientVersion),
    systemVersion: str('systemVersion', DEFAULT_WETYPE_CONFIG.systemVersion),
    preferRefinedText:
      typeof raw.preferRefinedText === 'boolean'
        ? raw.preferRefinedText
        : DEFAULT_WETYPE_CONFIG.preferRefinedText,
  };
}

export class WeTypeAsrSession extends EventEmitter implements YuriAsrStreamingSession {
  readonly requiredSampleRate = 16_000;
  readonly autoCommitSeconds = 0;

  private readonly config: WeTypeConfig;
  private readonly voiceId: string;
  private opus: WeTypeOpusEncoder | null = null;
  private opusHeaderSent = false;
  private ws: UpstreamSocket | null = null;
  private uin = '';
  private aesKey = '';
  private seqId = 0;
  private totalAudioOffset = 0;
  private pcmCarry: Buffer = Buffer.alloc(0);
  private lastPartialText = '';
  private endFlagReceived = false;
  private closed = false;
  private handshakePromise: Promise<void> | null = null;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly waiters = new Map<number, PendingWaiter>();

  constructor(
    rawConfig: Record<string, unknown>,
    private readonly ctx: YuriAsrSessionContext,
  ) {
    super();
    this.config = resolveWeTypeConfig(rawConfig);
    this.voiceId = randomDigits(25);
  }

  private getOpusEncoder(): WeTypeOpusEncoder {
    if (!this.opus) {
      this.opus = new WeTypeOpusEncoder();
    }
    return this.opus;
  }

  async connect(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.ws?.close(1000, 'connect timeout');
        reject(new Error('WeType ASR WebSocket connect timeout'));
      }, 15_000);

      this.ws = this.ctx.dial(
        `wss://${this.config.host}/`,
        {
          headers: {},
          protocols: ['wxws_pb'],
        },
        {
          open: () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          },
          message: (data) => {
            if (typeof data !== 'string') {
              this.handleWsFrame(Buffer.from(data));
            }
          },
          close: (_code, reason) => {
            const err = new Error(reason || 'WeType ASR WebSocket closed');
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(err);
            }
            this.failPendingWaiters(err);
            if (!this.closed) {
              this.closed = true;
              this.opus?.close();
              this.opus = null;
              this.emit('close');
            }
          },
        },
      );
    });

    const cachedUin = this.ctx.storage.get<string>(STORAGE_UIN_KEY);
    const cachedKey = this.ctx.storage.get<string>(STORAGE_AES_KEY);
    if (cachedUin && cachedKey && cachedKey.length === 32) {
      this.uin = cachedUin;
      this.aesKey = cachedKey;
    } else {
      await this.performHandshake();
    }
  }

  appendPcm16(chunk: Buffer): void {
    if (this.closed || chunk.length === 0) return;
    this.pcmCarry =
      this.pcmCarry.length > 0 ? Buffer.concat([this.pcmCarry, chunk]) : Buffer.from(chunk);
    if (this.pcmCarry.length < CHUNK_BYTES) return;
    // Send complete 20 ms multiples as one pipelined packet instead of serializing multiple RTTs.
    const aligned = this.pcmCarry.length - (this.pcmCarry.length % 640);
    if (aligned < CHUNK_BYTES) return;
    const block = Buffer.from(this.pcmCarry.subarray(0, aligned));
    this.pcmCarry = this.pcmCarry.subarray(aligned);
    const opusData = this.getOpusEncoder().encodeFrames(block);
    this.opusHeaderSent = true;
    this.dispatchEncodedAudio(opusData, false);
  }

  /**
   * Zero-transcode fast path: client already encoded 16 kHz mono 20 ms Opus frames
   * in `[uint16_le(len) + rawOpusPacket]` format. Prepend the 16-byte `#!OPUS_RAW_V1`
   * header once and stream straight into WeType without decoding or re-encoding.
   */
  appendOpusFrames(framedPackets: Buffer): void {
    if (this.closed || framedPackets.length === 0) return;
    const opusData = this.opusHeaderSent
      ? framedPackets
      : Buffer.concat([WETYPE_OPUS_HEADER, framedPackets]);
    this.opusHeaderSent = true;
    this.dispatchEncodedAudio(opusData, false);
  }

  commit(): void {
    if (this.closed) return;
    const remaining = this.pcmCarry;
    this.pcmCarry = Buffer.alloc(0);
    const opusTail =
      remaining.length > 0 ? this.getOpusEncoder().encodeFrames(remaining) : Buffer.alloc(0);
    if (opusTail.length > 0) this.opusHeaderSent = true;
    const pendingBeforeCommit = [...this.inFlight];
    const finishWork = (async () => {
      if (pendingBeforeCommit.length > 0) {
        await Promise.allSettled(pendingBeforeCommit);
      }
      if (this.closed || this.endFlagReceived) return;
      await this.sendEncodedAudioChunk(opusTail, true);
      for (
        let pollIndex = 1;
        !this.endFlagReceived && !this.closed && pollIndex <= 40;
        pollIndex += 1
      ) {
        await new Promise((r) => setTimeout(r, 40));
        if (this.endFlagReceived || this.closed) break;
        await this.sendPollingRequest(pollIndex);
      }
      if (!this.endFlagReceived && !this.closed) {
        this.endFlagReceived = true;
        this.emit('final', { text: this.lastPartialText });
      }
    })();
    this.trackInFlight(finishWork);
  }

  clear(): void {
    this.pcmCarry = Buffer.alloc(0);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failPendingWaiters(new Error('WeType ASR session closed'));
    try {
      this.ws?.close(1000, 'done');
    } catch {
      // Ignore close errors
    }
    this.ws = null;
    this.opus?.close();
    this.opus = null;
  }

  private trackInFlight(promise: Promise<void>): void {
    const tracked = promise
      .catch((error) => {
        if (!this.closed) {
          this.emit('error', error instanceof Error ? error : new Error(String(error)));
        }
      })
      .finally(() => {
        this.inFlight.delete(tracked);
      });
    this.inFlight.add(tracked);
  }

  private dispatchEncodedAudio(opusData: Buffer, isEnd: boolean): void {
    const work = this.sendEncodedAudioChunk(opusData, isEnd);
    this.trackInFlight(work);
  }

  private failPendingWaiters(err: Error): void {
    for (const [, waiter] of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.waiters.clear();
  }

  private async performHandshake(): Promise<void> {
    const { privateKey, publicKeyHex } = generateSecp128r1KeyPair();
    const devCode = generateWeTypeDeviceCode(this.config.deviceName);

    const ecdhReq = Buffer.concat([
      pbEncodeString(1, publicKeyHex),
      pbEncodeString(2, ''),
      pbEncodeUInt(3, 1),
      pbEncodeString(4, devCode),
      pbEncodeString(7, ''),
      pbEncodeString(8, this.config.deviceName),
      pbEncodeString(9, ''),
    ]);

    const encBody = aes256EcbEncrypt(WETYPE_HANDSHAKE_AES_KEY, ecdhReq);
    const ts = String(Date.now());
    const traceId = randomLowercase(16);
    const bodyMd5 = md5Upper(encBody);
    const taskIdDh = 2147483646;
    const signDh = sha256Upper(
      `5${this.config.clientVersion}2${ts}${bodyMd5}${traceId}${taskIdDh}${WETYPE_SIGN_KEY}`,
    );

    const dhResp = await this.sendTunnelRequest(
      taskIdDh,
      '/oauth_pubkey_v2',
      [
        ['Kb-Uin', '0'],
        ['Kb-DeviceCodeRestrictionV2', '1'],
        ['Kb-OsType', '5'],
        ['Kb-Version', this.config.clientVersion],
        ['Kb-SystemVersion', this.config.systemVersion],
        ['Kb-PackageType', '3'],
        ['Use_DebugNet', '0'],
        ['Kb-TimeStamp', ts],
        ['Kb-BodyMd5', bodyMd5],
        ['Kb-TraceId', traceId],
        ['Kb-TaskId', String(taskIdDh)],
        ['Kb-Scene', '2'],
        ['Kb-Sign', signDh],
        ['Content-Length', String(encBody.length)],
        ['Kb-CompressionType', '1'],
        ['Content-Type', 'application/octet-stream'],
        ['HOST', this.config.host],
      ],
      encBody,
    );

    const decDh = aes256EcbDecrypt(WETYPE_HANDSHAKE_AES_KEY, dhResp.body);
    let svrPubHex = '';
    let genUinToken = '';
    for (const field of pbParse(decDh)) {
      if (field.field === 2 && field.kind === 'bytes') svrPubHex = field.value.toString('utf8');
      if (field.field === 4 && field.kind === 'bytes') genUinToken = field.value.toString('utf8');
    }
    const derivedKey = deriveSecp128r1AesKey(privateKey, svrPubHex);
    if (!derivedKey) {
      throw new Error('WeType ASR handshake failed: could not derive secp128r1 shared secret');
    }

    const uinReq = Buffer.concat([
      pbEncodeString(1, devCode),
      pbEncodeString(2, svrPubHex),
      pbEncodeString(4, randomUUID().replace(/-/g, '').toLowerCase()),
      pbEncodeString(5, ''),
    ]);

    const encBody2 = aes256EcbEncrypt(derivedKey, uinReq);
    const ts2 = String(Date.now());
    const traceId2 = randomLowercase(16);
    const bodyMd5_2 = md5Upper(encBody2);
    const taskIdUin = 2147483645;
    const signUin = sha256Upper(
      `5${this.config.clientVersion}2${ts2}${bodyMd5_2}${genUinToken}${traceId2}${taskIdUin}${WETYPE_SIGN_KEY}`,
    );

    const uinResp = await this.sendTunnelRequest(
      taskIdUin,
      '/gen_uin_v2',
      [
        ['Kb-GenUinToken', genUinToken],
        ['Kb-DeviceCodeRestrictionV2', '1'],
        ['Kb-OsType', '5'],
        ['Kb-Version', this.config.clientVersion],
        ['Kb-SystemVersion', this.config.systemVersion],
        ['Kb-PackageType', '3'],
        ['Use_DebugNet', '0'],
        ['Kb-TimeStamp', ts2],
        ['Kb-BodyMd5', bodyMd5_2],
        ['Kb-TraceId', traceId2],
        ['Kb-TaskId', String(taskIdUin)],
        ['Kb-Scene', '2'],
        ['Kb-Sign', signUin],
        ['Content-Length', String(encBody2.length)],
        ['Kb-CompressionType', '1'],
        ['Content-Type', 'application/octet-stream'],
        ['HOST', this.config.host],
      ],
      encBody2,
    );

    const decUin = aes256EcbDecrypt(derivedKey, uinResp.body);
    let newUin = 0n;
    for (const field of pbParse(decUin)) {
      if (field.field === 2 && field.kind === 'varint') newUin = field.value;
    }
    if (newUin === 0n) {
      throw new Error('WeType ASR handshake failed: GenUin_V2 returned uin=0');
    }

    this.uin = newUin.toString();
    this.aesKey = derivedKey;
    this.ctx.storage.set(STORAGE_UIN_KEY, this.uin);
    this.ctx.storage.set(STORAGE_AES_KEY, this.aesKey);
  }

  private async sendEncodedAudioChunk(opusData: Buffer, isEnd: boolean): Promise<void> {
    this.seqId += 1;
    this.totalAudioOffset += opusData.length;
    const currentSeq = this.seqId;

    const parts: Buffer[] = [pbEncodeString(2, this.voiceId)];
    if (opusData.length > 0) parts.push(pbEncodeBytes(4, opusData));
    parts.push(pbEncodeUInt(5, 5));
    if (isEnd) parts.push(pbEncodeUInt(6, 1));
    parts.push(pbEncodeUInt(7, currentSeq));
    parts.push(pbEncodeUInt(11, this.totalAudioOffset));
    parts.push(pbEncodeUInt(24, 1));

    await this.sendVoiceInner(currentSeq, Buffer.concat(parts));
  }

  private async sendPollingRequest(pollIndex: number): Promise<void> {
    const tid = this.seqId + pollIndex;
    const inner = Buffer.concat([
      pbEncodeString(2, this.voiceId),
      pbEncodeUInt(5, 5),
      pbEncodeUInt(6, 1),
      pbEncodeUInt(11, this.totalAudioOffset),
      pbEncodeUInt(24, 1),
    ]);
    await this.sendVoiceInner(tid, inner);
  }

  private async sendVoiceInner(taskId: number, inner: Buffer, allowRetry = true): Promise<void> {
    const payload = pbEncodeBytes(1, inner);
    const compressed = payload.length >= 301;
    const rawBody = compressed ? snappyCompress(payload) : payload;
    const compType = compressed ? '2' : '1';
    const enc = aes256EcbEncrypt(this.aesKey, rawBody);
    const ts = String(Date.now());
    const traceId = randomLowercase(16);
    const bodyMd5 = md5Upper(enc);
    const sign = sha256Upper(
      `5${this.config.clientVersion}245480${ts}${bodyMd5}${this.uin}${traceId}${taskId}${WETYPE_SIGN_KEY}`,
    );

    const resp = await this.sendTunnelRequest(
      taskId,
      '/api_v2',
      [
        ['Kb-Uin', this.uin],
        ['Kb-SharedKeySuffix', this.aesKey.slice(-4)],
        ['Kb-CmdId', '4548'],
        ['Kb-SubCmdId', '0'],
        ['Kb-OsType', '5'],
        ['Kb-Version', this.config.clientVersion],
        ['Kb-SystemVersion', this.config.systemVersion],
        ['Kb-PackageType', '3'],
        ['Use_DebugNet', '0'],
        ['Kb-TimeStamp', ts],
        ['Kb-BodyMd5', bodyMd5],
        ['Kb-TraceId', traceId],
        ['Kb-TaskId', String(taskId)],
        ['Kb-Scene', '2'],
        ['Kb-Sign', sign],
        ['Content-Length', String(enc.length)],
        ['Kb-CompressionType', compType],
        ['Content-Type', 'application/octet-stream'],
        ['HOST', this.config.host],
      ],
      enc,
    );

    if ((resp.status === 5004 || resp.status === 5011) && allowRetry) {
      this.handshakePromise ??= this.performHandshake().finally(() => {
        this.handshakePromise = null;
      });
      await this.handshakePromise;
      return this.sendVoiceInner(taskId, inner, false);
    }
    if (resp.status !== 200 || resp.body.length === 0) return;

    let dec = aes256EcbDecrypt(this.aesKey, resp.body);
    if (resp.headers['kb-compressiontype'] === '2') {
      dec = snappyDecompress(dec);
    }

    const outer = pbParse(dec);
    const first = outer[0];
    if (first?.kind !== 'bytes') return;

    let f4 = '';
    let f14 = '';
    let endFlag = 0n;
    for (const field of pbParse(first.value)) {
      if (field.field === 4 && field.kind === 'bytes') f4 = field.value.toString('utf8');
      if (field.field === 5 && field.kind === 'varint') endFlag = field.value;
      if (field.field === 14 && field.kind === 'bytes') f14 = field.value.toString('utf8');
    }

    const text = this.config.preferRefinedText ? f14 || f4 : f4 || f14;
    if (endFlag === 1n) {
      this.endFlagReceived = true;
      const finalText = text || this.lastPartialText;
      this.emit('final', { text: finalText });
    } else if (text && text !== this.lastPartialText) {
      this.lastPartialText = text;
      this.emit('partial', { text });
    }
  }

  private sendTunnelRequest(
    taskId: number,
    path: string,
    headers: ReadonlyArray<readonly [string, string]>,
    body: Buffer,
  ): Promise<TunnelResponse> {
    const ws = this.ws;
    if (!ws?.isOpen()) {
      return Promise.reject(new Error('WeType ASR WebSocket is not open'));
    }

    const httpParts: Buffer[] = [
      pbEncodeString(1, 'POST'),
      pbEncodeString(3, path),
      pbEncodeString(4, ''),
    ];
    for (const [k, v] of headers) {
      httpParts.push(pbEncodeBytes(5, Buffer.concat([pbEncodeString(1, k), pbEncodeString(2, v)])));
    }
    httpParts.push(pbEncodeBytes(6, body));
    const httpReq = Buffer.concat(httpParts);

    const env = Buffer.concat([
      pbEncodeUInt(1, 0),
      pbEncodeUInt(2, 0),
      pbEncodeUInt(3, taskId),
      pbEncodeBytes(5, httpReq),
    ]);

    return new Promise<TunnelResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(taskId);
        reject(new Error(`WeType ASR tunnel request ${path} timed out`));
      }, 10_000);
      this.waiters.set(taskId, { resolve, reject, timer });
      try {
        ws.send(new Uint8Array(env));
      } catch (error) {
        clearTimeout(timer);
        this.waiters.delete(taskId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private handleWsFrame(data: Buffer): void {
    let seq = 0;
    let httpRspData: Buffer = Buffer.alloc(0);
    for (const field of pbParse(data)) {
      if (field.field === 2 && field.kind === 'varint') seq = Number(field.value);
      if (field.field === 4 && field.kind === 'bytes') httpRspData = field.value;
    }
    if (seq === 0) return;

    let status = 0;
    const headers: Record<string, string> = {};
    let body: Buffer = Buffer.alloc(0);
    for (const field of pbParse(httpRspData)) {
      if (field.field === 2 && field.kind === 'varint') {
        status = Number(field.value);
      } else if (field.field === 4 && field.kind === 'bytes') {
        let k = '';
        let v = '';
        for (const hf of pbParse(field.value)) {
          if (hf.field === 1 && hf.kind === 'bytes') k = hf.value.toString('utf8').toLowerCase();
          if (hf.field === 2 && hf.kind === 'bytes') v = hf.value.toString('utf8');
        }
        if (k) headers[k] = v;
      } else if (field.field === 5 && field.kind === 'bytes') {
        body = field.value;
      }
    }

    const waiter = this.waiters.get(seq);
    if (!waiter) return;
    this.waiters.delete(seq);
    clearTimeout(waiter.timer);
    waiter.resolve({ status, headers, body });
  }
}

const WETYPE_INSTALL_URL = 'https://z.weixin.qq.com/';

/** Detects whether WeType IME is installed on the host machine (macOS / Windows). */
export function detectWeTypeInstalled(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
  existsSync: (target: string) => boolean = fs.existsSync,
): boolean {
  const override = env.YURI_WETYPE_PATH?.trim();
  if (override) {
    return existsSync(override);
  }
  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (platform === 'darwin') {
    const candidates = [
      '/Library/Input Methods/WeType.app',
      path.join(home, 'Library/Input Methods/WeType.app'),
      '/Applications/WeType.app',
      path.join(home, 'Applications/WeType.app'),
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
      candidates.push(path.win32.join(root, 'Tencent', 'WeType'));
      candidates.push(path.win32.join(root, 'WeType'));
    }
    return candidates.some((candidate) => existsSync(candidate));
  }
  return false;
}

export const wetypeAsrProvider: YuriAsrProviderDefinition = {
  id: 'wetype',
  name: '微信输入法',
  description:
    '通过微信输入法协议实时流式语音识别转写，支持轻度语义整理与客户端直连，无需配置 API Key',
  installUrl: WETYPE_INSTALL_URL,
  platforms: ['darwin', 'win32', 'linux'],
  streaming: true,
  acceptsOpusFrames: true,
  sampleRate: 16_000,
  autoCommitSeconds: 0,
  configSchema: [
    {
      key: 'preferRefinedText',
      label: '开启轻度整理',
      type: 'boolean',
      defaultValue: true,
      description: '优先使用微信输入法自带轻度润色后的文本（f14）',
    },
    {
      key: 'host',
      label: '服务端域名',
      type: 'string',
      defaultValue: DEFAULT_WETYPE_CONFIG.host,
      placeholder: DEFAULT_WETYPE_CONFIG.host,
    },
    {
      key: 'deviceName',
      label: '设备标识',
      type: 'string',
      defaultValue: DEFAULT_WETYPE_CONFIG.deviceName,
      placeholder: DEFAULT_WETYPE_CONFIG.deviceName,
    },
  ],
  checkAvailability: (ctx) => {
    if (ctx.platform === 'linux' && !ctx.env.YURI_WETYPE_PATH?.trim()) {
      return { available: true };
    }
    if (!detectWeTypeInstalled(ctx.platform, ctx.env)) {
      return {
        available: false,
        reason: '当前宿主电脑未安装微信输入法，请先安装后重试',
        installUrl: WETYPE_INSTALL_URL,
      };
    }
    return { available: true };
  },
  isConfigured: () => true,
  createStreamingSession: (config, ctx) => new WeTypeAsrSession(config, ctx),
  getClientDriver: () => ({
    audioFormat: 'opus-20ms',
    code: WETYPE_CLIENT_DRIVER_CODE,
  }),
  issueDirectTicket: async (rawConfig, ctx) => {
    const cfg = resolveWeTypeConfig(rawConfig);
    if (ctx.forceRefresh) {
      ctx.storage.delete(STORAGE_UIN_KEY);
      ctx.storage.delete(STORAGE_AES_KEY);
    }
    let uin = ctx.storage.get<string>(STORAGE_UIN_KEY) ?? '';
    let aesKey = ctx.storage.get<string>(STORAGE_AES_KEY) ?? '';
    if (!uin || aesKey.length !== 32) {
      const handshakeSession = new WeTypeAsrSession(rawConfig, ctx);
      try {
        await handshakeSession.connect();
      } finally {
        handshakeSession.close();
      }
      uin = ctx.storage.get<string>(STORAGE_UIN_KEY) ?? '';
      aesKey = ctx.storage.get<string>(STORAGE_AES_KEY) ?? '';
    }
    if (!uin || aesKey.length !== 32) return null;
    const origin = `wss://${cfg.host}`;
    return {
      ticket: {
        host: cfg.host,
        deviceName: cfg.deviceName,
        clientVersion: cfg.clientVersion,
        systemVersion: cfg.systemVersion,
        preferRefinedText: cfg.preferRefinedText,
        uin,
        aesKey,
      },
      expiresAt: Date.now() + 6 * 3600 * 1000,
      allowedOrigins: [origin],
    };
  },
};
