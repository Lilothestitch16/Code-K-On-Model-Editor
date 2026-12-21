"""Skeleton, skinning and animation support (pure Python, no numpy).

Game conventions (reverse-engineered from L100, Odd's player model):
  * Skinned vertices carry two positions: p1 in bone b0's space and p2 in bone b1's space,
    plus u8 weights w0/w1 (sum ~255). Posed vertex = (w0*M[b0]*p1 + w1*M[b1]*p2) / (w0+w1).
  * Skeleton block after the vertices: nbones x (s16 x,y,z, pad) bone offsets in the parent's
    space (their length is the bone length), then nbones u8 parent indices (0xFF = root),
    padded to 8 bytes.
  * Clip tracks per bone: translation keys are *unit directions* (4096 = 1.0) scaled by the
    bone length; rotation keys are s16 (x,y,z,w)/32767 quaternions stored conjugated
    (the engine uses row vectors), i.e. the local rotation is conj(q).
  * Local matrix = T(translation) * R(rotation); world = parent_world * local.
  * Bind pose is not stored; it is recovered from the mesh (every two-bone vertex must map to
    the same point from both bones) with a closed-form Horn fit per bone, refined by subtree
    sweeps. Residual equals int16 rounding (~1-2 units).
"""
import math, struct

# ------------------------------------------------------------------ small linear algebra
def qnorm(q):
    l = math.sqrt(sum(c * c for c in q)) or 1.0
    return tuple(c / l for c in q)


