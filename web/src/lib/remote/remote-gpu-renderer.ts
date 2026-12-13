/**
 * Tiered OffscreenCanvas VideoFrame renderer for the WebCodecs decode worker:
 *   Tier 1: WebGPU (`importExternalTexture` zero-copy GPU external texture + fullscreen triangle)
 *   Tier 2: WebGL2 (`texSubImage2D` fast path + fullscreen triangle UV crop)
 *   Tier 3: Canvas2D (`alpha: false, desynchronized: true` direct drawImage without redundant clearRect)
 *
 * CRITICAL invariants:
 * - Probe `navigator.gpu.requestAdapter()` & `requestDevice()` BEFORE calling `canvas.getContext("webgpu")`
 *   because OffscreenCanvas permanently locks to the first context type ever requested.
 * - Submit GPU commands synchronously BEFORE returning from `render()` so caller's `frame.close()`
 *   strictly happens after `device.queue.submit()` / `gl.flush()` (Apple Safari 26 IOSurface safety).
 */

export type WorkerRendererBackend = "webgpu" | "webgl2" | "canvas2d";

export interface NormalizedCropRect {
  u0: number;
  v0: number;
  u1: number;
  v1: number;
}

export interface MinimalVideoFrameLike {
  displayWidth: number;
  displayHeight: number;
  clone?(): MinimalVideoFrameLike;
  close(): void;
}

export interface WorkerFrameRenderer {
  readonly backend: WorkerRendererBackend;
  render(frame: MinimalVideoFrameLike, crop: NormalizedCropRect): void;
  resize(width: number, height: number): void;
  dispose(): void;
}

interface GpuBufferLike {
  destroy(): void;
}
interface GpuRenderPassLike {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  draw(vertexCount: number): void;
  end(): void;
}
interface GpuDeviceLike {
  lost: Promise<{ reason?: string }>;
  queue: {
    writeBuffer(buffer: GpuBufferLike, offset: number, data: ArrayBufferView): void;
    submit(commandBuffers: unknown[]): void;
  };
  createShaderModule(desc: { code: string }): unknown;
  createRenderPipeline(desc: Record<string, unknown>): { getBindGroupLayout(index: number): unknown };
  createSampler(desc: Record<string, unknown>): unknown;
  createBuffer(desc: { size: number; usage: number }): GpuBufferLike;
  importExternalTexture(desc: { source: unknown }): unknown;
  createBindGroup(desc: Record<string, unknown>): unknown;
  createCommandEncoder(): {
    beginRenderPass(desc: Record<string, unknown>): GpuRenderPassLike;
    finish(): unknown;
  };
  destroy(): void;
}
interface GpuNavigatorLike {
  requestAdapter(opts?: { powerPreference?: string }): Promise<{ requestDevice(): Promise<GpuDeviceLike | null> } | null>;
  getPreferredCanvasFormat(): string;
}
interface GpuCanvasContextLike {
  configure(desc: Record<string, unknown>): void;
  unconfigure?(): void;
  getCurrentTexture(): { createView(): unknown };
}

const GPU_BUFFER_USAGE_UNIFORM_COPY_DST = 0x0040 | 0x0008;

const WGSL_FULLSCREEN_VIDEO = /* wgsl */ `
struct CropUniform { rect: vec4f, };
@group(0) @binding(0) var videoSampler: sampler;
@group(0) @binding(1) var videoTex: texture_external;
@group(0) @binding(2) var<uniform> crop: CropUniform;
struct VsOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f, };
@vertex
fn vsMain(@builtin(vertex_index) idx: u32) -> VsOut {
  var positions = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  let p = positions[idx];
  let rawUv = vec2f((p.x + 1.0) * 0.5, (1.0 - p.y) * 0.5);
  var out: VsOut;
  out.pos = vec4f(p, 0.0, 1.0);
  out.uv = mix(crop.rect.xy, crop.rect.zw, rawUv);
  return out;
}
@fragment
fn fsMain(in: VsOut) -> @location(0) vec4f {
  return textureSampleBaseClampToEdge(videoTex, videoSampler, in.uv);
}
`;

