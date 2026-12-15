import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  buildDoubaoImeRequest,
  DEFAULT_DOUBAO_IME_APP_KEY,
  DOUBAO_IME_INSTALL_URL,
  DoubaoAsrSession,
  detectDoubaoImeInstalled,
  doubaoAsrProvider,
  parseDoubaoImeResponse,
} from '../src/providers/doubao.js';
import {
  detectWeTypeInstalled,
  WeTypeAsrSession,
  wetypeAsrProvider,
} from '../src/providers/wetype.js';
import {
  aes256EcbDecrypt,
  aes256EcbEncrypt,
  deriveSecp128r1AesKey,
  generateSecp128r1KeyPair,
  generateWeTypeDeviceCode,
  pbEncodeBytes,
  pbEncodeString,
  pbEncodeUInt,
  pbParse,
  snappyCompress,
  snappyDecompress,
  WETYPE_HANDSHAKE_AES_KEY,
} from '../src/providers/wetype-crypto.js';
import { WeTypeOpusEncoder } from '../src/providers/wetype-opus.js';
import type { DialUpstreamSocket, UpstreamSocket, YuriAsrSessionContext } from '../src/types.js';

function makeMemoryStorage() {
  const map = new Map<string, unknown>();
  return {
    get: <T = unknown>(key: string) => map.get(key) as T | undefined,
    set: (key: string, value: unknown) => {
      map.set(key, value);
    },
    delete: (key: string) => {
      map.delete(key);
    },
  };
}

describe('WeType crypto, protobuf, snappy, and Opus encoding', () => {
  it('derives identical secp128r1 ECDH shared secret on both sides', () => {
    const alice = generateSecp128r1KeyPair();
    const bob = generateSecp128r1KeyPair();
    expect(alice.publicKeyHex).toMatch(/^04[0-9A-F]{64}$/);
    const k1 = deriveSecp128r1AesKey(alice.privateKey, bob.publicKeyHex);
    const k2 = deriveSecp128r1AesKey(bob.privateKey, alice.publicKeyHex);
    expect(k1).toBeTruthy();
    expect(k1).toBe(k2);
    expect(k1?.length).toBe(32);
  });

  it('round-trips AES-256-ECB, Snappy, and Protobuf payloads', () => {
    const payload = Buffer.concat([
      pbEncodeString(2, 'voice-12345'),
      pbEncodeUInt(5, 5),
      pbEncodeBytes(4, Buffer.from('hello-wetype-asr', 'utf8')),
    ]);
    const compressed = snappyCompress(payload);
    const encrypted = aes256EcbEncrypt(WETYPE_HANDSHAKE_AES_KEY, compressed);
    const decrypted = aes256EcbDecrypt(WETYPE_HANDSHAKE_AES_KEY, encrypted);
    const restored = snappyDecompress(decrypted);
    expect(restored.equals(payload)).toBe(true);

    const fields = pbParse(restored);
    expect(fields[0]).toEqual({ field: 2, kind: 'bytes', value: Buffer.from('voice-12345') });
    expect(fields[1]).toEqual({ field: 5, kind: 'varint', value: 5n });
    expect(fields[2]).toEqual({ field: 4, kind: 'bytes', value: Buffer.from('hello-wetype-asr') });

    const devCode = generateWeTypeDeviceCode('Mac17,8');
    expect(devCode).toMatch(/^MAC0+Mac17,8[a-z]{12}[0-9A-F]{32}$/);
  });

  it('encodes 16kHz mono PCM16LE into TROpusTool #!OPUS_RAW_V1 frames', () => {
    const encoder = new WeTypeOpusEncoder();
    const pcm = Buffer.alloc(3200); // 100 ms = 5 x 20 ms frames
    for (let i = 0; i < 1600; i += 1) {
      pcm.writeInt16LE(Math.round(Math.sin(i * 0.15) * 12000), i * 2);
    }
    const first = encoder.encodeFrames(pcm);
    expect(first.subarray(0, 13).toString('ascii')).toBe('#!OPUS_RAW_V1');
    expect([...first.subarray(13, 16)]).toEqual([0x02, 0x01, 0x00]);
    expect(first.length).toBeGreaterThan(26);

    // Second chunk should NOT repeat the 16-byte header
    const second = encoder.encodeFrames(pcm);
    expect(second.subarray(0, 13).toString('ascii')).not.toBe('#!OPUS_RAW_V1');
    encoder.close();
  });
});

