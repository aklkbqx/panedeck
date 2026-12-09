import { describe, expect, it } from "bun:test";
import {
  buildAvcDecoderConfigRecord,
  H264AccessUnitFramer,
  parseSpsDimensions,
  type H264VideoConfig,
} from "../src/gateway/h264-framer";
import { REMOTE_FRAME } from "../src/remote/types";

class BitWriter {
  private bits: number[] = [];

  writeBits(val: number, count: number): void {
    for (let i = count - 1; i >= 0; i--) {
      this.bits.push((val >> i) & 1);
    }
  }

  writeUe(val: number): void {
    const code = val + 1;
    const len = Math.floor(Math.log2(code)) + 1;
    for (let i = 0; i < len - 1; i++) this.bits.push(0);
    this.writeBits(code, len);
  }

  toBytes(): Uint8Array {
    // RBSP trailing stop bit + zero padding
    this.bits.push(1);
    while (this.bits.length % 8 !== 0) this.bits.push(0);
    const out = new Uint8Array(this.bits.length / 8);
    for (let i = 0; i < out.length; i++) {
      let b = 0;
      for (let j = 0; j < 8; j++) {
        b = (b << 1) | this.bits[i * 8 + j]!;
      }
      out[i] = b;
    }
    return out;
  }
}

function makeSpsNal(opts: {
  profileIdc?: number;
  compat?: number;
  levelIdc?: number;
  width: number;
  height: number;
}): Uint8Array {
  const profileIdc = opts.profileIdc ?? 0x42; // Baseline
  const compat = opts.compat ?? 0xe0;
  const levelIdc = opts.levelIdc ?? 0x28;
  const bw = new BitWriter();
  bw.writeBits(profileIdc, 8);
  bw.writeBits(compat, 8);
  bw.writeBits(levelIdc, 8);
  bw.writeUe(0); // seq_parameter_set_id

  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profileIdc)) {
    bw.writeUe(1); // chroma_format_idc = 1 (4:2:0)
    bw.writeUe(0); // bit_depth_luma_minus8
    bw.writeUe(0); // bit_depth_chroma_minus8
    bw.writeBits(0, 1); // qpprime_y_zero_transform_bypass_flag
    bw.writeBits(0, 1); // seq_scaling_matrix_present_flag
  }

  bw.writeUe(0); // log2_max_frame_num_minus4
  bw.writeUe(0); // pic_order_cnt_type
  bw.writeUe(0); // log2_max_pic_order_cnt_lsb_minus4
  bw.writeUe(1); // max_num_ref_frames
  bw.writeBits(0, 1); // gaps_in_frame_num_value_allowed_flag

  const mbW = Math.ceil(opts.width / 16);
  const mbH = Math.ceil(opts.height / 16);
  bw.writeUe(mbW - 1);
  bw.writeUe(mbH - 1);
  bw.writeBits(1, 1); // frame_mbs_only_flag
  bw.writeBits(1, 1); // direct_8x8_inference_flag

  const padRight = mbW * 16 - opts.width;
  const padBottom = mbH * 16 - opts.height;
  if (padRight > 0 || padBottom > 0) {
    bw.writeBits(1, 1); // frame_cropping_flag
    bw.writeUe(0); // left
    bw.writeUe(padRight / 2); // right
    bw.writeUe(0); // top
    bw.writeUe(padBottom / 2); // bottom
  } else {
    bw.writeBits(0, 1);
  }

  const rbsp = bw.toBytes();
  const out = new Uint8Array(1 + rbsp.length);
  out[0] = 0x67;
  out.set(rbsp, 1);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

const SC4 = new Uint8Array([0x00, 0x00, 0x00, 0x01]);
const SC3 = new Uint8Array([0x00, 0x00, 0x01]);

