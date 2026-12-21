import * as THREE from "three";
import type { Side } from "@/tracking/skeleton";

const rand = (a: number, b: number) => a + Math.random() * (b - a);

function canvasTexture(size: number, draw: (ctx: CanvasRenderingContext2D, s: number) => void) {
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const ctx = c.getContext("2d");
  if (ctx) draw(ctx, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const PARTICLE_VERT = /* glsl */ `
attribute float aSize;
attribute float aAlpha;
attribute vec3 aColor;
uniform float uScale;
varying float vAlpha;
varying vec3 vColor;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = aAlpha > 0.0 ? clamp(aSize * uScale / max(0.05, -mv.z), 1.0, 64.0) : 0.0;
  vAlpha = aAlpha;
  vColor = aColor;
}`;

const PARTICLE_FRAG = /* glsl */ `
varying float vAlpha;
varying vec3 vColor;
void main() {
  float d = length(gl_PointCoord - 0.5);
  float a = smoothstep(0.5, 0.0, d);
  gl_FragColor = vec4(vColor * a * a * vAlpha, 1.0);
}`;

const BEAM_VERT = /* glsl */ `
varying vec3 vN;
varying vec3 vV;
varying float vY;
void main() {
  vY = position.y;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vV = normalize(-mv.xyz);
  vN = normalize(normalMatrix * normal);
  gl_Position = projectionMatrix * mv;
}`;

const BEAM_FRAG = /* glsl */ `
uniform float uI;
uniform float uTime;
uniform float uPow;
uniform vec3 uColor;
varying vec3 vN;
varying vec3 vV;
varying float vY;
void main() {
  float f = abs(dot(normalize(vN), normalize(vV)));
  float core = pow(f, uPow);
  float n = 0.75 + 0.25 * sin(vY * 70.0 - uTime * 90.0);
  float a = core * uI * n * smoothstep(0.0, 0.02, vY);
  gl_FragColor = vec4(uColor * a, 1.0);
}`;

/** fixed-size additive particle pool (no per-frame allocations) */
class ParticlePool {
  readonly points: THREE.Points;
  readonly material: THREE.ShaderMaterial;
  private pos: Float32Array;
  private vel: Float32Array;
  private life: Float32Array;
  private maxLife: Float32Array;
  private drag: Float32Array;
  private grav: Float32Array;
  private alpha: Float32Array;
  private size: Float32Array;
  private color: Float32Array;
  private cursor = 0;
  private geom: THREE.BufferGeometry;

  constructor(private n: number) {
    this.pos = new Float32Array(n * 3);
    this.vel = new Float32Array(n * 3);
    this.life = new Float32Array(n);
    this.maxLife = new Float32Array(n).fill(1);
    this.drag = new Float32Array(n);
    this.grav = new Float32Array(n);
    this.alpha = new Float32Array(n);
    this.size = new Float32Array(n);
    this.color = new Float32Array(n * 3);
    this.geom = new THREE.BufferGeometry();
    const attr = (arr: Float32Array, k: number) => new THREE.BufferAttribute(arr, k).setUsage(THREE.DynamicDrawUsage);
    this.geom.setAttribute("position", attr(this.pos, 3));
    this.geom.setAttribute("aAlpha", attr(this.alpha, 1));
    this.geom.setAttribute("aSize", attr(this.size, 1));
    this.geom.setAttribute("aColor", attr(this.color, 3));
    this.material = new THREE.ShaderMaterial({
      vertexShader: PARTICLE_VERT,
      fragmentShader: PARTICLE_FRAG,
      uniforms: { uScale: { value: 400 } },
      blending: THREE.AdditiveBlending,
      transparent: true,
      depthWrite: false,
    });
    this.points = new THREE.Points(this.geom, this.material);
    this.points.frustumCulled = false;
  }

  spawn(p: THREE.Vector3, v: THREE.Vector3, life: number, size: number, r: number, g: number, b: number, drag = 0, grav = 0) {
    const i = this.cursor;
    this.cursor = (this.cursor + 1) % this.n;
    this.pos[i * 3] = p.x;
    this.pos[i * 3 + 1] = p.y;
    this.pos[i * 3 + 2] = p.z;
    this.vel[i * 3] = v.x;
    this.vel[i * 3 + 1] = v.y;
    this.vel[i * 3 + 2] = v.z;
    this.life[i] = life;
    this.maxLife[i] = life;
    this.size[i] = size;
    this.color[i * 3] = r;
    this.color[i * 3 + 1] = g;
    this.color[i * 3 + 2] = b;
    this.drag[i] = drag;
    this.grav[i] = grav;
  }

  update(dt: number) {
    for (let i = 0; i < this.n; i++) {
      if (this.life[i] <= 0) {
        this.alpha[i] = 0;
        continue;
      }
      this.life[i] -= dt;
      const k = Math.exp(-this.drag[i] * dt);
      this.vel[i * 3] *= k;
      this.vel[i * 3 + 1] = this.vel[i * 3 + 1] * k - this.grav[i] * dt;
      this.vel[i * 3 + 2] *= k;
      this.pos[i * 3] += this.vel[i * 3] * dt;
      this.pos[i * 3 + 1] += this.vel[i * 3 + 1] * dt;
      this.pos[i * 3 + 2] += this.vel[i * 3 + 2] * dt;
      const t = Math.max(0, this.life[i] / this.maxLife[i]);
      this.alpha[i] = Math.min(1, t * 1.6) * Math.min(1, (1 - t) * 8 + 0.2);
    }
    for (const name of ["position", "aAlpha", "aSize", "aColor"]) this.geom.attributes[name].needsUpdate = true;
  }

  dispose() {
    this.geom.dispose();
    this.material.dispose();
  }
}

/** Repulsor charge / blast, attachment sparks, camera flash, shake and distortion. */
export class EffectsSystem {
  readonly group = new THREE.Group();
  readonly overlayScene = new THREE.Scene();
  readonly overlayCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  readonly light = new THREE.PointLight(0x9fdcff, 0, 3, 2);
  readonly distortCenter = new THREE.Vector2(0.5, 0.5);
  flash = 0;
  shake = 0;
  distort = 0;
  budget = 1;

  private pool = new ParticlePool(420);
  private glowTex: THREE.Texture;
  private ringTex: THREE.Texture;
  private charge: Record<Side, THREE.Sprite>;
  private spawnAcc: Record<Side, number> = { L: 0, R: 0 };
  private beamCore: THREE.Mesh;
  private beamGlow: THREE.Mesh;
  private beamT = -1;
  private beamLen = 1;
  private ring: THREE.Sprite;
  private ringT = -1;
  private flashMesh: THREE.Mesh;
  private lightBoost = 0;
  private chargeLight = 0;
  // Arc-reactor 3D glow (anchored to the chest armour, not screen space).
  private reactorGlow: THREE.Sprite;
  private reactorRing: THREE.Sprite;
  private reactorLight: THREE.PointLight;
  private reactorLevel = 0;
  private time = 0;
  private tv = new THREE.Vector3();
  private tv2 = new THREE.Vector3();
  private tv3 = new THREE.Vector3();
  private up = new THREE.Vector3(0, 1, 0);

  constructor() {
    this.glowTex = canvasTexture(64, (ctx, s) => {
      const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
      g.addColorStop(0, "rgba(255,255,255,1)");
      g.addColorStop(0.22, "rgba(190,240,255,0.85)");
      g.addColorStop(0.55, "rgba(70,170,255,0.28)");
      g.addColorStop(1, "rgba(0,40,90,0)");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, s, s);
    });
    this.ringTex = canvasTexture(128, (ctx, s) => {
      const g = ctx.createRadialGradient(s / 2, s / 2, s * 0.3, s / 2, s / 2, s / 2);
      g.addColorStop(0, "rgba(120,210,255,0)");
      g.addColorStop(0.55, "rgba(200,245,255,0.9)");
      g.addColorStop(0.75, "rgba(90,180,255,0.35)");
      g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, s, s);
    });
    const spriteMat = () =>
      new THREE.SpriteMaterial({
        map: this.glowTex,
        color: 0x9fdcff,
        blending: THREE.AdditiveBlending,
        transparent: true,
        depthWrite: false,
        depthTest: false,
      });
    this.charge = { L: new THREE.Sprite(spriteMat()), R: new THREE.Sprite(spriteMat()) };
    for (const s of Object.values(this.charge)) {
      s.visible = false;
      s.renderOrder = 10;
      this.group.add(s);
    }

    const beamGeom = new THREE.CylinderGeometry(1, 1, 1, 20, 1, true).translate(0, 0.5, 0);
    const beamMat = (color: number, pow: number) =>
      new THREE.ShaderMaterial({
        vertexShader: BEAM_VERT,
        fragmentShader: BEAM_FRAG,
        uniforms: { uI: { value: 0 }, uTime: { value: 0 }, uPow: { value: pow }, uColor: { value: new THREE.Color(color) } },
        blending: THREE.AdditiveBlending,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
    this.beamCore = new THREE.Mesh(beamGeom, beamMat(0xf2fbff, 2.5));
    this.beamGlow = new THREE.Mesh(beamGeom, beamMat(0x46b4ff, 1.2));
    for (const m of [this.beamCore, this.beamGlow]) {
      m.visible = false;
      m.frustumCulled = false;
      m.renderOrder = 11;
      this.group.add(m);
    }
    this.ring = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: this.ringTex, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }),
    );
    this.ring.visible = false;
    this.group.add(this.ring);
    // Arc reactor: bright core sprite + pulsing energy ring + spill light.
    this.reactorGlow = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: this.glowTex, color: 0xcdf6ff, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, depthTest: true }),
    );
    this.reactorGlow.visible = false;
    this.reactorGlow.renderOrder = 9;
    this.reactorRing = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: this.ringTex, color: 0x7fdcff, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, depthTest: true }),
    );
    this.reactorRing.visible = false;
    this.reactorRing.renderOrder = 9;
    this.reactorLight = new THREE.PointLight(0x9fdcff, 0, 1.2, 2);
    this.group.add(this.reactorGlow, this.reactorRing, this.reactorLight);
    this.group.add(this.pool.points);
    this.group.add(this.light);

    this.flashMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.MeshBasicMaterial({
        color: 0xd6f4ff,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthTest: false,
        depthWrite: false,
      }),
    );
    this.flashMesh.frustumCulled = false;
    this.overlayScene.add(this.flashMesh);
  }

  setViewport(heightPx: number, fovYDeg: number) {
    this.pool.material.uniforms.uScale.value = heightPx / (2 * Math.tan((fovYDeg * Math.PI) / 360));
  }

  /** repulsor energy building in the palm */
  updateCharge(side: Side, active: boolean, progress: number, palm: THREE.Vector3, dir: THREE.Vector3, dt: number) {
    const s = this.charge[side];
    if (!active) {
      s.visible = false;
      this.spawnAcc[side] = 0;
      return;
    }
    s.visible = true;
    s.position.copy(palm).addScaledVector(dir, 0.02);
    const flick = 0.9 + 0.07 * Math.sin(this.time * 42 + (side === "L" ? 1.3 : 0)) + 0.03 * Math.sin(this.time * 17.3 + (side === "L" ? 0.7 : 2.1));
    const size = (0.07 + 0.34 * progress * progress) * flick;
    s.scale.set(size, size, 1);
    const mat = s.material as THREE.SpriteMaterial;
    mat.opacity = 0.35 + 0.65 * progress;
    mat.color.setRGB(0.45 + 0.55 * progress, 0.75 + 0.25 * progress, 1);
    this.light.position.copy(palm).addScaledVector(dir, 0.06);
    this.chargeLight = Math.max(this.chargeLight, 0.4 + 6 * progress);

    this.spawnAcc[side] += dt * (40 + 260 * progress) * this.budget;
    while (this.spawnAcc[side] >= 1) {
      this.spawnAcc[side] -= 1;
      const u = this.tv.set(rand(-1, 1), rand(-1, 1), rand(-1, 1)).normalize();
      const r = rand(0.1, 0.28);
      const life = rand(0.28, 0.5);
      const p = this.tv2.copy(palm).addScaledVector(u, r);
      const v = this.tv3.copy(palm).sub(p).divideScalar(life);
      v.addScaledVector(u.cross(dir).normalize(), rand(0.15, 0.5));
      const w = Math.random();
      this.pool.spawn(p, v, life, rand(0.006, 0.014), 0.45 + 0.55 * w, 0.8 + 0.2 * w, 1);
    }
  }

  /** fire: beam from the 3D palm along the palm normal + flash, ring, debris, shake */
  fire(palm: THREE.Vector3, dir: THREE.Vector3, camera: THREE.PerspectiveCamera) {
    const d = this.tv.copy(dir).normalize();
    let len = 8;
    if (d.z > 0.05) len = Math.min(8, Math.max(0.3, (-0.22 - palm.z) / d.z));
    this.beamLen = len;
    this.beamT = 0;
    for (const m of [this.beamCore, this.beamGlow]) {
      m.position.copy(palm);
      m.quaternion.setFromUnitVectors(this.up, d);
      m.visible = true;
    }
    this.ring.position.copy(palm);
    this.ring.visible = true;
    this.ringT = 0;
    this.flash = 1;
    this.shake = 1;
    this.distort = 1;
    this.lightBoost = 40;
    this.light.position.copy(palm).addScaledVector(d, 0.08);
    const sp = this.tv2.copy(palm).project(camera);
    this.distortCenter.set(sp.x * 0.5 + 0.5, sp.y * 0.5 + 0.5);
    const n = Math.round(90 * this.budget);
    for (let i = 0; i < n; i++) {
      const v = this.tv3.set(rand(-1, 1), rand(-1, 1), rand(-1, 1)).normalize().multiplyScalar(rand(0.4, 2.4));
      v.addScaledVector(d, rand(2, 7));
      const w = Math.random();
      this.pool.spawn(palm, v, rand(0.35, 0.9), rand(0.01, 0.03), 0.6 + 0.4 * w, 0.85 + 0.15 * w, 1, 2.5, 0);
    }
  }

  /** golden sparks when a piece locks onto the body */
  /** nanotech stream: liquid particles flow from the chest reactor out to a forming shell piece */
  nanoFlow(from: THREE.Vector3, to: THREE.Vector3, dur: number, count: number) {
    const dir = this.tv.subVectors(to, from).clone();
    for (let i = 0; i < count; i++) {
      const p = this.tv2.copy(from).add(this.tv.set(rand(-0.03, 0.03), rand(-0.03, 0.03), rand(-0.02, 0.03)));
      const speed = (0.65 + Math.random() * 0.5) / Math.max(dur, 0.05);
      const v = this.tv3.copy(dir).multiplyScalar(speed);
      const gold = Math.random() < 0.35;
      this.pool.spawn(p, v, dur * rand(0.7, 1.05), rand(0.008, 0.02), gold ? 1 : 0.55, gold ? 0.78 : 0.85, gold ? 0.42 : 1, 0.5, 0);
    }
  }

  burst(pos: THREE.Vector3, count: number, warm = true) {
    const n = Math.max(1, Math.round(count * this.budget));
    for (let i = 0; i < n; i++) {
      const v = this.tv3.set(rand(-1, 1), rand(-0.4, 1), rand(-1, 1)).normalize().multiplyScalar(rand(0.6, 2.2));
      if (warm) this.pool.spawn(pos, v, rand(0.25, 0.55), rand(0.006, 0.014), 1, rand(0.6, 0.85), 0.35, 3, 2.5);
      else this.pool.spawn(pos, v, rand(0.25, 0.55), rand(0.006, 0.014), 0.6, 0.9, 1, 3, 1);
    }
  }

  get beamActive() {
    return this.beamT >= 0;
  }

  /** Anchor the reactor glow to the 3D chest position (called every frame). */
  setReactor(pos: THREE.Vector3, normal: THREE.Vector3, level: number) {
    this.reactorLevel = level;
    const on = level > 0.03;
    this.reactorGlow.visible = on;
    this.reactorRing.visible = on;
    if (!on) {
      this.reactorLight.intensity = 0;
      return;
    }
    const pulse = 0.9 + 0.1 * Math.sin(this.time * 3.2);
    const size = 0.16 * level * pulse;
    this.reactorGlow.position.copy(pos).addScaledVector(normal, 0.01);
    this.reactorGlow.scale.set(size, size, 1);
    (this.reactorGlow.material as THREE.SpriteMaterial).opacity = Math.min(1, level);
    const ringSize = 0.22 * level * (1 + 0.12 * Math.sin(this.time * 3.2 + 1.1));
    this.reactorRing.position.copy(pos).addScaledVector(normal, 0.012);
    this.reactorRing.scale.set(ringSize, ringSize, 1);
    (this.reactorRing.material as THREE.SpriteMaterial).opacity = 0.55 * Math.min(1, level);
    this.reactorLight.position.copy(pos).addScaledVector(normal, 0.06);
    this.reactorLight.intensity = 1.6 * level * pulse;
  }

  update(dt: number) {
    this.time += dt;
    if (this.beamT >= 0) {
      this.beamT += dt;
      const T = 0.9;
      const k = this.beamT / T;
      if (k >= 1) {
        this.beamT = -1;
        this.beamCore.visible = this.beamGlow.visible = false;
      } else {
        const grow = Math.min(1, this.beamT / 0.06);
        const fade = k < 0.55 ? 1 : 1 - (k - 0.55) / 0.45;
        const wob = 1 + 0.25 * Math.sin(this.time * 95);
        this.beamCore.scale.set(0.045 * wob, this.beamLen * grow, 0.045 * wob);
        this.beamGlow.scale.set(0.15 * wob, this.beamLen * grow, 0.15 * wob);
        const cu = (this.beamCore.material as THREE.ShaderMaterial).uniforms;
        const gu = (this.beamGlow.material as THREE.ShaderMaterial).uniforms;
        cu.uI.value = 2.4 * fade;
        gu.uI.value = 0.9 * fade;
        cu.uTime.value = gu.uTime.value = this.time;
      }
    }
    if (this.ringT >= 0) {
      this.ringT += dt;
      const s = 0.1 + this.ringT * 3.4;
      this.ring.scale.set(s, s, 1);
      (this.ring.material as THREE.SpriteMaterial).opacity = Math.max(0, 1 - this.ringT / 0.5);
      if (this.ringT > 0.5) {
        this.ringT = -1;
        this.ring.visible = false;
      }
    }
    this.flash *= Math.exp(-dt * 7);
    (this.flashMesh.material as THREE.MeshBasicMaterial).opacity = Math.min(1, this.flash);
    this.flashMesh.visible = this.flash > 0.01;
    this.shake *= Math.exp(-dt * 9);
    this.distort *= Math.exp(-dt * 3.2);
    this.lightBoost *= Math.exp(-dt * 10);
    this.light.intensity = this.chargeLight + this.lightBoost;
    this.chargeLight = 0;
    this.pool.update(dt);
  }

  dispose() {
    this.pool.dispose();
    this.glowTex.dispose();
    this.ringTex.dispose();
    this.beamCore.geometry.dispose();
    (this.beamCore.material as THREE.Material).dispose();
    (this.beamGlow.material as THREE.Material).dispose();
    (this.ring.material as THREE.Material).dispose();
    this.charge.L.material.dispose();
    this.charge.R.material.dispose();
    (this.reactorGlow.material as THREE.Material).dispose();
    (this.reactorRing.material as THREE.Material).dispose();
    this.flashMesh.geometry.dispose();
    (this.flashMesh.material as THREE.Material).dispose();
  }
}
