"""Independent BRRES (MDL0 v9 / TEX0 v1) reader used to check the editor's exporter.
Reads every structure the way NW4R does (dictionary lookups through the Patricia tree), decodes the
display lists with their matrix loads and rebuilds model-space vertices."""
import struct, sys, json
import numpy as np

class R:
    def __init__(s, b): s.b = b
    def u8(s, o): return s.b[o]
    def u16(s, o): return struct.unpack_from('>H', s.b, o)[0]
    def s16(s, o): return struct.unpack_from('>h', s.b, o)[0]
    def u32(s, o): return struct.unpack_from('>I', s.b, o)[0]
    def s32(s, o): return struct.unpack_from('>i', s.b, o)[0]
    def f32(s, o): return struct.unpack_from('>f', s.b, o)[0]
    def name(s, base, off_field):
        off = s.s32(off_field)
        if off == 0: return ''
        p = base + off; n = s.u32(p - 4)
        assert n < 512, 'bad name length'
        st = s.b[p:p + n].decode('ascii'); assert s.b[p + n] == 0, 'name not terminated'
        return st

def dic(r, at):
    size, n = r.u32(at), r.u32(at + 4)
    assert size == 8 + 16 * (n + 1), 'group size'
    E = []
    for i in range(n + 1):
        e = at + 8 + 16 * i
        E.append(dict(id=r.u16(e), left=r.u16(e + 4), right=r.u16(e + 6), name=r.name(at, e + 8) if i else '', data=at + r.s32(e + 12) if i else None))
    names_ = [e['name'] for e in E[1:]]; assert len(set(names_)) == len(names_), 'duplicate names in a dictionary'
    # every entry must be found by the NW4R lookup (walk while the bit index decreases)
    for e in E[1:]:
        nm = e['name'].encode('ascii')
        prev, cur = E[0], E[E[0]['left']]
        while cur['id'] < prev['id']:
            prev = cur
            k = cur['id'] >> 3
            bit = (nm[k] >> (cur['id'] & 7)) & 1 if k < len(nm) else 0
            cur = E[cur['right']] if bit else E[cur['left']]
        assert cur['name'] == e['name'], 'dictionary lookup of %r found %r' % (e['name'], cur['name'])
    return {e['name']: e['data'] for e in E[1:]}, [e['name'] for e in E[1:]]

def m34(r, o): return np.array([r.f32(o + 4 * i) for i in range(12)] + [0, 0, 0, 1]).reshape(4, 4)

