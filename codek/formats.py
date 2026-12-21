"""
Code K-On! format library
=========================
Reverse-engineered readers/writers for the level packages found in the
supplied files (L230 / L245):

  <level>.PC / .PSP / .GCN   level geometry  (MWLD world mesh, DYNO objects, LIGT, VOX1, ...)
  <level>tin.pc              texture directory (materials + texture headers)
  <level>gfx.pc              texture pixel bank (palettes, indices, RGBA, GX CMPR ...)
  <level>.cp2                uncompressed "Node_Standard" node parameter block

Every file except .cp2 is wrapped in Okumura-style LZSS:
  u32 compressed_size, u32 decompressed_size (platform endian), then the stream.
  flag byte, LSB first, 1 = literal; match = 2 bytes: off = b0 | (b1 & 0xF0) << 4,
  len = (b1 & 0x0F) + 3, 4 KiB ring initialised to 0, write cursor starts at 0xFEE.

Platform id (2nd u32 of a decompressed level / tin):  3 = PC (PS2-derived data),
4 = GameCube (big endian), 6 = PSP.
"""
import struct, math
from collections import defaultdict

PLATFORM_NAMES = {3: 'PC', 4: 'GameCube', 6: 'PSP'}

# --------------------------------------------------------------------------- LZSS
def lzss_decompress(data):
    """Returns (payload, endian) or (None, None) if the data is not LZSS-wrapped."""
    if len(data) < 8:
        return None, None
    le = struct.unpack_from('<I', data, 0)[0]
    be = struct.unpack_from('>I', data, 0)[0]
    if le == len(data) - 8:
        endian = '<'
    elif be == len(data) - 8:
        endian = '>'
    else:
        return None, None
    csize, dsize = struct.unpack_from(endian + 'II', data, 0)
    src = data[8:8 + csize]
    ring = bytearray(4096)
    r = 0xFEE
    out = bytearray()
    i, n, flags = 0, len(src), 0
    while i < n and len(out) < dsize:
        flags >>= 1
        if not flags & 0x100:
            flags = src[i] | 0xFF00
            i += 1
            if i >= n:
                break
        if flags & 1:
            c = src[i]; i += 1
            out.append(c); ring[r] = c; r = (r + 1) & 0xFFF
        else:
            if i + 1 >= n:
                break
            b0, b1 = src[i], src[i + 1]; i += 2
            off = b0 | ((b1 & 0xF0) << 4)
            for k in range((b1 & 0x0F) + 3):
                c = ring[(off + k) & 0xFFF]
                out.append(c); ring[r] = c; r = (r + 1) & 0xFFF
    return bytes(out[:dsize]), endian


def lzss_compress(data, endian='<'):
    """Greedy LZSS encoder compatible with the game's decoder (ring-buffer semantics)."""
    N, F, TH = 4096, 18, 2
    ring = bytearray(N)
    r = 0xFEE
    out = bytearray()
    pos, n = 0, len(data)
    # hash of 3-byte sequences -> list of absolute positions (recent first)
    table = {}
    while pos < n:
        flag_pos = len(out); out.append(0); flag = 0
        for bit in range(8):
            if pos >= n:
                break
            best_len, best_off = 0, 0
            if pos + 2 < n:
                key = data[pos:pos + 3]
                cands = table.get(key, ())
                for cp in cands:
                    if pos - cp >= N - F:
                        continue
                    l = 0
                    mx = min(F, n - pos)
                    while l < mx and data[cp + l] == data[pos + l]:
                        l += 1
                    if l > best_len:
                        best_len, best_off = l, cp
                        if l == F:
                            break
            if best_len > TH:
                ring_off = (0xFEE + best_off) & 0xFFF
                out.append(ring_off & 0xFF)
                out.append(((ring_off >> 4) & 0xF0) | (best_len - 3))
                step = best_len
            else:
                flag |= 1 << bit
                out.append(data[pos])
                step = 1
            for k in range(step):
                p = pos + k
                if p + 2 < n:
                    key = data[p:p + 3]
                    lst = table.setdefault(key, [])
                    lst.insert(0, p)
                    if len(lst) > 32:
                        lst.pop()
            pos += step
        out[flag_pos] = flag
    return struct.pack(endian + 'II', len(out), n) + bytes(out)


def load(path_or_bytes):
    """Load a file, transparently decompressing. Returns (payload, endian, compressed)."""
    data = path_or_bytes if isinstance(path_or_bytes, (bytes, bytearray)) else open(path_or_bytes, 'rb').read()
    out, e = lzss_decompress(data)
    if out is not None:
        return out, e, True
    # stored container: u32 0 (no compression), u32 size, then the raw payload (PC L104 files)
    if len(data) >= 8 and data[:4] == b'\0\0\0\0':
        for e2 in ('<', '>'):
            if struct.unpack_from(e2 + 'I', data, 4)[0] == len(data) - 8:
                return bytes(data[8:]), e2, False
    # uncompressed: guess endian from first u32 (cp2: 100)
    e = '<' if struct.unpack_from('<I', data, 0)[0] < 0x10000 else '>'
    return bytes(data), e, False

# --------------------------------------------------------------------------- helpers
class R:
    def __init__(self, data, e):
        self.d, self.e = data, e
    def u8(self, o): return self.d[o]
    def u16(self, o): return struct.unpack_from(self.e + 'H', self.d, o)[0]
    def s16(self, o): return struct.unpack_from(self.e + 'h', self.d, o)[0]
    def u32(self, o): return struct.unpack_from(self.e + 'I', self.d, o)[0]
    def f32(self, o): return struct.unpack_from(self.e + 'f', self.d, o)[0]
    def tag(self, o):
        t = self.d[o:o + 4]
        return t.decode('latin1') if self.e == '>' else t[::-1].decode('latin1')


def cstr(b):
    return b.split(b'\0', 1)[0].decode('latin1', 'replace')

# --------------------------------------------------------------------------- level chunks
KNOWN_CHUNKS = ('MWLD', 'STAO', 'SONA', 'DYNO', 'VOX1', 'LIGT', 'ENGD')


def parse_chunks(data, e):
    """Top-level chunk walk. Header: u32 version(3), u32 platform, u32 bodysize."""
    r = R(data, e)
    version, platform, body = r.u32(0), r.u32(4), r.u32(8)
    chunks = []
    o = 12
    while o + 8 <= len(data):
        tag = r.tag(o); size = r.u32(o + 4)
        if not tag.isalnum():
            break
        start = o + 8
        end = start + size
        # sub-blocks (MWDL / DYDL / SHDL display lists on GCN) live between chunks
        nxt = end
        while nxt + 8 <= len(data) and r.tag(nxt) not in KNOWN_CHUNKS:
            nxt += 4
        chunks.append(dict(tag=tag, offset=o, data_offset=start, size=size, end=min(nxt, len(data))))
        if tag == 'ENGD':
            break
        o = nxt
    return dict(version=version, platform=platform, body=body, chunks=chunks)

# --------------------------------------------------------------------------- mesh containers
class Mesh:
    """Triangle mesh in *game* space. Attributes are per-vertex.
    Game space is right-handed, Y up; front faces are wound clockwise (GX convention).
    space 'screen' only tags HUD_ objects (2D panels viewed from +X)."""
    def __init__(self, name, kind):
        self.name, self.kind = name, kind
        self.space = 'world'
        self.skeleton = None; self.skin_verts = None; self.clips = []
        self.positions, self.normals, self.uvs, self.colors = [], [], [], []
        self.extra = []          # raw per-vertex extras (e.g. GX u16 pairs) for round-trips
        self.tris = []           # (a, b, c, material)
        self.source = ''         # which encoding the mesh came from
        self.scale = 1.0         # game units -> metres
        self.meta = {}

    def add_vertex(self, p, uv=(0, 0), col=(255, 255, 255, 255), n=None):
        self.positions.append(tuple(p)); self.uvs.append(tuple(uv)); self.colors.append(tuple(col))
        self.normals.append(tuple(n) if n else None)
        return len(self.positions) - 1

    def materials(self):
        return sorted(set(t[3] for t in self.tris))

    CREASE_DEG = 60.0

    def compute_missing_normals(self):
        """Vertex normals from geometry. Front faces are clockwise (GX convention) in this right-handed
        Y-up space, so the face normal is -(b-a)x(c-a). The per-vertex bytes some formats carry where a
        normal could be are not reliable normals and are not used.
        The game splits vertices at texture/material seams, so normals are averaged over every face that
        touches the same position (angle-weighted), leaving out faces more than CREASE_DEG away from the
        vertex's own faces: seams shade smoothly and real creases stay sharp."""
        P = self.positions; nv = len(P)
        fn = []; corner_w = []
        for a, b, c, _ in self.tris:
            pa, pb, pc = P[a], P[b], P[c]
            u = [pb[i] - pa[i] for i in range(3)]; v = [pc[i] - pa[i] for i in range(3)]
            n = (-(u[1] * v[2] - u[2] * v[1]), -(u[2] * v[0] - u[0] * v[2]), -(u[0] * v[1] - u[1] * v[0]))
            l = math.sqrt(sum(x * x for x in n))
            fn.append(tuple(x / l for x in n) if l > 1e-12 else None)
            ws = []
            for p0, p1, p2 in ((pa, pb, pc), (pb, pc, pa), (pc, pa, pb)):
                e1 = [p1[i] - p0[i] for i in range(3)]; e2 = [p2[i] - p0[i] for i in range(3)]
                l1 = math.sqrt(sum(x * x for x in e1)); l2 = math.sqrt(sum(x * x for x in e2))
                ws.append(math.acos(max(-1.0, min(1.0, sum(x * y for x, y in zip(e1, e2)) / (l1 * l2)))) if l1 > 0 and l2 > 0 else 0.0)
            corner_w.append(ws)
        own = [[] for _ in range(nv)]                  # (face, weight) referencing the vertex itself
        at = {}                                        # position -> [(face, weight)]
        for f, (a, b, c, _) in enumerate(self.tris):
            if fn[f] is None:
                continue
            for k, vi in enumerate((a, b, c)):
                own[vi].append((f, corner_w[f][k]))
                at.setdefault(tuple(P[vi]), []).append((f, corner_w[f][k]))
        cos_c = math.cos(math.radians(self.CREASE_DEG))
        self.raw_normals = self.normals
        self.normals = []
        for vi in range(nv):
            base = [0.0, 0.0, 0.0]
            for f, w in own[vi]:
                for i in range(3):
                    base[i] += fn[f][i] * w
            l = math.sqrt(sum(x * x for x in base))
            if l < 1e-12:
                self.normals.append((0.0, 1.0, 0.0)); continue
            base = [x / l for x in base]
            acc = [0.0, 0.0, 0.0]
            for f, w in at.get(tuple(P[vi]), ()):
                if sum(fn[f][i] * base[i] for i in range(3)) >= cos_c:
                    for i in range(3):
                        acc[i] += fn[f][i] * w
            l = math.sqrt(sum(x * x for x in acc))
            # faces that point opposite ways can cancel out: fall back to the vertex's own direction
            self.normals.append(tuple(x / l for x in acc) if l > 1e-9 else tuple(base))


