"""Independent PMX 2.0 reader used to check the editor's exporter."""
import struct, sys
import numpy as np

class R:
    def __init__(s, b): s.b = b; s.o = 0
    def take(s, fmt):
        v = struct.unpack_from('<' + fmt, s.b, s.o); s.o += struct.calcsize('<' + fmt); return v
    def u8(s): return s.take('B')[0]
    def i32(s): return s.take('i')[0]
    def f(s, n): return s.take('%df' % n)
    def text(s, enc):
        n = s.i32(); t = s.b[s.o:s.o + n]; s.o += n
        return t.decode('utf-16-le' if enc == 0 else 'utf-8')
    def idx(s, sz, unsigned=False):
        c = {1: 'B' if unsigned else 'b', 2: 'H' if unsigned else 'h', 4: 'i'}[sz]; return s.take(c)[0]

def read(path):
    r = R(open(path, 'rb').read())
    assert r.b[:4] == b'PMX ' and abs(r.f(1)[0] - 2.0) < 1e-6 if r.take('4s') else False
    assert r.u8() == 8
    enc, addv, vS, tS, mS, bS, morS, rbS = r.take('8B')
    name = r.text(enc); r.text(enc); r.text(enc); r.text(enc)
    nv = r.i32(); V = []
    for _ in range(nv):
        p = r.f(3); n = r.f(3); uv = r.f(2); add = [r.f(4) for _ in range(addv)]
        t = r.u8()
        if t == 0: inf = [(r.idx(bS), 1.0)]
        elif t == 1: b0, b1 = r.idx(bS), r.idx(bS); w0 = r.f(1)[0]; inf = [(b0, w0), (b1, 1 - w0)]
        elif t == 2: bs = [r.idx(bS) for _ in range(4)]; ws = r.f(4); inf = [(b, w) for b, w in zip(bs, ws) if w > 0]
        else: raise AssertionError('deform type %d' % t)
        edge = r.f(1)[0]
        V.append(dict(p=p, n=n, uv=uv, add=add, inf=inf))
    nf = r.i32(); assert nf % 3 == 0
    F = [r.idx(vS, unsigned=vS < 4) for _ in range(nf)]
    assert max(F) < nv
    T = [r.text(enc) for _ in range(r.i32())]
    M = []
    for _ in range(r.i32()):
        mn = r.text(enc); r.text(enc); r.f(4); r.f(3); r.f(1); r.f(3); flags = r.u8(); r.f(4); r.f(1)
        tex = r.idx(tS); sph = r.idx(tS); r.u8(); share = r.u8(); toon = r.u8() if share else r.idx(tS)
        r.text(enc); cnt = r.i32()
        assert tex < len(T)
        M.append(dict(name=mn, tex=tex, count=cnt, both=bool(flags & 1)))
    assert sum(m['count'] for m in M) == nf
    B = []
    for _ in range(r.i32()):
        bn = r.text(enc); be = r.text(enc); pos = r.f(3); par = r.idx(bS); layer = r.i32(); fl = r.take('H')[0]
        tail = r.idx(bS) if fl & 1 else r.f(3)
        assert not fl & (0x0100 | 0x0200 | 0x0400 | 0x0800 | 0x2000 | 0x0020)
        B.append(dict(name=bn, en=be, pos=pos, parent=par, flags=fl, tail=tail))
    for i, b in enumerate(B):
        assert b['parent'] < i, 'parent after child'
    for v in V:
        for bi, w in v['inf']: assert 0 <= bi < len(B)
    morphs = []
    for _ in range(r.i32()):
        jn = r.text(enc); en = r.text(enc); panel = r.u8(); kind = r.u8(); cnt = r.i32()
        assert kind == 8, 'only material morphs expected'
        offs = []
        for _ in range(cnt):
            mi = r.idx(mS); op = r.u8(); vals = r.f(28); offs.append((mi, op, vals[3])); assert 0 <= mi < len(M)
        morphs.append((jn, en, offs))
    frames = []
    for _ in range(r.i32()):
        fn = r.text(enc); r.text(enc); special = r.u8(); els = []
        for _ in range(r.i32()):
            t = r.u8(); els.append((t, r.idx(bS) if t == 0 else r.idx(morS)))
        frames.append((fn, special, els))
    assert frames[0][0] == 'Root' and frames[1][0] == '表情'
    assert r.i32() == 0 and r.i32() == 0 and r.o == len(r.b), 'trailing data'
    return dict(name=name, V=V, F=F, T=T, M=M, B=B, frames=frames, add=addv, morphs=[(a, b, len(c)) for a, b, c in morphs])

if __name__ == '__main__':
    d = read(sys.argv[1])
    print(d['name'], 'vertices', len(d['V']), 'faces', len(d['F']) // 3, 'materials', len(d['M']), 'textures', len(d['T']), 'bones', len(d['B']), 'frames', len(d['frames']))
