import { REMOTE_FRAME } from "../remote/types";

export interface H264VideoConfig {
  codec: string;
  width: number;
  height: number;
  description: string;
}

export interface H264FramerCallbacks {
  onConfig: (config: H264VideoConfig) => void;
  onChunk: (frame: Uint8Array) => void;
}

export interface H264FramerOptions {
  fallbackWidth?: number;
  fallbackHeight?: number;
  nowMs?: () => number;
}

const MAX_ACCUMULATOR_BYTES = 4 * 1024 * 1024;
const HEADER_BYTES = 10;

const HIGH_PROFILE_IDC_SET = new Set([
  100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135,
]);

function hex2(n: number): string {
  return (n & 0xff).toString(16).toUpperCase().padStart(2, "0");
}

function bytesEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function findStartCode(
  data: Uint8Array,
  from = 0
): { offset: number; length: 3 | 4 } | null {
  const limit = data.length - 2;
  for (let i = Math.max(0, from); i < limit; i++) {
    if (data[i] === 0 && data[i + 1] === 0) {
      if (i + 3 < data.length && data[i + 2] === 0 && data[i + 3] === 1) {
        return { offset: i, length: 4 };
      }
      if (data[i + 2] === 1) {
        return { offset: i, length: 3 };
      }
    }
  }
  return null;
}

function stripEmulationPrevention(nalBody: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < nalBody.length; i++) {
    if (
      i + 2 < nalBody.length &&
      nalBody[i] === 0 &&
      nalBody[i + 1] === 0 &&
      nalBody[i + 2] === 3
    ) {
      out.push(0, 0);
      i += 2;
    } else {
      out.push(nalBody[i]!);
    }
  }
  return new Uint8Array(out);
}

class BitReader {
  private bitOffset = 0;
  constructor(private readonly data: Uint8Array) {}

  readBits(count: number): number {
    let val = 0;
    for (let i = 0; i < count; i++) {
      const byteIdx = this.bitOffset >> 3;
      if (byteIdx >= this.data.length) {
        throw new Error("sps_eof");
      }
      const bitIdx = 7 - (this.bitOffset & 7);
      val = (val << 1) | ((this.data[byteIdx]! >> bitIdx) & 1);
      this.bitOffset++;
    }
    return val >>> 0;
  }

  readUe(): number {
    let leadingZeros = 0;
    while (this.readBits(1) === 0) {
      leadingZeros++;
      if (leadingZeros > 30) throw new Error("sps_ue_overflow");
    }
    if (leadingZeros === 0) return 0;
    const suffix = this.readBits(leadingZeros);
    return (((1 << leadingZeros) - 1) >>> 0) + suffix;
  }

  readSe(): number {
    const code = this.readUe();
    return (code & 1) === 1 ? (code + 1) >> 1 : -(code >> 1);
  }
}