describe('WeTypeAsrSession protocol flow', () => {
  it('completes ECDH handshake, streams Opus chunks, and prefers light-polished f14 text', async () => {
    const serverKeyPair = generateSecp128r1KeyPair();
    let sharedAesKey = '';
    const storage = makeMemoryStorage();

    const dial: DialUpstreamSocket = (_url, options, events): UpstreamSocket => {
      expect(options.protocols).toEqual(['wxws_pb']);
      let open = true;
      queueMicrotask(() => events.open('wxws_pb'));

      const sendTunnelReply = (
        seq: number,
        status: number,
        body: Buffer,
        headers: ReadonlyArray<readonly [string, string]> = [],
      ) => {
        const rspParts: Buffer[] = [pbEncodeUInt(2, status)];
        for (const [k, v] of headers) {
          rspParts.push(
            pbEncodeBytes(4, Buffer.concat([pbEncodeString(1, k), pbEncodeString(2, v)])),
          );
        }
        rspParts.push(pbEncodeBytes(5, body));
        const frame = Buffer.concat([
          pbEncodeUInt(2, seq),
          pbEncodeBytes(4, Buffer.concat(rspParts)),
        ]);
        queueMicrotask(() => events.message(new Uint8Array(frame)));
      };

      return {
        send(raw) {
          const buf = Buffer.from(raw as Uint8Array);
          let taskId = 0;
          let httpReq: Buffer = Buffer.alloc(0);
          for (const f of pbParse(buf)) {
            if (f.field === 3 && f.kind === 'varint') taskId = Number(f.value);
            if (f.field === 5 && f.kind === 'bytes') httpReq = f.value;
          }
          let reqPath = '';
          let reqBody: Buffer = Buffer.alloc(0);
          for (const f of pbParse(httpReq)) {
            if (f.field === 3 && f.kind === 'bytes') reqPath = f.value.toString('utf8');
            if (f.field === 6 && f.kind === 'bytes') reqBody = f.value;
          }

          if (reqPath === '/oauth_pubkey_v2') {
            const dec = aes256EcbDecrypt(WETYPE_HANDSHAKE_AES_KEY, reqBody);
            let clientPub = '';
            for (const f of pbParse(dec)) {
              if (f.field === 1 && f.kind === 'bytes') clientPub = f.value.toString('utf8');
            }
            sharedAesKey = deriveSecp128r1AesKey(serverKeyPair.privateKey, clientPub) ?? '';
            const replyPlain = Buffer.concat([
              pbEncodeString(2, serverKeyPair.publicKeyHex),
              pbEncodeString(4, 'gen-token-xyz'),
            ]);
            sendTunnelReply(taskId, 200, aes256EcbEncrypt(WETYPE_HANDSHAKE_AES_KEY, replyPlain));
            return;
          }

          if (reqPath === '/gen_uin_v2') {
            const replyPlain = pbEncodeUInt(2, 987654321);
            sendTunnelReply(taskId, 200, aes256EcbEncrypt(sharedAesKey, replyPlain));
            return;
          }

          if (reqPath === '/api_v2') {
            const dec = aes256EcbDecrypt(sharedAesKey, reqBody);
            const first = pbParse(dec)[0];
            const inner = first && first.kind === 'bytes' ? pbParse(first.value) : [];
            const isEnd = inner.some((f) => f.field === 6 && f.kind === 'varint' && f.value === 1n);

            const rspInner = Buffer.concat([
              pbEncodeString(4, isEnd ? '那个嗯测试一下' : '那个嗯测试'),
              pbEncodeString(14, isEnd ? '测试一下。' : '测试'),
              pbEncodeUInt(5, isEnd ? 1 : 0),
            ]);
            const rspOuter = pbEncodeBytes(1, rspInner);
            sendTunnelReply(taskId, 200, aes256EcbEncrypt(sharedAesKey, rspOuter));
          }
        },
        close() {
          if (!open) return;
          open = false;
          events.close(1000, 'closed');
        },
        isOpen: () => open,
      };
    };

    const ctx: YuriAsrSessionContext = {
      platform: 'darwin',
      fetch,
      dial,
      storage,
      env: {},
      dataDir: '/tmp',
    };

    const session = new WeTypeAsrSession({ preferRefinedText: true }, ctx);
    const partials: string[] = [];
    const finals: string[] = [];
    session.on('partial', (ev: { text: string }) => partials.push(ev.text));
    session.on('final', (ev: { text: string }) => finals.push(ev.text));

    await session.connect();
    expect(storage.get('wetype.uin')).toBe('987654321');
    expect(storage.get('wetype.aesKey')).toBe(sharedAesKey);

    const pcm = Buffer.alloc(3200, 1);
    session.appendPcm16(pcm);
    session.commit();

    await new Promise((r) => setTimeout(r, 80));
    expect(partials).toEqual(['测试']);
    expect(finals).toEqual(['测试一下。']);
    session.close();
  });

  it('passes through pre-encoded Opus frames without re-encoding when appendOpusFrames is used', async () => {
    const storage = makeMemoryStorage();
    storage.set('wetype.uin', '123456');
    storage.set('wetype.aesKey', '0123456789abcdef0123456789abcdef');
    const receivedAudioPayloads: Buffer[] = [];

    const dial: DialUpstreamSocket = (_url, _options, events): UpstreamSocket => {
      let open = true;
      queueMicrotask(() => events.open('wxws_pb'));
      const sendReply = (seq: number, isFinal: boolean) => {
        const inner = Buffer.concat([
          pbEncodeString(14, isFinal ? '直通成功。' : '直通'),
          pbEncodeUInt(5, isFinal ? 1 : 0),
        ]);
        const outer = pbEncodeBytes(1, inner);
        const enc = aes256EcbEncrypt('0123456789abcdef0123456789abcdef', outer);
        const rsp = Buffer.concat([pbEncodeUInt(2, 200), pbEncodeBytes(5, enc)]);
        const frame = Buffer.concat([pbEncodeUInt(2, seq), pbEncodeBytes(4, rsp)]);
        queueMicrotask(() => events.message(new Uint8Array(frame)));
      };

      return {
        send(raw) {
          const buf = Buffer.from(raw as Uint8Array);
          let taskId = 0;
          let httpReq: Buffer = Buffer.alloc(0);
          for (const f of pbParse(buf)) {
            if (f.field === 3 && f.kind === 'varint') taskId = Number(f.value);
            if (f.field === 5 && f.kind === 'bytes') httpReq = f.value;
          }
          let reqBody: Buffer = Buffer.alloc(0);
          for (const f of pbParse(httpReq)) {
            if (f.field === 6 && f.kind === 'bytes') reqBody = f.value;
          }
          const dec = aes256EcbDecrypt('0123456789abcdef0123456789abcdef', reqBody);
          const outer = pbParse(dec);
          const inner = outer[0]?.kind === 'bytes' ? outer[0].value : Buffer.alloc(0);
          let isEnd = false;
          for (const f of pbParse(inner)) {
            if (f.field === 4 && f.kind === 'bytes') receivedAudioPayloads.push(f.value);
            if (f.field === 6 && f.kind === 'varint' && f.value === 1n) isEnd = true;
          }
          sendReply(taskId, isEnd);
        },
        close() {
          open = false;
          events.close(1000, 'done');
        },
        isOpen: () => open,
      };
    };

    const session = new WeTypeAsrSession(
      { preferRefinedText: true },
      { platform: 'darwin', fetch, dial, storage, env: {}, dataDir: '/tmp' },
    );
    const finals: string[] = [];
    session.on('final', (ev: { text: string }) => finals.push(ev.text));
    await session.connect();

    // Two pre-encoded framed packets: [u16_le(4), 4 bytes]
    const pkt1 = Buffer.from([4, 0, 0xaa, 0xbb, 0xcc, 0xdd]);
    const pkt2 = Buffer.from([3, 0, 0x11, 0x22, 0x33]);
    session.appendOpusFrames(pkt1);
    session.appendOpusFrames(pkt2);
    session.commit();

    await new Promise((r) => setTimeout(r, 80));
    expect(receivedAudioPayloads.length).toBe(2);
    expect(receivedAudioPayloads[0]?.subarray(0, 13).toString('ascii')).toBe('#!OPUS_RAW_V1');
    expect(receivedAudioPayloads[0]?.subarray(16).equals(pkt1)).toBe(true);
    expect(receivedAudioPayloads[1]?.equals(pkt2)).toBe(true);
    expect(finals).toEqual(['直通成功。']);
    session.close();
  });
});

