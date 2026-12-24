import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  buildDoubaoImeRequest,
  DEFAULT_DOUBAO_IME_APP_KEY,
  DoubaoAsrSession,
  doubaoAsrProvider,
  parseDoubaoImeResponse,
} from '../src/providers/doubao.js';
import { WeTypeAsrSession, wetypeAsrProvider } from '../src/providers/wetype.js';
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
  sha256Upper,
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
    let endRequestCount = 0;
    let connections = 0;
    const storage = makeMemoryStorage();

    const dial: DialUpstreamSocket = (_url, options, events): UpstreamSocket => {
      expect(options.protocols).toEqual(['wxws_pb']);
      connections++;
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
            expect(inner.filter((f) => f.field >= 22).map((f) => f.field)).toEqual([22, 23, 24]);
            const isEnd = inner.some((f) => f.field === 6 && f.kind === 'varint' && f.value === 1n);
            if (isEnd) endRequestCount += 1;
            const isFinal = isEnd && endRequestCount > 41;

            const rspInner = Buffer.concat([
              pbEncodeString(4, isFinal ? '那个嗯测试一下' : '那个嗯测试'),
              pbEncodeString(14, isFinal ? '测试一下。' : '测试'),
              pbEncodeUInt(5, isFinal ? 1 : 0),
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

    await new Promise((r) => setTimeout(r, 2_000));
    expect(partials).toEqual(['测试']);
    expect(finals).toEqual(['测试一下。']);
    session.close();

    const first = await wetypeAsrProvider.issueDirectTicket?.({}, ctx);
    expect(connections).toBe(1);
    expect(first?.expiresAt).toBe(storage.get('wetype.expiresAt'));
    storage.set('wetype.expiresAt', Date.now() - 1);
    const renewed = await Promise.all(
      [true, false].map((preferRefinedText) =>
        wetypeAsrProvider.issueDirectTicket?.({ preferRefinedText }, ctx),
      ),
    );
    expect(connections).toBe(2);
    expect(renewed.map((item) => item?.ticket.preferRefinedText)).toEqual([true, false]);
    expect(renewed[0]?.expiresAt).toBeGreaterThan(Date.now());
    expect(renewed[0]?.expiresAt).toBe(renewed[1]?.expiresAt);
    storage.delete('wetype.expiresAt');
    await wetypeAsrProvider.issueDirectTicket?.({}, ctx);
    expect(connections).toBe(3);
    await wetypeAsrProvider.issueDirectTicket?.({}, { ...ctx, forceRefresh: true });
    expect(connections).toBe(4);
  });

  it.each([
    [true, '直通成功。', '直通成功。'],
    [true, '', '我想问一下，就是我昨天的外卖，不对，是前天的咖啡。'],
    [false, '', '嗯，那个我我想问一下，就是我昨天的外卖，不对，是前天的咖啡。'],
  ] as const)('passes through Opus and resolves WeType finals (prefer=%s, f14=%s)', async (prefer, refined, expected) => {
    const storage = makeMemoryStorage();
    storage.set('wetype.uin', '123456');
    storage.set('wetype.expiresAt', Date.now() + 60_000);
    storage.set('wetype.aesKey', '0123456789abcdef0123456789abcdef');
    const receivedAudioPayloads: Buffer[] = [];

    const dial: DialUpstreamSocket = (_url, _options, events): UpstreamSocket => {
      let open = true;
      queueMicrotask(() => events.open('wxws_pb'));
      const sendReply = (seq: number, isFinal: boolean) => {
        const inner = Buffer.concat([
          pbEncodeString(
            4,
            isFinal ? '嗯，那个我我想问一下，就是我昨天的外卖，不对，是前天的咖啡。' : '直通',
          ),
          pbEncodeString(14, isFinal ? refined : '直通'),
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
      { preferRefinedText: prefer },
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
    expect(finals).toEqual([expected]);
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

    setTimeout(() => {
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
    }, 1_800);

    await new Promise((r) => setTimeout(r, 2_000));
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

  it('exposes Doubao IME across macOS, Windows, and Linux without local IME install checks', () => {
    expect(doubaoAsrProvider.name).toBe('豆包输入法');
    expect(doubaoAsrProvider.platforms).toEqual(['darwin', 'win32', 'linux']);
    expect(doubaoAsrProvider.checkAvailability).toBeUndefined();
    expect(
      doubaoAsrProvider.isConfigured?.(
        {},
        {
          platform: 'darwin',
          fetch,
          dial: () => {
            throw new Error('unused');
          },
          storage: makeMemoryStorage(),
          env: {},
          dataDir: '/tmp',
        },
      ),
    ).toBe(true);
  });
});

describe('WeType ASR provider availability', () => {
  it('exposes WeType across macOS, Windows, and Linux without local IME install checks', () => {
    expect(wetypeAsrProvider.name).toBe('微信输入法');
    expect(wetypeAsrProvider.platforms).toEqual(['darwin', 'win32', 'linux']);
    expect(wetypeAsrProvider.checkAvailability).toBeUndefined();
    expect(
      wetypeAsrProvider.isConfigured?.(
        {},
        {
          platform: 'win32',
          fetch,
          dial: () => {
            throw new Error('unused');
          },
          storage: makeMemoryStorage(),
          env: {},
          dataDir: '/tmp',
        },
      ),
    ).toBe(true);
  });
});

describe('Direct client drivers & ticket issuance', () => {
  it('compiles WeType client driver once, reuses it across sessions, streams Opus, and signals ticketExpired on 5004', async () => {
    const storage = makeMemoryStorage();
    storage.set('wetype.uin', '987654321');
    storage.set('wetype.expiresAt', Date.now() + 60_000);
    storage.set('wetype.aesKey', '0123456789abcdef0123456789abcdef');

    const ctx = {
      platform: 'darwin' as const,
      fetch,
      dial: () => {
        throw new Error('dial should not run when uin/aesKey are cached');
      },
      storage,
      env: {},
      dataDir: '/tmp',
    };

    const driverDef = await wetypeAsrProvider.getClientDriver?.(ctx);
    const issued = await wetypeAsrProvider.issueDirectTicket?.({}, ctx);
    expect(driverDef?.audioFormat).toBe('opus-20ms');
    expect(issued?.allowedOrigins).toEqual(['wss://wetype.weixin.qq.com']);
    expect(issued?.ticket.uin).toBe('987654321');
    if (!driverDef || !issued) throw new Error('missing wetype driver or ticket');

    const compiled = new Function('runtime', driverDef.code);
    let replyStatus = 200;
    let finalRaw = '';
    let finalRefined = '手机直连完成。';
    let expectedOptions = [22, 23, 24];
    const receivedPayloads: Buffer[] = [];
    const runtime = {
      async wsConnect(
        _url: string,
        _opts: { headers?: Record<string, string>; protocols?: readonly string[] },
        events: {
          onMessage?: (data: string | Uint8Array) => void;
          onClose?: (code: number, reason: string) => void;
        },
      ) {
        let open = true;
        return {
          send(data: Uint8Array) {
            let taskId = 0;
            let httpReq: Uint8Array = Buffer.alloc(0);
            for (const f of pbParse(data)) {
              if (f.field === 3 && f.kind === 'varint') taskId = Number(f.value);
              if (f.field === 5 && f.kind === 'bytes') httpReq = f.value;
            }
            let reqBody: Uint8Array = Buffer.alloc(0);
            for (const f of pbParse(httpReq)) {
              if (f.field === 6 && f.kind === 'bytes') reqBody = f.value;
            }
            const dec = aes256EcbDecrypt('0123456789abcdef0123456789abcdef', reqBody);
            const inner = pbParse(dec)[0];
            let isEnd = false;
            if (inner?.kind === 'bytes') {
              expect(
                pbParse(inner.value)
                  .filter((f) => f.field >= 22)
                  .map((f) => f.field),
              ).toEqual(expectedOptions);
              for (const f of pbParse(inner.value)) {
                if (f.field === 4 && f.kind === 'bytes') receivedPayloads.push(f.value);
                if (f.field === 6 && f.kind === 'varint' && f.value === 1n) isEnd = true;
              }
            }
            const rspInner = Buffer.concat([
              pbEncodeString(4, isEnd ? finalRaw : ''),
              pbEncodeString(14, isEnd ? finalRefined : '手机直连'),
              pbEncodeUInt(5, isEnd ? 1 : 0),
            ]);
            const rspEnc = aes256EcbEncrypt(
              '0123456789abcdef0123456789abcdef',
              pbEncodeBytes(1, rspInner),
            );
            const httpRsp = Buffer.concat([
              pbEncodeUInt(2, replyStatus),
              pbEncodeBytes(5, replyStatus === 200 ? rspEnc : Buffer.alloc(0)),
            ]);
            const env = Buffer.concat([pbEncodeUInt(2, taskId), pbEncodeBytes(4, httpRsp)]);
            queueMicrotask(() => events.onMessage?.(new Uint8Array(env)));
          },
          close() {
            open = false;
          },
          isOpen: () => open,
        };
      },
      crypto: {
        md5Hex: (d: Uint8Array | string) => md5Upper(typeof d === 'string' ? Buffer.from(d) : d),
        sha256Hex: (d: Uint8Array | string) =>
          sha256Upper(typeof d === 'string' ? d : Buffer.from(d).toString('utf8')),
        randomBytes: (n: number) => new Uint8Array(n).fill(7),
        randomUUID: () => '11111111-2222-3333-4444-555555555555',
        aes256EcbEncrypt: (k: string, d: Uint8Array) => new Uint8Array(aes256EcbEncrypt(k, d)),
        aes256EcbDecrypt: (k: string, d: Uint8Array) => new Uint8Array(aes256EcbDecrypt(k, d)),
      },
      utf8Encode: (s: string) => new Uint8Array(Buffer.from(s, 'utf8')),
      utf8Decode: (b: Uint8Array) => Buffer.from(b).toString('utf8'),
      now: () => 1_700_000_000_000,
    };

    const driver = compiled(runtime) as {
      createSession: (ticket: Record<string, unknown>) => {
        connect: () => Promise<void>;
        pushAudio: (chunk: Uint8Array) => void;
        commit: () => void;
        close: () => void;
        onPartial: (cb: (text: string) => void) => void;
        onFinal: (cb: (text: string) => void) => void;
        onError: (cb: (err: Error, meta?: { ticketExpired?: boolean }) => void) => void;
      };
    };

    // Session 1: normal streaming + final
    const s1 = driver.createSession(issued.ticket);
    const partials: string[] = [];
    const finals: string[] = [];
    s1.onPartial((t) => partials.push(t));
    s1.onFinal((t) => finals.push(t));
    await s1.connect();
    s1.pushAudio(new Uint8Array([3, 0, 0xaa, 0xbb, 0xcc]));
    s1.commit();
    await new Promise((r) => setTimeout(r, 40));
    expect(receivedPayloads[0]?.subarray(0, 13).toString('ascii')).toBe('#!OPUS_RAW_V1');
    expect(partials).toEqual(['手机直连']);
    expect(finals).toEqual(['手机直连完成。']);
    s1.close();

    for (const [prefer, raw, refined, expected] of [
      [
        true,
        '嗯，那个我我想问一下，就是我昨天的外卖，不对，是前天的咖啡。',
        '',
        '我想问一下，就是我昨天的外卖，不对，是前天的咖啡。',
      ],
      [true, '我想，嗯，就是我想确认 WeType。', '  ', '我想，就是我想确认 WeType。'],
      [true, '嗯，那个我想问。', '嗯，原样保留。', '嗯，原样保留。'],
      [false, '呃，然后呢，我想问。', '整理稿', '呃，然后呢，我想问。'],
      [true, '那个接口就是我要的，人人都说好。', '', '那个接口就是我要的，人人都说好。'],
      [true, '嗯。', '', '嗯。'],
    ] as const) {
      finalRaw = raw;
      expectedOptions = prefer ? [22, 23, 24] : [24];
      finalRefined = refined;
      const session = driver.createSession({ ...issued.ticket, preferRefinedText: prefer });
      const result = new Promise<string>((resolve, reject) => {
        session.onFinal(resolve);
        session.onError(reject);
      });
      await session.connect();
      session.pushAudio(new Uint8Array([2, 0, 0xaa, 0xbb]));
      session.commit();
      expect(await result).toBe(expected);
      session.close();
    }

    // Session 2: reuse same compiled driver without re-compiling; 5004 triggers ticketExpired
    replyStatus = 5004;
    const s2 = driver.createSession(issued.ticket);
    const errors: Array<{ expired?: boolean }> = [];
    s2.onError((_e, meta) => errors.push({ expired: meta?.ticketExpired }));
    await s2.connect();
    s2.pushAudio(new Uint8Array([2, 0, 0x01, 0x02]));
    await new Promise((r) => setTimeout(r, 20));
    expect(errors).toEqual([{ expired: true }]);
    s2.close();
  });

  it('compiles Doubao client driver once, connects with IME headers, and streams Opus packets', async () => {
    const storage = makeMemoryStorage();
    const ctx = {
      platform: 'darwin' as const,
      fetch,
      dial: () => {
        throw new Error('unused');
      },
      storage,
      env: {},
      dataDir: '/tmp',
    };
    const driverDef = await doubaoAsrProvider.getClientDriver?.(ctx);
    const issued = await doubaoAsrProvider.issueDirectTicket?.({}, ctx);
    expect(driverDef?.audioFormat).toBe('opus-20ms');
    expect(issued?.allowedOrigins).toEqual(['wss://frontier-audio-ime-ws.doubao.com']);

    const sentEvents: string[] = [];
    let seenHeaders: Record<string, string> = {};
    const runtime = {
      async wsConnect(
        _url: string,
        opts: { headers?: Record<string, string> },
        events: { onMessage?: (data: string | Uint8Array) => void },
      ) {
        seenHeaders = opts.headers ?? {};
        let open = true;
        return {
          send(data: Uint8Array) {
            const evField = pbParse(data).find((f) => f.field === 5 && f.kind === 'bytes');
            const ev = evField?.kind === 'bytes' ? evField.value.toString('utf8') : '';
            sentEvents.push(ev);
            if (ev === 'FinishSession') {
              setTimeout(() => {
                events.onMessage?.(
                  new Uint8Array(
                    Buffer.concat([
                      pbEncodeUInt(5, 20_000_000),
                      pbEncodeString(
                        7,
                        JSON.stringify({
                          results: [{ text: '豆包手机直连。', is_interim: false }],
                        }),
                      ),
                    ]),
                  ),
                );
                events.onMessage?.(
                  new Uint8Array(
                    Buffer.concat([
                      pbEncodeString(4, 'SessionFinished'),
                      pbEncodeUInt(5, 20_000_000),
                    ]),
                  ),
                );
              }, 1_800);
            }
          },
          close() {
            open = false;
          },
          isOpen: () => open,
        };
      },
      crypto: {
        md5Hex: () => '',
        sha256Hex: () => '',
        randomBytes: (n: number) => new Uint8Array(n),
        randomUUID: () => 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        aes256EcbEncrypt: (_k: string, d: Uint8Array) => d,
        aes256EcbDecrypt: (_k: string, d: Uint8Array) => d,
      },
      utf8Encode: (s: string) => new Uint8Array(Buffer.from(s, 'utf8')),
      utf8Decode: (b: Uint8Array) => Buffer.from(b).toString('utf8'),
      now: () => 1_700_000_000_000,
    };

    if (!driverDef || !issued) throw new Error('missing doubao driver or ticket');
    const driver = new Function('runtime', driverDef.code)(runtime) as {
      createSession: (ticket: Record<string, unknown>) => {
        connect: () => Promise<void>;
        pushAudio: (chunk: Uint8Array) => void;
        commit: () => void;
        close: () => void;
        onFinal: (cb: (text: string) => void) => void;
      };
    };
    const session = driver.createSession(issued.ticket);
    const finals: string[] = [];
    session.onFinal((t) => finals.push(t));
    await session.connect();
    expect(seenHeaders['proto-version']).toBe('v2');
    session.pushAudio(new Uint8Array([3, 0, 1, 2, 3, 2, 0, 4, 5]));
    session.commit();
    await new Promise((r) => setTimeout(r, 2_000));
    expect(sentEvents).toEqual([
      'StartTask',
      'StartSession',
      'TaskRequest',
      'TaskRequest',
      'FinishSession',
      'FinishTask',
    ]);
    expect(finals).toEqual(['豆包手机直连。']);
    session.close();
  });
});