def qmat(q):
    """(x,y,z,w) -> 3x3 rotation (column-vector convention)."""
    x, y, z, w = qnorm(q)
    return [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
            [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
            [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]


def mat_to_quat(m):
    tr = m[0][0] + m[1][1] + m[2][2]
    if tr > 0:
        s = math.sqrt(tr + 1.0) * 2
        q = ((m[2][1] - m[1][2]) / s, (m[0][2] - m[2][0]) / s, (m[1][0] - m[0][1]) / s, 0.25 * s)
    elif m[0][0] > m[1][1] and m[0][0] > m[2][2]:
        s = math.sqrt(1.0 + m[0][0] - m[1][1] - m[2][2]) * 2
        q = (0.25 * s, (m[0][1] + m[1][0]) / s, (m[0][2] + m[2][0]) / s, (m[2][1] - m[1][2]) / s)
    elif m[1][1] > m[2][2]:
        s = math.sqrt(1.0 + m[1][1] - m[0][0] - m[2][2]) * 2
        q = ((m[0][1] + m[1][0]) / s, 0.25 * s, (m[1][2] + m[2][1]) / s, (m[0][2] - m[2][0]) / s)
    else:
        s = math.sqrt(1.0 + m[2][2] - m[0][0] - m[1][1]) * 2
        q = ((m[0][2] + m[2][0]) / s, (m[1][2] + m[2][1]) / s, 0.25 * s, (m[1][0] - m[0][1]) / s)
    return qnorm(q)


def m4(R=None, t=(0, 0, 0)):
    R = R or [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
    return [[R[0][0], R[0][1], R[0][2], t[0]], [R[1][0], R[1][1], R[1][2], t[1]],
            [R[2][0], R[2][1], R[2][2], t[2]], [0.0, 0.0, 0.0, 1.0]]


def mmul(a, b):
    return [[sum(a[i][k] * b[k][j] for k in range(4)) for j in range(4)] for i in range(4)]


def mapply(m, p):
    return (m[0][0] * p[0] + m[0][1] * p[1] + m[0][2] * p[2] + m[0][3],
            m[1][0] * p[0] + m[1][1] * p[1] + m[1][2] * p[2] + m[1][3],
            m[2][0] * p[0] + m[2][1] * p[1] + m[2][2] * p[2] + m[2][3])


def mrot(m, v):
    return tuple(m[i][0] * v[0] + m[i][1] * v[1] + m[i][2] * v[2] for i in range(3))


def minv(m):
    """Inverse of a rigid transform."""
    R = [[m[j][i] for j in range(3)] for i in range(3)]
    t = [-(R[i][0] * m[0][3] + R[i][1] * m[1][3] + R[i][2] * m[2][3]) for i in range(3)]
    return m4(R, t)


def _jacobi4(A):
    """Eigen-decomposition of a symmetric 4x4. Returns (values, vectors as columns)."""
    a = [row[:] for row in A]
    v = [[1.0 if i == j else 0.0 for j in range(4)] for i in range(4)]
    for _ in range(60):
        off = sum(a[i][j] ** 2 for i in range(4) for j in range(4) if i != j)
        if off < 1e-18:
            break
        for p in range(3):
            for q in range(p + 1, 4):
                if abs(a[p][q]) < 1e-30:
                    continue
                th = (a[q][q] - a[p][p]) / (2 * a[p][q])
                t = (1 if th >= 0 else -1) / (abs(th) + math.sqrt(th * th + 1))
                c = 1 / math.sqrt(t * t + 1); s = t * c
                for k in range(4):
                    akp, akq = a[k][p], a[k][q]
                    a[k][p] = c * akp - s * akq; a[k][q] = s * akp + c * akq
                for k in range(4):
                    apk, aqk = a[p][k], a[q][k]
                    a[p][k] = c * apk - s * aqk; a[q][k] = s * apk + c * aqk
                for k in range(4):
                    vkp, vkq = v[k][p], v[k][q]
                    v[k][p] = c * vkp - s * vkq; v[k][q] = s * vkp + c * vkq
    return [a[i][i] for i in range(4)], v


def horn(src, dst, prior=None, pw=0.5):
    """Rotation R minimising sum |R*src - dst|^2 (Horn 1987). `prior` (3x3) adds weak axis anchors."""
    src = list(src); dst = list(dst)
    if prior is not None:
        sc = max(1.0, math.sqrt(sum(sum(c * c for c in p) for p in src) / max(1, len(src)))) * pw
        for i in range(3):
            ax = [0.0, 0.0, 0.0]; ax[i] = sc
            src.append(tuple(ax)); dst.append(tuple(prior[r][i] * sc for r in range(3)))
    S = [[sum(a[i] * b[j] for a, b in zip(src, dst)) for j in range(3)] for i in range(3)]
    (Sxx, Sxy, Sxz), (Syx, Syy, Syz), (Szx, Szy, Szz) = S
    N = [[Sxx + Syy + Szz, Syz - Szy, Szx - Sxz, Sxy - Syx],
         [Syz - Szy, Sxx - Syy - Szz, Sxy + Syx, Szx + Sxz],
         [Szx - Sxz, Sxy + Syx, -Sxx + Syy - Szz, Syz + Szy],
         [Sxy - Syx, Szx + Sxz, Syz + Szy, -Sxx - Syy + Szz]]
    vals, vecs = _jacobi4(N)
    k = max(range(4), key=lambda i: vals[i])
    w, x, y, z = (vecs[r][k] for r in range(4))
    return qmat((x, y, z, w))

# ------------------------------------------------------------------ data
class Skeleton:
    def __init__(self, parents, offsets):
        self.parents = parents                       # -1 for root
        self.offsets = offsets                       # local translation (bind) in game units
        self.lengths = [math.sqrt(sum(c * c for c in o)) for o in offsets]
        self.names = ['Bone%02d' % i for i in range(len(parents))]
        self.bind_local = None                       # list of 4x4
        self.bind_world = None
        self.bind_residual = None

    def world(self, local):
        W = [None] * len(local)
        for b, L in enumerate(local):
            p = self.parents[b]
            W[b] = L if p < 0 else mmul(W[p], L)
        return W

    def children(self, b):
        return [c for c, p in enumerate(self.parents) if p == b]

    def subtree(self, b):
        out = [b]
        for c in self.children(b):
            out += self.subtree(c)
        return out


def parse_clip(r, o):
    """Clip header: u8 5, u8 nbones, u8 0, u8 1, u32 track_bytes, u16 frames, u16 0, char name[32]."""
    flag, nb, one, size, nfr = r.u8(o), r.u8(o + 1), r.u16(o + 2), r.u32(o + 4), r.u16(o + 8)
    name = r.d[o + 12:o + 44].split(b'\0', 1)[0].decode('latin1')
    p = o + 44; tracks = []
    for b in range(nb):
        nr, npos = r.u16(p), r.u16(p + 2); p += 4
        pos = [(r.u16(p + k * 8), r.s16(p + k * 8 + 2), r.s16(p + k * 8 + 4), r.s16(p + k * 8 + 6)) for k in range(npos)]
        p += npos * 8
        rot = [(r.u16(p + k * 12),) + tuple(r.s16(p + k * 12 + 4 + c * 2) / 32767.0 for c in range(4)) for k in range(nr)]
        p += nr * 12
        tracks.append((pos, rot))
    return dict(name=name.replace('.ANI', ''), file_name=name, frames=nfr, nbones=nb, tracks=tracks,
                offset=o, size=size, end=o + 44 + size, flag=flag)


def parse_clips(r, start, end, count):
    clips = []; o = start; first = None
    for i in range(count):
        # header sits 4 bytes past an 8-byte boundary; tolerate drift by scanning forward
        k = 0
        # bytes 5, nbones, 0, 1 on every platform (the last two are single bytes, not an endian-swapped u16)
        while o + 44 <= end and not (r.u8(o) == 5 and r.u8(o + 2) == 0 and r.u8(o + 3) == 1 and 0 < r.u8(o + 1) < 255) and k < 64:
            o += 4; k += 1
        if o + 44 > end:
            break
        if first is None:
            first = o
        c = parse_clip(r, o)
        clips.append(c)
        o = c['end']
        while (o - first) % 8 and o < end:      # clip headers keep the first header's 8-byte phase
            o += 4
    return clips


def _lerp(a, b, t):
    return tuple(x + (y - x) * t for x, y in zip(a, b))


def sample_track(keys, f, rot):
    if not keys:
        return (0.0, 0.0, 0.0, 1.0) if rot else (0.0, 0.0, 0.0)
    if f <= keys[0][0]:
        v = keys[0][1:]
    elif f >= keys[-1][0]:
        v = keys[-1][1:]
    else:
        for a, b in zip(keys, keys[1:]):
            if a[0] <= f <= b[0]:
                t = (f - a[0]) / max(1, b[0] - a[0]); A, B = a[1:], b[1:]
                if rot and sum(x * y for x, y in zip(A, B)) < 0:
                    B = tuple(-x for x in B)
                v = _lerp(A, B, t); break
    return qnorm(v) if rot else tuple(v)


def clip_local(skel, clip, f):
    """Local 4x4 matrices of every bone at frame f (game space)."""
    out = []
    for b in range(len(skel.parents)):
        if b < len(clip['tracks']):
            pos, rot = clip['tracks'][b]
            q = sample_track(rot, f, True)
            d = sample_track(pos, f, False)
            R = qmat((-q[0], -q[1], -q[2], q[3]))     # stored conjugated
            L = skel.lengths[b]
            t = tuple(c / 4096.0 * L for c in d) if pos else skel.offsets[b]
        else:
            R, t = None, skel.offsets[b]
        out.append(m4(R, t))
    return out


def skin_point(W, sv):
    p1, p2, b0, b1, w0, w1 = sv
    a = mapply(W[b0], p1)
    if b1 == 255 or w1 == 0:
        return a
    b = mapply(W[b1], p2); s = (w0 + w1) or 1
    return tuple((a[i] * w0 + b[i] * w1) / s for i in range(3))


def _roty(deg):
    a = math.radians(deg); c, s_ = math.cos(a), math.sin(a)
    return [[c, 0.0, s_], [0.0, 1.0, 0.0], [-s_, 0.0, c]]


def canonical_root(skel, local):
    """The mesh cannot constrain root bones (they carry no vertices). Give them an upright,
    axis-aligned bind orientation: no tilt, yaw snapped to 90 degrees so the feet point down +Z
    (the glTF forward axis; front view in Blender and 3ds Max). Clips keep their own root keys."""
    nb = len(skel.parents)
    roots = [b for b in range(nb) if skel.parents[b] < 0]
    for r in roots:
        local[r] = m4(None, skel.offsets[r])
    W = skel.world(local)
    leaves = [b for b in range(nb) if not skel.children(b) and skel.parents[b] >= 0]
    feet = sorted(leaves, key=lambda b: W[b][1][3])[:2]
    fwd = [0.0, 0.0]
    for b in feet:
        p = skel.parents[b]
        fwd[0] += W[b][0][3] - W[p][0][3]; fwd[1] += W[b][2][3] - W[p][2][3]
    if abs(fwd[0]) + abs(fwd[1]) < 1e-6:
        return
    best = None
    for k in range(4):
        R = _roty(90 * k)
        fx = R[0][0] * fwd[0] + R[0][2] * fwd[1]; fz = R[2][0] * fwd[0] + R[2][2] * fwd[1]
        score = fz / (math.hypot(fx, fz) or 1)           # want forward = +Z
        if best is None or score > best[0]:
            best = (score, R)
    for r in roots:
        local[r] = m4(best[1], skel.offsets[r])


def _swing(d, t):
    """Shortest rotation (3x3) taking unit direction d onto unit direction t."""
    ax = (d[1] * t[2] - d[2] * t[1], d[2] * t[0] - d[0] * t[2], d[0] * t[1] - d[1] * t[0])
    s_ = math.sqrt(sum(c * c for c in ax)); c_ = sum(a * b for a, b in zip(d, t))
    if s_ < 1e-9:
        return [[1.0, 0, 0], [0, 1.0, 0], [0, 0, 1.0]]
    k = tuple(a / s_ for a in ax); a = math.atan2(s_, c_)
    q = (k[0] * math.sin(a / 2), k[1] * math.sin(a / 2), k[2] * math.sin(a / 2), math.cos(a / 2))
    return qmat(q)


def tpose_chains(skel, W):
    """Find limb chains of a humanoid skeleton: returns (arms, legs), each a list of
    (bones_to_straighten, extremity_bone, target_direction). Empty when not humanoid."""
    nb = len(skel.parents)
    if nb < 16:
        return [], []
    pos = [(W[b][0][3], W[b][1][3], W[b][2][3]) for b in range(nb)]
    ys = [p[1] for p in pos]; H = (max(ys) - min(ys)) or 1.0
    kids = [skel.children(b) for b in range(nb)]
    leaves = [b for b in range(nb) if not kids[b] and skel.parents[b] >= 0]

    def path_up(b):
        out = []
        while b >= 0:
            out.append(b); b = skel.parents[b]
        return out

    def chain(leaf, hand):
        up = path_up(leaf)
        ext = skel.parents[leaf]
        if hand:                                # first ancestor with >=3 children = the hand
            for b in up[1:]:
                if len(kids[b]) >= 3:
                    ext = b; break
        segs = []
        b = skel.parents[ext]
        while b >= 0 and len(kids[b]) == 1 and len(segs) < 2:
            segs.append(b); b = skel.parents[b]
        return segs[::-1], ext

    legs, arms = [], []
    low = sorted(leaves, key=lambda b: pos[b][1])
    feet = [b for b in low if pos[b][1] - min(ys) < 0.12 * H]
    L = [b for b in feet if pos[b][0] > 0]; Rr = [b for b in feet if pos[b][0] < 0]
    for side in (L, Rr):
        if side:
            segs, ext = chain(side[0], False)
            if len(segs) == 2:
                legs.append((segs, ext, (0.0, -1.0, 0.0)))
    for sgn in (1, -1):
        cand = [b for b in leaves if sgn * pos[b][0] > 0.25 * H and pos[b][1] - min(ys) > 0.5 * H]
        if not cand:
            continue
        leaf = max(cand, key=lambda b: sgn * pos[b][0])
        segs, ext = chain(leaf, True)
        if len(segs) == 2:
            arms.append((segs, ext, (float(sgn), 0.0, 0.0)))
    if len(legs) != 2 or len(arms) != 2:
        return [], []
    return arms, legs


def straighten_tpose(skel, local):
    """The shipped bind poses are relaxed (arms drooping/swept back, legs apart). Swing upper arm,
    forearm and hand onto +-X and thigh/shin onto -Y; twist, spine, head, fingers and feet keep
    their recovered shape. Vertices follow through skinning, so seams stay closed."""
    W = skel.world(local)
    arms, legs = tpose_chains(skel, W)
    if not arms:
        return False
    nb = len(skel.parents)

    def aim(b, tip, t):
        nonlocal W
        p0 = (W[b][0][3], W[b][1][3], W[b][2][3])
        d = tuple(tip[i] - p0[i] for i in range(3)); n = math.sqrt(sum(c * c for c in d))
        if n < 1e-6:
            return
        S = _swing(tuple(c / n for c in d), t)
        Rw = [row[:3] for row in W[b][:3]]
        Rn = [[sum(S[i][k] * Rw[k][j] for k in range(3)) for j in range(3)] for i in range(3)]
        p = skel.parents[b]
        Wn = m4(Rn, p0)
        local[b] = Wn if p < 0 else mmul(minv(W[p]), Wn)
        W = skel.world(local)

    def jpos(b):
        return (W[b][0][3], W[b][1][3], W[b][2][3])

    for segs, ext, t in arms + legs:
        for b in segs:
            nxt = skel.children(b)[0]
            aim(b, jpos(nxt), t)
    for segs, ext, t in arms:                       # hand: wrist -> mean of fingers (minus thumb)
        ks = skel.children(ext)
        P = [jpos(k) for k in ks]
        if len(P) >= 4:
            m = [sum(p[i] for p in P) / len(P) for i in range(3)]
            far = max(range(len(P)), key=lambda i: math.dist(P[i], m))
            P = P[:far] + P[far + 1:]
        if P:
            aim(ext, tuple(sum(p[i] for p in P) / len(P) for i in range(3)), t)
        # palm flat: twist the hand about its length so its most vertical axis is exactly vertical
        Rw = [row[:3] for row in W[ext][:3]]
        k = max(range(3), key=lambda c: abs(Rw[1][c]) if abs(sum(Rw[i][c] * t[i] for i in range(3))) < 0.7 else -1)
        a = [Rw[i][k] for i in range(3)]
        a = [a[i] - sum(a[j] * t[j] for j in range(3)) * t[i] for i in range(3)]
        n = math.sqrt(sum(x * x for x in a))
        if n > 1e-6:
            S = _swing(tuple(x / n for x in a), (0.0, 1.0 if a[1] > 0 else -1.0, 0.0))
            Rn = [[sum(S[i][q] * Rw[q][j] for q in range(3)) for j in range(3)] for i in range(3)]
            local[ext] = mmul(minv(W[skel.parents[ext]]), m4(Rn, jpos(ext)))
            W = skel.world(local)
        # fingers straight along the hand; the thumb (the child farthest from the others) kept level
        ks = skel.children(ext)
        if len(ks) >= 3:
            P = [jpos(k) for k in ks]
            mn = [sum(p[i] for p in P) / len(P) for i in range(3)]
            thumb = ks[max(range(len(P)), key=lambda i: math.dist(P[i], mn))]
            for k in ks:
                b = k
                while len(skel.children(b)) == 1:
                    tip = jpos(skel.children(b)[0])
                    if b == thumb:
                        d = [tip[i] - jpos(b)[i] for i in range(3)]; d[1] = 0.0
                        nn = math.sqrt(sum(x * x for x in d)) or 1.0
                        aim(b, tuple(jpos(b)[i] + d[i] / nn for i in range(3)), tuple(x / nn for x in d))
                    else:
                        aim(b, tip, t)
                    b = skel.children(b)[0]
    return True


HEAD_TILT = 10.0


def head_upright(skel, local, pairs, refit):
    """The neck bone shares no seam vertices with the spine, and on some rigs neither does the head, so
    the solve leaves them at the idle clip's look-down. Rigs where they are tied (Odd, Ulrich, William)
    agree on the head-to-neck relation. Give every humanoid the same upright head: the pelvis frame tipped
    back HEAD_TILT degrees, no yaw or roll; if the head is seamed to the neck, turn the neck instead, then
    re-fit the clavicles to the spine."""
    W = skel.world(local)
    arms, legs = tpose_chains(skel, W)
    if not arms:
        return False
    pelvis = skel.parents[legs[0][0][0]]
    clavs = [skel.parents[a[0][0]] for a in arms]
    neck = skel.parents[clavs[0]]
    heads = [c for c in skel.children(neck) if c not in clavs]
    if not heads:
        return False
    head = max(heads, key=lambda c: W[c][1][3])
    seamed = any({a, b} == {head, neck} for _, _, a, b, _, _ in pairs)
    Rp = [row[:3] for row in W[pelvis][:3]]
    # upright = pelvis frame tipped back 10 degrees about the side (X) axis; Ulrich's and Aelita's
    # seam-solved heads sit at 11.5 and 8 degrees and read as looking straight ahead
    c_, s_ = math.cos(math.radians(-HEAD_TILT)), math.sin(math.radians(-HEAD_TILT))
    Sx = [[1.0, 0.0, 0.0], [0.0, c_, -s_], [0.0, s_, c_]]
    Rp = [[sum(Sx[i][q] * Rp[q][j] for q in range(3)) for j in range(3)] for i in range(3)]
    if seamed:
        Lh = [row[:3] for row in local[head][:3]]
        Rn = [[sum(Rp[i][q] * Lh[j][q] for q in range(3)) for j in range(3)] for i in range(3)]   # Rp * Lh^T
        local[neck] = mmul(minv(W[skel.parents[neck]]), m4(Rn, (W[neck][0][3], W[neck][1][3], W[neck][2][3])))
        for c in clavs:
            refit(c)
    else:
        local[head] = mmul(minv(W[neck]), m4(Rp, (W[head][0][3], W[head][1][3], W[head][2][3])))
    return True


def _cube_rotations():
    import itertools
    out = []
    for perm in itertools.permutations(range(3)):
        for sg in itertools.product((1.0, -1.0), repeat=3):
            R = [[0.0] * 3 for _ in range(3)]
            for i in range(3):
                R[i][perm[i]] = sg[i]
            det = (R[0][0] * (R[1][1] * R[2][2] - R[1][2] * R[2][1]) - R[0][1] * (R[1][0] * R[2][2] - R[1][2] * R[2][0])
                   + R[0][2] * (R[1][0] * R[2][1] - R[1][1] * R[2][0]))
            if det > 0:
                out.append(R)
    return out


def clip_root(skel, local, clip):
    """Non-humanoid objects (monsters, wings, weapons): the 'feet' rule cannot orient them. Use the root
    rotation of the first clip's first frame, snapped to the nearest of the 24 axis-aligned rotations,
    so they stand the way the game shows them (characters' clip roots snap to the same yaw as canonical_root)."""
    if clip is None:
        return False
    L0 = clip_local(skel, clip, 0)
    for r in [b for b in range(len(skel.parents)) if skel.parents[b] < 0]:
        Rc = [row[:3] for row in L0[r][:3]]
        best = max(_cube_rotations(), key=lambda R: sum(R[i][j] * Rc[i][j] for i in range(3) for j in range(3)))
        local[r] = m4(best, skel.offsets[r])
    return True


def solve_bind(skel, sverts, first_clip=None, sweeps=6):
    """Recover bind-pose local rotations from two-bone vertices (see module doc)."""
    nb = len(skel.parents)
    if first_clip is not None:
        init = clip_local(skel, first_clip, 0)
    else:
        init = [m4(None, skel.offsets[b]) for b in range(nb)]
    local = [m4([row[:3] for row in init[b][:3]], skel.offsets[b]) for b in range(nb)]
    pairs = [sv for sv in sverts if sv[3] != 255 and sv[5] > 0 and sv[2] < nb and sv[3] < nb]
    W = skel.world(local)

    def fit(b, partners_ok, use_subtree):
        nonlocal W
        p = skel.parents[b]
        F = m4(None, skel.offsets[b]) if p < 0 else mmul(W[p], m4(None, skel.offsets[b]))
        Fi = minv(F)
        Rcur = [row[:3] for row in local[b][:3]]
        RcurT = [[Rcur[j][i] for j in range(3)] for i in range(3)]
        st = set(skel.subtree(b)) if use_subtree else {b}
        src, dst = [], []
        for p1, p2, b0, b1, w0, w1 in pairs:
            i_in, j_in = b0 in st, b1 in st
            if i_in == j_in:
                continue
            pi, bi, pj, bj = (p1, b0, p2, b1) if i_in else (p2, b1, p1, b0)
            if not partners_ok(bj):
                continue
            y = mapply(Fi, mapply(W[bi], pi))
            y = tuple(sum(RcurT[r][c] * y[c] for c in range(3)) for r in range(3))
            src.append(y); dst.append(mapply(Fi, mapply(W[bj], pj)))
        if src:
            local[b] = m4(horn(src, dst, Rcur, 0.5), skel.offsets[b])
            W = skel.world(local)

    solved = set()
    for b in range(nb):            # top-down greedy pass: only partners already solved
        fit(b, lambda o: o in solved, False)
        solved.add(b)
    for _ in range(sweeps):        # refine: rigid subtree fits against everything outside
        for b in range(1, nb):
            fit(b, lambda o: True, True)
    canonical_root(skel, local)

    def refit(b):
        nonlocal W
        W = skel.world(local)
        fit(b, lambda o: True, True)
    skel.head_fixed = head_upright(skel, local, pairs, refit)
    W = skel.world(local)
    errs = sorted(math.dist(mapply(W[a], p1), mapply(W[b], p2)) for p1, p2, a, b, w0, w1 in pairs)
    skel.tposed = straighten_tpose(skel, local)
    skel.root_from_clip = False if skel.tposed else clip_root(skel, local, first_clip)
    if skel.root_from_clip and sverts:            # rest on the ground (clips carry their own root position)
        W = skel.world(local)
        low = min(skin_point(W, sv)[1] for sv in sverts)
        if low < 0:
            for r in [b for b in range(nb) if skel.parents[b] < 0]:
                local[r][1][3] -= low
    W = skel.world(local)
    skel.bind_local = local
    skel.bind_world = W
    skel.bind_residual = dict(median=errs[len(errs) // 2] if errs else 0.0, max=errs[-1] if errs else 0.0, pairs=len(errs))
    return skel
