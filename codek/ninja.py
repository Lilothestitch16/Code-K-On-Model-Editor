"""Sega Ninja (PSP) character packs: FMDX containers holding .uno models, .una node names and .uvr textures.

Used by the K-On! Houkago Live character files (chr_MU_body01.bin ...). Layout summary (little endian):

FMDX container
  'FMDX', u32 size, u32 count, u32 1, ... entries at 0x54 + i*0x90:
      char path[0x80] (NUL terminated, rest is junk), u32 offset, u32 size, 8 bytes
Ninja chunk file (.uno / .una)
  NUIF: u32 nchunks, u32 data_base (0x20), u32 data_size, u32 nof0_offset, u32 nof0_size, u32 1
  Chunks NUTL (texture list), NUOB (object), NUNN (node names), NOF0 (pointer fixups), NFN0, NEND.
  Every pointer is relative to data_base.
NUOB object: f32 centre[3], radius; u32 nmat, pmat, nvtx, pvtx, nprim, pprim, nnode, maxdepth,
  pnode, nmtxpal, nsub, psub, ntex
  material list: (u32 flags, u32 ptr); the material block holds GE state, texture index at +0xBC
  vertex list:   (u32 flags, u32 ptr) -> u32 0x102, u32 GE vertex type, u32 ?, u8 ?, u8 stride,
                 u8 nstrips, u8 ?, ptr strip_lengths, ptr vertices, ptr bone_palette, u32 npalette,
                 u32 nverts, ...   (primitives are GE triangle strips)
  node (0x90):   u32 type, s16 matrix, s16 parent, s16 child, s16 sibling, f32 t[3], s32 rot[3] (BAMS),
                 f32 scale[3], f32 inv_bind[16] (row-vector), f32 centre[3], radius, ...
  sub-object:    u32 type, u32 nsets, ptr sets, u32 ntex, ptr texmap
  mesh set (0x24): f32 centre[3], radius, u32 node, s32 ?, u32 material, u32 vertex_list, u32 prim_list
GE vertex type (sceGuVertexType): tc 0-1, colour 2-4, normal 5-6, position 7-8, weight 9-10,
  weight count 14-16 (count-1). Components are stored weights, uv, colour, normal, position.
UVR texture: 'GBIX' (8), 'UVRT' u32 size, u8 palette format (1 = BGR565), u8 data format
  (low nibble 6 = 4-bit, 8 = 4-bit with a 32-bit palette, 0xA = 8-bit indices; 0x80 = PSP swizzled), u16 0, u16 width, u16 height,
  palette, indices.
"""
import math
import re

# K-On! (Ninja) meshes carry no normals (the game draws them unlit), so they are computed. Spiky hair
# needs a wider crease than the Lyoko models; 135 degrees still keeps the inward copies of two-sided
# hair cards (about 180 degrees away) apart.
NINJA_CREASE_DEG = 135.0
import struct

from .formats import Mesh, Scene
from . import skin as SK

SCALE = 0.01          # model units are centimetres


def is_fmdx(data):
    return data[:4] == b'FMDX'


def fmdx_entries(data):
    n = struct.unpack_from('<I', data, 8)[0]
    out = []
    for i in range(n):
        b = 0x54 + i * 0x90
        path = data[b:b + 0x80].split(b'\0', 1)[0].decode('latin1')
        off, size = struct.unpack_from('<2I', data, b + 0x80)
        out.append(dict(path=path, name=path.split('/')[-1], offset=off, size=size, data=data[off:off + size]))
    return out


class NinjaFile:
    def __init__(self, data):
        self.d = data
        self.base = struct.unpack_from('<I', data, 0x0C)[0]
        self.chunks = {}
        o = 0
        while o + 8 <= len(data):
            tag = data[o:o + 4].decode('latin1'); size = struct.unpack_from('<I', data, o + 4)[0]
            self.chunks[tag] = o
            if tag == 'NEND':
                break
            o += 8 + size

    def u32(self, p): return struct.unpack_from('<I', self.d, self.base + p)[0]
    def s32(self, p): return struct.unpack_from('<i', self.d, self.base + p)[0]
    def u16(self, p): return struct.unpack_from('<H', self.d, self.base + p)[0]
    def s16(self, p): return struct.unpack_from('<h', self.d, self.base + p)[0]
    def f32(self, p, n=1):
        v = struct.unpack_from('<%df' % n, self.d, self.base + p)
        return v if n > 1 else v[0]
    def cstr(self, p): return self.d[self.base + p:].split(b'\0', 1)[0].decode('latin1')
    def chunk_ptr(self, tag): return self.u32(self.chunks[tag] + 8 - self.base)


