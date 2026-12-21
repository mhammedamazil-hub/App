import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import * as BufferGeometryUtils from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { BodyTracker } from "@/tracking/bodyTracker";
import {
  BONE_AXIS,
  BONE_INDEX,
  BONE_NAMES,
  BONE_SEGMENT,
  HEAD_HEIGHT_PER_EAR_SPAN,
  HELMET_CLEARANCE,
  HELMET_PIECES,
  PIECE_RULES,
  SIDES,
  type ArmourMeta,
  type PieceRule,
  type Side,
} from "@/tracking/skeleton";

export interface Piece {
  name: string;
  meshes: THREE.SkinnedMesh[];
  /** metal materials (flash on attach) */
  metals: THREE.MeshStandardMaterial[];
  /** emissive materials (eyes / arc reactor / palm repulsors) */
  glows: THREE.MeshStandardMaterial[];
  restCenter: THREE.Vector3;
  bone: number;
  glow: number;
  frontSideCulled: boolean;
  /** hand pieces only: finger submeshes split from the real hand geometry */
  fingerMeshes: Map<string, THREE.SkinnedMesh[]>;
  fingerHinge: Map<string, THREE.Vector3>;
}

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

function distToSegment(p: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3) {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const abz = b.z - a.z;
  const len2 = abx * abx + aby * aby + abz * abz || 1e-9;
  const t = clamp(((p.x - a.x) * abx + (p.y - a.y) * aby + (p.z - a.z) * abz) / len2, 0, 1);
  return Math.hypot(p.x - (a.x + abx * t), p.y - (a.y + aby * t), p.z - (a.z + abz * t));
}

/** fraction of triangles whose winding agrees with the authored vertex normals */
function windingAgreement(g: THREE.BufferGeometry) {
  const pos = g.attributes.position as THREE.BufferAttribute;
  const nor = g.attributes.normal as THREE.BufferAttribute | undefined;
  if (!nor) return 0;
  const index = g.index;
  const tri = index ? index.count / 3 : pos.count / 3;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const n = new THREE.Vector3();
  const tmp = new THREE.Vector3();
  let agree = 0;
  for (let t = 0; t < tri; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    a.fromBufferAttribute(pos, i0);
    b.fromBufferAttribute(pos, i1).sub(a);
    c.fromBufferAttribute(pos, i2).sub(a);
    n.crossVectors(b, c);
    tmp.fromBufferAttribute(nor, i0);
    a.fromBufferAttribute(nor, i1);
    tmp.add(a);
    a.fromBufferAttribute(nor, i2);
    tmp.add(a);
    if (n.dot(tmp) > 0) agree++;
  }
  return tri ? agree / tri : 0;
}

/**
 * The converted GLB's triangle winding is scrambled: only ~50% of triangles
 * agree with their (correct) authored vertex normals, a converter artifact.
 * Rendered as-is every piece falls back to DoubleSide and ~half the
 * triangles shade with inverted normals - the shattered, glitchy suit.
 * Flip each disagreeing triangle so winding matches the normals.
 */
function repairWinding(g: THREE.BufferGeometry) {
  const pos = g.attributes.position as THREE.BufferAttribute | undefined;
  const nor = g.attributes.normal as THREE.BufferAttribute | undefined;
  if (!pos || !nor) return;
  const index = g.index;
  const tri = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const fn = new THREE.Vector3();
  const vn = new THREE.Vector3();
  const t2 = new THREE.Vector3();
  const disagree = (i0: number, i1: number, i2: number) => {
    a.fromBufferAttribute(pos, i0);
    b.fromBufferAttribute(pos, i1);
    c.fromBufferAttribute(pos, i2);
    e1.subVectors(b, a);
    e2.subVectors(c, a);
    fn.crossVectors(e1, e2);
    vn.fromBufferAttribute(nor, i0);
    t2.fromBufferAttribute(nor, i1);
    vn.add(t2);
    t2.fromBufferAttribute(nor, i2);
    vn.add(t2);
    return fn.dot(vn) < 0;
  };
  if (index) {
    let flipped = 0;
    for (let t = 0; t < tri; t++) {
      const i0 = index.getX(t * 3);
      const i1 = index.getX(t * 3 + 1);
      const i2 = index.getX(t * 3 + 2);
      if (disagree(i0, i1, i2)) {
        index.setX(t * 3 + 1, i2);
        index.setX(t * 3 + 2, i1);
        flipped++;
      }
    }
    if (flipped) index.needsUpdate = true;
  } else {
    // non-indexed path: swap vertex rows 1<->2 of disagreeing triangles
    const attrs = Object.values(g.attributes) as THREE.BufferAttribute[];
    for (let t = 0; t < tri; t++) {
      const i0 = t * 3;
      const i1 = t * 3 + 1;
      const i2 = t * 3 + 2;
      if (!disagree(i0, i1, i2)) continue;
      for (const attr of attrs) {
        const arr = attr.array as unknown as Float32Array;
        const n = attr.itemSize;
        const o1 = i1 * n;
        const o2 = i2 * n;
        const tmp = arr.slice(o1, o1 + n);
        arr.copyWithin(o1, o2, o2 + n);
        arr.set(tmp, o2);
      }
    }
    for (const attr of attrs) attr.needsUpdate = true;
  }
}

/**
 * The armour: independent GLB pieces (the Mark 85 converted by
 * tools/convert_mark85.py into the named piece set), each a SkinnedMesh bound
 * to ONE shared skeleton whose bone matrices are written directly from the
 * tracked body every frame. Pieces near joints get smooth distance-based
 * weights so plates bend together without gaps. Each mesh's own matrix is
 * used as a flight offset (DetachedBindMode), which is how pieces fly in/out
 * independently.
 */
export class ArmourRig {
  readonly group = new THREE.Group();
  readonly pieces = new Map<string, Piece>();
  readonly pieceNames: string[] = [];
  readonly bones: THREE.Bone[];
  readonly skeleton: THREE.Skeleton;
  readonly boneQ: THREE.Quaternion[];
  readonly rest: Record<string, THREE.Vector3> = {};
  readonly recoil: Record<Side, THREE.Vector3> = { L: new THREE.Vector3(), R: new THREE.Vector3() };
  private mr2 = new THREE.Matrix4();
  private fY = new THREE.Vector3();
  private shadowMesh: THREE.Mesh | null = null;
  private shadowMat: THREE.MeshBasicMaterial | null = null;
  /** last update dt — limb twist/direction smoothing is rate-adaptive, not per-frame */
  private rigDt = 1 / 60;
  bulk = 1.5;
  /** helmet clearance over the MEASURED head (1.12 = 12% larger than the skull) */
  headBulk = 1.12;
  /** measured head scale, recomputed from the tracked ear span every frame */
  headScale = 1;
  reactorLevel = 0.3;
  eyeLevel = 0;
  readonly palmLevel: Record<Side, number> = { L: 0, R: 0 };
  triangles = 0;
  culledPieces = 0;

