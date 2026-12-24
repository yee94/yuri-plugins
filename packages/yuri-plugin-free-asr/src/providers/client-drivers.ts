import { WETYPE_SIGN_KEY } from './wetype-crypto.js';

// Embedded verbatim in the direct driver. Keep this function free of module dependencies.
export function resolveWeTypeFinal(
  raw: string,
  refined: string,
  prefer: boolean,
  partial = '',
): string {
  if (!prefer) return raw.trim() ? raw : refined.trim() ? refined : partial;
  if (refined.trim()) return refined;
  const source = raw.trim() ? raw : partial;
  // An end flag can arrive without a refined transcript. Preserve corrections and names.
  const cleaned = source
    .replace(/(^|[，。！？；,!?]\s*)(?:[嗯呃]+[，,、]\s*)+(?=\S)/g, '$1')
    .replace(/(^|[，。！？；,!?]\s*)那个(?=我+(?:想|要|觉得|打算|准备))/g, '$1')
    .replace(/(^|[，。！？；,!?]\s*|就是)([我你他她])\2+(?=[\u4e00-\u9fff])/g, '$1$2');
  return cleaned.trim() ? cleaned : source;
}

/**
 * Self-contained client driver factory body for WeType direct streaming ASR.
 * Compiled ONCE per hash on the client QuickJS engine and reused across dictations.
 */