const GLSL_VS = `#version 300 es
precision highp float;
uniform vec4 u_crop;
out vec2 v_uv;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vec2 rawUv = vec2((pos.x + 1.0) * 0.5, (1.0 - pos.y) * 0.5);
  v_uv = mix(u_crop.xy, u_crop.zw, rawUv);
  gl_Position = vec4(pos, 0.0, 1.0);
}`;

const GLSL_FS = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
in vec2 v_uv;
out vec4 fragColor;
void main() { fragColor = texture(u_tex, v_uv); }`;

function createWebGpuResources(device: GpuDeviceLike, format: string) {
  const module = device.createShaderModule({ code: WGSL_FULLSCREEN_VIDEO });
  const pipeline = device.createRenderPipeline({
    layout: "auto",
    vertex: { module, entryPoint: "vsMain" },
    fragment: { module, entryPoint: "fsMain", targets: [{ format }] },
    primitive: { topology: "triangle-list" },
  });
  const sampler = device.createSampler({
    magFilter: "linear",
    minFilter: "linear",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
  });
  const cropBuf = device.createBuffer({ size: 16, usage: GPU_BUFFER_USAGE_UNIFORM_COPY_DST });
  return { pipeline, bindGroupLayout: pipeline.getBindGroupLayout(0), sampler, cropBuf };
}

function submitWebGpuFrame(
  device: GpuDeviceLike,
  ctx: GpuCanvasContextLike,
  res: ReturnType<typeof createWebGpuResources>,
  cropData: Float32Array,
  frame: MinimalVideoFrameLike,
  crop: NormalizedCropRect
): void {
  cropData.set([crop.u0, crop.v0, crop.u1, crop.v1]);
  device.queue.writeBuffer(res.cropBuf, 0, cropData);
  const externalTex = device.importExternalTexture({ source: frame });
  const bindGroup = device.createBindGroup({
    layout: res.bindGroupLayout,
    entries: [
      { binding: 0, resource: res.sampler },
      { binding: 1, resource: externalTex },
      { binding: 2, resource: { buffer: res.cropBuf } },
    ],
  });
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginRenderPass({
    colorAttachments: [{
      view: ctx.getCurrentTexture().createView(),
      loadOp: "clear",
      storeOp: "store",
      clearValue: { r: 0, g: 0, b: 0, a: 1 },
    }],
  });
  pass.setPipeline(res.pipeline);
  pass.setBindGroup(0, bindGroup);
  pass.draw(3);
  pass.end();
  device.queue.submit([encoder.finish()]);
}

async function tryCreateWebGpuRenderer(
  canvas: OffscreenCanvas,
  onDeviceLost?: () => void
): Promise<WorkerFrameRenderer | null> {
  const gpu = (navigator as unknown as { gpu?: GpuNavigatorLike }).gpu;
  if (!gpu || typeof gpu.requestAdapter !== "function") return null;

  let device: GpuDeviceLike | null = null;
  try {
    const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) return null;
    device = await adapter.requestDevice();
    if (!device) return null;
  } catch {
    // WebGPU adapter/device unavailable on this browser or GPU; fall through to WebGL2
    return null;
  }

  let ctx: GpuCanvasContextLike | null = null;
  let res: ReturnType<typeof createWebGpuResources>;
  try {
    // Request "webgpu" ONLY AFTER adapter+device succeed so OffscreenCanvas never locks prematurely
    ctx = canvas.getContext("webgpu" as unknown as "2d") as unknown as GpuCanvasContextLike | null;
    if (!ctx || typeof ctx.configure !== "function") {
      try {
        device.destroy();
      } catch {
        // ignore destroy errors
      }
      return null;
    }

    const format = gpu.getPreferredCanvasFormat();
    ctx.configure({ device, format, alphaMode: "opaque" });
    res = createWebGpuResources(device, format);
  } catch {
    try {
      device.destroy();
    } catch {
      // ignore destroy errors
    }
    return null;
  }
  const activeCtx = ctx;
  const cropData = new Float32Array([0, 0, 1, 1]);
  let disposed = false;
  void device.lost.then(() => {
    if (!disposed) onDeviceLost?.();
  });

  const activeDevice = device;
  return {
    backend: "webgpu",
    render(frame, crop) {
      if (!disposed) submitWebGpuFrame(activeDevice, activeCtx, res, cropData, frame, crop);
    },
    resize(width, height) {
      canvas.width = width;
      canvas.height = height;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        res.cropBuf.destroy();
        activeCtx.unconfigure?.();
        activeDevice.destroy();
      } catch {
        // ignore teardown errors
      }
    },
  };
}

function compileGlShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function linkGlProgram(gl: WebGL2RenderingContext): WebGLProgram | null {
  const vs = compileGlShader(gl, gl.VERTEX_SHADER, GLSL_VS);
  const fs = compileGlShader(gl, gl.FRAGMENT_SHADER, GLSL_FS);
  try {
    if (!vs || !fs) return null;
    const program = gl.createProgram();
    if (!program) return null;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      return null;
    }
    return program;
  } finally {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
  }
}

function tryCreateWebGl2Renderer(
  canvas: OffscreenCanvas,
  onDeviceLost?: () => void
): WorkerFrameRenderer | null {
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    desynchronized: true,
    preserveDrawingBuffer: false,
    powerPreference: "high-performance",
  });
  if (!gl) return null;
  const program = linkGlProgram(gl);
  if (!program) return null;

  let lost = false;
  const handleContextLost = (ev: Event) => {
    ev.preventDefault();
    if (lost) return;
    lost = true;
    onDeviceLost?.();
  };
  canvas.addEventListener("webglcontextlost", handleContextLost);

  const texture = gl.createTexture();
  const vao = gl.createVertexArray();
  const uCropLoc = gl.getUniformLocation(program, "u_crop");
  const uTexLoc = gl.getUniformLocation(program, "u_tex");
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  let lastTexW = 0;
  let lastTexH = 0;
  return {
    backend: "webgl2",
    render(frame, crop) {
      const fw = frame.displayWidth || canvas.width;
      const fh = frame.displayHeight || canvas.height;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.useProgram(program);
      gl.bindVertexArray(vao);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      if (fw !== lastTexW || fh !== lastTexH) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame as unknown as TexImageSource);
        lastTexW = fw;
        lastTexH = fh;
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, frame as unknown as TexImageSource);
      }
      gl.uniform1i(uTexLoc, 0);
      gl.uniform4f(uCropLoc, crop.u0, crop.v0, crop.u1, crop.v1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.flush();
    },
    resize(width, height) {
      canvas.width = width;
      canvas.height = height;
    },
    dispose() {
      lost = true;
      canvas.removeEventListener("webglcontextlost", handleContextLost);
      try {
        if (texture) gl.deleteTexture(texture);
        if (vao) gl.deleteVertexArray(vao);
        gl.deleteProgram(program);
      } catch {
        // ignore
      }
    },
  };
}

function createCanvas2dRenderer(canvas: OffscreenCanvas): WorkerFrameRenderer | null {
  const ctx2d = canvas.getContext("2d", { alpha: false, desynchronized: true });
  if (!ctx2d) return null;
  return {
    backend: "canvas2d",
    render(frame, crop) {
      const fw = frame.displayWidth || canvas.width;
      const fh = frame.displayHeight || canvas.height;
      const sx = Math.max(0, Math.min(fw - 1, crop.u0 * fw));
      const sy = Math.max(0, Math.min(fh - 1, crop.v0 * fh));
      const sw = Math.max(1, (crop.u1 - crop.u0) * fw);
      const sh = Math.max(1, (crop.v1 - crop.v0) * fh);
      ctx2d.drawImage(frame as unknown as CanvasImageSource, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    },
    resize(width, height) {
      canvas.width = width;
      canvas.height = height;
    },
    dispose() {
      // OffscreenCanvas 2D has no explicit destroy
    },
  };
}

export async function createWorkerFrameRenderer(
  canvas: OffscreenCanvas,
  opts?: { onDeviceLost?: () => void }
): Promise<WorkerFrameRenderer | null> {
  const webgpu = await tryCreateWebGpuRenderer(canvas, opts?.onDeviceLost);
  if (webgpu) return webgpu;
  const webgl2 = tryCreateWebGl2Renderer(canvas, opts?.onDeviceLost);
  if (webgl2) return webgl2;
  return createCanvas2dRenderer(canvas);
}