describe('DoubaoAsrSession Doubao IME protobuf protocol', () => {
  it('encodes WebSocketRequest frames, streams audio chunks, handles partials/VAD, and finalizes on SessionFinished', async () => {
    const reqBuf = buildDoubaoImeRequest({
      appkey: DEFAULT_DOUBAO_IME_APP_KEY,
      event: 'TaskRequest',
      payload: '{"timestamp_ms":1700000000000}',
      data: Buffer.from([1, 2, 3, 4]),
      taskId: 'deadbeef00112233445566778899aabb',
      seqId: 7,
    });
    const reqFields = pbParse(reqBuf);
    const getBytes = (fields: ReturnType<typeof pbParse>, num: number): Buffer | undefined => {
      const f = fields.find((item) => item.field === num && item.kind === 'bytes');
      return f?.kind === 'bytes' ? f.value : undefined;
    };
    const getVarint = (fields: ReturnType<typeof pbParse>, num: number): bigint | undefined => {
      const f = fields.find((item) => item.field === num && item.kind === 'varint');
      return f?.kind === 'varint' ? f.value : undefined;
    };
    expect(getBytes(reqFields, 2)?.toString('utf8')).toBe(DEFAULT_DOUBAO_IME_APP_KEY);
    expect(getBytes(reqFields, 3)?.toString('utf8')).toBe('ASR');
    expect(getBytes(reqFields, 5)?.toString('utf8')).toBe('TaskRequest');
    expect(getBytes(reqFields, 7)).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(getVarint(reqFields, 9)).toBe(7n);

    const makeServerFrame = (opts: {
      event?: string;
      statusCode?: number;
      statusText?: string;
      payload?: string;
      taskId?: string;
    }) => {
      const parts: Buffer[] = [];
      if (opts.taskId) parts.push(pbEncodeString(1, opts.taskId));
      if (opts.event) parts.push(pbEncodeString(4, opts.event));
      if (opts.statusCode !== undefined) parts.push(pbEncodeUInt(5, opts.statusCode));
      if (opts.statusText) parts.push(pbEncodeString(6, opts.statusText));
      if (opts.payload) parts.push(pbEncodeString(7, opts.payload));
      return Buffer.concat(parts);
    };

    const parsedSample = parseDoubaoImeResponse(
      makeServerFrame({
        event: 'SessionFinished',
        statusCode: 20_000_000,
        statusText: 'OK',
        payload: '{"results":[{"text":"你好世界","is_interim":false}]}',
        taskId: 'task-1',
      }),
    );
    expect(parsedSample.event).toBe('SessionFinished');
    expect(parsedSample.statusCode).toBe(20_000_000);
    expect(parsedSample.taskId).toBe('task-1');

    const sentEvents: string[] = [];
    const sentSeqIds: number[] = [];
    const emitter = new EventEmitter();
    const storage = makeMemoryStorage();
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};

    const dial: DialUpstreamSocket = (url, options, events): UpstreamSocket => {
      capturedUrl = url;
      capturedHeaders = options.headers;
      let open = true;
      queueMicrotask(() => events.open(''));
      emitter.on('reply', (buf: Buffer) => events.message(new Uint8Array(buf)));
      return {
        send(data) {
          const fields = pbParse(Buffer.from(data as Uint8Array));
          const ev = getBytes(fields, 5)?.toString('utf8');
          const seq = getVarint(fields, 9);
          if (ev) sentEvents.push(ev);
          if (seq !== undefined) sentSeqIds.push(Number(seq));
        },
        close() {
          if (!open) return;
          open = false;
          events.close(1000, 'done');
        },
        isOpen: () => open,
      };
    };

    const session = new DoubaoAsrSession(
      {},
      { platform: 'darwin', fetch, dial, storage, env: {}, dataDir: '/tmp' },
    );
    const partials: string[] = [];
    const finals: string[] = [];
    session.on('partial', (ev: { text: string }) => partials.push(ev.text));
    session.on('final', (ev: { text: string }) => finals.push(ev.text));

    await session.connect();
    const deviceId = storage.get<string>('doubaoIme.deviceId');
    expect(deviceId).toMatch(/^7\d{15}$/);
    expect(capturedUrl).toContain('aid=685343');
    expect(capturedUrl).toContain(`device_id=${deviceId}`);
    expect(capturedHeaders['proto-version']).toBe('v2');
    expect(capturedHeaders['sdk-version']).toBe('2');
    expect(capturedHeaders['x-tt-e-k']).toBe(`${deviceId}+W`);

    // 1280 bytes (2 x 20ms frames) + 100 bytes tail (zero-padded to 3rd frame on commit)
    session.appendPcm16(Buffer.alloc(1380, 2));

    emitter.emit(
      'reply',
      makeServerFrame({
        statusCode: 20_000_000,
        payload: JSON.stringify({ results: [{ text: '豆包输入法', is_interim: true }] }),
      }),
    );
    emitter.emit(
      'reply',
      makeServerFrame({
        statusCode: 20_000_000,
        payload: JSON.stringify({
          results: [{ text: '豆包输入法，', is_interim: false, is_vad_finished: true }],
        }),
      }),
    );

    session.commit();

    emitter.emit(
      'reply',
      makeServerFrame({
        statusCode: 20_000_000,
        payload: JSON.stringify({ results: [{ text: '测试成功。', is_interim: false }] }),
      }),
    );
    emitter.emit(
      'reply',
      makeServerFrame({
        event: 'SessionFinished',
        statusCode: 20_000_000,
      }),
    );

    expect(sentEvents).toEqual([
      'StartTask',
      'StartSession',
      'TaskRequest',
      'TaskRequest',
      'TaskRequest',
      'FinishSession',
      'FinishTask',
    ]);
    expect(sentSeqIds).toEqual([1, 2, 3]);
    expect(partials).toEqual(['豆包输入法', '豆包输入法，', '豆包输入法，测试成功。']);
    expect(finals).toEqual(['豆包输入法，测试成功。']);
    session.close();
  });

  it('forwards pre-encoded Opus frames directly as speech_opus TaskRequests without transcoding', async () => {
    const receivedAudio: Buffer[] = [];
    let startSessionPayload = '';
    const emitter = new EventEmitter();
    const storage = makeMemoryStorage();

    const dial: DialUpstreamSocket = (_url, _options, events): UpstreamSocket => {
      let open = true;
      queueMicrotask(() => events.open(''));
      emitter.on('reply', (buf: Buffer) => events.message(new Uint8Array(buf)));
      return {
        send(data) {
          const fields = pbParse(Buffer.from(data as Uint8Array));
          const evField = fields.find((f) => f.field === 5 && f.kind === 'bytes');
          const ev = evField?.kind === 'bytes' ? evField.value.toString('utf8') : '';
          if (ev === 'StartSession') {
            const payloadField = fields.find((f) => f.field === 6 && f.kind === 'bytes');
            if (payloadField?.kind === 'bytes') {
              startSessionPayload = payloadField.value.toString('utf8');
            }
          } else if (ev === 'TaskRequest') {
            const dataField = fields.find((f) => f.field === 7 && f.kind === 'bytes');
            if (dataField?.kind === 'bytes') receivedAudio.push(dataField.value);
          } else if (ev === 'FinishSession') {
            queueMicrotask(() => {
              const parts = [
                pbEncodeUInt(5, 20_000_000),
                pbEncodeString(
                  7,
                  JSON.stringify({ results: [{ text: '直通测试成功。', is_interim: false }] }),
                ),
              ];
              emitter.emit('reply', Buffer.concat(parts));
              emitter.emit(
                'reply',
                Buffer.concat([pbEncodeString(4, 'SessionFinished'), pbEncodeUInt(5, 20_000_000)]),
              );
            });
          }
        },
        close() {
          if (!open) return;
          open = false;
          events.close(1000, 'done');
        },
        isOpen: () => open,
      };
    };

    expect(doubaoAsrProvider.acceptsOpusFrames).toBe(true);
    const session = new DoubaoAsrSession(
      {},
      { platform: 'darwin', fetch, dial, storage, env: {}, dataDir: '/tmp' },
    );
    const finals: string[] = [];
    session.on('final', (ev: { text: string }) => finals.push(ev.text));

    await session.connect();
    expect(JSON.parse(startSessionPayload).audio_info.format).toBe('speech_opus');

    // Framed buffer containing two 20ms Opus packets: [u16_le(4), ...] + [u16_le(3), ...]
    const framed = Buffer.from([4, 0, 0xaa, 0xbb, 0xcc, 0xdd, 3, 0, 0x11, 0x22, 0x33]);
    session.appendOpusFrames(framed);
    session.commit();

    await new Promise((r) => setTimeout(r, 30));
    expect(receivedAudio).toEqual([
      Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]),
      Buffer.from([0x11, 0x22, 0x33]),
    ]);
    expect(finals).toEqual(['直通测试成功。']);
    session.close();
  });

  it('detects installed Doubao IME on macOS and Windows and reports installUrl when missing', async () => {
    expect(doubaoAsrProvider.name).toBe('豆包输入法');
    expect(doubaoAsrProvider.installUrl).toBe(DOUBAO_IME_INSTALL_URL);
    expect(
      detectDoubaoImeInstalled(
        'darwin',
        { HOME: '/Users/tester' },
        (p) => p === '/Library/Input Methods/DoubaoIme.app',
      ),
    ).toBe(true);
    expect(detectDoubaoImeInstalled('darwin', { HOME: '/Users/tester' }, () => false)).toBe(false);
    expect(
      detectDoubaoImeInstalled(
        'win32',
        { ProgramFiles: 'C:\\Program Files' },
        (p) => p === 'C:\\Program Files\\ByteDance\\DoubaoIme',
      ),
    ).toBe(true);
    expect(detectDoubaoImeInstalled('linux', {}, () => true)).toBe(false);

    const missing = await doubaoAsrProvider.checkAvailability?.({
      platform: 'darwin',
      fetch,
      dial: () => {
        throw new Error('unused');
      },
      storage: makeMemoryStorage(),
      env: { YURI_DOUBAO_IME_PATH: '/nonexistent/DoubaoIme.app' },
      dataDir: '/tmp',
    });
    expect(missing).toEqual({
      available: false,
      reason: '当前宿主电脑未安装豆包输入法，请先安装后重试',
      installUrl: DOUBAO_IME_INSTALL_URL,
    });
  });
});