export const WETYPE_CLIENT_DRIVER_CODE = `
const SIGN_KEY = ${JSON.stringify(WETYPE_SIGN_KEY)};
const OPUS_HEADER = new Uint8Array([
  0x23, 0x21, 0x4f, 0x50, 0x55, 0x53, 0x5f, 0x52, 0x41, 0x57, 0x5f, 0x56, 0x31, 0x02, 0x01, 0x00
]);
const FINAL_POLL_INTERVAL_MS = 40;
const FINAL_POLL_MAX = 250;
const resolveFinal = ${resolveWeTypeFinal.toString()};

function concatBytes(parts) {
  let total = 0;
  for (let i = 0; i < parts.length; i++) total += parts[i].length;
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], off);
    off += parts[i].length;
  }
  return out;
}

function encodeVarint(value) {
  let v = typeof value === 'bigint' ? value : BigInt(value);
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return new Uint8Array(out);
}

function pbUInt(field, value) {
  return concatBytes([encodeVarint((field << 3) | 0), encodeVarint(value)]);
}

function pbBytes(field, bytes) {
  return concatBytes([encodeVarint((field << 3) | 2), encodeVarint(bytes.length), bytes]);
}

function pbStr(field, text) {
  return pbBytes(field, runtime.utf8Encode(text));
}

function pbParse(buf) {
  const out = [];
  let i = 0;
  const readVarint = () => {
    let val = 0n;
    let shift = 0n;
    while (i < buf.length) {
      const b = buf[i++];
      val |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return val;
      shift += 7n;
    }
    return null;
  };
  while (i < buf.length) {
    const tag = readVarint();
    if (tag === null) break;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (wire === 0) {
      const val = readVarint();
      if (val === null) break;
      out.push({ field, kind: 'varint', value: val });
    } else if (wire === 2) {
      const lenBig = readVarint();
      if (lenBig === null) break;
      const len = Number(lenBig);
      if (i + len > buf.length) break;
      out.push({ field, kind: 'bytes', value: buf.subarray(i, i + len) });
      i += len;
    } else {
      break;
    }
  }
  return out;
}

function snappyCompress(data) {
  const parts = [encodeVarint(data.length)];
  let i = 0;
  while (i < data.length) {
    const chunkLen = Math.min(65536, data.length - i);
    const ln = chunkLen - 1;
    if (ln < 60) parts.push(new Uint8Array([ln << 2]));
    else if (ln < 256) parts.push(new Uint8Array([60 << 2, ln]));
    else parts.push(new Uint8Array([61 << 2, ln & 0xff, (ln >> 8) & 0xff]));
    parts.push(data.subarray(i, i + chunkLen));
    i += chunkLen;
  }
  return concatBytes(parts);
}

function snappyDecompress(buf) {
  let i = 0;
  while (i < buf.length) {
    const b = buf[i++];
    if ((b & 0x80) === 0) break;
  }
  const out = [];
  while (i < buf.length) {
    const tag = buf[i++];
    const type = tag & 3;
    if (type === 0) {
      let len = tag >> 2;
      if (len >= 60) {
        const nb = len - 59;
        len = 0;
        for (let k = 0; k < nb && i + k < buf.length; k++) len |= (buf[i + k] || 0) << (8 * k);
        i += nb;
      }
      len += 1;
      const end = Math.min(buf.length, i + len);
      for (let p = i; p < end; p++) out.push(buf[p] || 0);
      i = end;
    } else {
      let len = 0;
      let offset = 0;
      if (type === 1) {
        len = ((tag >> 2) & 7) + 4;
        offset = ((tag >> 5) << 8) | (buf[i++] || 0);
      } else if (type === 2) {
        len = (tag >> 2) + 1;
        offset = (buf[i++] || 0) | ((buf[i++] || 0) << 8);
      } else {
        len = (tag >> 2) + 1;
        offset = (buf[i++] || 0) | ((buf[i++] || 0) << 8) | ((buf[i++] || 0) << 16) | ((buf[i++] || 0) << 24);
      }
      if (offset <= 0 || offset > out.length) break;
      for (let k = 0; k < len; k++) out.push(out[out.length - offset] || 0);
    }
  }
  return new Uint8Array(out);
}

function randomLowercase(count) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz';
  const bytes = runtime.crypto.randomBytes(count);
  let out = '';
  for (let i = 0; i < count; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

function randomDigits(count) {
  const bytes = runtime.crypto.randomBytes(count);
  let out = '';
  for (let i = 0; i < count; i++) out += String(bytes[i] % 10);
  return out;
}

return {
  createSession(ticket) {
    const host = String(ticket.host || 'wetype.weixin.qq.com');
    const clientVersion = String(ticket.clientVersion || '3.0.0(670)');
    const systemVersion = String(ticket.systemVersion || '27.0.0');
    const preferRefinedText = ticket.preferRefinedText !== false;
    const refinementOptions = preferRefinedText
      ? concatBytes([pbUInt(22, 1), pbUInt(23, 1), pbUInt(24, 1)])
      : pbUInt(24, 1);
    const uin = String(ticket.uin || '');
    const aesKey = String(ticket.aesKey || '');
    const voiceId = randomDigits(25);

    let ws = null;
    let seqId = 0;
    let totalAudioOffset = 0;
    let headerSent = false;
    let lastPartialText = '';
    let endFlagReceived = false;
    let closed = false;
    const inFlight = new Set();
    const waiters = new Map();
    const listeners = { partial: [], final: [], error: [] };

    const emitPartial = (text) => { for (const cb of listeners.partial) cb(text); };
    const emitFinal = (text) => { for (const cb of listeners.final) cb(text); };
    const emitError = (err, meta) => { for (const cb of listeners.error) cb(err, meta); };

    const failWaiters = (err) => {
      for (const [, waiter] of waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(err);
      }
      waiters.clear();
    };

    const handleWsFrame = (data) => {
      let seq = 0;
      let httpRspData = new Uint8Array(0);
      for (const field of pbParse(data)) {
        if (field.field === 2 && field.kind === 'varint') seq = Number(field.value);
        if (field.field === 4 && field.kind === 'bytes') httpRspData = field.value;
      }
      if (seq === 0) return;
      let status = 0;
      const headers = {};
      let body = new Uint8Array(0);
      for (const field of pbParse(httpRspData)) {
        if (field.field === 2 && field.kind === 'varint') status = Number(field.value);
        else if (field.field === 4 && field.kind === 'bytes') {
          let k = '';
          let v = '';
          for (const hf of pbParse(field.value)) {
            if (hf.field === 1 && hf.kind === 'bytes') k = runtime.utf8Decode(hf.value).toLowerCase();
            if (hf.field === 2 && hf.kind === 'bytes') v = runtime.utf8Decode(hf.value);
          }
          if (k) headers[k] = v;
        } else if (field.field === 5 && field.kind === 'bytes') {
          body = field.value;
        }
      }
      const waiter = waiters.get(seq);
      if (!waiter) return;
      waiters.delete(seq);
      clearTimeout(waiter.timer);
      waiter.resolve({ status, headers, body });
    };

    const sendTunnelRequest = (taskId, path, headers, body) => {
      if (!ws || !ws.isOpen()) return Promise.reject(new Error('WeType ASR WebSocket is not open'));
      const httpParts = [pbStr(1, 'POST'), pbStr(3, path), pbStr(4, '')];
      for (let i = 0; i < headers.length; i++) {
        httpParts.push(pbBytes(5, concatBytes([pbStr(1, headers[i][0]), pbStr(2, headers[i][1])])));
      }
      httpParts.push(pbBytes(6, body));
      const httpReq = concatBytes(httpParts);
      const env = concatBytes([pbUInt(1, 0), pbUInt(2, 0), pbUInt(3, taskId), pbBytes(5, httpReq)]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(taskId);
          reject(new Error('WeType ASR tunnel request timed out'));
        }, 10000);
        waiters.set(taskId, { resolve, reject, timer });
        try {
          ws.send(env);
        } catch (err) {
          clearTimeout(timer);
          waiters.delete(taskId);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    };

    const sendVoiceInner = async (taskId, inner) => {
      const payload = pbBytes(1, inner);
      const compressed = payload.length >= 301;
      const rawBody = compressed ? snappyCompress(payload) : payload;
      const compType = compressed ? '2' : '1';
      const enc = runtime.crypto.aes256EcbEncrypt(aesKey, rawBody);
      const ts = String(runtime.now());
      const traceId = randomLowercase(16);
      const bodyMd5 = runtime.crypto.md5Hex(enc).toUpperCase();
      const sign = runtime.crypto
        .sha256Hex('5' + clientVersion + '245480' + ts + bodyMd5 + uin + traceId + String(taskId) + SIGN_KEY)
        .toUpperCase();

      const resp = await sendTunnelRequest(
        taskId,
        '/api_v2',
        [
          ['Kb-Uin', uin],
          ['Kb-SharedKeySuffix', aesKey.slice(-4)],
          ['Kb-CmdId', '4548'],
          ['Kb-SubCmdId', '0'],
          ['Kb-OsType', '5'],
          ['Kb-Version', clientVersion],
          ['Kb-SystemVersion', systemVersion],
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
          ['HOST', host],
        ],
        enc,
      );

      if (resp.status === 5004 || resp.status === 5011) {
        const err = new Error('WeType ASR ticket expired (' + resp.status + ')');
        if (!closed) emitError(err, { ticketExpired: true });
        return;
      }
      if (resp.status !== 200 || resp.body.length === 0) return;

      let dec = runtime.crypto.aes256EcbDecrypt(aesKey, resp.body);
      if (resp.headers['kb-compressiontype'] === '2') {
        dec = snappyDecompress(dec);
      }
      const outer = pbParse(dec);
      const first = outer[0];
      if (!first || first.kind !== 'bytes') return;
      let f4 = '';
      let f14 = '';
      let endFlag = 0n;
      for (const field of pbParse(first.value)) {
        if (field.field === 4 && field.kind === 'bytes') f4 = runtime.utf8Decode(field.value);
        if (field.field === 5 && field.kind === 'varint') endFlag = field.value;
        if (field.field === 14 && field.kind === 'bytes') f14 = runtime.utf8Decode(field.value);
      }
      const text = preferRefinedText ? (f14 || f4) : (f4 || f14);
      if (endFlag === 1n) {
        if (!endFlagReceived) {
          endFlagReceived = true;
          emitFinal(resolveFinal(f4, f14, preferRefinedText, lastPartialText));
        }
      } else if (text && text !== lastPartialText) {
        lastPartialText = text;
        emitPartial(text);
      }
    };

    const track = (promise) => {
      const wrapped = promise
        .catch((err) => {
          if (!closed) emitError(err instanceof Error ? err : new Error(String(err)));
        })
        .finally(() => {
          inFlight.delete(wrapped);
        });
      inFlight.add(wrapped);
    };

    const sendChunk = async (opusData, isEnd) => {
      seqId += 1;
      totalAudioOffset += opusData.length;
      const currentSeq = seqId;
      const parts = [pbStr(2, voiceId)];
      if (opusData.length > 0) parts.push(pbBytes(4, opusData));
      parts.push(pbUInt(5, 5));
      if (isEnd) parts.push(pbUInt(6, 1));
      parts.push(pbUInt(7, currentSeq));
      parts.push(pbUInt(11, totalAudioOffset));
      parts.push(refinementOptions);
      await sendVoiceInner(currentSeq, concatBytes(parts));
    };

    return {
      async connect() {
        if (!uin || aesKey.length !== 32) {
          const err = new Error('WeType direct ticket missing credentials');
          emitError(err, { ticketExpired: true });
          throw err;
        }
        ws = await runtime.wsConnect(
          'wss://' + host + '/',
          { headers: {}, protocols: ['wxws_pb'] },
          {
            onMessage(data) {
              if (data instanceof Uint8Array) handleWsFrame(data);
            },
            onClose(_code, reason) {
              const err = new Error(reason || 'WeType ASR WebSocket closed');
              failWaiters(err);
              if (!closed && !endFlagReceived) {
                closed = true;
                emitError(err);
              }
            },
            onError(err) {
              failWaiters(err);
              if (!closed && !endFlagReceived) emitError(err);
            },
          },
        );
      },
      pushAudio(framedOpus) {
        if (closed || !framedOpus || framedOpus.length === 0) return;
        const payload = headerSent ? framedOpus : concatBytes([OPUS_HEADER, framedOpus]);
        headerSent = true;
        track(sendChunk(payload, false));
      },
      commit() {
        if (closed) return;
        const pending = [...inFlight];
        track((async () => {
          if (pending.length > 0) await Promise.allSettled(pending);
          if (closed || endFlagReceived) return;
          await sendChunk(new Uint8Array(0), true);
          for (let poll = 1; !endFlagReceived && !closed && poll <= FINAL_POLL_MAX; poll++) {
            await new Promise((r) => setTimeout(r, FINAL_POLL_INTERVAL_MS));
            if (endFlagReceived || closed) break;
            const inner = concatBytes([
              pbStr(2, voiceId),
              pbUInt(5, 5),
              pbUInt(6, 1),
              pbUInt(11, totalAudioOffset),
              refinementOptions,
            ]);
            await sendVoiceInner(seqId + poll, inner);
          }
          if (!endFlagReceived && !closed) {
            endFlagReceived = true;
            emitFinal(resolveFinal(lastPartialText, '', preferRefinedText));
          }
        })());
      },
      close() {
        if (closed) return;
        closed = true;
        failWaiters(new Error('WeType ASR session closed'));
        try { ws?.close(1000, 'done'); } catch {}
        ws = null;
      },
      onPartial(cb) { listeners.partial.push(cb); },
      onFinal(cb) { listeners.final.push(cb); },
      onError(cb) { listeners.error.push(cb); },
    };
  },
};
`;