  private restDir: THREE.Vector3[] = [];
  private restLen: number[] = [];
  private restOrigin: THREE.Vector3[] = [];
  private prevDir: THREE.Vector3[];
  private prevQ: THREE.Quaternion[];
  private hasPrev: boolean[];
  private restShoulderW = 0.45;
  private restHipW = 0.27;
  /** measured from the GLB at load: helmet union bbox, its centre and the
   *  implied model head height (helmet height / clearance). Drives fitting. */
  readonly helmetBoxRest = new THREE.Box3();
  readonly headAnchorRest = new THREE.Vector3();
  modelHeadHeight = 0;
  // Measured from the emissive palm discs in the source GLB (not an assumed
  // screen-forward vector). This keeps the beam on the actual palm surface.
  // load() replaces these with the values measured from the Mark 85 geometry
  // (armour_meta.json: palmNormal_L/R); the constants below are the fallback
  // for older meta files that predate those fields.
  private restPalmN: Record<Side, THREE.Vector3> = {
    R: new THREE.Vector3(0.915, -0.293, 0.277).normalize(),
    L: new THREE.Vector3(-0.873, -0.295, 0.388).normalize(),
  };
  /** rest-space arc-reactor disc normal (meta.reactorNormal, measured from the
   *  model's reactor geometry); fallback is the old low-poly estimate. */
  private reactorNormalRest = new THREE.Vector3(0.005, 0.311, 0.95).normalize();
  private curlAxis: Record<Side, THREE.Vector3> = { R: new THREE.Vector3(0, 0, 1), L: new THREE.Vector3(0, 0, -1) };
  /** One single mesh for the whole attached suit (ARMOURED state): rendering
   * 29 pieces + finger sub-meshes re-skins every triangle through 29
   * node updates per frame with visible z-fighting at overlaps, popping as
   * pieces cross during motion. After assembly the body paints as one
   * rigid piece with the leg/arm/helmet bones; the individual pieces are
   * only shown during ASSEMBLING/DETACHING flights. Eye/cone/reactor/
   * palm effects live outside this mesh and are toggled separately. */
  private merged: THREE.SkinnedMesh | null = null;
  private mergedBuilt = false;
  private mergedVisible = false;

  // scratch
  private qChest = new THREE.Quaternion();
  private qHips = new THREE.Quaternion();
  private restChestQi = new THREE.Quaternion();
  private restHipsQi = new THREE.Quaternion();
  private qSpine = new THREE.Quaternion();
  private q = new THREE.Quaternion();
  private qa = new THREE.Quaternion();
  private qb = new THREE.Quaternion();
  private mr = new THREE.Matrix4();
  private ms = new THREE.Matrix4();
  private mt1 = new THREE.Matrix4();
  private mt2 = new THREE.Matrix4();
  private mb = new THREE.Matrix4();
  private mb2 = new THREE.Matrix4();
  private bx = new THREE.Vector3();
  private by = new THREE.Vector3();
  private bz = new THREE.Vector3();
  private tv = new THREE.Vector3();
  private tv2 = new THREE.Vector3();
  private d = new THREE.Vector3();
  private p = new THREE.Vector3();

  constructor() {
    this.bones = BONE_NAMES.map((name) => {
      const b = new THREE.Bone();
      b.name = name;
      b.matrixAutoUpdate = false;
      b.matrixWorldAutoUpdate = false;
      return b;
    });
    this.skeleton = new THREE.Skeleton(
      this.bones,
      this.bones.map(() => new THREE.Matrix4()),
    );
    this.boneQ = this.bones.map(() => new THREE.Quaternion());
    this.prevDir = this.bones.map(() => new THREE.Vector3());
    this.prevQ = this.bones.map(() => new THREE.Quaternion());
    this.hasPrev = this.bones.map(() => false);
    this.group.name = "armour";
  }

