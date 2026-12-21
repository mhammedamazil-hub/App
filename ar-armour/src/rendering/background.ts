import * as THREE from "three";

/** Video texture that only uploads when we ask (keeps camera frame and mask in sync). */
class ManualVideoTexture extends THREE.Texture {
  readonly isVideoTexture = true;
  constructor(video: HTMLVideoElement) {
    super(video);
    this.minFilter = THREE.LinearFilter;
    this.magFilter = THREE.LinearFilter;
    this.generateMipmaps = false;
    this.colorSpace = THREE.NoColorSpace;
  }
  update() {
    /* manual uploads only */
  }
}

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

const MASK_FN = /* glsl */ `
uniform sampler2D tMask;
uniform vec2 uMaskTexel;
uniform float uHasMask;
uniform vec2 uFaceCenter;
uniform vec2 uFaceRadius;
uniform float uFaceReveal;
float faceHole(vec2 uv) {
  // uv is WebGL UV; landmark coordinates are image coordinates (y down).
  vec2 p = vec2(uv.x, 1.0 - uv.y);
  vec2 q = (p - uFaceCenter) / max(uFaceRadius, vec2(0.001));
  return (1.0 - smoothstep(0.5, 1.0, length(q))) * uFaceReveal;
}
float maskAt(vec2 uv, float r) {
  if (uHasMask < 0.5) return 0.0;
  vec2 m = vec2(uv.x, 1.0 - uv.y);
  float v = texture2D(tMask, m).r;
  v = max(v, texture2D(tMask, m + vec2(uMaskTexel.x * r, 0.0)).r);
  v = max(v, texture2D(tMask, m - vec2(uMaskTexel.x * r, 0.0)).r);
  v = max(v, texture2D(tMask, m + vec2(0.0, uMaskTexel.y * r)).r);
  v = max(v, texture2D(tMask, m - vec2(0.0, uMaskTexel.y * r)).r);
  // Do not learn the revealed face into the clean background plate.
  v *= 1.0 - faceHole(uv);
  return v;
}`;

const COMPOSITE_FRAG = /* glsl */ `
uniform sampler2D tVideo;
uniform sampler2D tPlate;
uniform sampler2D tFillA;
uniform sampler2D tFillB;
uniform float uMaskStrength;
uniform float uFlash;
uniform float uDistort;
uniform float uTime;
uniform float uGrade;
uniform vec2 uCenter;
uniform vec2 uShake;
varying vec2 vUv;
${MASK_FN}
void main() {
  vec2 uv = vUv + uShake;
  vec2 dd = uv - uCenter;
  float r = length(dd);
  vec3 cam;
  if (uDistort > 0.002) {
    float ripple = sin(r * 48.0 - uTime * 26.0) * exp(-r * 3.5) * uDistort;
    uv += (dd / max(r, 1e-4)) * ripple * 0.025;
    float ca = 0.012 * uDistort;
    cam = vec3(texture2D(tVideo, uv + dd * ca).r, texture2D(tVideo, uv).g, texture2D(tVideo, uv - dd * ca).b);
  } else {
    cam = texture2D(tVideo, uv).rgb;
  }
  vec3 col = cam;
  float m = smoothstep(0.18, 0.55, maskAt(uv, 2.0)) * uMaskStrength;
  if (m > 0.001) {
    vec4 fa = texture2D(tFillA, uv);
    vec4 fb = texture2D(tFillB, uv);
    vec3 fill = fa.a > 0.04 ? fa.rgb / fa.a : (fb.a > 0.01 ? fb.rgb / fb.a : vec3(0.05, 0.06, 0.07));
    vec4 plate = texture2D(tPlate, uv);
    vec3 bg = mix(fill, plate.rgb, smoothstep(0.3, 0.95, plate.a));
    col = mix(cam, bg, m);
  }
  float l = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(col, mix(vec3(l), col, 1.08) * vec3(0.97, 1.0, 1.04), uGrade);
  float vig = smoothstep(1.15, 0.35, length(vUv - 0.5) * 1.6);
  col *= mix(1.0, vig, 0.35 * uGrade);
  col += uFlash * vec3(0.75, 0.92, 1.0);
  gl_FragColor = vec4(col, 1.0);
}`;

const PLATE_FRAG = /* glsl */ `
uniform sampler2D tPrev;
uniform sampler2D tVideo;
varying vec2 vUv;
${MASK_FN}
void main() {
  vec4 prev = texture2D(tPrev, vUv);
  vec3 cam = texture2D(tVideo, vUv).rgb;
  float bgw = (1.0 - smoothstep(0.04, 0.22, maskAt(vUv, 4.0))) * uHasMask;
  float rate = prev.a < 0.05 ? 1.0 : 0.22;
  vec3 rgb = mix(prev.rgb, cam, bgw * rate);
  gl_FragColor = vec4(rgb, min(1.0, prev.a + bgw * 0.34));
}`;