/**
 * Self-contained client driver factory body for Doubao IME direct streaming ASR.
 * Compiled ONCE per hash on the client QuickJS engine and reused across dictations.
 */
export const DOUBAO_CLIENT_DRIVER_CODE = `
function concatBytes(parts) {
  let total = 0;
  for (let i = 0; i < parts.length; i++) total += parts[i].length;
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], off);
    off += parts[i].length;
  }
  return out;
}

function encodeVarint(value) {
  let v = typeof value === 'bigint' ? value : BigInt(value);
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return new Uint8Array(out);
}

function pbUInt(field, value) {
  return concatBytes([encodeVarint((field << 3) | 0), encodeVarint(value)]);
}

function pbBytes(field, bytes) {
  return concatBytes([encodeVarint((field << 3) | 2), encodeVarint(bytes.length), bytes]);
}

function pbStr(field, text) {
  return pbBytes(field, runtime.utf8Encode(text));
}

function pbParse(buf) {
  const out = [];
  let i = 0;
  const readVarint = () => {
    let val = 0n;
    let shift = 0n;
    while (i < buf.length) {
      const b = buf[i++];
      val |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return val;
      shift += 7n;
    }
    return null;
  };
  while (i < buf.length) {
    const tag = readVarint();
    if (tag === null) break;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (wire === 0) {
      const val = readVarint();
      if (val === null) break;
      out.push({ field, kind: 'varint', value: val });
    } else if (wire === 2) {
      const lenBig = readVarint();
      if (lenBig === null) break;
      const len = Number(lenBig);
      if (i + len > buf.length) break;
      out.push({ field, kind: 'bytes', value: buf.subarray(i, i + len) });
      i += len;
    } else {
      break;
    }
  }
  return out;
}

function buildReq(p) {
  const parts = [];
  if (p.token) parts.push(pbStr(1, p.token));
  if (p.appkey) parts.push(pbStr(2, p.appkey));
  parts.push(pbStr(3, p.namespace || 'ASR'));
  if (p.version) parts.push(pbStr(4, p.version));
  if (p.event) parts.push(pbStr(5, p.event));
  if (p.payload) parts.push(pbStr(6, p.payload));
  if (p.data && p.data.length > 0) parts.push(pbBytes(7, p.data));
  if (p.taskId) parts.push(pbStr(8, p.taskId));
  if (p.seqId && p.seqId > 0) parts.push(pbUInt(9, p.seqId));
  if (p.sessionId) parts.push(pbStr(10, p.sessionId));
  return concatBytes(parts);
}

function parseRes(raw) {
  let event = '';
  let statusCode = 0;
  let statusText = '';
  let payload = '';
  for (const field of pbParse(raw)) {
    if (field.kind === 'varint' && field.field === 5) {
      statusCode = Number(BigInt.asIntN(32, field.value));
    } else if (field.kind === 'bytes') {
      if (field.field === 4) event = runtime.utf8Decode(field.value);
      else if (field.field === 6) statusText = runtime.utf8Decode(field.value);
      else if (field.field === 7) payload = runtime.utf8Decode(field.value);
    }
  }
  return { event, statusCode, statusText, payload };
}

function unpackOpus(framed) {
  const packets = [];
  let off = 0;
  while (off + 2 <= framed.length) {
    const len = framed[off] | (framed[off + 1] << 8);
    off += 2;
    if (len === 0 || off + len > framed.length) break;
    packets.push(framed.subarray(off, off + len));
    off += len;
  }
  return packets;
}

return {
  createSession(ticket) {
    const endpoint = String(ticket.endpoint || '');
    const appId = String(ticket.appId || '');
    const appKey = String(ticket.appKey || '');
    const deviceId = String(ticket.deviceId || '');
    const taskId = runtime.crypto.randomUUID().replace(/-/g, '').toLowerCase();

    let ws = null;
    let seqId = 0;
    const committedSegments = [];
    let activeSegmentText = '';
    let lastEmittedPartial = '';
    let committed = false;
    let finalEmitted = false;
    let closed = false;
    const listeners = { partial: [], final: [], error: [] };

    const composeFullText = () =>
      (activeSegmentText ? [...committedSegments, activeSegmentText] : committedSegments).join('');
    const emitPartial = (text) => { for (const cb of listeners.partial) cb(text); };
    const emitFinalOnce = (text) => {
      if (finalEmitted) return;
      finalEmitted = true;
      for (const cb of listeners.final) cb(text);
    };
    const emitError = (err, meta) => { for (const cb of listeners.error) cb(err, meta); };

    const sendReq = (params) => {
      if (!ws || !ws.isOpen()) return;
      ws.send(buildReq(params));
    };

    const handleFrame = (raw) => {
      if (closed) return;
      const res = parseRes(raw);
      if (res.event === 'TaskStarted' || res.event === 'SessionStarted') return;
      if (res.event === 'SessionFailed' || res.event === 'TaskFailed') {
        emitError(new Error('Doubao IME ASR error (' + res.event + ', code ' + res.statusCode + '): ' + (res.statusText || 'unknown')));
        closeSession();
        return;
      }
      if (res.event === 'SessionFinished' || res.event === 'TaskFinished') {
        emitFinalOnce(composeFullText());
        closeSession();
        return;
      }
      if (res.statusCode !== 0 && res.statusCode !== 20000000) {
        emitError(new Error('Doubao IME ASR error (code ' + res.statusCode + '): ' + (res.statusText || res.event || 'server error')));
        closeSession();
        return;
      }
      if (!res.payload) return;
      let parsed;
      try { parsed = JSON.parse(res.payload); } catch { return; }
      const first = parsed && Array.isArray(parsed.results) ? parsed.results[0] : null;
      if (!first) return;
      const text = typeof first.text === 'string' ? first.text : '';
      const isInterim = first.is_interim !== undefined ? Boolean(first.is_interim) : true;
      const isVadFinished = Boolean(first.is_vad_finished);
      if (!isInterim || isVadFinished) {
        if (text) {
          if (committed) activeSegmentText = text;
          else {
            committedSegments.push(text);
            activeSegmentText = '';
          }
        }
        const fullText = composeFullText();
        if (fullText && fullText !== lastEmittedPartial) {
          lastEmittedPartial = fullText;
          emitPartial(fullText);
        }
        return;
      }
      if (text) {
        activeSegmentText = text;
        const fullText = composeFullText();
        if (fullText && fullText !== lastEmittedPartial) {
          lastEmittedPartial = fullText;
          emitPartial(fullText);
        }
      }
    };

    const closeSession = () => {
      if (closed) return;
      closed = true;
      const sock = ws;
      ws = null;
      if (sock && sock.isOpen()) {
        try { sock.send(buildReq({ appkey: appKey, event: 'FinishTask', taskId })); } catch {}
        try { sock.close(1000, 'client close'); } catch {}
      }
    };

    return {
      async connect() {
        const sep = endpoint.includes('?') ? '&' : '?';
        const qs = [
          ['aid', appId],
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
        ].map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
        const url = endpoint + sep + qs;

        ws = await runtime.wsConnect(
          url,
          {
            headers: {
              'proto-version': 'v2',
              'sdk-version': '2',
              'x-tt-token': '',
              'x-tt-e-k': deviceId + '+W',
              'x-custom-keepalive': 'true',
            },
          },
          {
            onMessage(data) {
              if (data instanceof Uint8Array) handleFrame(data);
            },
            onClose(code, reason) {
              if (!closed) {
                if (committed && !finalEmitted) {
                  emitFinalOnce(composeFullText());
                } else if (!committed && code !== 1000) {
                  emitError(new Error('Doubao IME ASR closed unexpectedly (' + code + '): ' + reason));
                }
                closed = true;
                ws = null;
              }
            },
            onError(err) {
              if (!closed && !finalEmitted) emitError(err);
            },
          },
        );

        sendReq({ appkey: appKey, event: 'StartTask', taskId });
        const startPayload = JSON.stringify({
          audio_info: { channel: 1, format: 'speech_opus', sample_rate: 16000 },
          enable_punctuation: ticket.enablePunctuation !== false,
          enable_speech_rejection: false,
          extra: {
            app_name: 'oime_macos',
            app_version: '1.0.2',
            cell_compress_rate: 8,
            device_brand: 'Apple',
            device_id: deviceId,
            device_model: 'Mac',
            disable_user_words: false,
            enable_asr_format: true,
            enable_asr_threepass: ticket.enableThreePass !== false,
            enable_asr_twopass: ticket.enableTwoPass !== false,
            enable_print_chinese: true,
            enable_text_filter: ticket.enableTextFilter !== false,
            finish_wait_offline_time: 1000,
            format_space_at_newline: false,
            input_mode: 'wave',
            join_user_experience_improve_program: false,
            max_wait_switch_offline_time: 4000,
            offline_wait_online_interval_time: 200,
            offline_wait_online_time: 1000,
            os: 'macOS',
            os_version: '15.6.0',
            remove_space_between_han_eng: Boolean(ticket.removeSpaceBetweenHanEng),
            remove_space_between_han_num: ticket.removeSpaceBetweenHanNum !== false,
            retry_server_code: [],
            strong_ddc: true,
            use_twopass_retry: true,
          },
        });
        sendReq({ appkey: appKey, event: 'StartSession', payload: startPayload, taskId });
      },
      pushAudio(framedOpus) {
        if (closed || !framedOpus || framedOpus.length === 0) return;
        const packets = unpackOpus(framedOpus);
        for (let i = 0; i < packets.length; i++) {
          seqId += 1;
          sendReq({
            appkey: appKey,
            event: 'TaskRequest',
            payload: JSON.stringify({ timestamp_ms: runtime.now() }),
            data: packets[i],
            taskId,
            seqId,
          });
        }
      },
      commit() {
        if (closed || committed) return;
        committed = true;
        sendReq({ appkey: appKey, event: 'FinishSession', taskId });
      },
      close: closeSession,
      onPartial(cb) { listeners.partial.push(cb); },
      onFinal(cb) { listeners.final.push(cb); },
      onError(cb) { listeners.error.push(cb); },
    };
  },
};
`;