export function parseSpsDimensions(
  sps: Uint8Array
): { width: number; height: number } | null {
  if (sps.length < 4) return null;
  try {
    const rbsp = stripEmulationPrevention(sps.subarray(1));
    const br = new BitReader(rbsp);
    const profileIdc = br.readBits(8);
    br.readBits(8); // constraint_set flags + reserved_zero_2bits
    br.readBits(8); // level_idc
    br.readUe(); // seq_parameter_set_id

    let chromaFormatIdc = 1;
    let separateColourPlaneFlag = 0;
    if (HIGH_PROFILE_IDC_SET.has(profileIdc)) {
      chromaFormatIdc = br.readUe();
      if (chromaFormatIdc === 3) {
        separateColourPlaneFlag = br.readBits(1);
      }
      br.readUe(); // bit_depth_luma_minus8
      br.readUe(); // bit_depth_chroma_minus8
      br.readBits(1); // qpprime_y_zero_transform_bypass_flag
      const scalingMatrixPresent = br.readBits(1);
      if (scalingMatrixPresent === 1) {
        const count = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < count; i++) {
          const present = br.readBits(1);
          if (present === 1) {
            const size = i < 6 ? 16 : 64;
            let lastScale = 8;
            let nextScale = 8;
            for (let j = 0; j < size; j++) {
              if (nextScale !== 0) {
                const delta = br.readSe();
                nextScale = (lastScale + delta + 256) & 0xff;
              }
              lastScale = nextScale === 0 ? lastScale : nextScale;
            }
          }
        }
      }
    }

    br.readUe(); // log2_max_frame_num_minus4
    const picOrderCntType = br.readUe();
    if (picOrderCntType === 0) {
      br.readUe(); // log2_max_pic_order_cnt_lsb_minus4
    } else if (picOrderCntType === 1) {
      br.readBits(1); // delta_pic_order_always_zero_flag
      br.readSe(); // offset_for_non_ref_pic
      br.readSe(); // offset_for_top_to_bottom_field
      const cycleLen = br.readUe();
      for (let i = 0; i < cycleLen; i++) {
        br.readSe();
      }
    }

    br.readUe(); // max_num_ref_frames
    br.readBits(1); // gaps_in_frame_num_value_allowed_flag
    const picWidthInMbsMinus1 = br.readUe();
    const picHeightInMapUnitsMinus1 = br.readUe();
    const frameMbsOnlyFlag = br.readBits(1);
    if (frameMbsOnlyFlag === 0) {
      br.readBits(1); // mb_adaptive_frame_field_flag
    }
    br.readBits(1); // direct_8x8_inference_flag
    const frameCroppingFlag = br.readBits(1);
    let cropLeft = 0;
    let cropRight = 0;
    let cropTop = 0;
    let cropBottom = 0;
    if (frameCroppingFlag === 1) {
      cropLeft = br.readUe();
      cropRight = br.readUe();
      cropTop = br.readUe();
      cropBottom = br.readUe();
    }

    const chromaArrayType = separateColourPlaneFlag ? 0 : chromaFormatIdc;
    const subWidthC = chromaArrayType === 1 || chromaArrayType === 2 ? 2 : 1;
    const subHeightC = chromaArrayType === 1 ? 2 : 1;
    const cropUnitX = chromaArrayType === 0 ? 1 : subWidthC;
    const cropUnitY = (chromaArrayType === 0 ? 1 : subHeightC) * (2 - frameMbsOnlyFlag);

    const width = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * cropUnitX;
    const height =
      (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 -
      (cropTop + cropBottom) * cropUnitY;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return null;
    }
    if (width > 8192 || height > 8192) return null;
    return { width, height };
  } catch {
    return null;
  }
}

export function buildAvcDecoderConfigRecord(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const out = new Uint8Array(11 + sps.length + pps.length);
  let pos = 0;
  out[pos++] = 0x01; // configurationVersion
  out[pos++] = sps[1] ?? 0x42; // AVCProfileIndication
  out[pos++] = sps[2] ?? 0xe0; // profile_compatibility
  out[pos++] = sps[3] ?? 0x28; // AVCLevelIndication
  out[pos++] = 0xff; // 6b reserved (1) + 2b lengthSizeMinusOne (3 => 4-byte length)
  out[pos++] = 0xe1; // 3b reserved (1) + 5b numOfSequenceParameterSets (1)
  out[pos++] = (sps.length >> 8) & 0xff;
  out[pos++] = sps.length & 0xff;
  out.set(sps, pos);
  pos += sps.length;
  out[pos++] = 0x01; // numOfPictureParameterSets (1)
  out[pos++] = (pps.length >> 8) & 0xff;
  out[pos++] = pps.length & 0xff;
  out.set(pps, pos);
  return out;
}

/**
 * Stateful H.264 Annex-B byte-stream parser that frames Access Units into length-prefixed AVCC
 * `REMOTE_FRAME.WSS_VIDEO_CHUNK` (`0x50`) frames and emits ISO/IEC 14496-15 `avcC` configs on SPS/PPS updates.
 */