  async load(url: string, meta: ArmourMeta) {
    for (const [k, v] of Object.entries(meta.joints)) this.rest[k] = new THREE.Vector3(v[0], v[1], v[2]);
    BONE_NAMES.forEach((b, i) => {
      const [o, e] = BONE_AXIS[b];
      if (!this.rest[o] || !this.rest[e]) throw new Error(`armour_meta.json is missing joint ${o} or ${e}`);
      const dir = this.rest[e].clone().sub(this.rest[o]);
      this.restLen[i] = dir.length();
      this.restDir[i] = dir.normalize();
      this.restOrigin[i] = this.rest[o].clone();
    });
    this.restShoulderW = this.rest.shoulder_L.distanceTo(this.rest.shoulder_R);
    this.restHipW = this.rest.hip_L.distanceTo(this.rest.hip_R);
    // Measured rest anchors from the converter (Mark 85 palm discs / reactor
    // disc). Normalised defensively: a malformed meta must not skew a frame.
    if (meta.palmNormal_L) this.restPalmN.L.copy(new THREE.Vector3(...meta.palmNormal_L)).normalize();
    if (meta.palmNormal_R) this.restPalmN.R.copy(new THREE.Vector3(...meta.palmNormal_R)).normalize();
    if (meta.reactorNormal) this.reactorNormalRest.copy(new THREE.Vector3(...meta.reactorNormal)).normalize();
    // rest torso frames are not exactly axis aligned (neck sits slightly behind the hips):
    // live bone rotation = liveFrame * restFrame^-1 so the rest pose maps exactly onto itself
    const R = this.rest;
    this.basisQ(this.d.subVectors(R.shoulder_L, R.shoulder_R), this.p.subVectors(R.neck, R.hips), this.restChestQi);
    this.basisQ(this.d.subVectors(R.hip_L, R.hip_R), this.p.subVectors(R.chest, R.hips), this.restHipsQi);
    this.restChestQi.invert();
    this.restHipsQi.invert();
    for (const side of SIDES) {
      const fd = this.restDir[BONE_INDEX[`fingers_${side}`]];
      this.curlAxis[side].crossVectors(this.restPalmN[side], fd).normalize();
    }

    const gltf = await new GLTFLoader().loadAsync(url);
    gltf.scene.updateMatrixWorld(true);
    const byPiece = new Map<string, THREE.Mesh[]>();
    gltf.scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      let top: THREE.Object3D = mesh;
      while (top.parent && top.parent !== gltf.scene) top = top.parent;
      const list = byPiece.get(top.name) ?? [];
      list.push(mesh);
      byPiece.set(top.name, list);
    });
    if (byPiece.size === 0) throw new Error("Armour GLB contains no meshes");

    for (const [name, meshes] of byPiece) {
      const rule: PieceRule = PIECE_RULES[name] ?? { bones: ["chest"] };
      const piece: Piece = {
        name,
        meshes: [],
        metals: [],
        glows: [],
        restCenter: new THREE.Vector3(),
        bone: BONE_INDEX[rule.bones[0]],
        glow: 0,
        frontSideCulled: true,
        fingerMeshes: new Map(),
        fingerHinge: new Map(),
      };
      let count = 0;
      for (const src of meshes) {
        const geom = src.geometry.clone();
        geom.applyMatrix4(src.matrixWorld);
        if (!geom.attributes.normal) geom.computeVertexNormals();
        repairWinding(geom);
        const pos = geom.attributes.position as THREE.BufferAttribute;
        for (let i = 0; i < pos.count; i++) piece.restCenter.add(this.p.fromBufferAttribute(pos, i));
        count += pos.count;
        this.computeSkin(geom, rule);
        const cull = windingAgreement(geom) > 0.97;
        if (!cull) piece.frontSideCulled = false;
        const srcMat = src.material as THREE.MeshStandardMaterial;
        const isGlow = !srcMat.map && srcMat.emissive && srcMat.emissive.getHex() !== 0;
        const matName = srcMat.name ?? "";
        const isSilver = /silver/i.test(matName);
        const isGlass = /glass/i.test(matName);
        // Head-zone geometry repairs. The decimated conversion buried the
        // eye slits behind the gold faceplate front (lights zmax 0.120 vs
        // gold 0.129: only specks poked out) and left the gold front's
        // zigzag lower hem showing the red shell through it like teeth at
        // the mouth. Small rest-space offsets on the offending submeshes:
        // eyes forward (+z) and slightly larger, gold hem stretched down
        // over the gaps, faceplate layers separated in depth.
        if (name === "helmet" && isGlow) {
          geom.computeBoundingBox();
          const cy = (geom.boundingBox!.min.y + geom.boundingBox!.max.y) / 2;
          for (let i = 0; i < pos.count; i++) {
            const x = pos.getX(i);
            const y = pos.getY(i);
            const z = pos.getZ(i);
            if (Math.abs(x) < 0.055) pos.setXYZ(i, x * 1.18, cy + (y - cy) * 1.5, z + 0.016);
            else pos.setXYZ(i, x, y, z + 0.016);
          }
          pos.needsUpdate = true;
        } else if (name === "helmet" && /gold/i.test(matName)) {
          // Stretch the zigzag lower hem down well past the faceplate's top
          // edge so no see-through slit remains between the gold layers.
          geom.computeBoundingBox();
          const bb = geom.boundingBox!;
          const skirtH = (bb.max.y - bb.min.y) * 0.5;
          for (let i = 0; i < pos.count; i++) {
            const y = pos.getY(i);
            const t = clamp((bb.min.y + skirtH - y) / skirtH, 0, 1);
            if (t > 0) pos.setY(i, y - 0.02 * t * t);
          }
          pos.needsUpdate = true;
        } else if (name === "faceplate" && /gold/i.test(matName)) {
          geom.translate(0, 0, 0.003);
          // Stretch the band's top edge up behind the helmet gold hem,
          // closing the mouth slit; the overlap is gold-on-gold.
          geom.computeBoundingBox();
          const fbb = geom.boundingBox!;
          const fh = fbb.max.y - fbb.min.y;
          const topBand = fh * 0.45;
          for (let i = 0; i < pos.count; i++) {
            const y = pos.getY(i);
            const t = clamp((y - (fbb.max.y - topBand)) / topBand, 0, 1);
            if (t > 0) pos.setY(i, y + 0.014 * t * t);
          }
          pos.needsUpdate = true;
        } else if (name === "helmet_rear") {
          // Keep the rear shell's interior from showing through the mouth
          // slit between the gold layers.
          geom.translate(0, 0, -0.004);
        } else if (name === "faceplate" && /red/i.test(matName)) {
          geom.translate(0, 0, -0.006);
        }
        // Photoreal painted armour. The GLB authors the paint as full metal
        // (metalnessMap B ~= 0.98) with a very smooth roughness map
        // (G ~= 0.18-0.30): rendered literally that is a dark mirror - in a
        // dim room the suit turns chrome-black with no diffuse colour at
        // all (the exact failure in the user's screenshot). Painted metal
        // must be dielectric: drop the metalness scalar so the colour comes
        // from the diffuse map under the scene lights, raise the roughness
        // scalar so the map lands near 0.3-0.45 instead of 0.1, and let a
        // clearcoat layer carry the glossy car-paint highlight. The silver
        // under-suit stays genuinely metallic. Glass keeps its authored
        // transparency (opacity 0) instead of turning into an opaque disc.
        const mat: THREE.MeshStandardMaterial = isGlow
          ? srcMat.clone()
          : new THREE.MeshPhysicalMaterial({
              name: matName,
              color: srcMat.color.clone(),
              map: srcMat.map,
              metalnessMap: srcMat.metalnessMap,
              roughnessMap: srcMat.roughnessMap,
              normalMap: srcMat.normalMap,
              normalScale: srcMat.normalScale.clone(),
              metalness: isGlass ? srcMat.metalness : isSilver ? 0.9 : 0.32,
              roughness: isGlass ? srcMat.roughness : isSilver ? 1.35 : 1.6,
              transparent: srcMat.transparent,
              opacity: srcMat.opacity,
              alphaTest: srcMat.alphaTest,
              depthWrite: srcMat.depthWrite,
              clearcoat: isGlass ? 0 : 0.55,
              clearcoatRoughness: 0.3,
            });
        // DoubleSide everywhere: the pieces are open shells and there are
        // real see-through gaps between neighbouring plates (verified in
        // the CPU harness with exact winding culling), which FrontSide
        // would show as holes through the body. With the winding repaired
        // above, back faces shade correctly under DoubleSide.
        void cull;
        mat.side = THREE.DoubleSide;
        if (isGlow) {
          mat.color.set(0xffffff);
          mat.emissive.set(0x8fe6ff);
          mat.emissiveIntensity = 1.5;
          mat.metalness = 0;
          mat.roughness = 0.25;
          piece.glows.push(mat);
        } else {
          mat.envMapIntensity = isGlass ? 1 : isSilver ? 1.15 : 0.85;
          // The authored albedo is dark (deep red ~107,35,35 mean); a mild
          // lift keeps the paint rich rather than muddy under ACES.
          if (!isGlass) mat.color.multiplyScalar(isSilver ? 1.05 : 1.18);
          mat.emissive = new THREE.Color(0, 0, 0);
          mat.emissiveIntensity = 1;
          piece.metals.push(mat);
        }
        const isHand = name === "hand_L" || name === "hand_R";
        if (isHand) {
          // Split the real hand geometry into palm + five finger groups so each
          // finger can articulate independently (no primitive fingers).
          const side = name.endsWith("_L") ? "L" : "R";
          const subs = this.splitHandGeometry(geom, side);
          for (const sub of subs) {
            this.skinToBone(sub.geometry, BONE_INDEX[`hand_${side}`]);
            const sm = new THREE.SkinnedMesh(sub.geometry, mat);
            sm.name = sub.finger ? `${name}_${sub.finger}` : name;
            sm.bindMode = THREE.DetachedBindMode;
            sm.bind(this.skeleton, new THREE.Matrix4());
            sm.frustumCulled = false;
            sm.matrixAutoUpdate = false;
            sm.visible = false;
            this.group.add(sm);
            piece.meshes.push(sm);
            if (sub.finger) {
              const list = piece.fingerMeshes.get(sub.finger) ?? [];
              list.push(sm);
              piece.fingerMeshes.set(sub.finger, list);
              if (!piece.fingerHinge.has(sub.finger)) piece.fingerHinge.set(sub.finger, sub.hinge);
            }
            this.triangles += (sub.geometry.index ? sub.geometry.index.count : sub.geometry.attributes.position.count) / 3;
          }
          geom.dispose();
        } else {
          const sm = new THREE.SkinnedMesh(geom, mat);
          sm.name = name;
          sm.bindMode = THREE.DetachedBindMode;
          sm.bind(this.skeleton, new THREE.Matrix4());
          sm.frustumCulled = false;
          sm.matrixAutoUpdate = false;
          sm.visible = false;
          this.group.add(sm);
          piece.meshes.push(sm);
          this.triangles += (geom.index ? geom.index.count : pos.count) / 3;
        }
      }
      piece.restCenter.divideScalar(Math.max(count, 1));
      if (piece.frontSideCulled) this.culledPieces++;
      this.pieces.set(name, piece);
      this.pieceNames.push(name);
    }
    // release the loader's copies
    gltf.scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.isMesh) mesh.geometry.dispose();
    });
    this.measureHelmet();
    this.buildMergedMesh();
  }

  /** Build the single merged mesh used in the attached (ARMOURED) state.
   * All piece geometries share the same bone-skinning attributes, so they
   * merge into one BufferGeometry with identical vertex deformation. */
  private buildMergedMesh() {
    if (this.mergedBuilt) return;
    this.mergedBuilt = true;
    // Merge per-material buckets so the attached suit keeps every piece's
    // own colour/texture (the first attempt used one cloned metal for the
    // whole body: the suit turned uniform chrome-silver after assembly).
    // Buckets are then merged with groups; the material array reuses the
    // pieces' own materials, so attach flashes keep working too.
    const buckets = new Map<string, { geos: THREE.BufferGeometry[]; mat: THREE.Material }>();
    for (const piece of this.pieces.values()) {
      // Hands stay OUT of the merged mesh on purpose: as individual pieces
      // their five finger sub-meshes can hinge per finger while armoured
      // (the merged suit's single fingers bone curls the whole hand rigidly,
      // so pointing/one-finger poses would never show).
      if (piece.name === "eyes" || piece.name === "hand_L" || piece.name === "hand_R") continue;
      for (const m of piece.meshes) {
        const mat = m.material as THREE.Material;
        let b = buckets.get(mat.uuid);
        if (!b) { b = { geos: [], mat }; buckets.set(mat.uuid, b); }
        b.geos.push(m.geometry);
      }
    }
    if (buckets.size === 0) return;
    const parts: THREE.BufferGeometry[] = [];
    const mats: THREE.Material[] = [];
    for (const b of buckets.values()) {
      parts.push(BufferGeometryUtils.mergeGeometries(b.geos) ?? b.geos[0]);
      mats.push(b.mat);
    }
    let mergedGeo: THREE.BufferGeometry;
    let mergedMats: THREE.Material | THREE.Material[];
    if (parts.length === 1) {
      mergedGeo = parts[0];
      mergedMats = mats[0];
    } else {
      const g = BufferGeometryUtils.mergeGeometries(parts, true);
      if (g) { mergedGeo = g; mergedMats = mats; }
      else { mergedGeo = parts[0]; mergedMats = mats[0]; }
    }
    // MUST be a SkinnedMesh bound to the skeleton exactly like the pieces:
    // a plain Mesh ignores skinIndex/skinWeight, so the merged suit never
    // deforms and effectively vanishes once the bones leave bind pose
    // (confirmed in the latest recording: suit gone the moment assembly
    // completed and the merged mesh took over).
    const mesh = new THREE.SkinnedMesh(mergedGeo, mergedMats);
    mesh.name = "merged_suit";
    mesh.bindMode = THREE.DetachedBindMode;
    mesh.bind(this.skeleton, new THREE.Matrix4());
    mesh.frustumCulled = false;
    mesh.visible = false;
    mesh.matrixAutoUpdate = false;
    this.group.add(mesh);
    this.merged = mesh;
  }

  /** Toggle the rigid one-piece attached suit vs the loose flight pieces. */
  setAssembledMerged(on: boolean) {
    if (!this.merged) return;
    this.mergedVisible = on;
    if (on) {
      for (const piece of this.pieces.values()) {
        if (piece.name === "hand_L" || piece.name === "hand_R") continue; // hands stay live for finger articulation
        for (const m of piece.meshes) m.visible = false;
      }
    } else {
      for (const piece of this.pieces.values()) {
        for (const m of piece.meshes) m.visible = true;
      }
    }
    this.merged.visible = on;
  }

  /**
   * Measure the helmet from the actual GLB geometry and use that measurement as
   * the head bone's anchor. This removes the assumption that the authored "head"
   * joint is the helmet centre, and gives the true model head height used to fit
   * the helmet to a tracked head.
   */
  private measureHelmet() {
    const box = new THREE.Box3();
    const v = new THREE.Vector3();
    for (const name of HELMET_PIECES) {
      const piece = this.pieces.get(name);
      if (!piece) continue;
      for (const mesh of piece.meshes) {
        const pos = mesh.geometry.attributes.position as THREE.BufferAttribute;
        for (let i = 0; i < pos.count; i++) {
          v.fromBufferAttribute(pos, i);
          box.expandByPoint(v);
        }
      }
    }
    if (box.isEmpty()) return;
    this.helmetBoxRest.copy(box);
    box.getCenter(this.headAnchorRest);
    const helmetHeight = box.max.y - box.min.y;
    // The tracked head anchor is the ear/Frankfurt-plane midpoint, which sits at
    // the middle of the head's HEIGHT but behind its centre in depth. Measure the
    // offset from the helmet's own box so the shell ends up concentric with the
    // skull instead of riding forward or high.
    this.headAnchorRest.y = box.min.y + helmetHeight * 0.52;
    this.headAnchorRest.z = box.min.z + (box.max.z - box.min.z) * 0.42;
    // The helmet must clear the head it fits: model head height = helmet height /
    // clearance. Measured (not assumed) so the fit ratio stays honest.
    this.modelHeadHeight = helmetHeight / HELMET_CLEARANCE;
    // Anchor the head bone at the measured helmet centre.
    this.restOrigin[BONE_INDEX.head] = this.headAnchorRest.clone();
  }

  private computeSkin(geom: THREE.BufferGeometry, rule: PieceRule) {
    const pos = geom.attributes.position as THREE.BufferAttribute;
    const n = pos.count;
    const idx = new Uint16Array(n * 4);
    const wts = new Float32Array(n * 4);
    const bones = rule.bones.map((b) => BONE_INDEX[b]);
    const segs = rule.bones.map((b) => [this.rest[BONE_SEGMENT[b][0]], this.rest[BONE_SEGMENT[b][1]]] as const);
    const power = rule.power ?? 4;
    const w = [0, 0, 0, 0];
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      if (bones.length === 1) {
        idx[o] = bones[0];
        wts[o] = 1;
        continue;
      }
      if (rule.fixed) {
        for (let k = 0; k < bones.length; k++) {
          idx[o + k] = bones[k];
          wts[o + k] = rule.fixed[k];
        }
        continue;
      }
      this.p.fromBufferAttribute(pos, i);
      let sum = 0;
      for (let k = 0; k < bones.length; k++) {
        const dist = Math.max(0.012, distToSegment(this.p, segs[k][0], segs[k][1]));
        w[k] = 1 / Math.pow(dist, power);
        sum += w[k];
      }
      for (let k = 0; k < bones.length; k++) {
        idx[o + k] = bones[k];
        wts[o + k] = w[k] / sum;
      }
    }
    geom.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(idx, 4));
    geom.setAttribute("skinWeight", new THREE.Float32BufferAttribute(wts, 4));
  }

  private skinToBone(geom: THREE.BufferGeometry, bone: number) {
    const n = geom.attributes.position.count;
    const idx = new Uint16Array(n * 4);
    const wts = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      idx[i * 4] = bone;
      wts[i * 4] = 1;
    }
    geom.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(idx, 4));
    geom.setAttribute("skinWeight", new THREE.Float32BufferAttribute(wts, 4));
  }

  /**
   * Split a hand geometry into palm + five finger groups using its connected
   * components (the source hand is made of many small islands). Components
   * are classified in wrist-relative rest space: extension along the
   * wrist->knuckle axis separates distant digit fragments from the palm,
   * and finger islands are binned by projection on the hand-width axis
   * (fingerDir x palmNormal), thumb side first. Binning by centroid x fails
   * because in this A-pose the x-order is finger-length order, not
   * anatomical identity. Hinges sit slightly below the knuckle row.
   * Returns sub-geometries with a hinge point per finger.
   */
  private splitHandGeometry(geom: THREE.BufferGeometry, side: Side) {
    const pos = geom.attributes.position as THREE.BufferAttribute;
    const nor = geom.attributes.normal as THREE.BufferAttribute | undefined;
    const uv = geom.attributes.uv as THREE.BufferAttribute | undefined;
    const index = geom.index;
    const n = pos.count;
    const triCount = index ? index.count / 3 : n / 3;
    const parent = new Int32Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;
    const find = (a: number): number => {
      let r = a;
      while (parent[r] !== r) r = parent[r];
      while (parent[a] !== r) { const nx = parent[a]; parent[a] = r; a = nx; }
      return r;
    };
    const union = (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[ra] = rb; };
    const weld = new Map<string, number>();
    const keyOf = (i: number) => `${pos.getX(i).toFixed(4)},${pos.getY(i).toFixed(4)},${pos.getZ(i).toFixed(4)}`;
    for (let i = 0; i < n; i++) {
      const k = keyOf(i);
      const prev = weld.get(k);
      if (prev !== undefined) union(i, prev);
      else weld.set(k, i);
    }
    const triVerts: number[][] = [];
    for (let t = 0; t < triCount; t++) {
      const a = index ? index.getX(t * 3) : t * 3;
      const b = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const c = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      triVerts.push([a, b, c]);
      union(a, b); union(a, c);
    }
    // component stats
    const comps = new Map<number, { verts: Set<number>; cx: number; cy: number; cz: number }>();
    for (let i = 0; i < n; i++) {
      const r = find(i);
      let c = comps.get(r);
      if (!c) { c = { verts: new Set(), cx: 0, cy: 0, cz: 0 }; comps.set(r, c); }
      c.verts.add(i);
    }
    for (const c of comps.values()) {
      for (const v of c.verts) { c.cx += pos.getX(v); c.cy += pos.getY(v); c.cz += pos.getZ(v); }
      const s = Math.max(1, c.verts.size);
      c.cx /= s; c.cy /= s; c.cz /= s;
    }
    // Hand-local rest axes: extension along wrist->knuckle, width across the
    // palm (thumb side), thickness along the palm normal.
    const wristRest = this.rest[`wrist_${side}`] ?? new THREE.Vector3();
    const knuckleRest = this.rest[`knuckle_${side}`] ?? new THREE.Vector3(0, 0.93, 0);
    const fDir = knuckleRest.clone().sub(wristRest);
    const eK = fDir.length() || 1;
    fDir.normalize();
    const palmN = this.restPalmN[side];
    const widthDir = new THREE.Vector3().crossVectors(fDir, palmN).normalize();
    // Anatomical order along +widthDir (thumb -> pinky). For the left hand
    // widthDir points thumb-ward; for the right hand it points pinky-ward,
    // so the right-hand order is reversed.
    const fOrder = side === "L"
      ? ["thumb", "index", "middle", "ring", "pinky"]
      : ["pinky", "ring", "middle", "index", "thumb"];
    const fingerComps = [...comps.entries()]
      .map(([root, c]) => {
        const rel = new THREE.Vector3(c.cx, c.cy, c.cz).sub(wristRest);
        return { root, c, ext: rel.dot(fDir) / eK, w: rel.dot(widthDir) };
      })
      .filter((x) => x.ext > 0.95);
    // Nearest expected finger centre along the width axis, in absolute
    // wrist-relative metres. Absolute centres stay stable when the hand
    // geometry arrives as several source meshes (each split separately):
    // a fragment near the middle of the palm is always "middle", wherever
    // it was found. (Equal-width bins over the fragment range dropped
    // labels whenever fragments clustered; x-binning mislabelled fingers
    // outright in this A-pose.)
    const centres = [-0.036, -0.018, 0, 0.018, 0.036];
    const groupOf = new Map<number, string>(); // root -> "palm" | finger name
    for (const [root] of comps) groupOf.set(root, "palm");
    const hingeAcc = new Map<string, { v: THREE.Vector3; n: number }>();
    for (const x of fingerComps) {
      let bin = 0;
      let best = Infinity;
      for (let ci = 0; ci < 5; ci++) {
        const d = Math.abs(x.w - centres[ci]);
        if (d < best) { best = d; bin = ci; }
      }
      const finger = fOrder[bin];
      groupOf.set(x.root, finger);
      const acc = hingeAcc.get(finger) ?? { v: new THREE.Vector3(), n: 0 };
      for (const vi of x.c.verts) {
        acc.v.x += pos.getX(vi); acc.v.y += pos.getY(vi); acc.v.z += pos.getZ(vi); acc.n++;
      }
      hingeAcc.set(finger, acc);
    }
    // Build one geometry per group.
    const groups = new Map<string, { tris: number[][]; verts: Set<number> }>();
    for (const tri of triVerts) {
      const g = groupOf.get(find(tri[0])) ?? "palm";
      let entry = groups.get(g);
      if (!entry) { entry = { tris: [], verts: new Set() }; groups.set(g, entry); }
      entry.tris.push(tri);
      for (const v of tri) entry.verts.add(v);
    }
    const out: { geometry: THREE.BufferGeometry; finger: string | null; hinge: THREE.Vector3 }[] = [];
    for (const [g, entry] of groups) {
      const vertList = [...entry.verts];
      const remap = new Map<number, number>();
      vertList.forEach((v, i) => remap.set(v, i));
      const pArr = new Float32Array(vertList.length * 3);
      const nArr = nor ? new Float32Array(vertList.length * 3) : null;
      const uArr = uv ? new Float32Array(vertList.length * 2) : null;
      vertList.forEach((v, i) => {
        pArr[i * 3] = pos.getX(v); pArr[i * 3 + 1] = pos.getY(v); pArr[i * 3 + 2] = pos.getZ(v);
        if (nor && nArr) { nArr[i * 3] = nor.getX(v); nArr[i * 3 + 1] = nor.getY(v); nArr[i * 3 + 2] = nor.getZ(v); }
        if (uv && uArr) { uArr[i * 2] = uv.getX(v); uArr[i * 2 + 1] = uv.getY(v); }
      });
      const idxArr = new Uint32Array(entry.tris.length * 3);
      entry.tris.forEach((tri, t) => {
        idxArr[t * 3] = remap.get(tri[0])!; idxArr[t * 3 + 1] = remap.get(tri[1])!; idxArr[t * 3 + 2] = remap.get(tri[2])!;
      });
      const g2 = new THREE.BufferGeometry();
      g2.setAttribute("position", new THREE.BufferAttribute(pArr, 3));
      if (nArr) g2.setAttribute("normal", new THREE.BufferAttribute(nArr, 3));
      if (uArr) g2.setAttribute("uv", new THREE.BufferAttribute(uArr, 2));
      g2.setIndex(new THREE.BufferAttribute(idxArr, 1));
      let hinge = new THREE.Vector3();
      if (g !== "palm") {
        const acc = hingeAcc.get(g);
        if (acc && acc.n > 0) {
          hinge.copy(acc.v).multiplyScalar(1 / acc.n).addScaledVector(fDir, -0.018);
        } else {
          hinge.copy(knuckleRest).addScaledVector(fDir, -0.018);
        }
      }
      out.push({ geometry: g2, finger: g === "palm" ? null : g, hinge });
    }
    return out;
  }

  /**
   * Per-finger hinge articulation from tracked landmarks. Applied after the
   * suit flights so it never fights assembly; inactive during flights.
   */
  updateFingerArticulation(t: BodyTracker, active: boolean) {
    const order = ["thumb", "index", "middle", "ring", "pinky"];
    const MAX_ANGLE = [0.95, 1.5, 1.55, 1.5, 1.35];
    for (const side of SIDES) {
      const piece = this.pieces.get(`hand_${side}`);
      if (!piece || piece.fingerMeshes.size === 0) continue;
      // Hands are excluded from the merged suit, so their pieces (and finger
      // sub-meshes) stay live while armoured and mirror every finger.
      const ha = BONE_INDEX[`hand_${side}`];
      const handMatrix = this.bones[ha].matrixWorld;
      const h = t.hands[side];
      for (let fi = 0; fi < order.length; fi++) {
        const finger = order[fi];
        const meshes = piece.fingerMeshes.get(finger);
        const hingeRest = piece.fingerHinge.get(finger);
        if (!meshes || !hingeRest) continue;
        if (!active || !h.valid) {
          for (const m of meshes) m.matrix.identity();
          continue;
        }
        const curl = clamp(h.fingerCurl[fi] ?? 0, 0, 1);
        const angle = Math.min(1, Math.max(0, (curl - 0.08) / 0.92)) * MAX_ANGLE[fi];
        const hingeLive = this.tv.copy(hingeRest).applyMatrix4(handMatrix);
        this.mr.makeRotationAxis(this.curlAxis[side], angle);
        if (fi === 0) {
          // Thumb opposition: roll the thumb across the palm around the
          // hand's finger-direction axis (hand matrix Y column), scaled by curl.
          this.fY.set(handMatrix.elements[4], handMatrix.elements[5], handMatrix.elements[6]);
          if (this.fY.lengthSq() > 1e-6) {
            this.mr2.makeRotationAxis(this.fY.normalize(), angle * 0.55);
            this.mr.premultiply(this.mr2);
          }
        }
        // M = T(hingeLive) * R * T(-hingeLive)
        this.mt1.makeTranslation(-hingeLive.x, -hingeLive.y, -hingeLive.z);
        this.mr.multiply(this.mt1);
        this.mr.setPosition(hingeLive);
        for (const m of meshes) m.matrix.copy(this.mr);
      }
    }
  }

  /** forget limb twist history (after tracking loss) */
  resetContinuity() {
    this.hasPrev.fill(false);
  }

  private basisQ(xv: THREE.Vector3, up: THREE.Vector3, out: THREE.Quaternion) {
    this.bx.copy(xv).normalize();
    this.bz.crossVectors(this.bx, this.tv.copy(up).normalize());
    if (this.bz.lengthSq() < 1e-6) return false;
    this.bz.normalize();
    this.by.crossVectors(this.bz, this.bx);
    this.mb.makeBasis(this.bx, this.by, this.bz);
    out.setFromRotationMatrix(this.mb);
    return true;
  }

  private tvSafe = new THREE.Vector3();

  /**
   * limb rotation: swing from the parent, with frame-to-frame continuity near
   * the singularity. `dLive` need not be normalised: a collapsed segment
   * (coincident joints after tracking loss) has no direction, and normalising
   * a zero vector would write NaN into the bone quaternion permanently — that
   * used to poison the whole limb until resetContinuity(). Instead fall back
   * to the previous frame's direction, or to the parent-rotated rest direction
   * on the first frame.
   */
  private limbQ(i: number, parentQ: THREE.Quaternion, dLive: THREE.Vector3, out: THREE.Quaternion) {
    this.tv.copy(this.restDir[i]).applyQuaternion(parentQ);
    const live = this.tvSafe.copy(dLive);
    if (live.lengthSq() < 1e-10 || !Number.isFinite(live.x + live.y + live.z)) {
      live.copy(this.hasPrev[i] ? this.prevDir[i] : this.tv);
    } else {
      live.normalize();
    }
    const angle = this.tv.angleTo(live);
    // Micro-jitter guard: a live direction within a hair of last frame's is
    // sensor noise, not motion — hold it. Slow swings get a gentle pull
    // toward the previous direction; fast swings pass through untouched.
    if (this.hasPrev[i]) {
      const da = this.prevDir[i].angleTo(live);
      if (da < 0.0035) live.copy(this.prevDir[i]);
      else if (da < 0.35) live.lerp(this.prevDir[i], Math.exp(-this.rigDt * 26) * 0.5).normalize();
    }
    this.qa.setFromUnitVectors(this.tv, live).multiply(parentQ);
    if (!this.hasPrev[i]) {
      out.copy(this.qa);
    } else {
      this.qb.setFromUnitVectors(this.prevDir[i], live).multiply(this.prevQ[i]);
      // Rate-adaptive twist blend: near-colinear limbs (straight elbow) have
      // an undefined twist axis — hold the previous twist instead of letting
      // the gauntlet armour spin on noise. Normal motion converges in
      // ~50 ms regardless of render rate.
      const k = angle < 0.04 ? 0 : angle < 2.4 ? Math.min(0.65, Math.max(0.18, 1 - Math.exp(-this.rigDt * 20))) : 0;
      out.copy(this.qb).slerp(this.qa, k);
    }
    this.prevDir[i].copy(live);
    this.prevQ[i].copy(out);
    this.hasPrev[i] = true;
    return out;
  }

  /** M = T(pLive) * R(q) * S * T(-restOrigin), S = 3x3 in `this.ms` */
  private writeBone(i: number, pLive: THREE.Vector3, q: THREE.Quaternion) {
    const M = this.bones[i].matrixWorld;
    this.mr.makeRotationFromQuaternion(q);
    M.multiplyMatrices(this.mr, this.ms);
    this.tv2.copy(this.restOrigin[i]).applyMatrix4(M);
    M.setPosition(pLive.x - this.tv2.x, pLive.y - this.tv2.y, pLive.z - this.tv2.z);
    this.boneQ[i].copy(q);
  }

  private scaleAxis(i: number, sPerp: number, sLen: number) {
    const d = this.restDir[i];
    const k = sLen - sPerp;
    this.ms.set(
      sPerp + k * d.x * d.x, k * d.x * d.y, k * d.x * d.z, 0,
      k * d.y * d.x, sPerp + k * d.y * d.y, k * d.y * d.z, 0,
      k * d.z * d.x, k * d.z * d.y, sPerp + k * d.z * d.z, 0,
      0, 0, 0, 1,
    );
  }

  private scaleDiag(sx: number, sy: number, sz: number) {
    this.ms.makeScale(sx, sy, sz);
  }

  /** Soft blob contact shadow projected under the feet; fades as the body rises. */
  private updateShadow(t: BodyTracker) {
    if (typeof document === "undefined") return; // headless tests: no canvas
    if (!this.shadowMesh) {
      const cv = document.createElement("canvas");
      cv.width = cv.height = 128;
      const ctx = cv.getContext("2d");
      if (ctx) {
        const g = ctx.createRadialGradient(64, 64, 4, 64, 64, 62);
        g.addColorStop(0, "rgba(0,0,0,0.85)");
        g.addColorStop(0.55, "rgba(0,0,0,0.45)");
        g.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, 128, 128);
      }
      const tex = new THREE.CanvasTexture(cv);
      const geo = new THREE.PlaneGeometry(1, 1);
      geo.rotateX(-Math.PI / 2);
      this.shadowMat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, opacity: 0.3 });
      this.shadowMesh = new THREE.Mesh(geo, this.shadowMat);
      this.shadowMesh.renderOrder = 1;
      this.shadowMesh.frustumCulled = false;
      this.group.add(this.shadowMesh);
    }
    const J = t.joints;
    const tl = J["toe_L"];
    const tr = J["toe_R"];
    const m = this.shadowMesh;
    m.position.set((tl.x + tr.x) / 2, Math.min(tl.y, tr.y) + 0.02, (tl.z + tr.z) / 2);
    const w = clamp(tl.distanceTo(tr) + 0.55, 0.5, 1.5);
    m.scale.set(w, 1, w * 0.62);
    const rise = J.hips.y - 1.0;
    this.shadowMat!.opacity = clamp(0.34 - rise * 0.55, 0.04, 0.36);
  }

  update(t: BodyTracker, dt: number) {
    const J = t.joints;
    const sb = t.bodyScale;
    const bulk = this.bulk;
    const B = BONE_INDEX;
    this.rigDt = Math.max(dt, 1e-3);
    this.updateShadow(t);
    for (const side of SIDES) this.recoil[side].multiplyScalar(Math.exp(-dt * 8));

    // ---- torso ----
    if (this.basisQ(this.d.subVectors(J.shoulder_L, J.shoulder_R), this.p.subVectors(J.neck, J.hips), this.qa)) {
      this.qChest.copy(this.qa).multiply(this.restChestQi);
    }
    if (this.basisQ(this.d.subVectors(J.hip_L, J.hip_R), this.p.subVectors(J.chest, J.hips), this.qa)) {
      this.qHips.copy(this.qa).multiply(this.restHipsQi);
    }
    this.qSpine.slerpQuaternions(this.qHips, this.qChest, 0.5);
    const wS = clamp(t.lengths.shoulderW / this.restShoulderW, 0.5, 1.7);
    const wH = clamp(t.lengths.hipW / this.restHipW, 0.5, 1.7);
    const len = (i: number, a: THREE.Vector3, b: THREE.Vector3) => clamp(a.distanceTo(b) / this.restLen[i], 0.55, 1.8);

    this.scaleDiag(wS * bulk, len(B.chest, J.chest, J.neck), sb * bulk);
    this.writeBone(B.chest, J.chest, this.qChest);
    this.scaleDiag(((wS + Math.max(wH, sb)) / 2) * bulk, len(B.spine, J.spine, J.chest), sb * bulk);
    this.writeBone(B.spine, J.spine, this.qSpine);
    this.scaleDiag(Math.max(wH, sb * 0.95) * bulk, len(B.hips, J.hips, J.spine), sb * bulk);
    this.writeBone(B.hips, J.hips, this.qHips);
    // Helmet fit is MEASURED, not assumed: tracked ear span -> head height ->
    // ratio against this model's own head height. Falls back to the body scale
    // only until a reliable ear span has been seen.
    if (t.headSpanValid && this.modelHeadHeight > 0.05) {
      const headHeight = t.headSpanM * HEAD_HEIGHT_PER_EAR_SPAN;
      const target = clamp((headHeight / this.modelHeadHeight) * this.headBulk, 0.72, 1.25);
      this.headScale += (target - this.headScale) * (1 - Math.exp(-dt * 3));
    } else {
      const target = clamp(sb * 1.02, 0.72, 1.25);
      this.headScale += (target - this.headScale) * (1 - Math.exp(-dt * 3));
    }
    const hs = this.headScale;
    this.scaleDiag(hs, hs, hs);
    this.writeBone(B.head, J.head, t.headQ);

    // ---- arms ----
    for (const side of SIDES) {
      const sh = J[`shoulder_${side}`];
      const el = this.tv2.copy(J[`elbow_${side}`]).addScaledVector(this.recoil[side], 0.5);
      const elbow = this.p.copy(el);
      const wrist = new THREE.Vector3().copy(J[`wrist_${side}`]).add(this.recoil[side]);
      const ua = B[`upperArm_${side}`];
      const fa = B[`foreArm_${side}`];
      const ha = B[`hand_${side}`];
      const fi = B[`fingers_${side}`];

      this.limbQ(ua, this.qChest, this.d.subVectors(elbow, sh), this.q);
      this.scaleAxis(ua, sb * bulk, len(ua, sh, elbow));
      this.writeBone(ua, sh, this.q);
      const qUpper = this.boneQ[ua];

      this.limbQ(fa, qUpper, this.d.subVectors(wrist, elbow), this.q);
      this.scaleAxis(fa, sb * bulk, len(fa, elbow, wrist));
      this.writeBone(fa, elbow, this.q);

      const h = t.hands[side];
      let sHand = sb;
      // Absolute hand orientation from the hand landmarker (palm normal +
      // finger direction). Both frames are built by orthonormalising the palm
      // normal against the finger direction; when the two are (near-)parallel
      // — a degenerate detection — that cross product collapses and
      // makeBasis would produce a singular matrix. Detect it and fall through
      // to the pose-driven limb orientation below instead.
      let handFrameOk = false;
      if (h.valid) {
        const yr = this.restDir[ha];
        // rest frame (in this.tv so this.bz stays free for the live frame)
        this.tv.copy(this.restPalmN[side]).addScaledVector(yr, -this.restPalmN[side].dot(yr));
        const restOk = this.tv.lengthSq() > 1e-6;
        if (restOk) {
          this.tv.normalize();
          this.bx.crossVectors(yr, this.tv);
          this.mb.makeBasis(this.bx, yr, this.tv);
        }
        this.by.copy(h.y);
        this.bz.copy(h.n).addScaledVector(this.by, -h.n.dot(this.by));
        const liveOk = restOk && this.by.lengthSq() > 1e-6 && this.bz.lengthSq() > 1e-6;
        if (liveOk) {
          this.by.normalize();
          this.bz.normalize();
          this.bx.crossVectors(this.by, this.bz);
          this.mb2.makeBasis(this.bx, this.by, this.bz);
          this.mb2.multiply(this.mb.transpose());
          this.q.setFromRotationMatrix(this.mb2);
          handFrameOk = Number.isFinite(this.q.x + this.q.y + this.q.z + this.q.w);
        }
        if (handFrameOk) {
          this.prevDir[ha].copy(this.by);
          this.prevQ[ha].copy(this.q);
          this.hasPrev[ha] = true;
          sHand = clamp(h.sizeM / this.restLen[ha], 0.6, 1.8);
        }
      }
      if (!handFrameOk) {
        const kn = this.tv.copy(J[`knuckle_${side}`]).add(this.recoil[side]);
        this.limbQ(ha, this.boneQ[fa], this.d.subVectors(kn, wrist), this.q);
      }
      // Hands get only half the coverage multiplier so they don't become
      // oversized gauntlets (e.g. bulk 1.12 -> hand bulk 1.06).
      const handBulk = 1 + (bulk - 1) * 0.5;
      this.scaleDiag(sHand * handBulk, sHand * handBulk, sHand * handBulk);
      this.writeBone(ha, wrist, this.q);

      // fingers: hinge at the knuckles driven by the measured finger curl
      const curl = h.valid ? clamp(h.curl - 0.12, 0, 1) * 1.45 : 0;
      const kr = this.rest[`knuckle_${side}`];
      this.mt1.makeTranslation(kr.x, kr.y, kr.z);
      this.mr.makeRotationAxis(this.curlAxis[side], curl);
      this.mt2.makeTranslation(-kr.x, -kr.y, -kr.z);
      this.bones[fi].matrixWorld.copy(this.bones[ha].matrixWorld).multiply(this.mt1).multiply(this.mr).multiply(this.mt2);
      this.qa.setFromAxisAngle(this.curlAxis[side], curl);
      this.boneQ[fi].copy(this.boneQ[ha]).multiply(this.qa);
    }

    // ---- legs ----
    for (const side of SIDES) {
      const hip = J[`hip_${side}`];
      const knee = J[`knee_${side}`];
      const ankle = J[`ankle_${side}`];
      const toe = J[`toe_${side}`];
      const th = B[`thigh_${side}`];
      const sh = B[`shin_${side}`];
      const ft = B[`foot_${side}`];
      this.limbQ(th, this.qHips, this.d.subVectors(knee, hip), this.q);
      this.scaleAxis(th, sb * bulk, len(th, hip, knee));
      this.writeBone(th, hip, this.q);
      this.limbQ(sh, this.boneQ[th], this.d.subVectors(ankle, knee), this.q);
      this.scaleAxis(sh, sb * bulk, len(sh, knee, ankle));
      this.writeBone(sh, knee, this.q);
      this.limbQ(ft, this.boneQ[sh], this.d.subVectors(toe, ankle), this.q);
      this.scaleAxis(ft, sb * bulk, len(ft, ankle, toe));
      this.writeBone(ft, ankle, this.q);
    }
  }

  /**
   * Camera-informed environment response: metallic reflections brighten/dim with
   * the room and pick up a little of its colour via the environment map only.
   * Base colours (red/gold identity) are never tinted.
   */
  setEnvironmentResponse(brightness: number, warmth: number, _color: THREE.Color) {
    const env = clamp(0.65 + brightness * 1.0, 0.65, 1.7);
    const rough = clamp(0.5 - brightness * 0.12 + Math.abs(warmth) * 0.03, 0.32, 0.55);
    for (const piece of this.pieces.values()) {
      for (const m of piece.metals) {
        m.envMapIntensity = env;
        m.roughness = rough;
      }
    }
  }

  updateMaterials(dt: number, time: number) {
    for (const piece of this.pieces.values()) {
      if (piece.glow > 0.002) {
        piece.glow *= Math.exp(-dt * 5);
        const g = piece.glow;
        for (const m of piece.metals) m.emissive.setRGB(1.0 * g, 0.62 * g, 0.28 * g);
      } else if (piece.glow > 0) {
        piece.glow = 0;
        for (const m of piece.metals) m.emissive.setRGB(0, 0, 0);
      }
      if (!piece.glows.length) continue;
      let level = 1;
      if (piece.name === "arc_reactor") level = Math.min(1.1, this.reactorLevel) * (0.9 + 0.1 * Math.sin(time * 3.2));
      else if (piece.name === "faceplate") level = this.eyeLevel;
      else if (piece.name === "hand_L") level = 0.35 + this.palmLevel.L * 4;
      else if (piece.name === "hand_R") level = 0.35 + this.palmLevel.R * 4;
      for (const m of piece.glows) m.emissiveIntensity = 0.05 + 2.4 * level;
    }
  }

  pieceCenter(name: string, out: THREE.Vector3) {
    const piece = this.pieces.get(name);
    if (!piece) return out.set(0, 0, -2);
    return out.copy(piece.restCenter).applyMatrix4(this.bones[piece.bone].matrixWorld);
  }

  /** 3D arc-reactor position + chest outward normal (for the 3D glow anchor) */
  reactor(outPos: THREE.Vector3, outDir: THREE.Vector3) {
    const chest = BONE_INDEX.chest;
    outPos.copy(this.rest.reactor ?? new THREE.Vector3(0, 1.4, 0.14)).applyMatrix4(this.bones[chest].matrixWorld);
    outDir.copy(this.reactorNormalRest).applyQuaternion(this.boneQ[chest]).normalize();
    outPos.addScaledVector(outDir, 0.015);
  }

  /** 3D palm position + outward palm normal of the ARMOUR hand */
  palm(side: Side, outPos: THREE.Vector3, outDir: THREE.Vector3) {
    const ha = BONE_INDEX[`hand_${side}`];
    outDir.copy(this.restPalmN[side]).applyQuaternion(this.boneQ[ha]).normalize();
    outPos.copy(this.rest[`palm_${side}`] ?? this.rest[`knuckle_${side}`]).applyMatrix4(this.bones[ha].matrixWorld);
    outPos.addScaledVector(outDir, 0.012);
  }

  setPieceOffset(name: string, m: THREE.Matrix4) {
    const piece = this.pieces.get(name);
    if (!piece) return;
    for (const mesh of piece.meshes) mesh.matrix.copy(m);
  }

  setPieceVisible(name: string, visible: boolean) {
    // In the attached one-piece state the merged mesh is the suit; piece
    // visibility requests from the assembly animation must not resurrect
    // the individual meshes underneath it.
    if (this.mergedVisible && name !== "eyes" && name !== "hand_L" && name !== "hand_R") {
      const piece0 = this.pieces.get(name);
      if (piece0) for (const m of piece0.meshes) m.visible = false;
      return;
    }
    const piece = this.pieces.get(name);
    if (!piece) return;
    for (const mesh of piece.meshes) mesh.visible = visible;
  }

  isPieceVisible(name: string) {
    return this.pieces.get(name)?.meshes[0]?.visible ?? false;
  }

  flashPiece(name: string) {
    const piece = this.pieces.get(name);
    if (piece) piece.glow = 1;
  }

  dispose() {
    for (const piece of this.pieces.values()) {
      for (const mesh of piece.meshes) {
        mesh.geometry.dispose();
        const mat = mesh.material as THREE.MeshStandardMaterial;
        mat.map?.dispose();
        mat.normalMap?.dispose();
        mat.roughnessMap?.dispose();
        mat.aoMap?.dispose();
        mat.dispose();
      }
    }
    this.skeleton.dispose();
  }
}
