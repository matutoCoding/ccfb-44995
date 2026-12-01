/**
 * WebGL2 油画图层合成器:
 *  - 纹理槽:0 可见光 / 1 紫外(canonical 对齐后) / 2 红外 / 3 热力 R8 /
 *    4 类别标签 R8 / 5 缺损 RGBA / 6 清漆强度 R8 / 7 分类着色 RGBA
 *  - 普通模式:底图 + 热力图 + 类别着色 + 缺损层 + 清洗去黄(含 wipe 分割对比)
 *  - 配准模式:可见光与待配准照片按仿射采样,支持单图/混合/棋盘/差值
 *  - 相机由 Camera 提供,与 2D 标注覆盖层共用同一坐标变换
 */
import type { Affine, Raster } from '../core/types';
import { CLEAN_GLSL, HEATMAP_GLSL } from '../core/sim/cleaning';
import type { Camera } from './camera';

export type TexSlot = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface ViewerState {
  /** 底图:0=可见光 1=紫外 2=红外 3=分类着色 */
  base: number;
  /** 配准对比模式 */
  regMode: boolean;
  regPair: 0 | 1; // 0=紫外槽1,1=红外槽2
  /** 0=参考(可见) 1=待配准 2=混合 3=棋盘 4=差值 */
  regView: number;
  regMix: number;
  /** canonical 像素 -> 待配准照片像素 的采样矩阵(= 配准 T 的逆) */
  moveMat: Affine | null;
  /** 热力叠加透明度 0..1 */
  heatAlpha: number;
  /** 类别蒙版染色强度 0..1 */
  labelTint: number;
  /** 缺损层不透明度 0..1 */
  showDamage: number;
  /** 清洗模拟(秒/速率常数);cleanEnabled=false 时不生效 */
  cleanEnabled: boolean;
  cleanTime: number;
  cleanK: number;
  /** wipe 分界(0..1 宽度比例);<0 表示关闭 */
  wipeX: number;
  bg: [number, number, number];
}

export const DEFAULT_VIEWER_STATE: ViewerState = {
  base: 0,
  regMode: false,
  regPair: 0,
  regView: 2,
  regMix: 0.5,
  moveMat: null,
  heatAlpha: 0,
  labelTint: 0,
  showDamage: 0,
  cleanEnabled: false,
  cleanTime: 0,
  cleanK: 0.95,
  wipeX: -1,
  bg: [0.055, 0.047, 0.035],
};

const VERT = `#version 300 es
in vec2 aPos;
uniform vec2 uScale;
uniform vec2 uOffset;
out vec2 vCanon;
void main() {
  vCanon = aPos;
  gl_Position = vec4(uScale.x * aPos.x + uOffset.x, uScale.y * aPos.y + uOffset.y, 0.0, 1.0);
}`;

const FRAG = `#version 300 es
precision highp float;
in vec2 vCanon;
out vec4 frag;
uniform vec2 uTexSize;
uniform sampler2D tVis;
uniform sampler2D tUv;
uniform sampler2D tIr;
uniform sampler2D tHeat;
uniform sampler2D tLabel;
uniform sampler2D tDamage;
uniform sampler2D tVarnish;
uniform sampler2D tClass;
uniform int uBase;
uniform int uRegMode;
uniform int uRegPair;
uniform int uRegView;
uniform float uRegMix;
uniform mat3 uMoveMat;
uniform vec2 uMoveSize;
uniform float uHeatAlpha;
uniform float uLabelTint;
uniform float uShowDamage;
uniform float uCleanTime;
uniform float uCleanK;
uniform float uWipeX;
uniform vec3 uBg;
${CLEAN_GLSL}
${HEATMAP_GLSL}
float luma3(vec3 c){ return dot(c, vec3(0.299,0.587,0.114)); }

void main() {
  vec2 uvN = vCanon / uTexSize;
  vec3 base = uBg;
  float baseAlpha = 1.0;

  if (uRegMode == 1) {
    vec4 A = texture(tVis, uvN);
    vec2 mCoord = (uMoveMat * vec3(vCanon, 1.0)).xy;
    vec2 mUV = mCoord / uMoveSize;
    vec4 B = uRegPair == 0 ? texture(tUv, mUV) : texture(tIr, mUV);
    // 采样越界时按背景处理
    if (mUV.x < 0.0 || mUV.x > 1.0 || mUV.y < 0.0 || mUV.y > 1.0) B = vec4(uBg, 1.0);
    if (uRegView == 0) base = A.rgb;
    else if (uRegView == 1) base = B.rgb;
    else if (uRegView == 2) base = mix(A.rgb, B.rgb, uRegMix);
    else if (uRegView == 3) {
      float cell = 22.0;
      float chk = mod(floor(vCanon.x / cell) + floor(vCanon.y / cell), 2.0);
      base = mix(A.rgb, B.rgb, chk);
    } else {
      float d = abs(luma3(A.rgb) - luma3(B.rgb));
      base = vec3(clamp(d * 2.4, 0.0, 1.0));
    }
  } else {
    if (uBase == 0) {
      vec4 c = texture(tVis, uvN); base = c.rgb; baseAlpha = c.a;
    } else if (uBase == 1) {
      vec4 c = texture(tUv, uvN); base = mix(uBg, c.rgb, c.a);
    } else if (uBase == 2) {
      vec4 c = texture(tIr, uvN); base = c.rgb; baseAlpha = c.a;
    } else {
      base = texture(tClass, uvN).rgb;
    }

    // 清洗去黄(仅可见光底图),支持 wipe 左右分割
    if (uCleanTime >= 0.0 && uBase == 0) {
      float y = texture(tVarnish, uvN).r;
      vec3 recovered = deYellow(base, y);
      float p = removalProg(uCleanTime, uCleanK, y);
      float applyClean = 1.0;
      if (uWipeX >= 0.0) applyClean = vCanon.x < uWipeX * uTexSize.x ? 1.0 : 0.0;
      base = mix(base, mix(base, recovered, p), applyClean);
    }

    // 类别蒙版染色
    if (uLabelTint > 0.001) {
      float lab = floor(texture(tLabel, uvN).r * 255.0 + 0.5);
      if (lab > 0.5 && lab < 1.5) base = mix(base, vec3(0.20, 0.85, 0.45), uLabelTint * 0.5);
      else if (lab >= 1.5 && lab < 2.5) base = mix(base, vec3(1.0, 0.60, 0.16), uLabelTint * 0.5);
    }

    // 热力图叠加
    if (uHeatAlpha > 0.001) {
      float heat = texture(tHeat, uvN).r;
      base = mix(base, heatColor(heat), uHeatAlpha * 0.82);
    }

    // 缺损层
    if (uShowDamage > 0.001) {
      vec4 dmg = texture(tDamage, uvN);
      base = mix(base, dmg.rgb, dmg.a * uShowDamage);
    }
  }

  frag = vec4(base, 1.0);
}
`;

