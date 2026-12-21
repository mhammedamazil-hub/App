#!/usr/bin/env python3
"""
Convert the rigged Iron Man Mark 85 GLB (Mixamo skeleton, whole-body meshes
split only by material colour) into the armour asset the AR engine expects:

  * 28 named pieces (helmet, chest, forearm_L, ...) — the same names used by
    src/tracking/skeleton.ts (PIECE_RULES / ASSEMBLY_SEQUENCE)
  * rest-pose geometry in METRES, Y-up, feet at y=0, model left = +X, facing +Z
  * armour_meta.json with rest joints measured from the Mixamo skeleton and
    palm / arc-reactor / eye anchors measured from the model's own
    emissive-disc geometry (no hand-tuned constants copied from the old
    low-poly model)
  * vertex-cluster decimation to a triangle budget (the source is ~640k
    triangles; the target tablet GPU needs far fewer) and optional texture
    re-encoding (Pillow, if available) — geometry/texture quality can be
    raised again with --target-triangles / --texture-size 0

Pure standard library (+ optional Pillow for texture re-encoding), so it runs
in Termux as well as on a desktop:

  python tools/convert_mark85.py [source.glb] [out.glb] [out_meta.json]
      [--target-triangles 120000] [--texture-size 1024] [--height 1.80]

Source model: "Iron-Man Mark 85 | Rigged" by 9A Films / Nihar Arora
(Sketchfab), CC-BY-4.0. Iron Man is a Marvel character; fan/tech demo only.
The original separate_armour.py (headless Blender) is no longer needed: this
model already has skin weights, so pieces are split by dominant bone instead
of by loose-part classification.
"""

from __future__ import annotations

import argparse
import io
import json
import math
import struct
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# --------------------------------------------------------------------- vectors
Vec3 = tuple[float, float, float]


def sub(a: Vec3, b: Vec3) -> Vec3:
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def add(a: Vec3, b: Vec3) -> Vec3:
    return (a[0] + b[0], a[1] + b[1], a[2] + b[2])


def scale(a: Vec3, s: float) -> Vec3:
    return (a[0] * s, a[1] * s, a[2] * s)


def dot(a: Vec3, b: Vec3) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def cross(a: Vec3, b: Vec3) -> Vec3:
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def length(a: Vec3) -> float:
    return math.sqrt(dot(a, a))


def normalize(a: Vec3, fallback: Vec3 = (0.0, 1.0, 0.0)) -> Vec3:
    n = length(a)
    if n < 1e-12:
        return fallback
    return (a[0] / n, a[1] / n, a[2] / n)


def dist(a: Vec3, b: Vec3) -> float:
    return length(sub(a, b))


# --------------------------------------------------------------------- matrices
# glTF matrices are column-major 16-element lists. mul(A, B) applies B first.
def mat_mul(a: list[float], b: list[float]) -> list[float]:
    out = [0.0] * 16
    for c in range(4):
        for r in range(4):
            out[c * 4 + r] = sum(a[k * 4 + r] * b[c * 4 + k] for k in range(4))
    return out


def mat_compose(node: dict) -> list[float]:
    if "matrix" in node:
        return [float(v) for v in node["matrix"]]
    t = node.get("translation", [0.0, 0.0, 0.0])
    q = node.get("rotation", [0.0, 0.0, 0.0, 1.0])
    s = node.get("scale", [1.0, 1.0, 1.0])
    x, y, z, w = (float(v) for v in q)
    m = [
        1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w), 0.0,
        2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w), 0.0,
        2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y), 0.0,
        float(t[0]), float(t[1]), float(t[2]), 1.0,
    ]
    for c in range(3):
        for r in range(4):
            m[c * 4 + r] *= float(s[c])
    return m


def mat_apply(m: list[float], v: Vec3) -> Vec3:
    return (
        m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12],
        m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13],
        m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14],
    )


def mat_apply_dir(m: list[float], v: Vec3) -> Vec3:
    return (
        m[0] * v[0] + m[4] * v[1] + m[8] * v[2],
        m[1] * v[0] + m[5] * v[1] + m[9] * v[2],
        m[2] * v[0] + m[6] * v[1] + m[10] * v[2],
    )


def mat_invert(m: list[float]) -> list[float]:
    """General 4x4 inverse (column-major in/out) via Gauss-Jordan on rows."""
    rows = [[m[c * 4 + r] for c in range(4)] + [1.0 if c == r else 0.0 for c in range(4)] for r in range(4)]
    for col in range(4):
        piv = max(range(col, 4), key=lambda r: abs(rows[r][col]))
        if abs(rows[piv][col]) < 1e-15:
            raise ValueError("singular matrix")
        rows[col], rows[piv] = rows[piv], rows[col]
        d = rows[col][col]
        rows[col] = [v / d for v in rows[col]]
        for r in range(4):
            if r != col and rows[r][col] != 0.0:
                f = rows[r][col]
                rows[r] = [a - f * b for a, b in zip(rows[r], rows[col])]
    inv_rows = [row[4:] for row in rows]
    return [inv_rows[r][c] for c in range(4) for r in range(4)]