export class H264AccessUnitFramer {
  private readonly callbacks: H264FramerCallbacks;
  private readonly nowMs: () => number;
  private fallbackWidth: number;
  private fallbackHeight: number;
  private startMs: number;
  private seq = 0;

  private buffer = new Uint8Array(0);
  private readOffset = 0;
  private haveFirstStartCode = false;
  private sps: Uint8Array | null = null;
  private pps: Uint8Array | null = null;
  private currentConfig: H264VideoConfig | null = null;
  private configDirty = false;
  private forceConfigNext = false;
  private awaitingKeyframe = true;

  private currentAuNals: Uint8Array[] = [];
  private currentAuIsKey = false;

  constructor(callbacks: H264FramerCallbacks, opts: H264FramerOptions = {}) {
    this.callbacks = callbacks;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.fallbackWidth = opts.fallbackWidth && opts.fallbackWidth > 0 ? opts.fallbackWidth : 1920;
    this.fallbackHeight = opts.fallbackHeight && opts.fallbackHeight > 0 ? opts.fallbackHeight : 1080;
    this.startMs = this.nowMs();
  }

  setFallbackDimensions(width: number, height: number): void {
    if (width > 0) this.fallbackWidth = width;
    if (height > 0) this.fallbackHeight = height;
  }

  getLatestConfig(): H264VideoConfig | null {
    return this.currentConfig;
  }

  requestConfig(): void {
    this.forceConfigNext = true;
    this.awaitingKeyframe = true;
  }

  reset(): void {
    this.buffer = new Uint8Array(0);
    this.readOffset = 0;
    this.haveFirstStartCode = false;
    this.currentAuNals = [];
    this.currentAuIsKey = false;
    this.awaitingKeyframe = true;
    this.forceConfigNext = true;
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    let unread = this.buffer.byteLength - this.readOffset;
    if (unread + chunk.byteLength > MAX_ACCUMULATOR_BYTES) {
      this.buffer = new Uint8Array(0);
      this.readOffset = 0;
      this.haveFirstStartCode = false;
      this.currentAuNals = [];
      this.currentAuIsKey = false;
      this.awaitingKeyframe = true;
      unread = 0;
      if (chunk.byteLength > MAX_ACCUMULATOR_BYTES) return;
    }

    if (unread === 0) {
      this.buffer = new Uint8Array(chunk);
      this.readOffset = 0;
    } else {
      const merged = new Uint8Array(unread + chunk.byteLength);
      merged.set(this.buffer.subarray(this.readOffset), 0);
      merged.set(chunk, unread);
      this.buffer = merged;
      this.readOffset = 0;
    }

    this.drainBuffer();
  }

  flush(): void {
    if (this.haveFirstStartCode && this.buffer.byteLength > this.readOffset) {
      const tail = this.buffer.subarray(this.readOffset);
      this.buffer = new Uint8Array(0);
      this.readOffset = 0;
      this.handleNal(tail);
    } else {
      this.buffer = new Uint8Array(0);
      this.readOffset = 0;
    }
    this.emitCurrentAu();
  }

  private drainBuffer(): void {
    if (!this.haveFirstStartCode) {
      const first = findStartCode(this.buffer, this.readOffset);
      if (!first) {
        if (this.buffer.byteLength - this.readOffset > 3) {
          this.readOffset = this.buffer.byteLength - 3;
        }
        return;
      }
      this.readOffset = first.offset + first.length;
      this.haveFirstStartCode = true;
    }

    while (true) {
      const next = findStartCode(this.buffer, this.readOffset);
      if (!next) break;
      if (next.offset > this.readOffset) {
        const nal = this.buffer.subarray(this.readOffset, next.offset);
        this.handleNal(nal);
      }
      this.readOffset = next.offset + next.length;
    }

    if (this.readOffset >= this.buffer.byteLength) {
      this.buffer = new Uint8Array(0);
      this.readOffset = 0;
    } else if (this.readOffset >= 65_536) {
      this.buffer = this.buffer.slice(this.readOffset);
      this.readOffset = 0;
    }
  }

