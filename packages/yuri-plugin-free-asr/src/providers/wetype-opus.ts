import OpusScript from 'opusscript';

const FRAME_SAMPLES = 320; // 20 ms @ 16 kHz mono
export const OPUS_FRAME_BYTES = FRAME_SAMPLES * 2; // 640 bytes of Int16LE PCM
const OPUS_SET_BITRATE_REQUEST = 4002;
const DEFAULT_VOICE_BITRATE = 20_000;

export const WETYPE_OPUS_HEADER = Buffer.concat([
  Buffer.from('#!OPUS_RAW_V1', 'ascii'),
  Buffer.from([0x02, 0x01, 0x00]), // 16 kHz, mono, reserved
]);

/**
 * Unpacks `[uint16_le(len) + rawOpusPacket]...` chunks sent by Yuri clients over binary dictation frames.
 */
export function unpackFramedOpusPackets(framed: Buffer): Buffer[] {
  const packets: Buffer[] = [];
  let offset = 0;
  while (offset + 2 <= framed.length) {
    const packetLen = framed.readUInt16LE(offset);
    offset += 2;
    if (packetLen === 0 || offset + packetLen > framed.length) break;
    packets.push(Buffer.from(framed.subarray(offset, offset + packetLen)));
    offset += packetLen;
  }
  return packets;
}

/**
 * Pure WASM/Emscripten Opus encoder producing WeType's TROpusTool `#!OPUS_RAW_V1` framing:
 * 16-byte header on first chunk, followed by `uint16_le(packetLen) + rawOpusPacket` per 20 ms frame.
 */
export class WeTypeOpusEncoder {
  private encoder: OpusScript | null;
  private isFirstChunk = true;

  constructor(bitrate = DEFAULT_VOICE_BITRATE) {
    this.encoder = new OpusScript(16_000, 1, OpusScript.Application.VOIP);
    try {
      this.encoder.encoderCTL(OPUS_SET_BITRATE_REQUEST, bitrate);
    } catch {
      // Fall back to default VOIP bitrate if encoderCTL is unsupported.
    }
  }

  encodeRawPackets(pcm: Buffer): Buffer[] {
    if (!this.encoder || pcm.length === 0) return [];
    const packets: Buffer[] = [];
    for (let offset = 0; offset < pcm.length; offset += OPUS_FRAME_BYTES) {
      const end = Math.min(offset + OPUS_FRAME_BYTES, pcm.length);
      let frame: Buffer;
      if (end - offset === OPUS_FRAME_BYTES) {
        frame = pcm.subarray(offset, end);
      } else {
        frame = Buffer.alloc(OPUS_FRAME_BYTES);
        pcm.copy(frame, 0, offset, end);
      }
      packets.push(Buffer.from(this.encoder.encode(frame, FRAME_SAMPLES)));
    }
    return packets;
  }

  encodeFrames(pcm: Buffer): Buffer {
    if (!this.encoder || pcm.length === 0) return Buffer.alloc(0);
    const parts: Buffer[] = [];
    if (this.isFirstChunk) {
      parts.push(WETYPE_OPUS_HEADER);
      this.isFirstChunk = false;
    }

    for (const encoded of this.encodeRawPackets(pcm)) {
      const lenBuf = Buffer.allocUnsafe(2);
      lenBuf.writeUInt16LE(encoded.length, 0);
      parts.push(lenBuf, encoded);
    }

    return Buffer.concat(parts);
  }

  close(): void {
    if (!this.encoder) return;
    try {
      this.encoder.delete();
    } catch {
      // Ignore double-free errors
    }
    this.encoder = null;
  }
}