IDENTITY = [1.0, 0, 0, 0, 0, 1.0, 0, 0, 0, 0, 1.0, 0, 0, 0, 0, 1.0]


# --------------------------------------------------------------------- GLB read
COMP_FMT = {5120: "b", 5121: "B", 5122: "h", 5123: "H", 5125: "I", 5126: "f"}
TYPE_N = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


class Glb:
    def __init__(self, path: Path):
        raw = path.read_bytes()
        magic, version, _length = struct.unpack_from("<III", raw, 0)
        if magic != 0x46546C67 or version != 2:
            raise ValueError(f"{path}: not a binary glTF (magic={magic:#x})")
        clen, ctype = struct.unpack_from("<II", raw, 12)
        if ctype != 0x4E4F534A:
            raise ValueError("first chunk is not JSON")
        self.json = json.loads(raw[20:20 + clen])
        off = 20 + clen
        blen, btype = struct.unpack_from("<II", raw, off)
        if btype != 0x004E4942:
            raise ValueError("second chunk is not BIN")
        self.bin = raw[off + 8:off + 8 + blen]

    def accessor(self, index: int):
        """Return (flat list of components, accessor dict)."""
        acc = self.json["accessors"][index]
        bv = self.json["bufferViews"][acc["bufferView"]]
        fmt = COMP_FMT[acc["componentType"]]
        ncomp = TYPE_N[acc["type"]]
        count = acc["count"]
        elem = struct.calcsize("<" + fmt * ncomp)
        stride = bv.get("byteStride", elem)
        base = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
        out: list = []
        for i in range(count):
            out.extend(struct.unpack_from("<" + fmt * ncomp, self.bin, base + i * stride))
        return out, acc

    def image_bytes(self, index: int) -> bytes:
        bv = self.json["bufferViews"][self.json["images"][index]["bufferView"]]
        start = bv.get("byteOffset", 0)
        return self.bin[start:start + bv["byteLength"]]


class BinBuilder:
    """Accumulates bufferViews into one binary blob with 4-byte alignment."""

    def __init__(self):
        self.data = bytearray()
        self.views: list[dict] = []

    def add(self, payload: bytes) -> int:
        while len(self.data) % 4:
            self.data.append(0)
        index = len(self.views)
        self.views.append({"buffer": 0, "byteOffset": len(self.data), "byteLength": len(payload)})
        self.data.extend(payload)
        return index


def pack_typed(values, fmt_char: str) -> bytes:
    flat = [v for row in values for v in row] if values and isinstance(values[0], (tuple, list)) else list(values)
    return struct.pack("<" + fmt_char * len(flat), *flat)


# --------------------------------------------------------------------- decimation
def normal_bucket(n: Vec3) -> int:
    ax = max(range(3), key=lambda i: abs(n[i]))
    return ax * 2 + (0 if n[ax] >= 0 else 1)


def cluster_decimate(positions, normals, uvs, tris, cell: float):
    """Vertex-clustering decimation. Returns (positions, normals, uvs, tris)."""
    if cell <= 0:
        return positions, normals, uvs, tris
    clusters: dict[tuple, int] = {}
    cx: list[float] = []
    cy: list[float] = []
    cz: list[float] = []
    nx: list[float] = []
    ny: list[float] = []
    nz: list[float] = []
    cuv: list[tuple] = []
    cnt: list[int] = []
    remap = [0] * len(positions)
    for i, p in enumerate(positions):
        key = (math.floor(p[0] / cell), math.floor(p[1] / cell), math.floor(p[2] / cell), normal_bucket(normals[i]))
        ci = clusters.get(key)
        if ci is None:
            ci = len(cnt)
            clusters[key] = ci
            cx.append(0.0); cy.append(0.0); cz.append(0.0)
            nx.append(0.0); ny.append(0.0); nz.append(0.0)
            cuv.append(uvs[i] if uvs else (0.0, 0.0))
            cnt.append(0)
        cx[ci] += p[0]; cy[ci] += p[1]; cz[ci] += p[2]
        nx[ci] += normals[i][0]; ny[ci] += normals[i][1]; nz[ci] += normals[i][2]
        cnt[ci] += 1
        remap[i] = ci
    out_pos = []
    out_nor = []
    for i in range(len(cnt)):
        c = cnt[i]
        out_pos.append((cx[i] / c, cy[i] / c, cz[i] / c))
        out_nor.append(normalize((nx[i], ny[i], nz[i]), (0.0, 1.0, 0.0)))
    out_tris = []
    for a, b, c in tris:
        x, y, z = remap[a], remap[b], remap[c]
        if x != y and y != z and z != x:
            out_tris.append((x, y, z))
    return out_pos, out_nor, cuv, out_tris