  private handleNal(rawNal: Uint8Array): void {
    if (rawNal.byteLength === 0) return;
    const nalType = rawNal[0]! & 0x1f;

    if (nalType === 7) {
      if (this.currentAuNals.length > 0) this.emitCurrentAu();
      if (rawNal.byteLength >= 4 && !bytesEqual(this.sps, rawNal)) {
        this.sps = rawNal.slice();
        this.rebuildConfig();
      }
      return;
    }

    if (nalType === 8) {
      if (this.currentAuNals.length > 0) this.emitCurrentAu();
      if (rawNal.byteLength >= 1 && !bytesEqual(this.pps, rawNal)) {
        this.pps = rawNal.slice();
        this.rebuildConfig();
      }
      return;
    }

    if (nalType === 9 || nalType === 6) {
      if (this.currentAuNals.length > 0) this.emitCurrentAu();
      return;
    }

    if (nalType === 1 || nalType === 5) {
      const startsNewSliceZero = rawNal.byteLength > 1 && (rawNal[1]! & 0x80) !== 0;
      if (this.currentAuNals.length > 0 && startsNewSliceZero) {
        this.emitCurrentAu();
      }
      this.currentAuNals.push(rawNal.slice());
      if (nalType === 5) {
        this.currentAuIsKey = true;
      }
    }
  }

  private rebuildConfig(): void {
    if (!this.sps || !this.pps || this.sps.byteLength < 4) return;
    const parsedDims = parseSpsDimensions(this.sps);
    const width = parsedDims?.width ?? this.fallbackWidth;
    const height = parsedDims?.height ?? this.fallbackHeight;
    const codec = `avc1.${hex2(this.sps[1]!)}${hex2(this.sps[2]!)}${hex2(this.sps[3]!)}`;
    const avcC = buildAvcDecoderConfigRecord(this.sps, this.pps);
    const description = Buffer.from(avcC).toString("base64");

    if (
      !this.currentConfig ||
      this.currentConfig.codec !== codec ||
      this.currentConfig.width !== width ||
      this.currentConfig.height !== height ||
      this.currentConfig.description !== description
    ) {
      this.currentConfig = { codec, width, height, description };
      this.configDirty = true;
    }
  }

  private emitCurrentAu(): void {
    if (this.currentAuNals.length === 0) return;
    const nals = this.currentAuNals;
    const isKey = this.currentAuIsKey;
    this.currentAuNals = [];
    this.currentAuIsKey = false;

    if (!this.currentConfig) return;
    if (this.awaitingKeyframe && !isKey) return;

    if (isKey && (this.configDirty || this.forceConfigNext)) {
      this.configDirty = false;
      this.forceConfigNext = false;
      this.callbacks.onConfig(this.currentConfig);
    }
    if (isKey) {
      this.awaitingKeyframe = false;
    }

    let payloadBytes = 0;
    for (const nal of nals) {
      payloadBytes += 4 + nal.byteLength;
    }
    const frame = new Uint8Array(HEADER_BYTES + payloadBytes);
    const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const relTsMs = Math.max(0, Math.floor(this.nowMs() - this.startMs)) >>> 0;
    const seqNum = this.seq >>> 0;
    this.seq = (this.seq + 1) >>> 0;

    frame[0] = REMOTE_FRAME.WSS_VIDEO_CHUNK;
    dv.setUint32(1, relTsMs, true);
    frame[5] = isKey ? 1 : 0;
    dv.setUint32(6, seqNum, true);

    let offset = HEADER_BYTES;
    for (const nal of nals) {
      dv.setUint32(offset, nal.byteLength, false); // AVCC 4-byte big-endian NAL length
      offset += 4;
      frame.set(nal, offset);
      offset += nal.byteLength;
    }

    this.callbacks.onChunk(frame);
  }
}