export class PaintingViewer {
  readonly gl: WebGL2RenderingContext;
  readonly canvas: HTMLCanvasElement;
  readonly camera: Camera;
  private program: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private posBuffer: WebGLBuffer;
  private textures = new Map<number, WebGLTexture>();
  private loc: Record<string, WebGLUniformLocation | null> = {};
  state: ViewerState = { ...DEFAULT_VIEWER_STATE };
  private disposed = false;

  constructor(canvas: HTMLCanvasElement, camera: Camera) {
    this.canvas = canvas;
    this.camera = camera;
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, preserveDrawingBuffer: false });
    if (!gl) throw new Error('当前浏览器不支持 WebGL2');
    this.gl = gl;
    this.program = this.buildProgram(VERT, FRAG);
    gl.useProgram(this.program);
    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);
    this.posBuffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuffer);
    const loc = gl.getAttribLocation(this.program, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    // 一次性查询全部 uniform 位置;采样器绑定到固定纹理单元
    const uniformNames = [
      'uScale', 'uOffset', 'uTexSize',
      'tVis', 'tUv', 'tIr', 'tHeat', 'tLabel', 'tDamage', 'tVarnish', 'tClass',
      'uBase', 'uRegMode', 'uRegPair', 'uRegView', 'uRegMix', 'uMoveMat', 'uMoveSize',
      'uHeatAlpha', 'uLabelTint', 'uShowDamage', 'uCleanTime', 'uCleanK', 'uWipeX', 'uBg',
    ];
    for (const name of uniformNames) this.loc[name] = gl.getUniformLocation(this.program, name);
    const samplerSlots: Record<string, number> = {
      tVis: 0, tUv: 1, tIr: 2, tHeat: 3, tLabel: 4, tDamage: 5, tVarnish: 6, tClass: 7,
    };
    for (const [name, unit] of Object.entries(samplerSlots)) {
      gl.uniform1i(this.loc[name] ?? null, unit);
    }
    gl.disable(gl.BLEND);
    gl.clearColor(0.055, 0.047, 0.035, 1);
  }

  private buildProgram(vsSrc: string, fsSrc: string): WebGLProgram {
    const gl = this.gl;
    const compile = (type: number, src: string): WebGLShader => {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(sh);
        throw new Error(`着色器编译失败: ${log}`);
      }
      return sh;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`着色器链接失败: ${gl.getProgramInfoLog(prog)}`);
    }
    return prog;
  }

  private ensureTexture(slot: number): WebGLTexture {
    let tex = this.textures.get(slot);
    if (!tex) {
      tex = this.gl.createTexture()!;
      this.textures.set(slot, tex);
      this.gl.activeTexture(this.gl.TEXTURE0 + slot);
      this.gl.bindTexture(this.gl.TEXTURE_2D, tex);
      this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_S, this.gl.CLAMP_TO_EDGE);
      this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_T, this.gl.CLAMP_TO_EDGE);
      this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MIN_FILTER, this.gl.LINEAR);
      this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MAG_FILTER, this.gl.LINEAR);
    }
    return tex;
  }

  /** 上传 RGBA 栅格到指定槽 */
  uploadRGBA(slot: TexSlot, r: Raster): void {
    const gl = this.gl;
    const tex = this.ensureTexture(slot);
    gl.activeTexture(gl.TEXTURE0 + slot);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, r.width, r.height, 0, gl.RGBA, gl.UNSIGNED_BYTE,
      r.data instanceof Uint8ClampedArray ? r.data : new Uint8ClampedArray(r.data as Uint8Array));
    if (slot === 0 || slot === 1 || slot === 2 || slot === 7) this.camera.setImageSize(r.width, r.height);
  }

  /** 上传单通道强度/标签到 R8 槽(nearest 用于标签) */
  uploadR8(slot: TexSlot, data: Uint8Array | Float32Array, w: number, h: number, nearest = false): void {
    const gl = this.gl;
    const tex = this.ensureTexture(slot);
    const bytes = data instanceof Float32Array
      ? Uint8Array.from(data, (v) => Math.max(0, Math.min(255, Math.round(v * 255))))
      : data;
    gl.activeTexture(gl.TEXTURE0 + slot);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, nearest ? gl.NEAREST : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, nearest ? gl.NEAREST : gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, bytes);
  }

  /** 调整画布 backing store 与相机视口 */
  resize(cssW: number, cssH: number, dpr: number): void {
    const w = Math.max(2, Math.round(cssW * dpr));
    const h = Math.max(2, Math.round(cssH * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.camera.setViewport(cssW, cssH, dpr);
  }

  private updateQuad(): void {
    const gl = this.gl;
    const W = this.camera.imageW, H = this.camera.imageH;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, W, 0, 0, H, W, H]), gl.DYNAMIC_DRAW);
  }

  render(): void {
    if (this.disposed) return;
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    this.updateQuad();
    const cam = this.camera.clipUniforms();
    gl.uniform2f(this.loc.uScale ?? null, cam.uScale[0], cam.uScale[1]);
    gl.uniform2f(this.loc.uOffset ?? null, cam.uOffset[0], cam.uOffset[1]);
    gl.uniform2f(this.loc.uTexSize ?? null, this.camera.imageW, this.camera.imageH);

    const st = this.state;
    gl.uniform1i(this.loc.uBase ?? null, st.base);
    gl.uniform1i(this.loc.uRegMode ?? null, st.regMode ? 1 : 0);
    gl.uniform1i(this.loc.uRegPair ?? null, st.regPair);
    gl.uniform1i(this.loc.uRegView ?? null, st.regView);
    gl.uniform1f(this.loc.uRegMix ?? null, st.regMix);
    if (st.moveMat) {
      // mat3 列主序:[a,b,0, c,d,0, e,f,1]
      const m = st.moveMat;
      gl.uniformMatrix3fv(this.loc.uMoveMat ?? null, false, new Float32Array([m.a, m.b, 0, m.c, m.d, 0, m.e, m.f, 1]));
    } else {
      gl.uniformMatrix3fv(this.loc.uMoveMat ?? null, false, new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]));
    }
    gl.uniform2f(this.loc.uMoveSize ?? null, this.camera.imageW, this.camera.imageH);
    gl.uniform1f(this.loc.uHeatAlpha ?? null, st.heatAlpha);
    gl.uniform1f(this.loc.uLabelTint ?? null, st.labelTint);
    gl.uniform1f(this.loc.uShowDamage ?? null, st.showDamage);
    gl.uniform1f(this.loc.uCleanTime ?? null, st.cleanEnabled ? st.cleanTime : -1);
    gl.uniform1f(this.loc.uCleanK ?? null, st.cleanK);
    gl.uniform1f(this.loc.uWipeX ?? null, st.wipeX);
    gl.uniform3f(this.loc.uBg ?? null, st.bg[0], st.bg[1], st.bg[2]);

    // 绑定纹理单元(确保槽位纹理存在;未上传的槽用 1x1 占位)
    for (let i = 0; i < 8; i++) {
      gl.activeTexture(gl.TEXTURE0 + i);
      const tex = this.textures.get(i as TexSlot);
      if (tex) gl.bindTexture(gl.TEXTURE_2D, tex);
      else {
        if (!this.placeholder) {
          this.placeholder = gl.createTexture()!;
          gl.bindTexture(gl.TEXTURE_2D, this.placeholder);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0]));
        } else gl.bindTexture(gl.TEXTURE_2D, this.placeholder);
      }
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private placeholder: WebGLTexture | null = null;

  dispose(): void {
    this.disposed = true;
    const gl = this.gl;
    for (const t of this.textures.values()) gl.deleteTexture(t);
    if (this.placeholder) gl.deleteTexture(this.placeholder);
    gl.deleteBuffer(this.posBuffer);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.program);
  }
}