# ----------------------------------------------------------------------------------- textures
def _unswizzle(data, w, h, bpp):
    rowb = w * bpp // 8
    if rowb < 16:
        return data
    out = bytearray(len(data)); i = 0
    for by in range(0, h, 8):
        for bx in range(0, rowb, 16):
            for y in range(8):
                o = (by + y) * rowb + bx
                if by + y < h:
                    out[o:o + 16] = data[i:i + 16]
                i += 16
    return bytes(out)


def _col(fmt, c):
    if fmt == 0:      # 5551
        return ((c & 31) * 255 // 31, ((c >> 5) & 31) * 255 // 31, ((c >> 10) & 31) * 255 // 31, 255 if c & 0x8000 else 0)
    if fmt == 2:      # 4444
        return ((c & 15) * 17, ((c >> 4) & 15) * 17, ((c >> 8) & 15) * 17, ((c >> 12) & 15) * 17)
    return ((c & 31) * 255 // 31, ((c >> 5) & 63) * 255 // 63, ((c >> 11) & 31) * 255 // 31, 255)   # 1 = BGR565


def decode_uvr(b):
    """Returns (rgba bytes, width, height, info)."""
    o = b.find(b'UVRT')
    if o < 0:
        raise ValueError('not a UVR texture')
    pf, df = b[o + 8], b[o + 9]
    w, h = struct.unpack_from('<HH', b, o + 12)
    bits = 4 if (df & 0x0F) in (6, 8) else 8      # 6: 4-bit / 16-bit palette, 8: 4-bit / 32-bit palette, A: 8-bit
    n = 1 << bits
    p = o + 16
    if pf == 3:
        pal = [tuple(b[p + 4 * i:p + 4 * i + 4]) for i in range(n)]; p += 4 * n
    else:
        pal = [_col(pf, struct.unpack_from('<H', b, p + 2 * i)[0]) for i in range(n)]; p += 2 * n
    data = b[p:p + w * h * bits // 8]
    if df & 0x80:
        data = _unswizzle(data, w, h, bits)
    out = bytearray(w * h * 4)
    for i in range(w * h):
        v = (data[i >> 1] >> ((i & 1) * 4)) & 15 if bits == 4 else data[i]
        out[i * 4:i * 4 + 4] = bytes(pal[v])
    return bytes(out), w, h, dict(palette_format=pf, data_format=df, bits=bits, swizzled=bool(df & 0x80))


def _uvr_info(b, off=0):
    o = b.find(b'UVRT', off)
    pf, df = b[o + 8], b[o + 9]
    w, h = struct.unpack_from('<HH', b, o + 12)
    bits = 4 if (df & 0x0F) in (6, 8) else 8
    return dict(o=o, pf=pf, df=df, w=w, h=h, bits=bits, n=1 << bits, pal=o + 16,
                data=o + 16 + (4 if pf == 3 else 2) * (1 << bits), swz=bool(df & 0x80))


def _swizzle(data, w, h, bpp):
    rowb = w * bpp // 8
    if rowb < 16:
        return data
    out = bytearray(len(data)); i = 0
    for by in range(0, h, 8):
        for bx in range(0, rowb, 16):
            for y in range(8):
                o = (by + y) * rowb + bx
                if by + y < h:
                    out[i:i + 16] = data[o:o + 16]
                i += 16
    return bytes(out)


def _enc_col(pf, p):
    r, g, b, a = p
    if pf == 0:
        return round(r * 31 / 255) | round(g * 31 / 255) << 5 | round(b * 31 / 255) << 10 | (0x8000 if a >= 128 else 0)
    if pf == 2:
        return round(r / 17) | round(g / 17) << 4 | round(b / 17) << 8 | round(a / 17) << 12
    return round(r * 31 / 255) | round(g * 63 / 255) << 5 | round(b * 31 / 255) << 11


def encode_uvr(b, rgba):
    """Re-encode a UVR texture in place (same size, palette format and bit depth) from RGBA bytes.
    Images with no more colours than the palette keep them exactly; others go through median cut."""
    I = _uvr_info(b); b = bytearray(b); N = I['w'] * I['h']
    px = [tuple(rgba[i * 4:i * 4 + 4]) for i in range(N)]
    uniq = {}
    for p in px:
        uniq[p] = uniq.get(p, 0) + 1
    if len(uniq) <= I['n']:
        pal = list(uniq)
    else:
        boxes = [list(uniq.items())]
        while len(boxes) < I['n']:
            best = None
            for k, bx in enumerate(boxes):
                if len(bx) < 2:
                    continue
                for c in range(4):
                    rng = max(p[c] for p, _ in bx) - min(p[c] for p, _ in bx)
                    if best is None or rng > best[0]:
                        best = (rng, k, c)
            if best is None or best[0] == 0:
                break
            _, k, c = best
            bx = sorted(boxes[k], key=lambda x: x[0][c]); tot = sum(n for _, n in bx); acc = 0; m = 1
            for m in range(1, len(bx)):
                acc += bx[m - 1][1]
                if acc >= tot / 2:
                    break
            boxes[k:k + 1] = [bx[:m], bx[m:]]
        pal = [tuple(round(sum(p[c] * n for p, n in bx) / sum(n for _, n in bx)) for c in range(4)) for bx in boxes]
    pal += [(0, 0, 0, 255)] * (I['n'] - len(pal))
    for i, p in enumerate(pal):
        if I['pf'] == 3:
            b[I['pal'] + 4 * i:I['pal'] + 4 * i + 4] = bytes(p)
        else:
            struct.pack_into('<H', b, I['pal'] + 2 * i, _enc_col(I['pf'], p))
    dec = [p if I['pf'] == 3 else _col(I['pf'], _enc_col(I['pf'], p)) for p in pal]
    if I['pf'] == 0:
        dec = [(p[0], p[1], p[2], 255 if p[3] >= 128 else 0) for p in dec]
    if I['pf'] == 2:
        dec = list(pal)
    cache = {}; idx = bytearray(N * I['bits'] // 8)
    for i, p in enumerate(px):
        k = cache.get(p)
        if k is None:
            k = min(range(len(dec)), key=lambda j: sum((p[c] - dec[j][c]) ** 2 for c in range(4))); cache[p] = k
        if I['bits'] == 4:
            idx[i >> 1] |= k << ((i & 1) * 4)
        else:
            idx[i] = k
    data = _swizzle(bytes(idx), I['w'], I['h'], I['bits']) if I['swz'] else bytes(idx)
    b[I['data']:I['data'] + len(data)] = data
    return bytes(b)


def replace_texture(pack, name, rgba):
    """Return a new FMDX pack with every copy of texture `name` (file name, with or without .uvr) re-encoded."""
    out = bytearray(pack); hit = 0
    key = name.lower() if name.lower().endswith('.uvr') else name.lower() + '.uvr'
    for e in fmdx_entries(pack):
        if e['name'].lower() == key:
            enc = encode_uvr(e['data'], rgba)
            out[e['offset']:e['offset'] + e['size']] = enc; hit += 1
    if not hit:
        raise KeyError('texture %s not in pack' % name)
    return bytes(out), hit


# ----------------------------------------------------------------------------------- names
def parse_una(data):
    nf = NinjaFile(data)
    h = nf.chunk_ptr('NUNN')
    n, p = nf.u32(h + 4), nf.u32(h + 8)
    names = {}
    for i in range(n):
        names[nf.u32(p + 8 * i)] = nf.cstr(nf.u32(p + 8 * i + 4))
    return [names.get(i, 'node%02d' % i) for i in range(n)]


# ----------------------------------------------------------------------------------- vertices
def _ge_layout(vt):
    tc, col, nrm, pos = vt & 3, (vt >> 2) & 7, (vt >> 5) & 3, (vt >> 7) & 3
    wt, wc = (vt >> 9) & 3, ((vt >> 14) & 7) + 1
    size = {1: 1, 2: 2, 3: 4}
    csz = {4: 2, 5: 2, 6: 2, 7: 4}
    fields = []; off = 0; align = 1

    def add(name, n, s):
        nonlocal off, align
        off = (off + s - 1) // s * s
        fields.append((name, off, n, s)); off += n * s; align = max(align, s)
    if wt:
        add('w', wc, size[wt])
    if tc:
        add('uv', 2, size[tc])
    if col:
        add('c', 1, csz.get(col, 2))
    if nrm:
        add('n', 3, size[nrm])
    if pos:
        add('p', 3, size[pos])
    stride = (off + align - 1) // align * align
    return dict(fields=fields, stride=stride, tc=tc, nrm=nrm, pos=pos, wt=wt, col=col)


def _read(nf, p, n, s, kind):
    fmt = {('f', 4): 'f', ('s', 1): 'b', ('s', 2): 'h', ('u', 1): 'B', ('u', 2): 'H'}
    if s == 4:
        return nf.f32(p, n) if n > 1 else (nf.f32(p),)
    return struct.unpack_from('<%d%s' % (n, fmt[(kind, s)]), nf.d, nf.base + p)


def _vertex(nf, p, L):
    v = {}
    for name, off, n, s in L['fields']:
        q = p + off
        if name == 'w':
            raw = _read(nf, q, n, s, 'u')
            v['w'] = [x / (128.0 if s == 1 else 32768.0) if s < 4 else x for x in raw]
        elif name == 'uv':
            raw = _read(nf, q, 2, s, 'u')
            v['uv'] = tuple(x / (128.0 if s == 1 else 32768.0) if s < 4 else x for x in raw)
        elif name == 'n':
            raw = _read(nf, q, 3, s, 's')
            v['n'] = tuple(x / (127.0 if s == 1 else 32767.0) if s < 4 else x for x in raw)
        elif name == 'p':
            raw = _read(nf, q, 3, s, 's')
            v['p'] = tuple(x / (127.0 if s == 1 else 32767.0) if s < 4 else x for x in raw)
        elif name == 'c':
            if s == 4:
                v['c'] = tuple(nf.d[nf.base + q:nf.base + q + 4])
            else:
                v['c'] = _col({4: 1, 5: 0, 6: 2}.get(L['col'], 1), nf.u16(q))
    return v


# ----------------------------------------------------------------------------------- models
def _row_to_col(m):
    """Ninja stores row-vector 4x4 matrices (translation in the last row); return column-vector 4x4."""
    return [[m[0], m[4], m[8], m[12]], [m[1], m[5], m[9], m[13]], [m[2], m[6], m[10], m[14]], [0.0, 0.0, 0.0, 1.0]]


def parse_uno(data, name, node_names=None):
    """Return (Mesh, texture names) for one .uno model."""
    nf = NinjaFile(data)
    tl = nf.chunk_ptr('NUTL')
    tex_names = [nf.cstr(nf.u32(nf.u32(tl + 4) + 20 * i + 4)) for i in range(nf.u32(tl))]
    ob = nf.chunk_ptr('NUOB')
    nmat, pmat, nvl, pvl, npl, ppl, nnode, depth, pnode, npal, nsub, psub, ntex = \
        (nf.u32(ob + 16 + 4 * k) for k in range(13))
    # nodes and skeleton
    nodes = []
    for i in range(nnode):
        p = pnode + 0x90 * i
        nodes.append(dict(matrix=nf.s16(p + 4), parent=nf.s16(p + 6), t=nf.f32(p + 0x0C, 3),
                          rot=tuple(nf.s32(p + 0x18 + 4 * k) for k in range(3)), scale=nf.f32(p + 0x24, 3),
                          inv=nf.f32(p + 0x30, 16)))
    names = list(node_names or [])
    names += ['node%02d' % i for i in range(len(names), nnode)]
    parents = [n['parent'] if 0 <= n['parent'] < nnode else -1 for n in nodes]
    bind_world = [SK.minv(_row_to_col(n['inv'])) for n in nodes]
    bind_local = [bind_world[b] if parents[b] < 0 else SK.mmul(SK.minv(bind_world[parents[b]]), bind_world[b])
                  for b in range(nnode)]
    sk = SK.Skeleton(parents, [tuple(L[i][3] for i in range(3)) for L in bind_local])
    sk.names = [names[i] for i in range(nnode)]
    sk.bind_local, sk.bind_world = bind_local, bind_world
    sk.bind_residual = dict(median=0.0, max=0.0, pairs=0)
    sk.tposed = False; sk.root_from_clip = False
    mtx_to_node = {}
    for i, n in enumerate(nodes):
        if n['matrix'] >= 0:
            mtx_to_node.setdefault(n['matrix'], i)
    # materials -> texture slot
    sub_tex = []
    if nsub:
        nt, pt = nf.u32(psub + 12), nf.u32(psub + 16)
        sub_tex = [nf.u32(pt + 4 * k) for k in range(nt)]
    mat_tex = []
    for i in range(nmat):
        mp = nf.u32(pmat + 8 * i + 4)
        t = nf.u32(mp + 0xBC)
        mat_tex.append(sub_tex[t] if t < len(sub_tex) else t)
    # vertex lists
    vlists = []
    for i in range(nvl):
        vp = nf.u32(pvl + 8 * i + 4)
        vtype = nf.u32(vp + 4)
        nstrip = nf.d[nf.base + vp + 14]
        pstrips, pdata, ppal, npl_, nverts = nf.u32(vp + 16), nf.u32(vp + 20), nf.u32(vp + 24), nf.u32(vp + 28), nf.u32(vp + 32)
        L = _ge_layout(vtype)
        stride = nf.d[nf.base + vp + 13] or L['stride']
        strips = [nf.u32(pstrips + 4 * k) for k in range(nstrip)] or [nverts]
        pal = [nf.u32(ppal + 4 * k) for k in range(npl_)]
        verts = [_vertex(nf, pdata + stride * k, L) for k in range(nverts)]
        vlists.append(dict(vtype=vtype, strips=strips, pal=pal, verts=verts))
    # mesh sets
    sets = []
    for s in range(nsub):
        so = psub + 20 * s
        n, ps = nf.u32(so + 4), nf.u32(so + 8)
        for k in range(n):
            p = ps + 0x24 * k
            sets.append(dict(node=nf.u32(p + 16), material=nf.u32(p + 24), vlist=nf.u32(p + 28)))
    m = Mesh(name, 'dynamic'); m.source = 'ninja-uno'; m.scale = SCALE
    m.skeleton = sk; m.skin_weights = []; m.skin_verts = None
    for st in sets:
        vl = vlists[st['vlist']]
        base = len(m.positions)
        node_of = [mtx_to_node.get(x, x if x < nnode else 0) for x in vl['pal']]
        for v in vl['verts']:
            u, vv = v.get('uv', (0.0, 0.0))
            m.add_vertex(v.get('p', (0, 0, 0)), (u, vv - 1.0), v.get('c', (255, 255, 255, 255)))
            ws = v.get('w')
            if ws and node_of:
                pairs = [(node_of[k], w) for k, w in enumerate(ws) if w > 0 and k < len(node_of)]
                tot = sum(w for _, w in pairs) or 1.0
                pairs = sorted(((b, w / tot) for b, w in pairs), key=lambda x: -x[1])[:4]
            else:
                pairs = [(st['node'] if st['node'] < nnode else 0, 1.0)]
            m.skin_weights.append(pairs or [(0, 1.0)])
        o = base
        for count in vl['strips']:
            for k in range(count - 2):
                a, b, c = o + k, o + k + 1, o + k + 2
                if len({m.positions[a], m.positions[b], m.positions[c]}) < 3:
                    continue                                     # degenerate stitch
                # GE strips alternate winding; Ninja fronts are CCW, the toolkit stores CW (GX) fronts
                tri = (a, c, b) if k % 2 == 0 else (a, b, c)
                m.tris.append(tri + (st['material'],))
            o += count
        m.meta.setdefault('tri_node', []).extend([st['node']] * (len(m.tris) - len(m.meta.get('tri_node', []))))
    m.meta['textures'] = tex_names
    m.meta['material_texture'] = mat_tex
    return m


def load_fmdx(path, decode_textures=True, merge=True):
    """Load one FMDX pack, or several (a list): e.g. a body pack plus a hair pack make one character."""
    paths = [path] if isinstance(path, str) else list(path)
    sc = Scene(); sc.platform = 6
    sc.name = '_'.join(p.replace('\\', '/').split('/')[-1].rsplit('.', 1)[0] for p in paths)
    sc.fmdx = []; tex_index = {}
    for path in paths:
        data = open(path, 'rb').read()
        ents = fmdx_entries(data)
        sc.fmdx += ents; sc.notes.append('Sega Ninja FMDX pack %s (%d files)' % (path, len(ents)))
        by_dir = {}
        for e in ents:
            by_dir.setdefault(e['path'].rsplit('/', 1)[0], []).append(e)
        for e in ents:
            if e['name'].lower().endswith('.uvr') and e['name'] not in tex_index:
                tex_index[e['name']] = len(sc.textures)
                if decode_textures:
                    rgba, w, h, info = decode_uvr(e['data'])
                else:
                    rgba, w, h, info = None, 0, 0, {}
                sc.textures.append(dict(name=e['name'].rsplit('.', 1)[0], rgba=rgba, width=w, height=h, layout='linear', header=info,
                                        source=e['path']))
        for e in ents:
            if not e['name'].lower().endswith('.uno'):
                continue
            d = e['path'].rsplit('/', 1)[0]
            una = [x for x in by_dir.get(d, []) if x['name'].lower().endswith('.una')]
            names = parse_una(una[0]['data']) if una else None
            m = parse_uno(e['data'], e['name'].rsplit('.', 1)[0], names)
            remap = {}                                   # scene-wide materials: one per (model, material)
            for mi, t in enumerate(m.meta['material_texture']):
                tn = m.meta['textures'][t] if t < len(m.meta['textures']) else None
                remap[mi] = len(sc.materials)
                sc.materials.append(dict(texture=tex_index.get(tn, -1), name='%s_mat%d' % (m.name, mi)))
            m.tris = [(a, b, c, remap.get(mt, mt)) for a, b, c, mt in m.tris]
            m.meta['path'] = e['path']; m.meta['pack'] = path
            sc.meshes.append(m)
    for m in sc.meshes:
        m.meta['tri_group'] = _tri_groups(m)
    if merge:
        merge_parts(sc)
    split_expressions(sc)
    for m in sc.meshes:
        m.CREASE_DEG = NINJA_CREASE_DEG; m.compute_missing_normals()
    return sc


# Faces carry every expression at once; the game shows one by animating node visibility. The default look is
# the plain `face` (plus eyes, teeth, `face_parts` and the `face_OL` shell). The others become separate meshes
# on the same rig, hidden by default in the editor and the 3ds Max importer.
EXPRESSIONS = (('smile_face', 'smile'), ('failure_face', 'failure'), ('hi_face', 'blush'))
NEUTRAL = 'face'                      # the default face (+ its open eyes R_eye*/L_eye*) gets its own visible mesh so it can be swapped


def _tri_groups(m):
    if 'tri_group' in m.meta and len(m.meta['tri_group']) == len(m.tris):
        return list(m.meta['tri_group'])
    sk = m.skeleton; names = sk.names; out = []
    tn = m.meta.get('tri_node', [])
    for i in range(len(m.tris)):
        n = tn[i] if i < len(tn) else -1
        label = 'outline' if 0 <= n < len(names) and names[n].endswith('_OL') else ('face' if 0 <= n < len(names) and (names[n] == NEUTRAL or re.match(r'[RL]_eye', names[n])) else '')
        while not label and 0 <= n < len(names):      # first expression node among the ancestors
            hit = [lab for node, lab in EXPRESSIONS if names[n] == node]
            if hit:
                label = hit[0]; break
            n = sk.parents[n]
        out.append(label)
    return out


def _sub_mesh(m, keep, name):
    used = sorted({i for t, k in zip(m.tris, keep) if k for i in t[:3]})
    idx = {o: n for n, o in enumerate(used)}
    out = Mesh(name, m.kind); out.source = m.source; out.scale = m.scale; out.space = m.space
    out.skeleton = m.skeleton; out.skin_verts = None; out.clips = m.clips
    out.positions = [m.positions[i] for i in used]; out.uvs = [m.uvs[i] for i in used]
    out.colors = [m.colors[i] for i in used]; out.normals = [m.normals[i] for i in used]
    out.skin_weights = [m.skin_weights[i] for i in used]
    out.tris = [(idx[a], idx[b], idx[c], mt) for (a, b, c, mt), k in zip(m.tris, keep) if k]
    out.meta = dict(m.meta); out.meta['tri_group'] = [g for g, k in zip(m.meta['tri_group'], keep) if k]
    out.meta['tri_node'] = [g for g, k in zip(m.meta.get('tri_node', []), keep) if k]
    out.meta['vertex_map'] = [m.meta.get('vertex_map', list(range(len(m.positions))))[i] for i in used]
    return out


def split_expressions(sc):
    """Alternate expressions -> hidden meshes; `*_OL` outline hulls (inward-facing copies 0.16 cm outside
    the face, drawn with back-face culling so only the dark rim shows) -> a visible single-sided mesh."""
    out = []
    for m in sc.meshes:
        groups = m.meta.get('tri_group') or [''] * len(m.tris)
        labels = [lab for lab in ['face', 'outline'] + [lab for _, lab in EXPRESSIONS] if lab in groups]
        if not labels:
            out.append(m); continue
        base = _sub_mesh(m, [g == '' for g in groups], m.name)
        base.meta['parts'] = m.meta.get('parts')
        out.append(base)
        for lab in labels:
            x = _sub_mesh(m, [g == lab for g in groups], '%s_%s' % (m.name, lab))
            if lab == 'outline':
                remap = {}
                for mt in sorted({t[3] for t in x.tris}):
                    remap[mt] = len(sc.materials)
                    sc.materials.append(dict(sc.materials[mt], name=sc.materials[mt].get('name', 'mat%d' % mt) + '_outline', single_sided=True))
                x.tris = [(a, b, c, remap[mt]) for a, b, c, mt in x.tris]
                x.meta['outline'] = True
            elif lab != 'face':
                x.meta['expression'] = lab; x.meta['hidden'] = True
            else:
                x.meta['expression'] = 'neutral'
            out.append(x)
    sc.meshes[:] = out


def merge_parts(sc):
    """Hands and hair ship as separate models with their own rigs, but share bones (wrists, head;
    identical bind matrices) with the body. Fold them into the body model and rig by bone name so one
    skeleton drives the whole character; bones the body lacks (fingers) are re-parented under it."""
    if not sc.meshes:
        return
    # base = the model with the fullest skeleton (the body; a hair pack's head rig when no body is loaded)
    body = max(sc.meshes, key=lambda m: (len(m.skeleton.parents), 'body' in m.name.lower()))
    if len(body.skeleton.parents) < 50:
        return
    sk = body.skeleton
    for part in [m for m in sc.meshes if m is not body]:
        psk = part.skeleton
        index = {n: i for i, n in enumerate(sk.names)}
        if not any(n in index for n in psk.names):
            continue
        used = {b for ws in part.skin_weights for b, _ in ws}
        keep = set()
        for b in used:                                   # every used bone and its ancestors up to a shared bone
            while b >= 0 and psk.names[b] not in index:
                keep.add(b); b = psk.parents[b]
        remap = {}
        for b in range(len(psk.parents)):                # parents come before children in Ninja node order
            n = psk.names[b]
            if n in index:
                remap[b] = index[n]
            elif b in keep:
                p = psk.parents[b]
                newp = remap.get(p, -1)
                remap[b] = len(sk.parents)
                sk.parents.append(newp); sk.names.append(n)
                sk.bind_world.append(psk.bind_world[b])
                sk.bind_local.append(psk.bind_world[b] if newp < 0 else SK.mmul(SK.minv(sk.bind_world[newp]), psk.bind_world[b]))
                sk.offsets.append(tuple(sk.bind_local[-1][i][3] for i in range(3)))
                sk.lengths.append(math.sqrt(sum(c * c for c in sk.offsets[-1])))
        base = len(body.positions)
        body.positions += part.positions; body.uvs += part.uvs; body.colors += part.colors; body.normals += part.normals
        groups = _tri_groups(body) + _tri_groups(part)
        body.tris += [(a + base, b + base, c + base, mt) for a, b, c, mt in part.tris]
        body.meta['tri_group'] = groups
        body.skin_weights += [[(remap.get(b, 0), w) for b, w in ws] for ws in part.skin_weights]
        body.meta.setdefault('parts', []).append(part.name)
        if 'body' not in body.name.lower() and '_face' in (body.name + ' ' + part.name).lower():
            body.meta.setdefault('original_name', body.name)
            body.name = '_'.join(body.name.split('_')[:2]) + '_head'      # face + hair -> C03_MU_head
        body.meta['textures'] = body.meta['textures'] + [t for t in part.meta['textures'] if t not in body.meta['textures']]
        sc.meshes.remove(part)