def decimate_to_budget(positions, normals, uvs, tris, budget: int):
    if budget <= 0 or len(tris) <= budget:
        return positions, normals, uvs, tris, 0.0
    # Surface-area-based starting cell: cell^2 ~ area-per-triangle * relax.
    area = 0.0
    for a, b, c in tris[:: max(1, len(tris) // 20000)]:
        area += 0.5 * length(cross(sub(positions[b], positions[a]), sub(positions[c], positions[a])))
    sampled = max(1, len(tris[:: max(1, len(tris) // 20000)]))
    mean_area = area / sampled
    cell = max(0.0015, math.sqrt(mean_area) * math.sqrt(len(tris) / budget) * 0.62)
    best = (positions, normals, uvs, tris, cell)
    for _ in range(7):
        p2, n2, u2, t2 = cluster_decimate(positions, normals, uvs, tris, cell)
        best = (p2, n2, u2, t2, cell)
        if len(t2) <= budget:
            break
        cell *= 1.45
    return best


# --------------------------------------------------------------------- conversion
def joint_short(name: str) -> str:
    return name.split(":", 1)[-1] if ":" in name else name


def convert(source: Path, out_glb: Path, out_meta: Path, target_triangles: int, texture_size: int, height: float) -> dict:
    glb = Glb(source)
    js = glb.json
    nodes = js["nodes"]

    # --- world matrices -------------------------------------------------------
    world: list[list[float] | None] = [None] * len(nodes)

    def walk(i: int, parent):
        local = mat_compose(nodes[i])
        w = local if parent is None else mat_mul(parent, local)
        world[i] = w
        for c in nodes[i].get("children", []):
            walk(c, w)

    for root in js["scenes"][js.get("scene", 0)]["nodes"]:
        walk(root, None)

    skin = js["skins"][0]
    joint_nodes: list[int] = skin["joints"]
    joint_names = [nodes[j].get("name", f"joint{j}") for j in joint_nodes]
    ibm_flat, _ = glb.accessor(skin["inverseBindMatrices"])
    ibms = [ibm_flat[i * 16:(i + 1) * 16] for i in range(len(joint_nodes))]
    # jointMatrix_k = boneWorld_k * IBM_k  (three.js Skeleton: bone.matrixWorld * boneInverses)
    joint_mats = [mat_mul(world[joint_nodes[k]], ibms[k]) for k in range(len(joint_nodes))]
    joint_world_pos = {joint_names[k]: mat_apply(world[joint_nodes[k]], (0.0, 0.0, 0.0)) for k in range(len(joint_nodes))}

    mesh_node_of = {}
    for i, n in enumerate(nodes):
        if "mesh" in n:
            mesh_node_of[n["mesh"]] = i

    # --- per-mesh rest-pose vertices in world space ---------------------------
    # three.js (AttachedBindMode): bindMatrixInverse is refreshed from the
    # mesh's matrixWorld every frame, so meshWorld * bindMatrixInverse = I and
    # the rendered world vertex is sum_k w_k * (boneWorld_k * IBM_k) * bind * p
    # (bind = mesh local matrix as captured by GLTFLoader at load).
    meshes_data = []
    all_min = [math.inf] * 3
    all_max = [-math.inf] * 3
    for mi, mesh in enumerate(js["meshes"]):
        prim = mesh["primitives"][0]
        pos_flat, _ = glb.accessor(prim["attributes"]["POSITION"])
        nor_flat, _ = glb.accessor(prim["attributes"]["NORMAL"]) if "NORMAL" in prim["attributes"] else ([], None)
        uv_flat, _ = glb.accessor(prim["attributes"]["TEXCOORD_0"]) if "TEXCOORD_0" in prim["attributes"] else ([], None)
        jnt_flat, _ = glb.accessor(prim["attributes"]["JOINTS_0"])
        wgt_flat, _ = glb.accessor(prim["attributes"]["WEIGHTS_0"])
        idx_flat, _ = glb.accessor(prim["indices"])
        n = len(pos_flat) // 3
        node = nodes[mesh_node_of[mi]]
        bind = mat_compose(node)
        joint_world_mats = [mat_mul(joint_mats[k], bind) for k in range(len(joint_mats))]
        verts_pos: list[Vec3] = []
        verts_nor: list[Vec3] = []
        verts_uv: list[tuple] = []
        verts_dom: list[str] = []
        for i in range(n):
            p_raw = (pos_flat[i * 3], pos_flat[i * 3 + 1], pos_flat[i * 3 + 2])
            wp = (0.0, 0.0, 0.0)
            wn = (0.0, 0.0, 0.0)
            dom_name = joint_names[0]
            dom_w = -1.0
            for slot in range(4):
                w = wgt_flat[i * 4 + slot]
                if w <= 0:
                    continue
                jk = jnt_flat[i * 4 + slot]
                if w > dom_w:
                    dom_w = w
                    dom_name = joint_names[jk]
                jm = joint_world_mats[jk]
                wp = add(wp, scale(mat_apply(jm, p_raw), w))
                if nor_flat:
                    n_raw = (nor_flat[i * 3], nor_flat[i * 3 + 1], nor_flat[i * 3 + 2])
                    wn = add(wn, scale(mat_apply_dir(jm, n_raw), w))
            verts_pos.append(wp)
            verts_nor.append(normalize(wn, (0.0, 1.0, 0.0)) if nor_flat else (0.0, 1.0, 0.0))
            verts_uv.append((uv_flat[i * 2], uv_flat[i * 2 + 1]) if uv_flat else (0.0, 0.0))
            verts_dom.append(dom_name)
            for k in range(3):
                if wp[k] < all_min[k]:
                    all_min[k] = wp[k]
                if wp[k] > all_max[k]:
                    all_max[k] = wp[k]
        tris = [(idx_flat[i], idx_flat[i + 1], idx_flat[i + 2]) for i in range(0, len(idx_flat), 3)]
        meshes_data.append({
            "name": mesh.get("name", f"mesh{mi}"),
            "material": prim.get("material", 0),
            "pos": verts_pos, "nor": verts_nor, "uv": verts_uv, "dom": verts_dom, "tris": tris,
        })

    # --- normalisation: metres, feet y=0, centred x/z -------------------------
    src_height = all_max[1] - all_min[1]
    if src_height <= 0:
        raise ValueError("degenerate model bounds")
    S = height / src_height
    cx0 = (all_min[0] + all_max[0]) / 2
    cz0 = (all_min[2] + all_max[2]) / 2

    def norm_point(p: Vec3) -> Vec3:
        return ((p[0] - cx0) * S, (p[1] - all_min[1]) * S, (p[2] - cz0) * S)

    for md in meshes_data:
        md["pos"] = [norm_point(p) for p in md["pos"]]
    joints_norm = {name: norm_point(p) for name, p in joint_world_pos.items()}

    def J(mixamo: str) -> Vec3:
        return joints_norm[f"mixamorig:{mixamo}"]

    # --- measured anchors from emissive-disc geometry -------------------------
    materials = js.get("materials", [])
    mat_name = {i: m.get("name", "") for i, m in enumerate(materials)}

    def collect_disc(material_names: set[str], joint_filter):
        pts: list[Vec3] = []
        nrms: list[Vec3] = []
        for md in meshes_data:
            if mat_name.get(md["material"], "") not in material_names:
                continue
            for a, b, c in md["tris"]:
                if not joint_filter(md, a, b, c):
                    continue
                pa, pb, pc = md["pos"][a], md["pos"][b], md["pos"][c]
                cen = scale(add(add(pa, pb), pc), 1 / 3)
                fn = cross(sub(pb, pa), sub(pc, pa))
                if length(fn) < 1e-14:
                    continue
                pts.append(cen)
                nrms.append(normalize(fn))
        return pts, nrms

    def centroid(pts):
        if not pts:
            return None
        s = (0.0, 0.0, 0.0)
        for p in pts:
            s = add(s, p)
        return scale(s, 1 / len(pts))

    def mean_normal(nrms, toward: Vec3):
        s = (0.0, 0.0, 0.0)
        for n in nrms:
            s = add(s, n if dot(n, toward) >= 0 else scale(n, -1))
        return normalize(s, toward)

    # Arc reactor disc (source mesh whose material is Arc_Reactor)
    arc_pts, arc_nrms = collect_disc({"Arc_Reactor"}, lambda md, a, b, c: True)
    reactor_pos = centroid(arc_pts) or add(J("Spine2_04"), (0.0, 0.0, 0.13))
    reactor_normal = mean_normal(arc_nrms, (0.0, 0.15, 1.0)) if arc_nrms else normalize((0.0, 0.15, 1.0))

    # Palm discs (Lights material, hand-dominant triangles) + eyes (Lights, head-front)
    head_c = J("Head_06")
    palm_info: dict[str, tuple[Vec3, Vec3]] = {}
    for side, hand_joint in (("L", "LeftHand_011"), ("R", "RightHand_035")):
        def hand_filter(md, a, b, c, hj=hand_joint):
            doms = {md["dom"][a], md["dom"][b], md["dom"][c]}
            return any(joint_short(d) == hj or joint_short(d).startswith(hj.rsplit("_", 1)[0]) for d in doms)
        pts, nrms = collect_disc({"Lights"}, hand_filter)
        if pts:
            cen = centroid(pts)
            palm_info[side] = (cen, mean_normal(nrms, sub(cen, J(hand_joint))))
    eye_pts, _ = collect_disc(
        {"Lights"},
        lambda md, a, b, c: all(joint_short(md["dom"][v]) == "Head_06" for v in (a, b, c)),
    )
    eye_cen = centroid([p for p in eye_pts if p[2] > head_c[2] + 0.03])
    eyes_pos = eye_cen or add(head_c, (0.0, 0.03, 0.10))

    # --- piece assignment ------------------------------------------------------
    reactor_y = reactor_pos[1]

    def torso_piece(c: Vec3, upper: bool) -> str:
        if upper and c[2] > 0.055 and abs(c[0]) < 0.085 and abs(c[1] - reactor_y) < 0.09:
            return "arc_reactor"
        front = c[2] >= abs(c[0]) * 0.75
        back = -c[2] >= abs(c[0]) * 0.75
        if front:
            return "chest" if upper else "abdomen"
        if back:
            return "back"
        side = "L" if c[0] >= 0 else "R"
        return f"ribs_{side}" if upper else f"waist_{side}"

    def piece_for(dom_joint: str, c: Vec3, mesh_idx: int) -> str:
        j = joint_short(dom_joint)
        mname = mat_name.get(meshes_data[mesh_idx]["material"], "")
        if mname in ("Arc_Reactor", "Glass"):
            return "arc_reactor"
        if j == "Head_06":
            dz = c[2] - head_c[2]
            dy = c[1] - head_c[1]
            if dz > 0.030 and dy < 0.060:
                return "faceplate"
            if dz < -0.030:
                return "helmet_rear"
            return "helmet"
        if j == "Neck_05":
            return "neck"
        if j == "Spine2_04":
            return torso_piece(c, upper=True)
        if j in ("Spine1_03", "Spine_02"):
            return torso_piece(c, upper=False)
        if j in ("Hips_01", "_rootJoint"):
            return "pelvis"
        # limbs
        for side_key, side in (("Left", "L"), ("Right", "R")):
            if j.startswith(side_key):
                rest = j[len(side_key):]
                if rest.startswith("Shoulder"):
                    return f"shoulder_{side}"
                if rest.startswith("Arm_"):
                    return f"upperarm_{side}"
                if rest.startswith("ForeArm"):
                    return f"forearm_{side}"
                if rest.startswith("Hand"):
                    return f"hand_{side}"
                if rest.startswith("UpLeg"):
                    return f"knee_{side}" if dist(c, J(f"{side_key}Leg_056" if side_key == "Left" else "RightLeg_061")) < 0.085 else f"thigh_{side}"
                if rest.startswith("Leg_"):
                    return f"knee_{side}" if dist(c, J(f"{side_key}Leg_056" if side_key == "Left" else "RightLeg_061")) < 0.085 else f"shin_{side}"
                if rest.startswith("Foot") or rest.startswith("Toe"):
                    return f"boot_{side}"
                return f"thigh_{side}"
        return "pelvis"

    groups: dict[tuple[str, int], dict] = {}
    total_tris = 0
    for mi, md in enumerate(meshes_data):
        for a, b, c in md["tris"]:
            doms = [md["dom"][a], md["dom"][b], md["dom"][c]]
            dom = max(set(doms), key=doms.count)
            cen = scale(add(add(md["pos"][a], md["pos"][b]), md["pos"][c]), 1 / 3)
            piece = piece_for(dom, cen, mi)
            key = (piece, md["material"])
            g = groups.get(key)
            if g is None:
                g = {"pos": [], "nor": [], "uv": [], "tris": [], "remap": {}}
                groups[key] = g
            remap = g["remap"]
            tri_new = []
            for v in (a, b, c):
                rkey = (mi, v)
                li = remap.get(rkey)
                if li is None:
                    li = len(g["pos"])
                    remap[rkey] = li
                    g["pos"].append(md["pos"][v])
                    g["nor"].append(md["nor"][v])
                    g["uv"].append(md["uv"][v])
                tri_new.append(li)
            g["tris"].append(tuple(tri_new))
            total_tris += 1

    # --- decimation --------------------------------------------------------------
    print(f"[convert] source triangles: {total_tris}, groups: {len(groups)}, target: {target_triangles or 'full'}")
    budget_total_target = target_triangles if target_triangles > 0 else total_tris
    out_groups = []
    final_tris = 0
    for (piece, mat_idx), g in sorted(groups.items()):
        if not g["tris"]:
            continue
        share = budget_total_target * len(g["tris"]) / max(1, total_tris)
        pos, nor, uv, tris, cell = decimate_to_budget(g["pos"], g["nor"], g["uv"], g["tris"], int(share))
        final_tris += len(tris)
        out_groups.append({"piece": piece, "material": mat_idx, "pos": pos, "nor": nor, "uv": uv, "tris": tris, "cell": cell})
    print(f"[convert] output triangles: {final_tris}")

    # --- materials + textures ------------------------------------------------------
    tex_kind: dict[int, str] = {}
    for m in materials:
        pbr = m.get("pbrMetallicRoughness", {})
        if "baseColorTexture" in pbr:
            tex_kind[pbr["baseColorTexture"]["index"]] = "color"
        if "metallicRoughnessTexture" in pbr:
            tex_kind[pbr["metallicRoughnessTexture"]["index"]] = "data"
        if "normalTexture" in m:
            tex_kind[m["normalTexture"]["index"]] = "data"
        if "emissiveTexture" in m:
            tex_kind[m["emissiveTexture"]["index"]] = "color"

    used_textures = sorted({t for g in out_groups for t in [materials[g["material"]].get("pbrMetallicRoughness", {}).get("baseColorTexture", {}).get("index"),
                                                              materials[g["material"]].get("pbrMetallicRoughness", {}).get("metallicRoughnessTexture", {}).get("index"),
                                                              materials[g["material"]].get("normalTexture", {}).get("index"),
                                                              materials[g["material"]].get("emissiveTexture", {}).get("index")] if t is not None})
    # Exclude textures only used by dropped baseColor maps of glow materials etc. (kept simple: include all referenced by outputs below)

    builder = BinBuilder()
    accessors: list[dict] = []

    def add_accessor(payload: bytes, comp_type: int, acc_type: str, count: int, minv=None, maxv=None) -> int:
        bv = builder.add(payload)
        acc = {"bufferView": bv, "componentType": comp_type, "count": count, "type": acc_type}
        if minv is not None:
            acc["min"] = minv
            acc["max"] = maxv
        accessors.append(acc)
        return len(accessors) - 1

    # images / textures
    try:
        from PIL import Image  # optional
        have_pil = True
    except Exception:
        have_pil = False
    images_out: list[dict] = []
    textures_out: list[dict] = []
    tex_remap: dict[int, int] = {}
    for ti in used_textures:
        raw_img = glb.image_bytes(ti)
        mime = "image/png"
        payload = raw_img
        if have_pil and texture_size > 0:
            try:
                img = Image.open(io.BytesIO(raw_img)).convert("RGB")
                if max(img.size) > texture_size:
                    img.thumbnail((texture_size, texture_size), Image.LANCZOS)
                buf = io.BytesIO()
                if tex_kind.get(ti) == "data":
                    img.save(buf, format="WEBP", lossless=True, method=4)
                else:
                    img.save(buf, format="WEBP", quality=85, method=4)
                payload = buf.getvalue()
                mime = "image/webp"
            except Exception as exc:  # keep original on any codec issue
                print(f"[convert] texture {ti}: re-encode failed ({exc}), keeping PNG")
                payload = raw_img
                mime = "image/png"
        bv = builder.add(payload)
        images_out.append({"mimeType": mime, "bufferView": bv})
        tex_remap[ti] = len(textures_out)
        textures_out.append({"source": len(images_out) - 1, "sampler": 0})

    def remap_tex(tex_obj):
        if not tex_obj:
            return None
        old = tex_obj["index"]
        if old not in tex_remap:
            return None
        return {"index": tex_remap[old]}

    materials_out: list[dict] = []
    mat_remap: dict[int, int] = {}
    for gi, og in enumerate(sorted(out_groups, key=lambda g: (g["piece"], g["material"]))):
        pass  # placeholder to keep ordering deterministic below
    ordered_mats = []
    for g in out_groups:
        if g["material"] not in ordered_mats:
            ordered_mats.append(g["material"])
    for mi_src in ordered_mats:
        src_mat = materials[mi_src]
        name = src_mat.get("name", f"material{mi_src}")
        pbr_src = src_mat.get("pbrMetallicRoughness", {})
        is_glow = name in ("Lights", "Arc_Reactor")
        new_mat: dict = {"name": name, "doubleSided": bool(src_mat.get("doubleSided", False))}
        pbr: dict = {}
        if is_glow:
            # Emissive-only: the rig recognises glow materials by
            # (!map && emissive) and drives them from reactor/eye/palm levels.
            em = remap_tex(src_mat.get("emissiveTexture"))
            if em:
                new_mat["emissiveTexture"] = em
            new_mat["emissiveFactor"] = [1.0, 1.0, 1.0]
            pbr["roughnessFactor"] = 0.35
            pbr["metallicFactor"] = 0.0
        else:
            bc = remap_tex(pbr_src.get("baseColorTexture"))
            if bc:
                pbr["baseColorTexture"] = bc
            if "baseColorFactor" in pbr_src:
                pbr["baseColorFactor"] = pbr_src["baseColorFactor"]
            mr = remap_tex(pbr_src.get("metallicRoughnessTexture"))
            if mr:
                pbr["metallicRoughnessTexture"] = mr
            if "metallicFactor" in pbr_src and not mr:
                pbr["metallicFactor"] = pbr_src["metallicFactor"]
            if "roughnessFactor" in pbr_src and not mr:
                pbr["roughnessFactor"] = pbr_src["roughnessFactor"]
        if pbr:
            new_mat["pbrMetallicRoughness"] = pbr
        nt = remap_tex(src_mat.get("normalTexture")) if not is_glow or name == "Arc_Reactor" else None
        if nt:
            new_mat["normalTexture"] = nt
        if src_mat.get("alphaMode"):
            new_mat["alphaMode"] = src_mat["alphaMode"]
        mat_remap[mi_src] = len(materials_out)
        materials_out.append(new_mat)

    # --- meshes / nodes -------------------------------------------------------------
    meshes_out: list[dict] = []
    piece_nodes: dict[str, list[int]] = {}
    nodes_out: list[dict] = []
    piece_tri_counts: dict[str, int] = {}
    for g in out_groups:
        pos, nor, uv, tris = g["pos"], g["nor"], g["uv"], g["tris"]
        if not tris:
            continue
        mins = [min(p[k] for p in pos) for k in range(3)]
        maxs = [max(p[k] for p in pos) for k in range(3)]
        pos_acc = add_accessor(pack_typed(pos, "f"), 5126, "VEC3", len(pos), mins, maxs)
        nor_acc = add_accessor(pack_typed(nor, "f"), 5126, "VEC3", len(nor))
        uv_acc = add_accessor(pack_typed(uv, "f"), 5126, "VEC2", len(uv))
        flat_idx = [i for t in tris for i in t]
        if len(pos) > 65535:
            idx_acc = add_accessor(pack_typed(flat_idx, "I"), 5125, "SCALAR", len(flat_idx))
        else:
            idx_acc = add_accessor(pack_typed(flat_idx, "H"), 5123, "SCALAR", len(flat_idx))
        prim = {"attributes": {"POSITION": pos_acc, "NORMAL": nor_acc, "TEXCOORD_0": uv_acc},
                "indices": idx_acc, "material": mat_remap[g["material"]], "mode": 4}
        mesh_idx = len(meshes_out)
        meshes_out.append({"name": f"{g['piece']}__{mat_name.get(g['material'], 'mat')}", "primitives": [prim]})
        child_node = len(nodes_out)
        nodes_out.append({"name": f"{g['piece']}__{mat_name.get(g['material'], 'mat')}", "mesh": mesh_idx})
        piece_nodes.setdefault(g["piece"], []).append(child_node)
        piece_tri_counts[g["piece"]] = piece_tri_counts.get(g["piece"], 0) + len(tris)

    scene_nodes: list[int] = []
    for piece in sorted(piece_nodes):
        idx = len(nodes_out)
        nodes_out.append({"name": piece, "children": piece_nodes[piece]})
        scene_nodes.append(idx)

    out_json = {
        "asset": {"version": "2.0", "generator": "convert_mark85.py", "copyright": js.get("asset", {}).get("copyright", "")},
        "scene": 0,
        "scenes": [{"name": "Mark85Armour", "nodes": scene_nodes}],
        "nodes": nodes_out,
        "meshes": meshes_out,
        "materials": materials_out,
        "textures": textures_out,
        "images": images_out,
        "samplers": [{"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}],
        "accessors": accessors,
        "bufferViews": builder.views,
        "buffers": [{"byteLength": len(builder.data)}],
    }
    # prune unused textures/images remap holes: textures_out only contains used ones by construction.
    json_bytes = json.dumps(out_json, separators=(",", ":")).encode()
    json_bytes += b" " * ((4 - len(json_bytes) % 4) % 4)
    bin_bytes = bytes(builder.data)
    bin_bytes += b"\x00" * ((4 - len(bin_bytes) % 4) % 4)
    out_json["buffers"][0]["byteLength"] = len(bin_bytes)
    # byteLength changed after padding: rewrite JSON with final length (same digit count guard)
    json_bytes = json.dumps(out_json, separators=(",", ":")).encode()
    json_bytes += b" " * ((4 - len(json_bytes) % 4) % 4)
    total = 12 + 8 + len(json_bytes) + 8 + len(bin_bytes)
    out_glb.parent.mkdir(parents=True, exist_ok=True)
    with open(out_glb, "wb") as f:
        f.write(struct.pack("<III", 0x46546C67, 2, total))
        f.write(struct.pack("<II", len(json_bytes), 0x4E4F534A))
        f.write(json_bytes)
        f.write(struct.pack("<II", len(bin_bytes), 0x004E4942))
        f.write(bin_bytes)

    # --- meta -----------------------------------------------------------------------
    def avg_joint(names_mixamo):
        pts = [J(n) for n in names_mixamo]
        return centroid(pts)

    joints_meta: dict[str, list[float]] = {}

    def put(key: str, p):
        joints_meta[key] = [round(float(p[0]), 4), round(float(p[1]), 4), round(float(p[2]), 4)]

    put("hips", J("Hips_01"))
    put("spine", J("Spine_02"))
    put("chest", J("Spine2_04"))
    put("neck", J("Neck_05"))
    put("head", J("Head_06"))
    put("headTop", J("HeadTop_End_07"))
    for side, skey in (("L", "Left"), ("R", "Right")):
        put(f"shoulder_{side}", J(f"{skey}Arm_09" if side == "L" else "RightArm_033"))
        put(f"elbow_{side}", J(f"{skey}ForeArm_010" if side == "L" else "RightForeArm_034"))
        put(f"wrist_{side}", J(f"{skey}Hand_011" if side == "L" else "RightHand_035"))
        finger_base = {
            "L": ["LeftHandIndex1_016", "LeftHandMiddle1_020", "LeftHandRing1_024", "LeftHandPinky1_028"],
            "R": ["RightHandIndex1_040", "RightHandMiddle1_044", "RightHandRing1_048", "RightHandPinky1_052"],
        }[side]
        put(f"knuckle_{side}", avg_joint(finger_base))
        put(f"fingertip_{side}", J("LeftHandMiddle4_023" if side == "L" else "RightHandMiddle4_047"))
        put(f"hip_{side}", J("LeftUpLeg_00" if side == "L" else "RightUpLeg_060"))
        put(f"knee_{side}", J("LeftLeg_056" if side == "L" else "RightLeg_061"))
        put(f"ankle_{side}", J("LeftFoot_057" if side == "L" else "RightFoot_062"))
        put(f"toe_{side}", J("LeftToeBase_058" if side == "L" else "RightToeBase_063"))
        wrist = J("LeftHand_011" if side == "L" else "RightHand_035")
        knuckle = joints_meta[f"knuckle_{side}"]
        if side in palm_info:
            put(f"palm_{side}", palm_info[side][0])
        else:
            put(f"palm_{side}", add(wrist, scale(sub(tuple(knuckle), wrist), 0.45)))
    put("reactor", reactor_pos)
    put("eyes", eyes_pos)

    palm_normals: dict[str, list[float]] = {}
    for side, skey in (("L", "Left"), ("R", "Right")):
        if side in palm_info:
            n = palm_info[side][1]
        else:
            # Fallback: palms face inward/backward in the Mixamo A-pose.
            n = (-1.0, -0.25, -0.35) if side == "L" else (1.0, -0.25, -0.35)
            n = normalize(n)
        palm_normals[side] = [round(float(n[0]), 4), round(float(n[1]), 4), round(float(n[2]), 4)]

    meta = {
        "source": "iron-man_mark_85__rigged.glb (CC-BY-4.0, 9A Films / Nihar Arora, Sketchfab) via tools/convert_mark85.py",
        "units": "metres, Y up, model faces +Z, model left = +X",
        "height": height,
        "pieces": {k: piece_tri_counts[k] for k in sorted(piece_tri_counts)},
        "joints": joints_meta,
        "palmNormal_L": palm_normals["L"],
        "palmNormal_R": palm_normals["R"],
        "reactorNormal": [round(float(v), 4) for v in reactor_normal],
    }
    out_meta.parent.mkdir(parents=True, exist_ok=True)
    out_meta.write_text(json.dumps(meta, indent=1) + "\n")

    # overall bounds sanity of output groups
    omin = [math.inf] * 3
    omax = [-math.inf] * 3
    for g in out_groups:
        for p in g["pos"]:
            for k in range(3):
                omin[k] = min(omin[k], p[k])
                omax[k] = max(omax[k], p[k])
    summary = {
        "source_height_world": src_height,
        "scale": S,
        "output_bounds_min": omin,
        "output_bounds_max": omax,
        "output_height": omax[1] - omin[1],
        "pieces": piece_tri_counts,
        "triangles": final_tris,
        "glb_bytes": out_glb.stat().st_size,
        "palmNormal_L": palm_normals["L"],
        "palmNormal_R": palm_normals["R"],
        "reactor": joints_meta["reactor"],
        "reactorNormal": meta["reactorNormal"],
        "eyes": joints_meta["eyes"],
    }
    return summary


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("source", nargs="?", default=str(ROOT / "source" / "iron-man_mark_85__rigged.glb"))
    ap.add_argument("out_glb", nargs="?", default=str(ROOT / "public" / "armour" / "mark85_parts.glb"))
    ap.add_argument("out_meta", nargs="?", default=str(ROOT / "public" / "armour" / "armour_meta.json"))
    ap.add_argument("--target-triangles", type=int, default=120_000, help="decimation budget (0 = keep all triangles)")
    ap.add_argument("--texture-size", type=int, default=1024, help="max texture dimension (0 = keep originals)")
    ap.add_argument("--height", type=float, default=1.80)
    args = ap.parse_args(argv)
    summary = convert(Path(args.source), Path(args.out_glb), Path(args.out_meta),
                      args.target_triangles, args.texture_size, args.height)
    print(json.dumps(summary, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