def _strip_to_tris(indices, kick, mat, out, positions=None, ps2=True, wind=None):
    """Triangle strip with PS2 ADC kicks: kick[i] true => vertex i draws no triangle.
    Two kicked vertices in a row start a new strip (parity resets); a single kicked vertex inside a
    strip only skips its own triangle (textured character batches use that)."""
    start = 0
    for i, idx in enumerate(indices):
        if kick[i]:
            if i == 0:
                start = 0
            elif kick[i - 1] and (i < 2 or not kick[i - 2]):
                start = i - 1
            continue
        k = i - start
        if k < 2:
            continue
        a, b, c = indices[i - 2], indices[i - 1], idx
        if len({a, b, c}) < 3:
            continue
        if positions is not None and len({positions[a], positions[b], positions[c]}) < 3:
            continue
        if wind is not None:                 # PC characters: per-vertex winding flag (flag byte 2, bit 0x20)
            out.append((a, b, c, mat) if wind[i] else (b, a, c, mat)); continue
        even = (k % 2 == 0)
        out.append((b, a, c, mat) if even == ps2 else (a, b, c, mat))


# --------------------------------------------------------------------------- PC: PS2 VIF packets
def _vif_unpack_size(cmd, num):
    vn = (cmd >> 2) & 3; vl = cmd & 3
    bits = (32, 16, 8, 5)[vl]
    comps = vn + 1 if vl != 3 else 1
    if vl == 3:
        return ((num * 2) + 3) // 4 * 4
    return ((num * comps * bits // 8) + 3) // 4 * 4


def parse_vif_batches(data, start, end, e='<'):
    """Find VIF batches: [u32 material] [UNPACK S-32 num=1 -> vertex count] [UNPACK ...]*"""
    batches = []
    p = start
    while p + 8 <= end:
        if data[p + 3] == 0x60 and data[p + 2] == 1 and (data[p + 1] & 0x80):
            count = struct.unpack_from('<I', data, p + 4)[0]
            if 0 < count <= 256:
                mat = struct.unpack_from('<I', data, p - 4)[0] if p >= 4 else 0
                q = p + 8
                unpacks = []
                while q + 4 <= end:
                    imm, num, cmd = struct.unpack_from('<HBB', data, q)
                    if cmd & 0x60 != 0x60:
                        break
                    n = num or 256
                    sz = _vif_unpack_size(cmd & 0x0F, n)
                    unpacks.append(dict(cmd=cmd, addr=imm & 0x3FF, usn=bool(imm & 0x4000), num=n,
                                        offset=q + 4, size=sz))
                    q += 4 + sz
                if unpacks:
                    batches.append(dict(offset=p, material=mat, count=count, unpacks=unpacks, end=q))
                    p = q
                    continue
        p += 4
    return batches


def vif_batch_to_mesh(data, batch, mesh):
    n = batch['count']
    flags = [0] * n; pos = uv = col = nrm = None
    v48 = 0
    for u in batch['unpacks']:
        c = u['cmd'] & 0x0F; o = u['offset']
        if c == 0x0E:  # V4-8
            vals = [tuple(data[o + i * 4:o + i * 4 + 4]) for i in range(n)]
            if v48 == 0:
                flags = [v[3] for v in vals]
            elif u['usn']:
                col = vals
            else:
                nrm = [tuple((b - 256 if b > 127 else b) / 127.0 for b in v[:3]) for v in vals]
            v48 += 1
        elif c == 0x0D:  # V4-16
            vals = [struct.unpack_from('<4h', data, o + i * 8) for i in range(n)]
            if pos is None:
                pos = [v[:3] for v in vals]
            else:
                uv = [(v[0] / 4096.0, v[1] / 4096.0) for v in vals]
        elif c == 0x09:  # V3-16
            vals = [struct.unpack_from('<3h', data, o + i * 6) for i in range(n)]
            if pos is None: pos = vals
        elif c == 0x05:  # V2-16
            vals = [struct.unpack_from('<2h', data, o + i * 4) for i in range(n)]
            uv = [(a / 4096.0, b / 4096.0) for a, b in vals]
        elif c == 0x0C:  # V4-32 float
            vals = [struct.unpack_from('<4f', data, o + i * 16) for i in range(n)]
            if pos is None: pos = [v[:3] for v in vals]
        elif c == 0x08:  # V3-32
            vals = [struct.unpack_from('<3f', data, o + i * 12) for i in range(n)]
            if pos is None: pos = vals
            else: uv = [(v[0], v[1]) for v in vals]
    if pos is None:
        return
    base = len(mesh.positions)
    for i in range(n):
        c = col[i] if col else (128, 128, 128, 128)
        c = tuple(min(255, x * 2) for x in c)          # PS2 colour scale 0x80 = 1.0
        mesh.add_vertex(pos[i], uv[i] if uv else (0, 0), c, nrm[i] if nrm else None)
    idx = list(range(base, base + n))
    _strip_to_tris(idx, [f & 1 for f in flags], batch['material'], mesh.tris, mesh.positions)


# --------------------------------------------------------------------------- PC: DYNO objects
def _pc_hdr(data, o):
    """16-byte packet header: u32 0x6000_0000 | qwc (data size in 16-byte units), u32 0, u32 ?, u32 material."""
    w = struct.unpack_from('<I', data, o)[0]
    return (w & 0xFFFF0000) == 0x60000000, w & 0xFFFF


def _pc_batches(data, o, end):
    """VIF batches in [o, end): UNPACK S-32 at VU c000 (vertex count), then UNPACK rows, then MSCNT."""
    out = []
    while o + 8 <= end:
        if struct.unpack_from('<I', data, o)[0] != 0x6001C000:
            o += 4; continue
        n = struct.unpack_from('<I', data, o + 4)[0]; q = o + 8; rows = []
        while q + 4 <= end:
            imm, num, cmd = struct.unpack_from('<HBB', data, q)
            if cmd == 0x17:
                q += 4; break
            if cmd & 0x60 != 0x60:
                q += 4; continue
            nn = num or 256
            rows.append(dict(cmd=cmd & 0x0F, addr=imm & 0x3FF, usn=bool(imm & 0x4000), num=nn, offset=q + 4))
            q += 4 + _vif_unpack_size(cmd & 0x0F, nn)
        out.append(dict(offset=o, count=n, rows=sorted(rows, key=lambda r: r['addr']), end=q))
        o = q
    return out


def parse_pc_dyno(data, start, end, recs):
    """PC DYNO objects (records carry no generic faces/vertices). Per object, in record order:
      8 slot headers (16 bytes each: u32 0x6000_0000 | qwc, 0, 0, 0); a non-empty slot is followed by
      qwc x 16 bytes holding sub headers (0x6000_0000 | qwc, 0, ?, material) each followed by its VIF
      batches; after the 8 slots, skinned objects store their skeleton (nbones x 8 s16 offsets, then
      u8 parents padded to 8). Headers sit on 16-byte boundaries of the decompressed level.
    A batch, by VU address: count, V4-8 flags (byte0 = first bone x4, byte2 bit 0x20 = winding,
    byte3 = strip restart),
    V4-16 position (w = first weight x4096), [V4-16 second-bone position (w = second weight x4096)],
    V4-16 uv (x,y /4096, w = second bone x4), V4-8 normal (signed /127).
    Returns (objects, offset after the last object)."""
    objs = []; o = (start + 15) & ~15
    for rc in recs:
        subs = []
        for slot in range(8):
            ok, qwc = _pc_hdr(data, o)
            if not ok or o + 16 > end:
                return objs, o
            region_end = o + 16 + qwc * 16; p = o + 16
            while p + 16 <= region_end:
                ok2, q2 = _pc_hdr(data, p)
                if not ok2:
                    break
                mat = struct.unpack_from('<I', data, p + 12)[0]
                sub_end = min(region_end, p + 16 + q2 * 16)
                if q2:
                    subs.append(dict(material=mat, slot=slot, batches=_pc_batches(data, p + 16, sub_end)))
                p = sub_end
            o = region_end
        skel = None
        if rc['nbones']:
            nb = rc['nbones']
            offs = [struct.unpack_from('<3h', data, o + i * 8) for i in range(nb)]
            parents = [(-1 if x == 255 else x) for x in data[o + nb * 8:o + nb * 9]]
            skel = (offs, parents, o)
            o = (o + nb * 8 + (nb + 7) // 8 * 8 + 15) & ~15
        objs.append(dict(subs=subs, skeleton=skel))
    return objs, o


def _pc_world_group(data, ob, mesh, group):
    """PC world batch rows: V4-8 flags (byte2 bit 0x20 winding, byte3 bit 0 kick), V4-16 position
    (absolute), V4-16 uv (/4096), V4-8 colour (PS2 scale, 0x80 = 1.0)."""
    seen = {}
    for sub in ob['subs']:
        for bt in sub['batches']:
            n = bt['count']; rows = bt['rows']
            v8 = [r for r in rows if r['cmd'] == 0x0E]; v16 = [r for r in rows if r['cmd'] == 0x0D]
            if not v16 or not v8:
                continue
            fl = [tuple(data[v8[0]['offset'] + 4 * i:v8[0]['offset'] + 4 * i + 4]) for i in range(n)]
            P = [struct.unpack_from('<4h', data, v16[0]['offset'] + 8 * i) for i in range(n)]
            U = [struct.unpack_from('<4h', data, v16[1]['offset'] + 8 * i) for i in range(n)] if len(v16) > 1 else None
            C = [tuple(data[v8[-1]['offset'] + 4 * i:v8[-1]['offset'] + 4 * i + 4]) for i in range(n)] if len(v8) > 1 else None
            idx = []
            for i in range(n):
                key = (P[i], U[i] if U else None, C[i] if C else None)
                if key not in seen:
                    seen[key] = len(mesh.positions)
                    col = tuple(min(255, x * 2) for x in C[i]) if C else (255, 255, 255, 255)
                    mesh.add_vertex(tuple(P[i][:3]), (U[i][0] / 4096.0, U[i][1] / 4096.0) if U else (0.0, 0.0), col)
                idx.append(seen[key])
            _strip_to_tris(idx, [f[3] & 1 for f in fl], sub['material'], mesh.tris, None, wind=[f[2] & 0x20 for f in fl])


def _pc_object_mesh(data, rc, obj, mesh):
    """Fill a Mesh from a parsed PC object; returns skin vertices (or None when unskinned)."""
    sverts = [] if obj['skeleton'] else None
    seen = {}
    for sub in obj['subs']:
        for bt in sub['batches']:
            n = bt['count']; rows = bt['rows']
            v8 = [r for r in rows if r['cmd'] == 0x0E]; v16 = [r for r in rows if r['cmd'] == 0x0D]
            if not v16:
                continue
            get8 = lambda r: [tuple(data[r['offset'] + 4 * i:r['offset'] + 4 * i + 4]) for i in range(n)]
            get16 = lambda r: [struct.unpack_from('<4h', data, r['offset'] + 8 * i) for i in range(n)]
            flags = get8(v8[0]) if v8 else [(0, 0, 0, 0)] * n
            nrm = get8(v8[-1]) if len(v8) > 1 else None
            P1 = get16(v16[0])
            P2 = get16(v16[1]) if len(v16) > 2 else None
            UV = get16(v16[-1]) if len(v16) > 1 else None
            idx = []
            # last V4-8 row: normals on textured characters, vertex colours (PS2 scale, 0x80 = 1.0) elsewhere
            is_col = False
            if nrm:
                ln = [math.sqrt(sum(((b - 256 if b > 127 else b) / 127.0) ** 2 for b in v[:3])) for v in nrm]
                is_col = not (0.85 < sum(ln) / len(ln) < 1.15)
            for i in range(n):
                # strips repeat vertices: identical (positions, uv, bones, weights) become one vertex
                # the bone (flags byte 0) belongs in the key: mirrored left / right vertices share local position and uv
                key = (flags[i][0], P1[i], P2[i] if P2 else None, UV[i] if UV else None)
                if key in seen:
                    idx.append(seen[key]); continue
                seen[key] = len(mesh.positions); idx.append(seen[key])
                uv = (UV[i][0] / 4096.0, UV[i][1] / 4096.0) if UV else (0.0, 0.0)
                nn = tuple((b - 256 if b > 127 else b) / 127.0 for b in nrm[i][:3]) if nrm and not is_col else None
                col = tuple(255 if x >= 127 else x * 2 for x in nrm[i][:3]) + (255,) if is_col else (255, 255, 255, 255)
                mesh.add_vertex(tuple(P1[i][:3]), uv, col, nn)
                if sverts is not None:
                    b0 = flags[i][0] // 4
                    w0 = min(255, round(P1[i][3] * 255 / 4096))
                    if P2 is not None and P2[i][3]:
                        sverts.append((tuple(P1[i][:3]), tuple(P2[i][:3]), b0, UV[i][3] // 4, w0, min(255, round(P2[i][3] * 255 / 4096))))
                    else:
                        sverts.append((tuple(P1[i][:3]), (0, 0, 0), b0, 255, 255, 0))
            _strip_to_tris(idx, [f[3] & 1 for f in flags], sub['material'], mesh.tris, None, wind=[f[2] & 0x20 for f in flags])
    return sverts

# --------------------------------------------------------------------------- PSP: GE blocks
def parse_ge_blocks(data, start, end):
    """Block: u32 size, u32 0, u32 material, u32 vformat, GE list ... RET(0x0B), vertices."""
    blocks = []
    p = start
    while p + 20 <= end:
        size, z, mat, vfmt = struct.unpack_from('<4I', data, p)
        first = struct.unpack_from('<I', data, p + 16)[0]
        # z = offset of the next block in a world group's chain (size + 16), 0 on the last one
        if z in (0, size + 16) and 8 < size < 0x100000 and (first >> 24) == 0x1D and mat < 4096:
            q = p + 20; prims = []
            while q + 4 <= p + 16 + size:
                w = struct.unpack_from('<I', data, q)[0]; q += 4
                if (w >> 24) == 0x04:
                    prims.append(((w >> 16) & 7, w & 0xFFFF))
                elif (w >> 24) == 0x0B:
                    break
            total = sum(c for _, c in prims)
            vbytes = p + 16 + size - q
            if total and vbytes > 0 and vbytes % total == 0:
                blocks.append(dict(offset=p, material=mat, vformat=vfmt, prims=prims,
                                   vertex_offset=q, stride=vbytes // total, count=total))
                p = p + 16 + size
                p = (p + 3) & ~3
                continue
        p += 4
    return blocks


def ge_block_to_mesh(data, b, mesh):
    st = b['stride']; o = b['vertex_offset']
    base = len(mesh.positions); verts = []
    for i in range(b['count']):
        q = o + i * st
        u, v = struct.unpack_from('<2H', data, q)
        uv = ((u - 0x8000) / 4096.0, (v - 0x8000) / 4096.0)
        c16 = struct.unpack_from('<H', data, q + 4)[0]
        col = tuple(((c16 >> s) & 15) * 17 for s in (0, 4, 8, 12))
        n = None
        if st >= 16:
            n = tuple(((b_ - 256) if b_ > 127 else b_) / 127.0 for b_ in data[q + 6:q + 9])
            p = struct.unpack_from('<3h', data, q + 10)
        else:
            p = struct.unpack_from('<3h', data, q + 6)
        verts.append(mesh.add_vertex(p, uv, col, n))
    k = 0
    for ptype, cnt in b['prims']:
        idx = verts[k:k + cnt]; k += cnt
        if ptype == 4:
            _strip_to_tris(idx, [0] * cnt, b['material'], mesh.tris, mesh.positions, ps2=False)
        elif ptype == 3:
            for j in range(0, cnt - 2, 3):
                mesh.tris.append((idx[j], idx[j + 1], idx[j + 2], b['material']))
        elif ptype == 5:
            for j in range(2, cnt):
                mesh.tris.append((idx[0], idx[j - 1], idx[j], b['material']))

# --------------------------------------------------------------------------- GCN: GX display lists
GX_QUADS, GX_TRIS, GX_STRIP, GX_FAN = 0x80, 0x90, 0x98, 0xA0
GX_OTHER = (0xA8, 0xB0, 0xB8)   # lines, line strip, points (skipped)


def _gx_dl_try(data, p, end, nattr, nverts):
    prims = []; q = p
    while q < end:
        op = data[q]
        if op == 0x00:
            break
        kind = op & 0xF8
        if kind not in (GX_QUADS, GX_TRIS, GX_STRIP, GX_FAN) + GX_OTHER:
            return None
        cnt = struct.unpack_from('>H', data, q + 1)[0]
        q += 3
        if q + cnt * nattr * 2 > end or cnt == 0:
            return None
        idx = [struct.unpack_from('>H', data, q + i * nattr * 2)[0] for i in range(cnt)]
        if nverts and max(idx) >= nverts:
            return None
        prims.append((kind, idx)); q += cnt * nattr * 2
    if any(data[q:end]):          # everything after the last primitive must be zero padding
        return None
    return prims if prims else None


def parse_gx_dl(data, p, end, nverts):
    """Decode a GX display list whose per-vertex attribute count is unknown (indexed u16 each).
    The first index of every vertex is the position/vertex index."""
    for nattr in (1, 2, 3, 4, 5, 6, 7, 8):
        r_ = _gx_dl_try(data, p, end, nattr, nverts)
        if r_:
            return r_, nattr
    return [], 0


def gx_prims_to_tris(prims, mat, out, positions=None):
    for kind, idx in prims:
        if kind == GX_STRIP:
            for j in range(2, len(idx)):
                a, b, c = idx[j - 2], idx[j - 1], idx[j]
                if len({a, b, c}) < 3: continue
                if positions is not None and len({positions[a], positions[b], positions[c]}) < 3: continue
                # GX strip parity: even (a,b,c), odd (b,a,c) -> matches the generic CCW faces
                out.append((a, b, c, mat) if j % 2 == 0 else (b, a, c, mat))
        elif kind == GX_TRIS:
            for j in range(0, len(idx) - 2, 3):
                out.append((idx[j], idx[j + 1], idx[j + 2], mat))
        elif kind == GX_FAN:
            for j in range(2, len(idx)):
                out.append((idx[0], idx[j - 1], idx[j], mat))
        elif kind == GX_QUADS:
            for j in range(0, len(idx) - 3, 4):
                a, b, c, d_ = idx[j:j + 4]
                out.append((a, b, c, mat)); out.append((a, c, d_, mat))


def find_gx_blocks(data, start, end):
    """Sub-blocks inside GCN chunks: 'LDWM' (MWDL world), 'LDYD' (DYDL dynamic), 'LDHS' (SHDL shadow/all),
    'LDTS' (STDL static objects, STAO chunk).
    Material id is the u32 right before the tag; the list starts 16 bytes after the tag."""
    out = []
    p = start
    while True:
        cands = [(data.find(t, p, end), t) for t in (b'LDWM', b'LDYD', b'LDHS', b'LDTS')]
        cands = [c for c in cands if c[0] >= 0]
        if not cands:
            break
        q, t = min(cands)
        size = struct.unpack_from('>I', data, q - 16)[0] or struct.unpack_from('>I', data, q - 8)[0]
        out.append(dict(tag=t[::-1].decode(), offset=q, material=struct.unpack_from('>I', data, q - 4)[0],
                        dl=q + 16, size=size, end=min(end, q + 16 + size)))
        p = q + 4
    for i, b in enumerate(out):     # never run into the next block's header
        if i + 1 < len(out):
            b['end'] = min(b['end'], out[i + 1]['offset'] - 16)
    return out


# --------------------------------------------------------------------------- MWLD (world)
WORLD_SCALE = 1.0 / 256.0      # world units -> metres (floor tile of "1m" texture = 256 units)
DYN_SCALE = 1.0 / 4096.0       # dynamic objects use 4.12 fixed point


def parse_mwld(data, e, ch, platform):
    r = R(data, e); o = ch['data_offset']
    nfaces, nverts, unk0, ngroups, unk1 = (r.u32(o + i * 4) for i in range(5))
    info = dict(faces=nfaces, verts=nverts, groups=ngroups, unknown=(unk0, unk1))
    p = o + 20
    faces = []
    for i in range(nfaces):
        a, b, c = r.u16(p + 4), r.u16(p + 8), r.u16(p + 12)
        mat, flags = r.u16(p + 16), r.u16(p + 18)
        faces.append((a, b, c, mat, flags)); p += 20
    verts = []
    for i in range(nverts):
        x, y, z, w = (r.s16(p + k * 2) for k in range(4))
        u, v = r.s16(p + 8), r.s16(p + 10)
        col = tuple(data[p + 12:p + 16])
        verts.append(((x, y, z), (u / 4096.0, v / 4096.0), col)); p += 16
    planes_offset = p
    p += 8 * unk0 if nfaces else 0  # unk0 x 8 bytes: s16 x,y,z (4.12 unit normal), u16 (collision planes)
    groups = []
    group_start = p
    for g in range(ngroups):
        # 0x94-byte group record: name, ..., +0x24 u32 vertex base, +0x28 u32 first face, +0x2C u16 face count.
        # Each group's face (and display-list) indices count from its own vertex base.
        groups.append(dict(name=cstr(data[p:p + 16]), offset=p, vertex_base=r.u32(p + 0x24),
                           face_start=r.u32(p + 0x28), face_count=r.u16(p + 0x2C)))
        p += 0x94
    if not (nfaces and ngroups and sum(g['face_count'] for g in groups) == nfaces):
        groups = [dict(name=groups[0]['name'] if groups else '', offset=group_start, vertex_base=0,
                       face_start=0, face_count=nfaces)]
    info.update(planes=unk0, planes_offset=planes_offset)
    mesh = Mesh('World_' + (groups[0]['name'] if groups else 'MWLD'), 'world')
    mesh.scale = WORLD_SCALE
    mesh.meta = dict(info=info, groups=groups, generic_vertex_offset=o + 20 + nfaces * 20)
    if nfaces:
        mesh.source = 'generic'
        for pos, uv, col in verts:
            mesh.add_vertex(pos, uv, col)
        alltris = []
        for g in groups:
            vb = g['vertex_base']
            for a, b, c, mat, fl in faces[g['face_start']:g['face_start'] + g['face_count']]:
                if max(a, b, c) + vb < nverts:
                    alltris.append((a + vb, b + vb, c + vb, mat))
        mesh.generic_tris = alltris
        # material 0xFFFF = collision-only faces (never drawn)
        mesh.tris = []; gt = []
        for g in groups:
            s0 = len(mesh.tris); vb = g['vertex_base']
            for a, b, c, mat, fl in faces[g['face_start']:g['face_start'] + g['face_count']]:
                if max(a, b, c) + vb < nverts and mat != 0xFFFF:
                    mesh.tris.append((a + vb, b + vb, c + vb, mat))
            gt.append((g['name'], s0, len(mesh.tris)))
        mesh.meta['group_tris'] = gt
        if platform == 4 and len(groups) == 1:
            # single-group levels: the display lists are authoritative (L245's generic list has a bad face)
            blocks = [b for b in find_gx_blocks(data, group_start, ch['end']) if b['tag'] == 'MWDL']
            tris = []
            for b in blocks:
                prims, nattr = parse_gx_dl(data, b['dl'], b['end'], nverts)
                gx_prims_to_tris(prims, b['material'], tris, mesh.positions)
            if tris:
                mesh.tris = tris; mesh.source = 'gx-dl'
                mesh.meta['group_tris'] = [(groups[0]['name'], 0, len(tris))]
    elif platform == 3:
        mesh.source = 'vif'
        for bt in parse_vif_batches(data, group_start, ch['end'], e):
            vif_batch_to_mesh(data, bt, mesh)
    elif platform == 6:
        mesh.source = 'ge'
        for bl in parse_ge_blocks(data, group_start, ch['end']):
            ge_block_to_mesh(data, bl, mesh)
    if platform == 3 and nfaces:
        # PC world levels: the face list holds only collision faces (material 0xFFFF); the drawn world
        # is VIF packets per group, after the group table and unk1 x 64-byte records, laid out like PC
        # DYNO objects (8 slot headers per group). Batches carry absolute positions.
        collision = [t for t in mesh.generic_tris if t[3] == 0xFFFF]
        mesh.positions = []; mesh.uvs = []; mesh.colors = []; mesh.normals = []; mesh.tris = []
        mesh.extra = []
        start = group_start + ngroups * 0x94 + unk1 * 64
        objs, _ = parse_pc_dyno(data, start, ch['end'], [dict(nbones=0) for _ in range(ngroups)])
        gt = []
        for gi, ob in enumerate(objs):
            s0 = len(mesh.tris)
            _pc_world_group(data, ob, mesh, gi)
            if gi < len(groups):
                gt.append((groups[gi]['name'], s0, len(mesh.tris)))
        mesh.meta['group_tris'] = gt
        mesh.source = 'vif'
        mesh.meta['collision_tris'] = collision      # indices into meta['generic_vertices']
        mesh.generic_tris = []
    if platform == 6 and nfaces and all(t[3] == 0xFFFF for t in mesh.generic_tris):
        # PSP world levels (L2): the face list holds only collision faces; the drawn world is GE blocks
        # after the group table and unk1 x 64-byte records. Each group is a chain of blocks whose second
        # header word is the offset to the next block (size + 16), 0 on the group's last block.
        collision = list(mesh.generic_tris)
        mesh.positions = []; mesh.uvs = []; mesh.colors = []; mesh.normals = []; mesh.tris = []
        mesh.extra = []
        start = group_start + ngroups * 0x94 + unk1 * 64
        blocks = parse_ge_blocks(data, start, ch['end'])
        # each group record holds 8 slot offsets at +0x64 (-1 = none) to its block chains, relative to start
        slots = sorted((r.u32(g['offset'] + 0x64 + k * 4), gi) for gi, g in enumerate(groups) for k in range(8)
                       if r.u32(g['offset'] + 0x64 + k * 4) != 0xFFFFFFFF)
        spans = defaultdict(list)
        for b in blocks:
            rel = b['offset'] - start; gi = 0
            for off, g in slots:
                if off <= rel:
                    gi = g
                else:
                    break
            b['group'] = gi
            s0 = len(mesh.tris)
            ge_block_to_mesh(data, b, mesh)
            spans[gi].append((s0, len(mesh.tris)))
        # blocks come in group order, so each group's triangles are one run
        mesh.meta['group_tris'] = [(groups[gi]['name'], sp[0][0], sp[-1][1]) for gi, sp in sorted(spans.items())]
        mesh.source = 'ge'
        mesh.meta['ge_blocks'] = blocks
        mesh.meta['collision_tris'] = collision
        mesh.generic_tris = []
    if not mesh.tris and verts:     # last resort: points only
        for pos, uv, col in verts:
            mesh.add_vertex(pos, uv, col)
    mesh.meta['generic_vertices'] = verts
    return mesh

# --------------------------------------------------------------------------- DYNO (dynamic objects)
DYNO_RECORD = 0x2BC


def _dyno_name(data, rec):
    s = b''.join(data[rec + 0x1DA + 24 * k: rec + 0x1DC + 24 * k] for k in range(8))
    return cstr(s) or 'DYNO'      # stops at the first NUL (later slots hold other fields)


def _finish_skins(meshes, clips):
    """Recover the bind pose of every skinned object and bake bind-pose positions/normals."""
    from . import skin as SK
    for m in meshes:
        sk = getattr(m, 'skeleton', None)
        if not sk:
            continue
        first = next((c for c in clips if c['nbones'] == len(sk.parents)), None)
        SK.solve_bind(sk, m.skin_verts, first)
        W = sk.bind_world
        m.bind_positions = [SK.skin_point(W, sv) for sv in m.skin_verts]
        m.positions = [tuple(p) for p in m.bind_positions]
        m.clips = [c for c in clips if c['nbones'] == len(sk.parents)]


def parse_dyno(data, e, ch, platform):
    """DYNO: u32 nobjects, u32 nclips, u32 nslots; nobjects x 0x2BC records; per object
    faces / vertices / [skeleton]; u16 clip-slot table (nslots, aligned 4); clips; GX lists."""
    from . import skin as SK
    r = R(data, e); o = ch['data_offset']
    count, nclips, nslots = r.u32(o), r.u32(o + 4), r.u32(o + 8)
    recs = []
    p = o + 12
    for i in range(count):
        nv, nf = r.u16(p + 0x1C), r.u16(p + 0x1E)
        recs.append(dict(index=i, offset=p, name=_dyno_name(data, p), nverts=nv, nfaces=nf,
                         nbones=data[p + 6], type_bytes=data[p:p + 12].hex()))
        p += DYNO_RECORD
    meshes = []
    clips = []
    q = p
    generic = all(rc['nverts'] or rc['nfaces'] for rc in recs) and platform in (4, 6)
    if generic:
        for rc in recs:
            m = Mesh(rc['name'], 'dynamic'); m.scale = DYN_SCALE; m.source = 'generic'
            m.space = 'screen' if rc['name'].upper().startswith('HUD') else 'world'
            m.meta = dict(record=rc, face_offset=q)
            fl = []
            for f in range(rc['nfaces']):
                a, b, c = r.u16(q + 8), r.u16(q + 10), r.u16(q + 12)
                mat, flags = r.u16(q + 16), r.u16(q + 18)
                fl.append((a, b, c, mat)); q += 20
            m.meta['vertex_offset'] = q
            sverts = []
            for v in range(rc['nverts']):
                pos = (r.s16(q), r.s16(q + 2), r.s16(q + 4))
                pos2 = (r.s16(q + 8), r.s16(q + 10), r.s16(q + 12))
                ext = (r.s16(q + 6), r.u16(q + 8), r.u16(q + 10), r.u16(q + 12), r.u16(q + 14))
                if platform == 4:
                    col = tuple(data[q + 16:q + 20])
                    n = tuple(((b_ - 256) if b_ > 127 else b_) / 127.0 for b_ in data[q + 20:q + 23])
                else:
                    col = (255, 255, 255, 255)
                    n = tuple(r.s16(q + 16 + k * 2) / 4096.0 for k in range(3))
                uv = (r.s16(q + 24) / 4096.0, r.s16(q + 26) / 4096.0)
                b0, b1, w0, w1 = data[q + 28:q + 32]
                sverts.append((pos, pos2, b0, b1, w0, w1))
                m.add_vertex(pos, uv, col, n if any(n) else None)
                m.extra.append(ext)
                q += 32
            if rc['nbones']:
                nb = rc['nbones']
                offs = [(r.s16(q + i * 8), r.s16(q + i * 8 + 2), r.s16(q + i * 8 + 4)) for i in range(nb)]
                m.meta['skeleton_offset'] = q
                q += nb * 8
                parents = [(-1 if x == 255 else x) for x in data[q:q + nb]]
                q += (nb + 7) // 8 * 8
                m.skeleton = SK.Skeleton(parents, offs)
                m.skin_verts = sverts
            m.generic_tris = [t for t in fl if max(t[:3]) < rc['nverts']]
            m.tris = list(m.generic_tris)
            meshes.append(m)
        if nclips:
            q += nslots * 2
            q = (q + 3) & ~3
            clips = SK.parse_clips(r, q, ch['end'], nclips)
            if clips:
                q = clips[-1]['end']
        render_start = q
        _finish_skins(meshes, clips)
        if platform == 4:
            # GX display lists are the authoritative render topology (the generic face list in
            # shipped data can contain broken triangles). One DYDL per material, SHDL closes an object.
            blocks = find_gx_blocks(data, render_start, ch['end'])
            oi = 0; per_obj = [[] for _ in meshes]
            for b in blocks:
                if oi >= len(meshes): break
                if b['tag'] == 'SHDL':
                    oi += 1; continue
                per_obj[oi].append(b)
            for m, bl in zip(meshes, per_obj):
                if not bl: continue
                tris = []; covered = set()
                for b in bl:
                    prims, nattr = parse_gx_dl(data, b['dl'], b['end'], len(m.positions))
                    gx_prims_to_tris(prims, b['material'], tris, m.positions)
                    covered.add(b['material'])
                tris += [t for t in m.generic_tris if t[3] not in covered]
                if tris:
                    m.tris = tris; m.source = 'gx-dl'
                    m.meta['gx_blocks'] = [dict(b) for b in bl]
        elif platform == 6:
            blocks = parse_ge_blocks(data, render_start, ch['end'])
            bi = 0
            for m in meshes:
                mats = set(t[3] for t in m.generic_tris)
                mine = []
                while bi < len(blocks) and blocks[bi]['material'] in mats:
                    mine.append(blocks[bi]); bi += 1
                if mine and {b['material'] for b in mine} == mats:
                    g = Mesh(m.name, 'dynamic')
                    for b in mine:
                        ge_block_to_mesh(data, b, g)
                    if g.tris:
                        m.render = g          # keep GE version for reference / round-trips
    else:
        # PC: per object VIF packets terminated by MSCNT (0x17)
        if platform == 3 and recs and (any(rc['nbones'] for rc in recs) or _pc_hdr(data, (q + 15) & ~15)[0]):
            objs, q2 = parse_pc_dyno(data, q, ch['end'], recs)
            for rc, ob in zip(recs, objs):
                m = Mesh(rc['name'], 'dynamic'); m.scale = DYN_SCALE; m.source = 'vif'
                m.space = 'screen' if rc['name'].upper().startswith('HUD') else 'world'
                m.meta = dict(record=rc)
                sverts = _pc_object_mesh(data, rc, ob, m)
                if ob['skeleton']:
                    offs, parents, so = ob['skeleton']
                    m.meta['skeleton_offset'] = so
                    m.skeleton = SK.Skeleton(parents, offs)
                    m.skin_verts = sverts
                m.generic_tris = list(m.tris)
                meshes.append(m)
            if nclips:
                q2 += nslots * 2
                q2 = (q2 + 3) & ~3
                clips = SK.parse_clips(r, q2, ch['end'], nclips)
            _finish_skins(meshes, clips)
        elif platform == 3:
            batches = parse_vif_batches(data, q, ch['end'], e)
            groups = [[] for _ in recs] or [[]]
            gi = 0
            for bt in batches:
                if groups[gi] and gi + 1 < len(groups):
                    seg = data[groups[gi][-1]['end']:bt['offset']]
                    if b'\x00\x00\x00\x17' in seg:
                        gi += 1
                groups[gi].append(bt)
            for rc, g in zip(recs, groups):
                m = Mesh(rc['name'], 'dynamic'); m.scale = DYN_SCALE; m.source = 'vif'
                m.meta = dict(record=rc)
                for bt in g:
                    vif_batch_to_mesh(data, bt, m)
                meshes.append(m)
        elif platform == 6:
            blocks = parse_ge_blocks(data, q, ch['end'])
            for i, rc in enumerate(recs):
                m = Mesh(rc['name'], 'dynamic'); m.scale = DYN_SCALE; m.source = 'ge'
                m.meta = dict(record=rc)
                if i < len(blocks):
                    ge_block_to_mesh(data, blocks[i], m)
                meshes.append(m)
    # de-duplicate names
    seen = {}
    parse_dyno.last_clips = clips
    for m in meshes:
        if m.name.upper().startswith('HUD'):
            m.space = 'screen'
    for m in meshes:
        k = m.name
        if k in seen:
            seen[k] += 1; m.name = '%s_%d' % (k, seen[k])
        else:
            seen[k] = 0
    return meshes, recs

# --------------------------------------------------------------------------- LIGT / misc
def parse_ligt(data, e, ch):
    r = R(data, e); o = ch['data_offset']
    n = r.u32(o + 8)
    out = []
    for i in range(n):
        q = o + 12 + i * 8
        if q + 8 > len(data): break
        out.append(dict(color=tuple(data[q:q + 4]), param=(r.u16(q + 4), r.u16(q + 6))))
    return out


def parse_cp2(data, e):
    """Control-point file.  Header: u32 version (100), u32 record count, then 48-byte records:
    +12 u32 type -- 4 = group (u16 x4 counts at +24, name at +32), 1 = point (u16 kind at +18, u32 id at +20,
    f32 x3 position at +28, params at +40), 5 = link (u32 from/to ids at +28/+32, f32 x3 at +36).
    Small files (character levels) hold a single named record.  Point positions are in an unresolved
    space: they do not line up with the world mesh under any clean scale/axis mapping."""
    r = R(data, e)
    out = dict(version=r.u32(0), count=r.u32(4))
    if len(data) < 8 + 48 * 2:
        out.update(name=cstr(data[0x28:0x48]), ints=[r.u32(i) for i in range(0, 0x28, 4)],
                   params=[r.u32(i) for i in range(0x48, 0x5C, 4)], value=r.f32(0x5C), raw=data.hex())
        return out
    groups, points, links = [], [], []; p = 8; n = 0
    while n < out['count'] and p + 48 <= len(data):
        t = r.u32(p + 12)
        if t == 4:
            groups.append(dict(name=cstr(data[p + 32:p + 48]), counts=[r.u16(p + 24 + 2 * k) for k in range(4)]))
        elif t == 1:
            points.append(dict(kind=r.u16(p + 18), id=r.u32(p + 20), pos=[round(r.f32(p + 28 + 4 * k), 4) for k in range(3)],
                               params=[r.u32(p + 40), r.u32(p + 44)], group=len(groups) - 1))
        elif t == 5:
            links.append(dict(src=r.u32(p + 28), dst=r.u32(p + 32), values=[round(r.f32(p + 36 + 4 * k), 4) for k in range(3)]))
        elif t != 0:
            break
        p += 48; n += 1
    out.update(groups=groups, points=points, links=links, tail_offset=p, tail_size=len(data) - p)
    return out


def parse_sona(data, e, ch):
    """SONA holds one name per STAO static-object prototype (rocks, trees, wall panels, and in L1 the
    monster spawners BLOCK, KANKRELA, ...)."""
    import re as _re
    blob = data[ch['data_offset']:ch['end']]
    return [m.decode() for m in _re.findall(rb'[A-Z][A-Z0-9_]{2,}', blob)]


def parse_cam(data):
    """CAM.BIN (little-endian on every platform): 48-byte camera records.
      +0  s32 x3  position (16.16, metres)           +12 u32 zone (low 16 bits; 0x10000 = special camera)
      +16 s32     yaw (degrees, 0..359)              +20 s32 pitch (degrees, 0..359; 355 = -5)
      +24 s16 x2  range pair (e.g. -4, 6)            +28 u32 0
      +32 s32     zoom / distance factor (16.16)     +36 s32 flags
      +40 f32     1.25 (field of view, radians)      +44 f32 speed / blend (1.0, 0.5, ...)
    Positions are in the coordinate space DATA.BIN uses too (zones 0-11 march through one level about
    210 x 290 m); that level is not L1/L2/L14, so the records are not placed into a level mesh."""
    out = []
    for i in range(len(data) // 48):
        o = i * 48
        x, y, z, zone, yaw, pitch = struct.unpack_from('<3iI2i', data, o)
        r0, r1 = struct.unpack_from('<2h', data, o + 24)
        zoom, flags = struct.unpack_from('<2i', data, o + 32)
        fov, speed = struct.unpack_from('<2f', data, o + 40)
        out.append(dict(index=i, zone=zone & 0xFFFF, special=bool(zone >> 16), pos=[x / 65536.0, y / 65536.0, z / 65536.0],
                        yaw=yaw, pitch=pitch, range=[r0, r1], zoom=zoom / 65536.0, flags=flags,
                        fov=round(fov, 6), speed=round(speed, 6)))
    return out


def _data_matrix(data, a):
    """9 x s16 (4.12) rotation matrix at a, rows; None unless orthonormal with det +1 and a zero pad after."""
    m = struct.unpack_from('>9h', data, a)
    if not any(m) or struct.unpack_from('>H', data, a + 18)[0] != 0:
        return None
    M = [[m[3 * r + c] / 4096.0 for c in range(3)] for r in range(3)]
    for r in range(3):
        for c in range(3):
            if abs(sum(M[r][k] * M[c][k] for k in range(3)) - (1.0 if r == c else 0.0)) > 0.05:   # stored with low precision (row lengths down to ~0.98)
                return None
    det = (M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1]) - M[0][1] * (M[1][0] * M[2][2] - M[1][2] * M[2][0])
           + M[0][2] * (M[1][0] * M[2][1] - M[1][1] * M[2][0]))
    return M if abs(det - 1.0) < 0.1 else None


def parse_data_bin(data):
    """DATA.BIN / DATAB.BIN (big-endian on every platform): u32 count, count x u32 section sizes, sections.
    Sections hold variable-length entity records; each placed entity has a 3x3 rotation matrix (9 x s16,
    4.12 fixed, rows; mostly a yaw about +Y), a u16 0 pad, then s32 x3 position (16.16 metres) in the
    CAM.BIN coordinate space. The u32 before an entity's matrix gives its kind (low 16 bits: 8, 12, 16, 17, 22
    seen). DATAB is a variant with fewer entities in some sections. PSP files differ from PC/GCN only in
    some rotations."""
    n = struct.unpack_from('>I', data, 0)[0]
    sizes = struct.unpack_from('>%dI' % n, data, 4); o = 4 + 4 * n
    sections = []
    for i, size in enumerate(sizes):
        ents = []
        for a in range(o, o + size - 32, 4):
            M = _data_matrix(data, a)
            if M is not None:
                x, y, z = struct.unpack_from('>3i', data, a + 20)
                ents.append(dict(offset=a, kind=struct.unpack_from('>I', data, a - 4)[0] & 0xFFFF,
                                 pos=[x / 65536.0, y / 65536.0, z / 65536.0], matrix=M,
                                 yaw=math.degrees(math.atan2(M[2][0], M[0][0]))))
        sections.append(dict(index=i, offset=o, size=size, entities=ents))
        o += size
    return dict(count=n, sections=sections, tail=len(data) - o)


def parse_tin(data, e):
    r = R(data, e)
    version, platform, nmat, nanim, ntex = (r.u32(i * 4) for i in range(5))
    p = 0x20
    materials = []
    for i in range(nmat):
        materials.append(dict(texture=r.u16(p), flags=r.u16(p + 2), extra=r.u32(p + 4))); p += 8
    anims = []
    for i in range(nanim):
        anims.append(dict(type=r.u16(p), index=r.u16(p + 2), a=r.u32(p + 4), b=r.u32(p + 8), link=r.u32(p + 12)))
        p += 16
    textures = []
    for i in range(ntex):
        fmt, size, width, off = (r.u32(p + k * 4) for k in range(4))
        textures.append(dict(index=i, format=fmt, size=size, width=width, offset=off, header_offset=p))
        p += 16
    return dict(version=version, platform=platform, materials=materials, anims=anims, textures=textures)

# --------------------------------------------------------------------------- texture codecs
def psp_unswizzle(buf, wbytes, h):
    out = bytearray(wbytes * h); src = 0
    for by in range(0, h, 8):
        for bx in range(0, wbytes, 16):
            for y in range(8):
                if by + y < h:
                    d = (by + y) * wbytes + bx
                    out[d:d + 16] = buf[src:src + 16]
                src += 16
    return bytes(out)


def psp_swizzle(lin, wbytes, h):
    out = bytearray(); hh = (h + 7) // 8 * 8
    for by in range(0, hh, 8):
        for bx in range(0, wbytes, 16):
            for y in range(8):
                if by + y < h:
                    d = (by + y) * wbytes + bx
                    out += lin[d:d + 16]
                else:
                    out += bytes(16)
    return bytes(out)


def _ps2_idx(x, y, w):
    block = (y & ~0xF) * w + (x & ~0xF) * 2
    swap = (((y + 2) >> 2) & 1) * 4
    posy = (((y & ~3) >> 1) + (y & 1)) & 7
    col = posy * w * 2 + ((x + swap) & 7) * 4
    byte = ((y >> 1) & 1) + ((x >> 2) & 2)
    return block + col + byte


def ps2_unswizzle8(buf, w, h):
    out = bytearray(w * h)
    for y in range(h):
        for x in range(w):
            i = _ps2_idx(x, y, w)
            if i < len(buf): out[y * w + x] = buf[i]
    return bytes(out)


def ps2_swizzle8(lin, w, h):
    out = bytearray(w * h)
    for y in range(h):
        for x in range(w):
            i = _ps2_idx(x, y, w)
            if i < len(out): out[i] = lin[y * w + x]
    return bytes(out)


def ps2_csm1(pal):
    p = list(pal)
    for i in range(0, len(p), 32):
        p[i + 8:i + 16], p[i + 16:i + 24] = p[i + 16:i + 24], p[i + 8:i + 16]
    return p


def _rgb565(c):
    r_ = (c >> 11) & 31; g = (c >> 5) & 63; b = c & 31
    return ((r_ << 3) | (r_ >> 2), (g << 2) | (g >> 4), (b << 3) | (b >> 2))


def gx_cmpr_decode(data, w, h, off=0):
    img = bytearray(w * h * 4); p = off
    for ty in range(0, h, 8):
        for tx in range(0, w, 8):
            for sub in range(4):
                sx = tx + (sub & 1) * 4; sy = ty + (sub >> 1) * 4
                c0, c1, bits = struct.unpack_from('>HHI', data, p); p += 8
                a, b = _rgb565(c0), _rgb565(c1)
                if c0 > c1:
                    pal = [a + (255,), b + (255,), tuple((2 * a[i] + b[i]) // 3 for i in range(3)) + (255,),
                           tuple((a[i] + 2 * b[i]) // 3 for i in range(3)) + (255,)]
                else:
                    pal = [a + (255,), b + (255,), tuple((a[i] + b[i]) // 2 for i in range(3)) + (255,), (0, 0, 0, 0)]
                for k in range(16):
                    X = sx + (k & 3); Y = sy + (k >> 2)
                    if X < w and Y < h:
                        q = (Y * w + X) * 4
                        img[q:q + 4] = bytes(pal[(bits >> (30 - 2 * k)) & 3])
    return img


def gx_rgba8_decode(data, w, h, off=0):
    img = bytearray(w * h * 4); p = off
    for ty in range(0, h, 4):
        for tx in range(0, w, 4):
            ar = data[p:p + 32]; gb = data[p + 32:p + 64]; p += 64
            for i in range(16):
                X = tx + (i & 3); Y = ty + (i >> 2)
                if X < w and Y < h:
                    q = (Y * w + X) * 4
                    img[q:q + 4] = bytes((ar[2 * i + 1], gb[2 * i], gb[2 * i + 1], ar[2 * i]))
    return img


def gx_rgba8_encode(rgba, w, h):
    out = bytearray()
    for ty in range(0, h, 4):
        for tx in range(0, w, 4):
            ar = bytearray(); gb = bytearray()
            for i in range(16):
                X = min(w - 1, tx + (i & 3)); Y = min(h - 1, ty + (i >> 2))
                q = (Y * w + X) * 4
                ar += bytes((rgba[q + 3], rgba[q])); gb += bytes((rgba[q + 1], rgba[q + 2]))
            out += ar + gb
    return bytes(out)


def _dxt1_block(px):
    """px: 16 (r,g,b,a). returns 8 bytes GX order (BE colours, MSB-first indices)."""
    opaque = [p for p in px if p[3] >= 128]
    def to565(c): return ((c[0] >> 3) << 11) | ((c[1] >> 2) << 5) | (c[2] >> 3)
    if not opaque:
        return struct.pack('>HHI', 0, 0, 0xFFFFFFFF)
    lum = lambda c: c[0] * 3 + c[1] * 6 + c[2]
    lo = min(opaque, key=lum); hi = max(opaque, key=lum)
    c0, c1 = to565(hi), to565(lo)
    has_alpha = len(opaque) < 16
    if has_alpha:
        if c0 > c1: c0, c1 = c1, c0
    else:
        if c0 < c1: c0, c1 = c1, c0
        if c0 == c1:
            if c1 > 0: c1 -= 1
            else: c0 += 1
    a, b = _rgb565(c0), _rgb565(c1)
    if c0 > c1:
        pal = [a, b, tuple((2 * a[i] + b[i]) // 3 for i in range(3)), tuple((a[i] + 2 * b[i]) // 3 for i in range(3))]
    else:
        pal = [a, b, tuple((a[i] + b[i]) // 2 for i in range(3))]
    bits = 0
    for k, p in enumerate(px):
        if has_alpha and p[3] < 128:
            idx = 3
        else:
            idx = min(range(len(pal)), key=lambda j: sum((pal[j][i] - p[i]) ** 2 for i in range(3)))
        bits |= idx << (30 - 2 * k)
    return struct.pack('>HHI', c0, c1, bits)


def gx_cmpr_encode(rgba, w, h):
    out = bytearray()
    for ty in range(0, h, 8):
        for tx in range(0, w, 8):
            for sub in range(4):
                sx = tx + (sub & 1) * 4; sy = ty + (sub >> 1) * 4
                px = []
                for k in range(16):
                    X = min(w - 1, sx + (k & 3)); Y = min(h - 1, sy + (k >> 2))
                    q = (Y * w + X) * 4
                    px.append(tuple(rgba[q:q + 4]))
                out += _dxt1_block(px)
    return bytes(out)


def _level_size(platform, base, w, h):
    if platform == 4:
        if base == 1:
            return ((w + 7) // 8 * 8) * ((h + 7) // 8 * 8) // 2
        return ((w + 3) // 4 * 4) * ((h + 3) // 4 * 4) * 4
    return w * h * (1 if base == 1 else 4)


def _align(platform, n):
    if platform == 3: return (n + 127) // 128 * 128
    if platform == 6: return (n + 15) // 16 * 16
    return n


def texture_layout(platform, fmt, width, size):
    """Solve height and mip chain from (format, width, byte size).
    GCN flag 0x80 = an extra CMPR chain holding alpha (green channel) follows the colour chain."""
    base = fmt & 0xF
    gx_alpha = platform == 4 and bool(fmt & 0x80)
    chain_size = size // 2 if gx_alpha else size
    pal = 1024 if (base == 1 and platform in (3, 6)) else 0
    best = None
    for hl in range(0, 13):
        h = 1 << hl
        for mips in range(1, 13):
            tot = pal; w_, h_ = width, h; offs = []
            for m in range(mips):
                offs.append((tot, w_, h_))
                tot += _align(platform, _level_size(platform, base, w_, h_))
                w_, h_ = max(1, w_ // 2), max(1, h_ // 2)
            if tot == chain_size:
                cand = (abs(hl - (width.bit_length() - 1)), mips, h, offs)
                if best is None or cand[:2] < best[:2]:
                    best = cand
    if best is None:
        lv = _level_size(platform, base, width, 1) or 1
        h = max(1, (chain_size - pal) // lv)
        best = (0, 1, h, [(pal, width, h)])
    return dict(width=width, height=best[2], mips=best[1], levels=best[3], palette=pal,
                gx_alpha=gx_alpha, chain_size=chain_size, base=base)


def decode_texture(platform, tex, gfx):
    """Returns (rgba bytearray, width, height, layout)."""
    blob = gfx[tex['offset']:tex['offset'] + tex['size']]
    L = texture_layout(platform, tex['format'], tex['width'], tex['size'])
    o, w, h = L['levels'][0]
    base = L['base']
    if platform == 4:
        if base == 1:
            img = gx_cmpr_decode(blob, w, h, o)
            if L['gx_alpha']:
                a = gx_cmpr_decode(blob, w, h, L['chain_size'] + o)
                for i in range(w * h):
                    img[i * 4 + 3] = a[i * 4 + 1]
        else:
            img = gx_rgba8_decode(blob, w, h, o)
        return img, w, h, L
    if base == 1:
        pal = [tuple(blob[i * 4:i * 4 + 4]) for i in range(256)]
        idx = blob[o:o + w * h]
        if platform == 3:
            pal = ps2_csm1(pal); idx = ps2_unswizzle8(idx, w, h)
        else:
            idx = psp_unswizzle(idx, w, h)
        img = bytearray(w * h * 4)
        for i, c in enumerate(idx):
            img[i * 4:i * 4 + 4] = bytes(pal[c])
    else:
        raw = blob[o:o + w * h * 4]
        if platform == 6:
            raw = psp_unswizzle(raw, w * 4, h)
        img = bytearray(raw)
    if platform == 3:     # PS2 alpha: 0x80 == opaque
        for i in range(3, len(img), 4):
            img[i] = min(255, img[i] * 2)
    return img, w, h, L


def _downsample(rgba, w, h):
    nw, nh = max(1, w // 2), max(1, h // 2); out = bytearray(nw * nh * 4)
    for y in range(nh):
        for x in range(nw):
            for c in range(4):
                s = 0
                for dy in (0, 1):
                    for dx in (0, 1):
                        X = min(w - 1, x * 2 + dx); Y = min(h - 1, y * 2 + dy)
                        s += rgba[(Y * w + X) * 4 + c]
                out[(y * nw + x) * 4 + c] = s // 4
    return out, nw, nh


def _quantize256(rgba):
    """Simple median-cut-free quantiser: uses PIL if available, else 3-3-2 + alpha."""
    try:
        from PIL import Image
        n = len(rgba) // 4
        im = Image.frombytes('RGBA', (n, 1), bytes(rgba))
        q = im.quantize(256, method=Image.Quantize.FASTOCTREE)
        palette = q.getpalette('RGBA')[:1024] if hasattr(q, 'getpalette') else None
        pal = [tuple(palette[i * 4:i * 4 + 4]) for i in range(256)]
        return pal, bytes(q.tobytes())
    except Exception:
        pal = [((i >> 5) * 36, ((i >> 2) & 7) * 36, (i & 3) * 85, 255) for i in range(256)]
        idx = bytes(((rgba[i] >> 5) << 5) | ((rgba[i + 1] >> 5) << 2) | (rgba[i + 2] >> 6) for i in range(0, len(rgba), 4))
        return pal, idx


def encode_texture(platform, tex, rgba, w, h):
    """Re-encode an RGBA image into the exact slot layout of `tex` (same size / mip count)."""
    L = texture_layout(platform, tex['format'], tex['width'], tex['size'])
    if (w, h) != (L['width'], L['height']):
        raise ValueError('image must be %dx%d' % (L['width'], L['height']))
    out = bytearray(tex['size']); base = L['base']
    levels = []; cur, cw, chh = bytearray(rgba), w, h
    for i in range(L['mips']):
        levels.append((cur, cw, chh))
        cur, cw, chh = _downsample(cur, cw, chh)
    if platform == 4:
        for (o, lw, lh), (img, iw, ih) in zip(L['levels'], levels):
            if base == 1:
                enc = gx_cmpr_encode(img, lw, lh)
                out[o:o + len(enc)] = enc
                if L['gx_alpha']:
                    a = bytearray(len(img))
                    for i in range(0, len(img), 4):
                        a[i:i + 4] = bytes((img[i + 3],) * 3 + (255,))
                    enc = gx_cmpr_encode(a, lw, lh)
                    out[L['chain_size'] + o:L['chain_size'] + o + len(enc)] = enc
            else:
                enc = gx_rgba8_encode(img, lw, lh)
                out[o:o + len(enc)] = enc
        return bytes(out)
    if platform == 3:
        img2 = bytearray(rgba)
        for i in range(3, len(img2), 4): img2[i] = (img2[i] + 1) // 2
    else:
        img2 = rgba
    if base == 1:
        pal, idx0 = _quantize256(img2)
        palette = pal
        if platform == 3: palette = ps2_csm1(pal)
        out[0:1024] = b''.join(bytes(c) for c in palette)
        lut = {c: i for i, c in enumerate(pal)}
        for (o, lw, lh), (img, iw, ih) in zip(L['levels'], levels):
            if platform == 3:
                img = bytearray(img)
                for i in range(3, len(img), 4): img[i] = (img[i] + 1) // 2
            if (lw, lh) == (w, h):
                idx = idx0
            else:
                idx = bytes(min(range(256), key=lambda j: sum((pal[j][k] - img[i + k]) ** 2 for k in range(4)))
                            if tuple(img[i:i + 4]) not in lut else lut[tuple(img[i:i + 4])]
                            for i in range(0, len(img), 4))
            enc = ps2_swizzle8(idx, lw, lh) if platform == 3 else psp_swizzle(idx, lw, lh)
            out[o:o + min(len(enc), tex['size'] - o)] = enc[:tex['size'] - o]
    else:
        for (o, lw, lh), (img, iw, ih) in zip(L['levels'], levels):
            data = bytes(img2) if (lw, lh) == (w, h) else bytes(img)
            enc = psp_swizzle(data, lw * 4, lh) if platform == 6 else data
            out[o:o + len(enc)] = enc
    return bytes(out)

# --------------------------------------------------------------------------- scene
class Scene:
    def __init__(self):
        self.platform = None; self.meshes = []; self.textures = []; self.materials = []
        self.lights = []; self.nodes = []; self.chunks = []; self.name = 'scene'
        self.notes = []

    def material_index(self, mat):
        """Mesh material ids index the tin's animation table; each entry names its first material
        (type 1 = one material, other types = a sequence of `b` frames from there)."""
        anims = getattr(self, 'tin', None) and self.tin.get('anims')
        if anims and 0 <= mat < len(anims):
            return anims[mat]['index']
        return mat

    def material_texture(self, mat):
        mat = self.material_index(mat)
        if 0 <= mat < len(self.materials):
            t = self.materials[mat]['texture']
            if 0 <= t < len(self.textures):
                return t
        return None


def load_scene(level_path=None, tin_path=None, gfx_path=None, cp2_path=None, decode_textures=True):
    sc = Scene()
    if level_path:
        data, e, _ = load(level_path)
        hdr = parse_chunks(data, e)
        sc.platform = hdr['platform']; sc.chunks = hdr['chunks']; sc.header = hdr
        sc.name = level_path.replace('\\', '/').split('/')[-1].rsplit('.', 1)[0]
        for ch in hdr['chunks']:
            if ch['tag'] == 'MWLD':
                sc.meshes.append(parse_mwld(data, e, ch, sc.platform))
            elif ch['tag'] == 'DYNO':
                ms, recs = parse_dyno(data, e, ch, sc.platform)
                sc.meshes.extend(ms); sc.dyno_records = recs
            elif ch['tag'] == 'LIGT':
                sc.lights = parse_ligt(data, e, ch)
        sc.level_data, sc.level_endian = data, e
    if tin_path:
        tdata, te, _ = load(tin_path)
        tin = parse_tin(tdata, te)
        sc.tin, sc.materials = tin, tin['materials']
        if sc.platform is None: sc.platform = tin['platform']
        if gfx_path and decode_textures:
            gdata, ge, _ = load(gfx_path)
            sc.gfx = gdata
            for t in tin['textures']:
                if t['offset'] == 0xFFFFFFFF or t['offset'] >= len(gdata):
                    # unused slot (offset 0xFFFFFFFF): an empty, transparent image of the listed size
                    w, h = t.get('width') or 1, t.get('height') or 1
                    sc.textures.append(dict(name='tex%02d' % t['index'], rgba=bytes(w * h * 4), width=w, height=h, layout=None, header=t, unused=True))
                    continue
                img, w, h, L = decode_texture(tin['platform'], t, gdata)
                sc.textures.append(dict(name='tex%02d' % t['index'], rgba=img, width=w, height=h, layout=L, header=t))
    if cp2_path:
        cdata, ce, _ = load(cp2_path)
        sc.nodes.append(parse_cp2(cdata, ce))
    for m in sc.meshes:
        m.compute_missing_normals()
        sk = getattr(m, 'skeleton', None)
        if sk is not None and getattr(sk, 'parents', None):
            # the files carry no bone names; recover the Biped names from the skeleton's structure
            from .bonenames import bone_names
            try:
                sk.names = bone_names(m.name, sk.parents, [[w[0][3], w[1][3], w[2][3]] for w in sk.bind_world])
            except Exception:
                pass
    if getattr(sc, 'tin', None) and level_path:
        # the files carry no texture names either; name each texture after what draws it (texnames.py)
        from .texnames import texture_names
        try:
            ld = getattr(sc, 'level_data', None)
            sc.texture_names = texture_names(sc, ld, getattr(sc, 'level_endian', None), sc.chunks if ld is not None else None)
        except Exception:
            sc.texture_names = []
        for t in sc.textures:
            i = t['header']['index']
            if i < len(sc.texture_names):
                t['name'] = sc.texture_names[i]
    return sc