def read(path):
    b = open(path, 'rb').read(); r = R(b)
    assert b[:4] == b'bres' and r.u16(4) == 0xFEFF and r.u32(8) == len(b), 'bres header'
    root = r.u16(12); assert b[root:root + 4] == b'root'
    folders, _ = dic(r, root + 8)
    out = dict(models={}, textures={})
    tg = folders.get('Textures(NW4R)')
    if tg:
        tex, _ = dic(r, tg)
        for nm, at in tex.items():
            assert b[at:at + 4] == b'TEX0' and r.u32(at + 8) == 1 and r.s32(at + 12) == -at
            assert r.name(at, at + 0x14) == nm
            w, h, fmt = r.u16(at + 0x1C), r.u16(at + 0x1E), r.u32(at + 0x20)
            assert fmt == 6
            d = at + r.u32(at + 0x10); W, H = (w + 3) & ~3, (h + 3) & ~3
            img = np.zeros((H, W, 4), np.uint8); o = d
            for ty in range(0, H, 4):
                for tx in range(0, W, 4):
                    blk = b[o:o + 64]; o += 64
                    for k in range(16):
                        y, x = ty + k // 4, tx + k % 4
                        img[y, x] = (blk[2 * k + 1], blk[32 + 2 * k], blk[33 + 2 * k], blk[2 * k])
            out['textures'][nm] = img[:h, :w]
    mg, _ = dic(r, folders['3DModels(NW4R)'])
    for mname, m in mg.items():
        assert b[m:m + 4] == b'MDL0' and r.u32(m + 8) == 9 and r.s32(m + 12) == -m
        assert r.name(m, m + 0x3C) == mname
        props = m + 0x40; assert r.u32(props) == 0x40 and r.s32(props + 4) == -0x40
        nnodes = r.u32(props + 0x1C); nt = props + r.u32(props + 0x24)
        assert r.u32(nt) == nnodes
        node_bone = [r.s32(nt + 4 + 4 * i) for i in range(nnodes)]
        sec = [r.u32(m + 0x10 + 4 * i) for i in range(11)]
        G = [dic(r, m + o) if o else ({}, []) for o in sec]
        # bones
        bones = []
        for nm in G[1][1]:
            at = G[1][0][nm]
            assert r.u32(at) == 0xD0 and r.s32(at + 4) == m - at and r.name(at, at + 8) == nm
            par = r.s32(at + 0x5C)
            bones.append(dict(name=nm, index=r.u32(at + 12), node=r.u32(at + 16), at=at, parent_at=at + par if par else None,
                              world=m34(r, at + 0x70), inv=m34(r, at + 0xA0),
                              srt=[r.f32(at + 0x20 + 4 * i) for i in range(9)]))
        byat = {x['at']: i for i, x in enumerate(bones)}
        for x in bones:
            x['parent'] = byat[x['parent_at']] if x['parent_at'] else -1
            assert np.allclose(x['world'] @ x['inv'], np.eye(4), atol=1e-3), 'bone inverse'
            # local SRT (Euler XYZ degrees, matrix = T Rz Ry Rx) composes to the world matrix
            rx, ry, rz = np.radians(x['srt'][3:6]); t = x['srt'][6:9]
            Rx = np.array([[1, 0, 0], [0, np.cos(rx), -np.sin(rx)], [0, np.sin(rx), np.cos(rx)]])
            Ry = np.array([[np.cos(ry), 0, np.sin(ry)], [0, 1, 0], [-np.sin(ry), 0, np.cos(ry)]])
            Rz = np.array([[np.cos(rz), -np.sin(rz), 0], [np.sin(rz), np.cos(rz), 0], [0, 0, 1]])
            L = np.eye(4); L[:3, :3] = Rz @ Ry @ Rx; L[:3, 3] = t
            Wp = bones[x['parent']]['world'] if x['parent'] >= 0 else np.eye(4)
            x['srt_err'] = float(np.abs(Wp @ L - x['world']).max())
        # definitions
        defs = {}
        for nm, at in G[0][0].items():
            o = at; L = []
            while True:
                c = r.u8(o)
                if c == 1: break
                if c == 2: L.append(('tree', r.u16(o + 1), r.u16(o + 3))); o += 5
                elif c == 5: L.append(('evp', r.u16(o + 1), r.u16(o + 3))); o += 5
                elif c == 3:
                    nid, k = r.u16(o + 1), r.u8(o + 3); ws = [(r.u16(o + 4 + 6 * j), r.f32(o + 6 + 6 * j)) for j in range(k)]
                    L.append(('mix', nid, ws)); o += 4 + 6 * k
                elif c == 4: L.append(('draw', r.u16(o + 1), r.u16(o + 3), r.u16(o + 5), r.u8(o + 7))); o += 8
                else: raise AssertionError('definition command %d' % c)
            defs[nm] = L
        node_mtx = {}
        for i, nb_ in enumerate(node_bone):
            if nb_ >= 0: node_mtx[i] = bones[nb_]['world']
        for e in defs.get('NodeMix', []):
            if e[0] == 'mix':
                M = np.zeros((4, 4))
                for nid, wgt in e[2]: M += wgt * (bones[node_bone[nid]]['world'] @ bones[node_bone[nid]]['inv'])
                node_mtx[e[1]] = M
        def arr(gi, nm, kind):
            at = G[gi][0][nm]; assert r.s32(at + 4) == m - at and r.name(at, at + 12) == nm
            d = at + r.u32(at + 8); cnt = r.u16(at + 0x1E)
            if kind == 'clr':
                assert r.u32(at + 0x18) == 5
                return np.array([[b[d + 4 * i + k] for k in range(4)] for i in range(cnt)])
            comp, fmt, stride = r.u32(at + 0x14), r.u32(at + 0x18), r.u8(at + 0x1D)
            assert fmt == 4
            n = stride // 4
            return np.array([[r.f32(d + stride * i + 4 * k) for k in range(n)] for i in range(cnt)])
        # materials / shaders
        mats = []
        for nm in G[6][1]:
            at = G[6][0][nm]; assert r.name(at, at + 8) == nm and r.s32(at + 4) == m - at
            shader = at + r.s32(at + 0x28); assert r.u32(shader) == 0x200
            nt_ = r.u32(at + 0x2C); ref = r.u32(at + 0x30); dl = at + r.u32(at + 0x38)
            assert dl % 32 == 0 and b[dl] == 0x61 and b[dl + 1] == 0xF3, 'material display list'
            tex = r.name(at + ref, at + ref) if nt_ else None
            mats.append(dict(name=nm, tex=tex, cull=r.u32(at + 0x18), xlu=r.u32(at + 0x10) >> 31))
        if G[9][1]:
            for tn in G[9][1]:
                at = G[9][0][tn]; n = r.u32(at)
                for k in range(n):
                    mat_at = at + r.s32(at + 4 + 8 * k); lay = at + r.s32(at + 8 + 8 * k)
                    assert r.name(lay, lay) == tn and r.name(mat_at, mat_at + 8) in G[6][1], 'texture link'
        # objects
        objs = []
        for nm in G[8][1]:
            at = G[8][0][nm]; assert r.name(at, at + 0x38) == nm
            single = r.s32(at + 8); lo = r.u32(at + 0x0C)
            dec = at + 0x18 + r.u32(at + 0x20); data = at + 0x24 + r.u32(at + 0x2C); dlen = r.u32(at + 0x24)
            assert data % 32 == 0 and dec % 32 == 0
            assert b[dec + 10] == 0x08 and b[dec + 11] == 0x50 and r.u32(dec + 12) == lo
            vi, ni, ci, ui = r.s16(at + 0x48), r.s16(at + 0x4A), r.s16(at + 0x4C), r.s16(at + 0x50)
            P = arr(2, G[2][1][vi], 'pos'); N = arr(3, G[3][1][ni], 'nrm'); C = arr(4, G[4][1][ci], 'clr'); UV = arr(5, G[5][1][ui], 'uv')
            wt = lo & 1
            slots = {}; o = data; end = data + dlen; outP = []; outN = []; outUV = []; outC = []; tris = 0
            while o < end:
                c = b[o]
                if c == 0: o += 1; continue
                if c in (0x20, 0x28):
                    nid, a = r.u16(o + 1), r.u16(o + 3) & 0xFFF
                    if c == 0x20: assert a % 12 == 0; slots[a // 12 * 3] = nid
                    o += 5; continue
                assert c == 0x90, 'draw command %02x' % c
                cnt = r.u16(o + 1); o += 3
                for k in range(cnt):
                    if wt: s_ = b[o]; o += 1; M = node_mtx[slots[s_]]
                    else: M = node_mtx[single]
                    pi, ni_, ci_, ui_ = r.u16(o), r.u16(o + 2), r.u16(o + 4), r.u16(o + 6); o += 8
                    p = M @ np.append(P[pi], 1); n = M[:3, :3] @ N[ni_]
                    outP.append(p[:3]); outN.append(n / (np.linalg.norm(n) or 1)); outUV.append(UV[ui_]); outC.append(C[ci_])
                tris += cnt // 3
            assert tris == r.u32(at + 0x44) and tris * 3 == r.u32(at + 0x40)
            objs.append(dict(name=nm, P=np.array(outP), N=np.array(outN), UV=np.array(outUV), C=np.array(outC), weighted=bool(wt)))
        out['models'][mname] = dict(bones=bones, defs=defs, mats=mats, objs=objs, nodes=node_bone)
    return out

def read_chr0(path):
    b = open(path, 'rb').read(); r = R(b)
    folders, _ = dic(r, r.u16(12) + 8)
    out = {}
    if 'AnmChr(NW4R)' not in folders: return out
    cg, _ = dic(r, folders['AnmChr(NW4R)'])
    for an, at in cg.items():
        assert b[at:at + 4] == b'CHR0' and r.u32(at + 8) == 4 and r.s32(at + 12) == -at and r.name(at, at + 0x14) == an
        nf, ne, loop = r.u16(at + 0x1C), r.u16(at + 0x1E), r.u32(at + 0x20)
        ents, order = dic(r, at + r.u32(at + 0x10)); assert len(order) == ne
        tracks = {}
        for bn in order:
            e = ents[bn]; assert r.name(e, e) == bn
            code = r.u32(e + 4); assert code & 1
            assert not (code >> 22) & 1, 'scale track'
            o = e + 8; vals = []
            rfmt, tfmt = (code >> 27) & 7, (code >> 30) & 3
            for k in range(6):
                fixed = (code >> (16 + k)) & 1
                if fixed: vals.append(np.full(nf, r.f32(o))); o += 4; continue
                d = e + r.u32(o); o += 4
                if k < 3:
                    assert rfmt == 6; vals.append(np.array([r.f32(d + 4 * f) for f in range(nf)]))
                else:
                    assert tfmt == 3; n = r.u16(d); keys = [(r.f32(d + 8 + 12 * j), r.f32(d + 12 + 12 * j)) for j in range(n)]
                    assert [int(k_[0]) for k_ in keys] == list(range(n))
                    vals.append(np.array([v for _, v in keys]))
            tracks[bn] = vals
        out[an] = dict(frames=nf, loop=loop, tracks=tracks)
    return out

def local(rx, ry, rz, t):
    rx, ry, rz = np.radians([rx, ry, rz])
    Rx = np.array([[1, 0, 0], [0, np.cos(rx), -np.sin(rx)], [0, np.sin(rx), np.cos(rx)]])
    Ry = np.array([[np.cos(ry), 0, np.sin(ry)], [0, 1, 0], [-np.sin(ry), 0, np.cos(ry)]])
    Rz = np.array([[np.cos(rz), -np.sin(rz), 0], [np.sin(rz), np.cos(rz), 0], [0, 0, 1]])
    L = np.eye(4); L[:3, :3] = Rz @ Ry @ Rx; L[:3, 3] = t; return L

if __name__ == '__main__':
    res = read(sys.argv[1])
    for mn, md in res['models'].items():
        print('model', mn, 'bones', len(md['bones']), 'nodes', len(md['nodes']), 'objects', len(md['objs']), 'materials', len(md['mats']),
              'defs', {k: len(v) for k, v in md['defs'].items()}, 'max SRT error %.2e' % max(x['srt_err'] for x in md['bones']))
    print('textures', len(res['textures']))
    an = read_chr0(sys.argv[1]); print('animations (CHR0)', len(an), 'looping', sum(a['loop'] for a in an.values()))