describe('WeType IME host installation detection', () => {
  it('detects installed WeType on macOS and Windows and reports installUrl when missing', async () => {
    expect(
      detectWeTypeInstalled(
        'darwin',
        { HOME: '/Users/tester' },
        (p) => p === '/Library/Input Methods/WeType.app',
      ),
    ).toBe(true);
    expect(detectWeTypeInstalled('darwin', { HOME: '/Users/tester' }, () => false)).toBe(false);
    expect(
      detectWeTypeInstalled(
        'win32',
        { ProgramFiles: 'C:\\Program Files' },
        (p) => p === 'C:\\Program Files\\Tencent\\WeType',
      ),
    ).toBe(true);
    expect(detectWeTypeInstalled('linux', {}, () => true)).toBe(false);

    const missing = await wetypeAsrProvider.checkAvailability?.({
      platform: 'darwin',
      fetch,
      dial: () => {
        throw new Error('unused');
      },
      storage: makeMemoryStorage(),
      env: { YURI_WETYPE_PATH: '/nonexistent/WeType.app' },
      dataDir: '/tmp',
    });
    expect(missing).toEqual({
      available: false,
      reason: '当前宿主电脑未安装微信输入法，请先安装后重试',
      installUrl: 'https://z.weixin.qq.com/',
    });
  });
});