const FILL_A_FRAG = /* glsl */ `
uniform sampler2D tVideo;
uniform vec2 uOutTexel;
varying vec2 vUv;
${MASK_FN}
void main() {
  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  for (int j = 0; j < 5; j++) {
    for (int i = 0; i < 5; i++) {
      vec2 p = vUv + (vec2(float(i), float(j)) - 2.0) / 5.0 * uOutTexel;
      float w = 1.0 - smoothstep(0.05, 0.3, maskAt(p, 3.0));
      acc += texture2D(tVideo, p).rgb * w;
      wsum += w;
    }
  }
  gl_FragColor = vec4(acc / 25.0, wsum / 25.0);
}`;

const FILL_B_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uOutTexel;
varying vec2 vUv;
void main() {
  vec4 acc = vec4(0.0);
  for (int j = 0; j < 4; j++) {
    for (int i = 0; i < 4; i++) {
      acc += texture2D(tSrc, vUv + (vec2(float(i), float(j)) - 1.5) / 4.0 * uOutTexel);
    }
  }
  gl_FragColor = acc / 16.0;
}`;

function makeRT(w: number, h: number) {
  return new THREE.WebGLRenderTarget(w, h, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: false,
    stencilBuffer: false,
    type: THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
  });
}

/**
 * Draws the camera feed and hides the real body when the suit is on:
 * person mask (MediaPipe segmentation) -> replaced by a clean background plate
 * learned over time from non-person pixels, with a blurred "inpainting" fill
 * where the background has never been seen.
 */
export class BackgroundCompositor {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  readonly videoTex: ManualVideoTexture;
  maskStrength = 0;
  grade = 1;
  readonly shake = new THREE.Vector2();
  private maskTex: THREE.DataTexture;
  private quad: THREE.Mesh;
  private composite: THREE.ShaderMaterial;
  private plateMat: THREE.ShaderMaterial;
  private fillAMat: THREE.ShaderMaterial;
  private fillBMat: THREE.ShaderMaterial;
  private plateA: THREE.WebGLRenderTarget;
  private plateB: THREE.WebGLRenderTarget;
  private fillA: THREE.WebGLRenderTarget;
  private fillB: THREE.WebGLRenderTarget;
  private maskUniforms: {
    tMask: THREE.IUniform;
    uMaskTexel: THREE.IUniform;
    uHasMask: THREE.IUniform;
    uFaceCenter: THREE.IUniform;
    uFaceRadius: THREE.IUniform;
    uFaceReveal: THREE.IUniform;
  };
  private plateDirty = true;
  hasMask = false;

  constructor(video: HTMLVideoElement) {
    this.videoTex = new ManualVideoTexture(video);
    this.maskTex = new THREE.DataTexture(new Uint8Array([0]), 1, 1, THREE.RedFormat, THREE.UnsignedByteType);
    this.maskTex.needsUpdate = true;
    this.maskUniforms = {
      tMask: { value: this.maskTex },
      uMaskTexel: { value: new THREE.Vector2(1, 1) },
      uHasMask: { value: 0 },
      uFaceCenter: { value: new THREE.Vector2(0.5, 0.5) },
      uFaceRadius: { value: new THREE.Vector2(0.08, 0.12) },
      uFaceReveal: { value: 0 },
    };
    this.plateA = makeRT(320, 240);
    this.plateB = makeRT(320, 240);
    this.fillA = makeRT(24, 18);
    this.fillB = makeRT(6, 5);

    const common = { vertexShader: VERT, depthTest: false, depthWrite: false };
    this.composite = new THREE.ShaderMaterial({
      ...common,
      fragmentShader: COMPOSITE_FRAG,
      uniforms: {
        ...this.maskUniforms,
        tVideo: { value: this.videoTex },
        tPlate: { value: this.plateA.texture },
        tFillA: { value: this.fillA.texture },
        tFillB: { value: this.fillB.texture },
        uMaskStrength: { value: 0 },
        uFlash: { value: 0 },
        uDistort: { value: 0 },
        uTime: { value: 0 },
        uGrade: { value: 1 },
        uCenter: { value: new THREE.Vector2(0.5, 0.5) },
        uShake: { value: this.shake },
      },
    });
    this.plateMat = new THREE.ShaderMaterial({
      ...common,
      fragmentShader: PLATE_FRAG,
      uniforms: { ...this.maskUniforms, tPrev: { value: this.plateA.texture }, tVideo: { value: this.videoTex } },
    });
    this.fillAMat = new THREE.ShaderMaterial({
      ...common,
      fragmentShader: FILL_A_FRAG,
      uniforms: { ...this.maskUniforms, tVideo: { value: this.videoTex }, uOutTexel: { value: new THREE.Vector2(1 / 24, 1 / 18) } },
    });
    this.fillBMat = new THREE.ShaderMaterial({
      ...common,
      fragmentShader: FILL_B_FRAG,
      uniforms: { tSrc: { value: this.fillA.texture }, uOutTexel: { value: new THREE.Vector2(1 / 6, 1 / 5) } },
    });
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.composite);
    this.quad.frustumCulled = false;
    this.scene.add(this.quad);
  }

  setVideoSize(w: number, h: number) {
    const pw = Math.max(64, Math.round(w / 2));
    const ph = Math.max(48, Math.round(h / 2));
    this.plateA.setSize(pw, ph);
    this.plateB.setSize(pw, ph);
    const fw = 24;
    const fh = Math.max(8, Math.round((24 * h) / w));
    this.fillA.setSize(fw, fh);
    (this.fillAMat.uniforms.uOutTexel.value as THREE.Vector2).set(1 / fw, 1 / fh);
    this.fillB.setSize(6, Math.max(3, Math.round((6 * h) / w)));
    this.plateDirty = true;
  }

  setMask(data: Uint8Array, w: number, h: number) {
    const img = this.maskTex.image as { data: Uint8Array; width: number; height: number };
    if (img.width !== w || img.height !== h) {
      this.maskTex.dispose();
      this.maskTex = new THREE.DataTexture(data, w, h, THREE.RedFormat, THREE.UnsignedByteType);
      this.maskTex.minFilter = THREE.LinearFilter;
      this.maskTex.magFilter = THREE.LinearFilter;
      this.maskTex.unpackAlignment = 1;
      this.maskUniforms.tMask.value = this.maskTex;
      (this.maskUniforms.uMaskTexel.value as THREE.Vector2).set(1 / w, 1 / h);
    } else {
      img.data = data;
    }
    this.maskTex.needsUpdate = true;
    this.maskUniforms.uHasMask.value = 1;
    this.hasMask = true;
  }

  clearMask() {
    this.maskUniforms.uHasMask.value = 0;
    this.hasMask = false;
  }

  /** Leave a soft, tracked hole in body occlusion while the helmet is open. */
  setFaceReveal(center: THREE.Vector2, radius: THREE.Vector2, amount: number) {
    (this.maskUniforms.uFaceCenter.value as THREE.Vector2).copy(center);
    (this.maskUniforms.uFaceRadius.value as THREE.Vector2).copy(radius);
    this.maskUniforms.uFaceReveal.value = Math.max(0, Math.min(1, amount));
  }

  resetPlate() {
    this.plateDirty = true;
  }

  /** update clean-plate + fill buffers (call right after a new mask + matching video upload) */
  updateBuffers(renderer: THREE.WebGLRenderer) {
    if (!this.hasMask) return;
    const prevTarget = renderer.getRenderTarget();
    if (this.plateDirty) {
      for (const rt of [this.plateA, this.plateB]) {
        renderer.setRenderTarget(rt);
        renderer.setClearColor(0x000000, 0);
        renderer.clear(true, false, false);
      }
      renderer.setClearColor(0x000000, 1);
      this.plateDirty = false;
    }
    this.plateMat.uniforms.tPrev.value = this.plateA.texture;
    this.quad.material = this.plateMat;
    renderer.setRenderTarget(this.plateB);
    renderer.render(this.scene, this.camera);
    const tmp = this.plateA;
    this.plateA = this.plateB;
    this.plateB = tmp;

    this.quad.material = this.fillAMat;
    renderer.setRenderTarget(this.fillA);
    renderer.render(this.scene, this.camera);
    this.quad.material = this.fillBMat;
    renderer.setRenderTarget(this.fillB);
    renderer.render(this.scene, this.camera);
    this.quad.material = this.composite;
    renderer.setRenderTarget(prevTarget);
  }

  render(renderer: THREE.WebGLRenderer, flash: number, distort: number, center: THREE.Vector2, time: number) {
    const u = this.composite.uniforms;
    u.tPlate.value = this.plateA.texture;
    u.uMaskStrength.value = this.hasMask ? this.maskStrength : 0;
    u.uFlash.value = flash;
    u.uDistort.value = distort;
    (u.uCenter.value as THREE.Vector2).copy(center);
    u.uTime.value = time;
    u.uGrade.value = this.grade;
    this.quad.material = this.composite;
    renderer.render(this.scene, this.camera);
  }

  dispose() {
    this.videoTex.dispose();
    this.maskTex.dispose();
    for (const rt of [this.plateA, this.plateB, this.fillA, this.fillB]) rt.dispose();
    for (const m of [this.composite, this.plateMat, this.fillAMat, this.fillBMat]) m.dispose();
    this.quad.geometry.dispose();
  }
}