describe("H264AccessUnitFramer & SPS Parser", () => {
  it("parses cropped 1920x1080 and High-profile 2560x720 SPS dimensions accurately", () => {
    const sps1080 = makeSpsNal({ profileIdc: 0x42, compat: 0xe0, levelIdc: 0x28, width: 1920, height: 1080 });
    expect(parseSpsDimensions(sps1080)).toEqual({ width: 1920, height: 1080 });

    const spsHigh = makeSpsNal({ profileIdc: 100, compat: 0x00, levelIdc: 0x32, width: 2560, height: 720 });
    expect(parseSpsDimensions(spsHigh)).toEqual({ width: 2560, height: 720 });
  });

  it("handles 3-byte & 4-byte Annex-B start codes split across arbitrary chunks, drops pre-IDR P-frames, builds avcC, and groups multi-slice AUs", () => {
    let clockMs = 1_000;
    const configs: H264VideoConfig[] = [];
    const chunks: Uint8Array[] = [];

    const framer = new H264AccessUnitFramer(
      {
        onConfig: (cfg) => configs.push(cfg),
        onChunk: (frame) => chunks.push(frame),
      },
      { nowMs: () => clockMs }
    );

    const sps = makeSpsNal({ profileIdc: 0x4d, compat: 0x40, levelIdc: 0x28, width: 1920, height: 1080 });
    const pps = new Uint8Array([0x68, 0xee, 0x3c, 0x80]);
    const aud = new Uint8Array([0x09, 0xf0]);
    const pSlicePre = new Uint8Array([0x41, 0x9a, 0x11, 0x22]); // non-IDR before keyframe (first_mb=0)
    const idrSlice1 = new Uint8Array([0x65, 0x88, 0x84, 0x21]); // IDR first_mb=0 (MSB 1)
    const idrSlice2 = new Uint8Array([0x65, 0x40, 0xaa, 0xbb]); // IDR continuation slice (MSB 0 -> same AU)
    const pSliceNext = new Uint8Array([0x41, 0x9b, 0x33, 0x44, 0x55]); // next frame P-slice (first_mb=0)

    const streamBytes = concatBytes(
      SC3,
      pSlicePre, // dropped because awaitingKeyframe + no SPS/PPS yet
      SC4,
      sps,
      SC3,
      pps,
      SC4,
      pSlicePre, // dropped because still awaitingKeyframe
      SC4,
      aud,
      SC4,
      idrSlice1,
      SC3,
      idrSlice2,
      SC4,
      pSliceNext
    );

    // Push in awkward 3-byte and 1-byte chunks so start codes cross chunk boundaries
    for (let i = 0; i < streamBytes.length; i += 3) {
      clockMs += 5;
      framer.push(streamBytes.subarray(i, Math.min(streamBytes.length, i + 3)));
    }
    framer.flush();

    expect(configs.length).toBe(1);
    const cfg = configs[0]!;
    expect(cfg.codec).toBe("avc1.4D4028");
    expect(cfg.width).toBe(1920);
    expect(cfg.height).toBe(1080);

    const expectedAvcC = buildAvcDecoderConfigRecord(sps, pps);
    expect(Buffer.from(cfg.description, "base64")).toEqual(Buffer.from(expectedAvcC));
    expect(expectedAvcC[0]).toBe(0x01);
    expect(expectedAvcC[4]).toBe(0xff); // lengthSizeMinusOne = 3 (4-byte AVCC)
    expect(expectedAvcC[5]).toBe(0xe1);

    // Exactly 2 frames emitted: IDR (with 2 grouped slices) and trailing P-frame
    expect(chunks.length).toBe(2);

    const keyFrame = chunks[0]!;
    const keyView = new DataView(keyFrame.buffer, keyFrame.byteOffset, keyFrame.byteLength);
    expect(keyFrame[0]).toBe(REMOTE_FRAME.WSS_VIDEO_CHUNK);
    expect(keyFrame[5]).toBe(1); // isKey
    expect(keyView.getUint32(6, true)).toBe(0); // seq 0
    // Verify 2 AVCC length-prefixed slices inside keyFrame payload
    expect(keyView.getUint32(10, false)).toBe(idrSlice1.length);
    expect(keyFrame.subarray(14, 14 + idrSlice1.length)).toEqual(idrSlice1);
    const off2 = 14 + idrSlice1.length;
    expect(keyView.getUint32(off2, false)).toBe(idrSlice2.length);
    expect(keyFrame.subarray(off2 + 4, off2 + 4 + idrSlice2.length)).toEqual(idrSlice2);

    const deltaFrame = chunks[1]!;
    const deltaView = new DataView(deltaFrame.buffer, deltaFrame.byteOffset, deltaFrame.byteLength);
    expect(deltaFrame[0]).toBe(REMOTE_FRAME.WSS_VIDEO_CHUNK);
    expect(deltaFrame[5]).toBe(0); // non-key
    expect(deltaView.getUint32(6, true)).toBe(1); // seq 1
    expect(deltaView.getUint32(10, false)).toBe(pSliceNext.length);
    expect(deltaFrame.subarray(14)).toEqual(pSliceNext);

    // requestConfig() re-gates on next keyframe and re-emits video_config
    framer.requestConfig();
    framer.push(concatBytes(SC4, pSliceNext, SC4, idrSlice1));
    framer.flush();
    expect(configs.length).toBe(2);
    expect(chunks.length).toBe(3);
  });

  it("resets bounded accumulator on 4MB overflow and recovers on next keyframe", () => {
    const configs: H264VideoConfig[] = [];
    const chunks: Uint8Array[] = [];
    const framer = new H264AccessUnitFramer({
      onConfig: (c) => configs.push(c),
      onChunk: (f) => chunks.push(f),
    });

    const sps = makeSpsNal({ width: 1280, height: 720 });
    const pps = new Uint8Array([0x68, 0xce, 0x38, 0x80]);
    const idr = new Uint8Array([0x65, 0x88, 0x84, 0x21]);
    const pFrame = new Uint8Array([0x41, 0x9a, 0x01, 0x02]);

    framer.push(concatBytes(SC4, sps, SC4, pps, SC4, idr, SC4));
    framer.flush();
    expect(chunks.length).toBe(1);

    // Overflow > 4MB without start codes
    framer.push(new Uint8Array(2 * 1024 * 1024));
    framer.push(new Uint8Array(2 * 1024 * 1024 + 128));

    // P-frame after overflow must be dropped; subsequent IDR recovers cleanly
    framer.push(concatBytes(SC4, pFrame, SC4, idr));
    framer.flush();
    expect(chunks.length).toBe(2);
    expect(chunks[1]![5]).toBe(1);
  });
});
