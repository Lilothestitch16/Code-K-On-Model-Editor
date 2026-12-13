"""Exporters: PNG, OBJ/MTL, glTF 2.0 (.gltf/.glb), COLLADA (.dae), Valve SMD, binary FBX 7.4.

Game space is right-handed Y-up with clockwise front faces (GX convention). Exports are Y-up
right-handed metres: P' = (x, y, z) * scale, triangles reversed to counter-clockwise.
UV:  texture row (from the top) = 1 + v, i.e.
    top-left origin (glTF):     (u, 1 + v)
    bottom-left origin (OBJ/FBX/DAE/SMD): (u, -v)
"""
import struct, zlib, json, os, math, base64

# ------------------------------------------------------------------ PNG
def png_bytes(rgba, w, h):
    raw = b''.join(b'\x00' + bytes(rgba[y * w * 4:(y + 1) * w * 4]) for y in range(h))
    def chunk(t, d):
        return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xFFFFFFFF)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 6, 0, 0, 0)) +
            chunk(b'IDAT', zlib.compress(raw, 6)) + chunk(b'IEND', b''))


def png_read(path):
    """Minimal PNG reader (8-bit RGB/RGBA, non-interlaced) -> (rgba, w, h). Falls back to PIL."""
    try:
        from PIL import Image
        im = Image.open(path).convert('RGBA')
        return bytearray(im.tobytes()), im.width, im.height
    except ImportError:
        pass
    d = open(path, 'rb').read(); p = 8; idat = b''
    while p < len(d):
        n, t = struct.unpack_from('>I4s', d, p)
        body = d[p + 8:p + 8 + n]
        if t == b'IHDR': w, h, bd, ct = struct.unpack_from('>IIBB', body)
        elif t == b'IDAT': idat += body
        p += 12 + n
    bpp = 4 if ct == 6 else 3
    raw = zlib.decompress(idat); out = bytearray(); prev = bytearray(w * bpp); q = 0
    for y in range(h):
        f = raw[q]; q += 1; line = bytearray(raw[q:q + w * bpp]); q += w * bpp
        for i in range(len(line)):
            a = line[i - bpp] if i >= bpp else 0; b = prev[i]; c = prev[i - bpp] if i >= bpp else 0
            if f == 1: line[i] = (line[i] + a) & 255
            elif f == 2: line[i] = (line[i] + b) & 255
            elif f == 3: line[i] = (line[i] + (a + b) // 2) & 255
            elif f == 4:
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                line[i] = (line[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        prev = line
        if bpp == 4: out += line
        else:
            for i in range(w): out += line[i * 3:i * 3 + 3] + b'\xff'
    return out, w, h

# ------------------------------------------------------------------ export model
FPS = 30.0      # clip frame rate (not stored in the files; 30 fits the walk/run cycle lengths)


class XMesh:
    def __init__(self, name):
        self.name = name; self.P = []; self.N = []; self.UV = []; self.C = []
        self.groups = []   # (material_name, texture_index or None, [i0, i1, i2, ...])
        self.skin = None   # XSkin for skinned meshes


class XSkin:
    """Export-space skeleton: bones (name, parent, local bind T/Q, world bind 4x4, inverse bind),
    per-vertex joints/weights and baked clips."""
    def __init__(self):
        self.names = []; self.parents = []; self.bind_t = []; self.bind_q = []
        self.bind_world = []; self.inv_bind = []
        self.joints = []; self.weights = []
        self.clips = []    # dict(name, frames, t=[[(x,y,z) per bone] per frame], q=[[(x,y,z,w)...]...])


def _conv(space):
    """Game space is already right-handed Y-up: positions are kept as they are."""
    return (1, 1, 1)


def _conv_mat(M, c, s):
    """C*M*C for a rigid 4x4 (C = diag(c)), translation scaled by s."""
    R = [[M[i][j] * c[i] * c[j] for j in range(3)] for i in range(3)]
    t = [M[i][3] * c[i] * s for i in range(3)]
    return R, t


def build_skin(m, c, s, with_clips=True):
    from . import skin as SK
    sk = m.skeleton; xs = XSkin(); nb = len(sk.parents)
    xs.names = ['%s_%s' % (m.name, n) for n in sk.names]
    xs.parents = list(sk.parents)
    for b in range(nb):
        R, t = _conv_mat(sk.bind_local[b], c, s)
        xs.bind_t.append(tuple(t)); xs.bind_q.append(SK.mat_to_quat(R))
        Rw, tw = _conv_mat(sk.bind_world[b], c, s)
        W = SK.m4(Rw, tw); xs.bind_world.append(W); xs.inv_bind.append(SK.minv(W))
    for ws in (getattr(m, 'skin_weights', None) or []):       # n-bone weights (Ninja models)
        ws = list(ws)[:4] + [(0, 0.0)] * (4 - min(4, len(ws)))
        xs.joints.append(tuple(b for b, _ in ws)); xs.weights.append(tuple(w for _, w in ws))
    for p1, p2, b0, b1, w0, w1 in (m.skin_verts or []):
        if b1 == 255 or w1 == 0:
            xs.joints.append((b0, 0, 0, 0)); xs.weights.append((1.0, 0.0, 0.0, 0.0))
        else:
            tot = float(w0 + w1) or 1.0
            xs.joints.append((b0, b1, 0, 0)); xs.weights.append((w0 / tot, w1 / tot, 0.0, 0.0))
    if with_clips:
        for clip in m.clips:
            T, Q = [], []
            for fr in range(max(1, clip['frames'])):
                L = SK.clip_local(sk, clip, fr)
                tt, qq = [], []
                for b in range(nb):
                    R, t = _conv_mat(L[b], c, s)
                    tt.append(tuple(t)); qq.append(SK.mat_to_quat(R))
                for b in range(nb):         # keep quaternion signs continuous across frames
                    if Q and sum(a * bb for a, bb in zip(Q[-1][b], qq[b])) < 0:
                        qq[b] = tuple(-x for x in qq[b])
                T.append(tt); Q.append(qq)
            xs.clips.append(dict(name=clip['name'], frames=clip['frames'], t=T, q=Q))
    return xs



def _match_clip(xm, name):
    """Clip of `xm` that plays with the main rig's clip `name`: same name, or the same action after each
    object's own prefix (WEAPON_WINGS_Flight_Begin goes with AELITA_Flight_Begin). None = hold the bind pose."""
    for c in xm.skin.clips:
        if c['name'] == name:
            return c
    for c in xm.skin.clips:
        suf = c['name'][len(xm.name) + 1:] if c['name'].startswith(xm.name + '_') else None
        if suf and name.endswith('_' + suf):
            return c
    return None


def _clip_local(sk, clip, fr, b):
    if clip is None:
        return _local_mat(sk.bind_t[b], sk.bind_q[b])
    f = min(fr, len(clip['t']) - 1)
    return _local_mat(clip['t'][f][b], clip['q'][f][b])

def build(scene, flip_uv_bottom=False, with_clips=True):
    """Convert a Scene into export-ready meshes + material list."""
    mats = {}       # material id -> dict(name, texture)
    out = []; rig_cache = {}
    for m in scene.meshes:
        if not m.tris:
            continue
        xm = XMesh(m.name); s = m.scale; c = _conv(getattr(m, 'space', 'world'))
        for (x, y, z), n, uv, col in zip(m.positions, m.normals, m.uvs, m.colors):
            xm.P.append((x * s * c[0], y * s * c[1], z * s * c[2]))
            n = n or (0.0, 1.0, 0.0)
            l = math.sqrt(n[0] ** 2 + n[1] ** 2 + n[2] ** 2) or 1.0
            xm.N.append((n[0] / l * c[0], n[1] / l * c[1], n[2] / l * c[2]))
            xm.UV.append((uv[0], 1.0 + uv[1]))          # top-left origin: texture row = 1 + v
            xm.C.append(tuple(col))
        if getattr(m, 'skeleton', None) is not None and m.skeleton.bind_world:
            first = rig_cache.get(id(m.skeleton))
            xm.skin = build_skin(m, c, s, with_clips and first is None)
            if first is not None:              # same skeleton as an earlier mesh: one rig, shared bones
                xm.skin.names = first.names; xm.skin.clips = first.clips
            else:
                rig_cache[id(m.skeleton)] = xm.skin
            xm.skin.rig = id(m.skeleton)
        by = {}
        for a, b, cc, mid in m.tris:                       # game fronts are clockwise -> CCW for export
            by.setdefault(mid, []).extend((a, cc, b))
        for mid, idx in sorted(by.items()):
            tex = scene.material_texture(mid)
            name = 'mat%02d' % mid
            single = bool(scene.materials[mid].get('single_sided')) if 0 <= mid < len(scene.materials) and isinstance(scene.materials[mid], dict) else False
            if single:
                name += '_outline'
            mats[mid] = dict(name=name, texture=tex, id=mid, single_sided=single)
            xm.groups.append((name, tex, idx))
        out.append(xm)
    return out, [mats[k] for k in sorted(mats)]


def write_textures(scene, folder):
    os.makedirs(folder, exist_ok=True); paths = []
    for t in scene.textures:
        p = os.path.join(folder, t['name'] + '.png')
        open(p, 'wb').write(png_bytes(t['rgba'], t['width'], t['height']))
        paths.append(p)
    return paths


def _tex_file(scene, ti, texdir):
    return '%s/%s.png' % (texdir, scene.textures[ti]['name'])

# ------------------------------------------------------------------ OBJ
def write_obj(scene, path, texdir='textures'):
    meshes, mats = build(scene)
    base = os.path.splitext(path)[0]; mtl = base + '.mtl'
    with open(mtl, 'w') as f:
        for mt in mats:
            f.write('newmtl %s\nKd 1 1 1\nKa 0 0 0\nd 1\n' % mt['name'])
            if mt['texture'] is not None:
                f.write('map_Kd %s\nmap_d %s\n' % ((_tex_file(scene, mt['texture'], texdir),) * 2))
            f.write('\n')
    with open(path, 'w') as f:
        f.write('# Code K-On! export\nmtllib %s\n' % os.path.basename(mtl))
        vo = 1
        for xm in meshes:
            f.write('o %s\n' % xm.name)
            for p, c in zip(xm.P, xm.C):
                f.write('v %.6f %.6f %.6f %.4f %.4f %.4f\n' % (p + tuple(x / 255.0 for x in c[:3])))
            for u, v in xm.UV: f.write('vt %.6f %.6f\n' % (u, 1.0 - v))
            for n in xm.N: f.write('vn %.6f %.6f %.6f\n' % n)
            for name, tex, idx in xm.groups:
                f.write('usemtl %s\n' % name)
                for i in range(0, len(idx), 3):
                    a, b, c = idx[i] + vo, idx[i + 1] + vo, idx[i + 2] + vo
                    f.write('f %d/%d/%d %d/%d/%d %d/%d/%d\n' % (a, a, a, b, b, b, c, c, c))
            vo += len(xm.P)
    return [path, mtl]

# ------------------------------------------------------------------ glTF / GLB
def write_gltf(scene, path, binary=None, texdir='textures'):
    binary = path.lower().endswith('.glb') if binary is None else binary
    meshes, mats = build(scene)
    buf = bytearray(); views = []; accs = []
    def add_view(data, target=None):
        while len(buf) % 4: buf.append(0)
        views.append(dict(buffer=0, byteOffset=len(buf), byteLength=len(data), **({'target': target} if target else {})))
        buf.extend(data); return len(views) - 1
    def add_acc(view, ctype, count, typ, norm=False, mn=None, mx=None):
        a = dict(bufferView=view, componentType=ctype, count=count, type=typ)
        if norm: a['normalized'] = True
        if mn is not None: a['min'] = mn; a['max'] = mx
        accs.append(a); return len(accs) - 1
    gl = dict(asset=dict(version='2.0', generator='Code K-On! Model Editor'), scene=0,
              scenes=[dict(name=scene.name, nodes=[])], nodes=[], meshes=[], materials=[],
              textures=[], images=[], samplers=[dict(magFilter=9729, minFilter=9987, wrapS=10497, wrapT=10497)])
    img_index = {}
    for ti, t in enumerate(scene.textures):
        png = png_bytes(t['rgba'], t['width'], t['height'])
        if binary:
            gl['images'].append(dict(name=t['name'], mimeType='image/png', bufferView=add_view(png)))
        else:
            rel = _tex_file(scene, ti, texdir)
            full = os.path.join(os.path.dirname(os.path.abspath(path)), rel)
            os.makedirs(os.path.dirname(full), exist_ok=True); open(full, 'wb').write(png)
            gl['images'].append(dict(name=t['name'], uri=rel))
        gl['textures'].append(dict(sampler=0, source=ti, name=t['name'])); img_index[ti] = ti
    clip_anims = {}; gl_rigs = {}
    mat_index = {}
    for mt in mats:
        pbr = dict(baseColorFactor=[1, 1, 1, 1], metallicFactor=0.0, roughnessFactor=1.0)
        if mt['texture'] is not None:
            pbr['baseColorTexture'] = dict(index=img_index[mt['texture']])
        mode = dict(alphaMode='OPAQUE')
        if mt['texture'] is not None:
            a = scene.textures[mt['texture']]['rgba'][3::4]
            soft = sum(1 for x in a if 16 < x < 240)
            if soft > len(a) * 0.05:
                mode = dict(alphaMode='BLEND')                 # glow / soft-edged textures
            elif min(a) < 128:
                mode = dict(alphaMode='MASK', alphaCutoff=0.5)
        gl['materials'].append(dict(name=mt['name'], pbrMetallicRoughness=pbr, doubleSided=not (mt.get('single_sided') or getattr(scene, 'cull', True)), **mode))
        mat_index[mt['name']] = len(gl['materials']) - 1
    for xm in meshes:
        n = len(xm.P)
        pv = add_view(b''.join(struct.pack('<3f', *p) for p in xm.P), 34962)
        pa = add_acc(pv, 5126, n, 'VEC3', mn=[min(p[i] for p in xm.P) for i in range(3)], mx=[max(p[i] for p in xm.P) for i in range(3)])
        na = add_acc(add_view(b''.join(struct.pack('<3f', *v) for v in xm.N), 34962), 5126, n, 'VEC3')
        ta = add_acc(add_view(b''.join(struct.pack('<2f', *v) for v in xm.UV), 34962), 5126, n, 'VEC2')
        # vertex alpha is not opacity in this engine: export RGB with alpha 1, keep the raw byte separately
        ca = add_acc(add_view(b''.join(struct.pack('<4B', c[0], c[1], c[2], 255) for c in xm.C), 34962), 5121, n, 'VEC4', norm=True)
        ga = add_acc(add_view(b''.join(struct.pack('<f', c[3] / 255.0) for c in xm.C), 34962), 5126, n, 'SCALAR')
        prims = []
        for name, tex, idx in xm.groups:
            ia = add_acc(add_view(b''.join(struct.pack('<I', i) for i in idx), 34963), 5125, len(idx), 'SCALAR')
            prims.append(dict(attributes=dict(POSITION=pa, NORMAL=na, TEXCOORD_0=ta, COLOR_0=ca, _GAME_ALPHA=ga), indices=ia,
                              material=mat_index[name]))
        if xm.skin:
            sk = xm.skin
            ja = add_acc(add_view(b''.join(struct.pack('<4H', *j) for j in sk.joints), 34962), 5123, n, 'VEC4')
            wa = add_acc(add_view(b''.join(struct.pack('<4f', *w) for w in sk.weights), 34962), 5126, n, 'VEC4')
            for pr in prims:
                pr['attributes']['JOINTS_0'] = ja; pr['attributes']['WEIGHTS_0'] = wa
        gl['meshes'].append(dict(name=xm.name, primitives=prims))
        if xm.skin and xm.skin.rig in gl_rigs:          # shares an already-written rig
            gl['nodes'].append(dict(name=xm.name, mesh=len(gl['meshes']) - 1, skin=gl_rigs[xm.skin.rig]))
            gl['scenes'][0]['nodes'].append(len(gl['nodes']) - 1)
        elif xm.skin:
            sk = xm.skin; base = len(gl['nodes'])
            for b, nm in enumerate(sk.names):
                gl['nodes'].append(dict(name=nm, translation=list(sk.bind_t[b]), rotation=list(sk.bind_q[b])))
            for b, p in enumerate(sk.parents):
                if p >= 0:
                    gl['nodes'][base + p].setdefault('children', []).append(base + b)
            roots = [base + b for b, p in enumerate(sk.parents) if p < 0]
            ibm = b''.join(struct.pack('<16f', *[M[r][c] for c in range(4) for r in range(4)]) for M in sk.inv_bind)
            gl.setdefault('skins', []).append(dict(name=xm.name + '_skin', joints=list(range(base, base + len(sk.names))),
                                                    skeleton=roots[0], inverseBindMatrices=add_acc(add_view(ibm), 5126, len(sk.names), 'MAT4')))
            gl['nodes'].append(dict(name=xm.name, mesh=len(gl['meshes']) - 1, skin=len(gl['skins']) - 1))
            gl['scenes'][0]['nodes'] += roots + [len(gl['nodes']) - 1]
            gl_rigs[sk.rig] = len(gl['skins']) - 1
            for clip in sk.clips:
                anim = clip_anims.setdefault(clip['name'], dict(name=clip['name'], samplers=[], channels=[]))
                nf = len(clip['t'])
                times = [f_ / FPS for f_ in range(nf)]
                ta = add_acc(add_view(struct.pack('<%df' % nf, *times)), 5126, nf, 'SCALAR', mn=[times[0]], mx=[times[-1]])
                for b in range(len(sk.names)):
                    for tpath, data, typ, fmt in (('translation', [clip['t'][f_][b] for f_ in range(nf)], 'VEC3', '<3f'),
                                                 ('rotation', [clip['q'][f_][b] for f_ in range(nf)], 'VEC4', '<4f')):
                        oa = add_acc(add_view(b''.join(struct.pack(fmt, *v) for v in data)), 5126, nf, typ)
                        anim['samplers'].append(dict(input=ta, output=oa, interpolation='LINEAR'))
                        anim['channels'].append(dict(sampler=len(anim['samplers']) - 1, target=dict(node=base + b, path=tpath)))
        else:
            gl['nodes'].append(dict(name=xm.name, mesh=len(gl['meshes']) - 1))
            gl['scenes'][0]['nodes'].append(len(gl['nodes']) - 1)
    if clip_anims:
        gl['animations'] = list(clip_anims.values())
    for k in ('textures', 'images', 'materials'):
        if not gl[k]: del gl[k]
    if not scene.textures: del gl['samplers']
    gl['bufferViews'] = views; gl['accessors'] = accs
    while len(buf) % 4: buf.append(0)
    if binary:
        gl['buffers'] = [dict(byteLength=len(buf))]
        js = json.dumps(gl, separators=(',', ':')).encode()
        js += b' ' * ((4 - len(js) % 4) % 4)
        out = struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(buf))
        out += struct.pack('<I4s', len(js), b'JSON') + js + struct.pack('<I4s', len(buf), b'BIN\x00') + bytes(buf)
        open(path, 'wb').write(out)
        return [path]
    binname = os.path.splitext(os.path.basename(path))[0] + '.bin'
    gl['buffers'] = [dict(byteLength=len(buf), uri=binname)]
    open(os.path.join(os.path.dirname(os.path.abspath(path)), binname), 'wb').write(buf)
    open(path, 'w').write(json.dumps(gl, indent=1))
    return [path]

# ------------------------------------------------------------------ COLLADA
def _row(M):
    return ' '.join('%.7g' % M[r][c] for r in range(4) for c in range(4))


def _local_mat(t, q):
    from .skin import qmat, m4
    return m4(qmat(q), t)


def write_dae(scene, path, texdir='textures'):
    meshes, mats = build(scene)
    def fl(v): return ' '.join('%.6f' % x for x in v)
    esc = lambda s: s.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;').replace('"', '&quot;')
    L = ['<?xml version="1.0" encoding="utf-8"?>',
         '<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">',
         '<asset><contributor><authoring_tool>Code K-On! Model Editor</authoring_tool></contributor>'
         '<unit name="meter" meter="1"/><up_axis>Y_UP</up_axis></asset>', '<library_images>']
    for ti, t in enumerate(scene.textures):
        L.append('<image id="img_%s" name="%s"><init_from>%s</init_from></image>' % (t['name'], t['name'], _tex_file(scene, ti, texdir)))
    L.append('</library_images><library_effects>')
    for mt in mats:
        L.append('<effect id="fx_%s"><profile_COMMON>' % mt['name'])
        if mt['texture'] is not None:
            tn = scene.textures[mt['texture']]['name']
            L.append('<newparam sid="%s-surface"><surface type="2D"><init_from>img_%s</init_from></surface></newparam>' % (tn, tn))
            L.append('<newparam sid="%s-sampler"><sampler2D><source>%s-surface</source></sampler2D></newparam>' % (tn, tn))
            diff = '<texture texture="%s-sampler" texcoord="UVMap"/>' % tn
        else:
            diff = '<color>1 1 1 1</color>'
        L.append('<technique sid="common"><lambert><diffuse>%s</diffuse></lambert></technique></profile_COMMON></effect>' % diff)
    L.append('</library_effects><library_materials>')
    for mt in mats:
        L.append('<material id="%s" name="%s"><instance_effect url="#fx_%s"/></material>' % (mt['name'], mt['name'], mt['name']))
    L.append('</library_materials><library_geometries>')
    for gi, xm in enumerate(meshes):
        g = 'geom%d' % gi; n = len(xm.P)
        L.append('<geometry id="%s" name="%s"><mesh>' % (g, esc(xm.name)))
        for sid, data, stride, names in (('pos', xm.P, 3, 'XYZ'), ('nrm', xm.N, 3, 'XYZ'),
                                         ('uv', [(u, 1 - v) for u, v in xm.UV], 2, 'ST'),
                                         ('col', [tuple(x / 255.0 for x in c[:3]) + (1.0,) for c in xm.C], 4, 'RGBA')):
            flat = [x for v in data for x in v]
            L.append('<source id="%s-%s"><float_array id="%s-%s-a" count="%d">%s</float_array>'
                     '<technique_common><accessor source="#%s-%s-a" count="%d" stride="%d">%s</accessor></technique_common></source>'
                     % (g, sid, g, sid, len(flat), fl(flat), g, sid, n, stride, ''.join('<param name="%s" type="float"/>' % c for c in names)))
        L.append('<vertices id="%s-v"><input semantic="POSITION" source="#%s-pos"/></vertices>' % (g, g))
        for name, tex, idx in xm.groups:
            L.append('<triangles material="%s" count="%d"><input semantic="VERTEX" source="#%s-v" offset="0"/>'
                     '<input semantic="NORMAL" source="#%s-nrm" offset="0"/><input semantic="TEXCOORD" source="#%s-uv" offset="0" set="0"/>'
                     '<input semantic="COLOR" source="#%s-col" offset="0" set="0"/><p>%s</p></triangles>'
                     % (name, len(idx) // 3, g, g, g, g, ' '.join(map(str, idx))))
        L.append('</mesh></geometry>')
    L.append('</library_geometries>')
    # ---- skin controllers
    skinned = [(gi, xm) for gi, xm in enumerate(meshes) if xm.skin]
    rig_gi = {}                                   # rig -> index of the first mesh using it (its joints are written once)
    for gi, xm in skinned:
        rig_gi.setdefault(xm.skin.rig, gi)
    if skinned:
        L.append('<library_controllers>')
        for gi, xm in skinned:
            sk = xm.skin; nb = len(sk.names); c = 'ctrl%d' % gi
            jn = ['J%d_%d' % (rig_gi[sk.rig], b) for b in range(nb)]
            wts = []; vc = []; vv = []
            for j, w in zip(sk.joints, sk.weights):
                k = 0
                for jj, ww in zip(j, w):
                    if ww > 0:
                        vv += [jj, len(wts)]; wts.append(ww); k += 1
                vc.append(k)
            L.append('<controller id="%s" name="%s_skin"><skin source="#geom%d"><bind_shape_matrix>1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1</bind_shape_matrix>' % (c, esc(xm.name), gi))
            L.append('<source id="%s-j"><Name_array id="%s-j-a" count="%d">%s</Name_array><technique_common><accessor source="#%s-j-a" count="%d" stride="1"><param name="JOINT" type="name"/></accessor></technique_common></source>'
                     % (c, c, nb, ' '.join(jn), c, nb))
            L.append('<source id="%s-ib"><float_array id="%s-ib-a" count="%d">%s</float_array><technique_common><accessor source="#%s-ib-a" count="%d" stride="16"><param name="TRANSFORM" type="float4x4"/></accessor></technique_common></source>'
                     % (c, c, nb * 16, ' '.join(_row(M) for M in sk.inv_bind), c, nb))
            L.append('<source id="%s-w"><float_array id="%s-w-a" count="%d">%s</float_array><technique_common><accessor source="#%s-w-a" count="%d" stride="1"><param name="WEIGHT" type="float"/></accessor></technique_common></source>'
                     % (c, c, len(wts), ' '.join('%.6f' % w for w in wts), c, len(wts)))
            L.append('<joints><input semantic="JOINT" source="#%s-j"/><input semantic="INV_BIND_MATRIX" source="#%s-ib"/></joints>' % (c, c))
            L.append('<vertex_weights count="%d"><input semantic="JOINT" source="#%s-j" offset="0"/><input semantic="WEIGHT" source="#%s-w" offset="1"/><vcount>%s</vcount><v>%s</v></vertex_weights></skin></controller>'
                     % (len(vc), c, c, ' '.join(map(str, vc)), ' '.join(map(str, vv))))
        L.append('</library_controllers>')
        # ---- animations: every clip on one timeline, split by library_animation_clips
        L.append('<library_animations>')
        clip_ranges = []; tstart = 0.0
        main = max(skinned, key=lambda g: len(g[1].skin.clips))[1]
        for ci, clip0 in enumerate(main.skin.clips):
            cname = clip0['name']; nf = len(clip0['t']); ids = []
            times = [tstart + fr / FPS for fr in range(nf)]
            for gi, xm in skinned:
                if rig_gi[xm.skin.rig] != gi:
                    continue
                sk = xm.skin; clip = _match_clip(xm, cname)
                for b in range(len(sk.names)):
                    a = 'a%d_%d_%d' % (ci, gi, b); ids.append(a)
                    mats_ = ' '.join(_row(_clip_local(sk, clip, fr, b)) for fr in range(nf))
                    L.append('<animation id="%s"><source id="%s-in"><float_array id="%s-in-a" count="%d">%s</float_array><technique_common><accessor source="#%s-in-a" count="%d" stride="1"><param name="TIME" type="float"/></accessor></technique_common></source>'
                             % (a, a, a, nf, ' '.join('%.6f' % t for t in times), a, nf))
                    L.append('<source id="%s-out"><float_array id="%s-out-a" count="%d">%s</float_array><technique_common><accessor source="#%s-out-a" count="%d" stride="16"><param name="TRANSFORM" type="float4x4"/></accessor></technique_common></source>'
                             % (a, a, nf * 16, mats_, a, nf))
                    L.append('<source id="%s-int"><Name_array id="%s-int-a" count="%d">%s</Name_array><technique_common><accessor source="#%s-int-a" count="%d" stride="1"><param name="INTERPOLATION" type="name"/></accessor></technique_common></source>'
                             % (a, a, nf, ' '.join(['LINEAR'] * nf), a, nf))
                    L.append('<sampler id="%s-s"><input semantic="INPUT" source="#%s-in"/><input semantic="OUTPUT" source="#%s-out"/><input semantic="INTERPOLATION" source="#%s-int"/></sampler><channel source="#%s-s" target="J%d_%d/transform"/></animation>'
                             % (a, a, a, a, a, gi, b))
            clip_ranges.append((cname, tstart, times[-1], ids)); tstart = times[-1] + 1.0 / FPS
        L.append('</library_animations><library_animation_clips>')
        for cname, a0, a1, ids in clip_ranges:
            L.append('<animation_clip id="clip_%s" name="%s" start="%.6f" end="%.6f">%s</animation_clip>'
                     % (esc(cname), esc(cname), a0, a1, ''.join('<instance_animation url="#%s"/>' % i for i in ids)))
        L.append('</library_animation_clips>')
    L.append('<library_visual_scenes><visual_scene id="Scene" name="%s">' % esc(scene.name))

    def joint_xml(gi, sk, b):
        kids = [c for c, p in enumerate(sk.parents) if p == b]
        return ('<node id="J%d_%d" sid="J%d_%d" name="%s" type="JOINT"><matrix sid="transform">%s</matrix>%s</node>'
                % (gi, b, gi, b, esc(sk.names[b]), _row(_local_mat(sk.bind_t[b], sk.bind_q[b])),
                   ''.join(joint_xml(gi, sk, c) for c in kids)))
    for gi, xm in enumerate(meshes):
        bind = '<bind_material><technique_common>%s</technique_common></bind_material>' % ''.join(
            '<instance_material symbol="%s" target="#%s"><bind_vertex_input semantic="UVMap" input_semantic="TEXCOORD" input_set="0"/></instance_material>' % (name, name)
            for name, tex, idx in xm.groups)
        if xm.skin:
            sk = xm.skin; roots = [b for b, p in enumerate(sk.parents) if p < 0]; rg = rig_gi[sk.rig]
            if rg == gi:
                for r_ in roots:
                    L.append(joint_xml(gi, sk, r_))
            L.append('<node id="node%d" name="%s" type="NODE"><instance_controller url="#ctrl%d">%s%s</instance_controller></node>'
                     % (gi, esc(xm.name), gi, ''.join('<skeleton>#J%d_%d</skeleton>' % (rg, r_) for r_ in roots), bind))
        else:
            L.append('<node id="node%d" name="%s" type="NODE"><instance_geometry url="#geom%d">%s</instance_geometry></node>' % (gi, esc(xm.name), gi, bind))
    L.append('</visual_scene></library_visual_scenes><scene><instance_visual_scene url="#Scene"/></scene></COLLADA>')
    open(path, 'w').write('\n'.join(L))
    return [path]


# ------------------------------------------------------------------ SMD
def _smd_euler(R):
    """3x3 -> Source SMD (rx, ry, rz) radians, matrix = Rz*Ry*Rx."""
    b = math.asin(max(-1.0, min(1.0, -R[2][0])))
    if abs(R[2][0]) < 0.999999:
        return math.atan2(R[2][1], R[2][2]), b, math.atan2(R[1][0], R[0][0])
    return math.atan2(-R[1][2], R[1][1]), b, 0.0


def write_smd(scene, path, texdir='textures'):
    """Reference SMD with skeleton + weighted vertices, plus <name>_<clip>.smd per animation.
    Source is Z-up: Y-up export space is rotated with A: (x, y, z) -> (x, -z, y); units are cm."""
    from .skin import qmat, m4, mmul
    meshes, mats = build(scene)
    S = 100.0
    A = [[1, 0, 0, 0], [0, 0, -1, 0], [0, 1, 0, 0], [0, 0, 0, 1]]
    nodes = [('root', -1)]; base = {}; rig_base = {}; rig_first = set()
    for gi, xm in enumerate(meshes):
        if xm.skin:
            if xm.skin.rig in rig_base:                  # shares an earlier mesh's bones
                base[gi] = rig_base[xm.skin.rig]; continue
            base[gi] = rig_base[xm.skin.rig] = len(nodes); rig_first.add(gi)
            for b, nm in enumerate(xm.skin.names):
                p = xm.skin.parents[b]
                nodes.append((nm, base[gi] + p if p >= 0 else 0))

    def bone_line(i, M):
        R = [row[:3] for row in M[:3]]
        rx, ry, rz = _smd_euler(R)
        return '%d %.6f %.6f %.6f %.6f %.6f %.6f' % (i, M[0][3] * S, M[1][3] * S, M[2][3] * S, rx, ry, rz)

    def frame_lines(getlocal):
        out = ['0 0 0 0 0 0 0']
        for gi, xm in enumerate(meshes):
            if not xm.skin or gi not in rig_first:
                continue
            for b, p in enumerate(xm.skin.parents):
                M = getlocal(xm.skin, b)
                if p < 0:
                    M = mmul(A, M)          # root-level bones carry the Y-up -> Z-up rotation
                out.append(bone_line(base[gi] + b, M))
        return out

    head = ['version 1', 'nodes'] + ['%d "%s" %d' % (i, n, p) for i, (n, p) in enumerate(nodes)] + ['end']
    L = head + ['skeleton', 'time 0'] + frame_lines(lambda sk, b: _local_mat(sk.bind_t[b], sk.bind_q[b])) + ['end', 'triangles']
    for gi, xm in enumerate(meshes):
        for name, tex, idx in xm.groups:
            tname = (scene.textures[tex]['name'] + '.png') if tex is not None else name
            for i in range(0, len(idx), 3):
                L.append(tname)
                for k in idx[i:i + 3]:
                    p = xm.P[k]; n = xm.N[k]; u, v = xm.UV[k]
                    line = '0 %.6f %.6f %.6f %.6f %.6f %.6f %.6f %.6f' % (p[0] * S, -p[2] * S, p[1] * S, n[0], -n[2], n[1], u, 1 - v)
                    if xm.skin:
                        links = [(base[gi] + j, w) for j, w in zip(xm.skin.joints[k], xm.skin.weights[k]) if w > 0]
                        line += ' %d ' % len(links) + ' '.join('%d %.6f' % lw for lw in links)
                    L.append(line)
    L.append('end')
    open(path, 'w').write('\n'.join(L) + '\n')
    out = [path]
    skinned = [xm for xm in meshes if xm.skin]
    sk_owner = {id(xm.skin): xm for xm in skinned}
    if skinned:
        stem = os.path.splitext(path)[0]
        main = max(skinned, key=lambda x: len(x.skin.clips))
        for clip in main.skin.clips:
            A_ = head + ['skeleton']
            match = {id(x): _match_clip(x, clip['name']) for x in skinned}
            for fr in range(len(clip['t'])):
                A_.append('time %d' % fr)
                A_ += frame_lines(lambda sk, b: _clip_local(sk, match[id(sk_owner[id(sk)])], fr, b))
            A_.append('end')
            ap = '%s_%s.smd' % (stem, clip['name'])
            open(ap, 'w').write('\n'.join(A_) + '\n'); out.append(ap)
    return out


# ------------------------------------------------------------------ FBX (binary 7.4)
class _L(int):
    """Force an FBX int64 property."""


def euler_xyz(q):
    """Quaternion -> FBX XYZ Euler degrees (matrix = Rz*Ry*Rx)."""
    from .skin import qmat
    m = qmat(q)
    b = math.asin(max(-1.0, min(1.0, -m[2][0])))
    if abs(m[2][0]) < 0.999999:
        a = math.atan2(m[2][1], m[2][2]); c = math.atan2(m[1][0], m[0][0])
    else:
        a = math.atan2(-m[1][2], m[1][1]); c = 0.0
    return (math.degrees(a), math.degrees(b), math.degrees(c))


def _unwrap(prev, cur):
    return tuple(c + 360.0 * round((p - c) / 360.0) for p, c in zip(prev, cur))


KTIME = 46186158000


class _N:
    def __init__(self, name, *props, children=None):
        self.name, self.props, self.children = name, list(props), children or []
    def add(self, *a, **k):
        n = _N(*a, **k); self.children.append(n); return n


def _prop(v):
    if isinstance(v, bool): return b'C' + struct.pack('<?', v)
    if isinstance(v, _L):
        return b'L' + struct.pack('<q', int(v))
    if isinstance(v, int):
        return (b'I' + struct.pack('<i', v)) if -2**31 <= v < 2**31 else (b'L' + struct.pack('<q', v))
    if isinstance(v, float): return b'D' + struct.pack('<d', v)
    if isinstance(v, bytes): return b'R' + struct.pack('<I', len(v)) + v
    if isinstance(v, str):
        b = v.encode('utf8'); return b'S' + struct.pack('<I', len(b)) + b
    if isinstance(v, tuple) and v and v[0] in ('d', 'i', 'l', 'f'):
        code, arr = v
        fmt = {'d': 'd', 'i': 'i', 'l': 'q', 'f': 'f'}[code]
        raw = struct.pack('<%d%s' % (len(arr), fmt), *arr)
        enc = 0
        if len(raw) > 128:
            raw = zlib.compress(raw); enc = 1
        return code.encode() + struct.pack('<III', len(arr), enc, len(raw)) + raw
    raise TypeError(v)


def _write_node(out, n, base):
    props = b''.join(_prop(p) for p in n.props)
    name = n.name.encode()
    start = base + len(out)
    hdr_len = 13 + len(name)
    body = bytearray(props)
    if n.children:
        cb = bytearray()
        for c in n.children:
            _write_node(cb, c, start + hdr_len + len(props))
        body += cb + bytes(13)
    end = start + hdr_len + len(body)
    out += struct.pack('<IIIB', end, len(n.props), len(props), len(name)) + name + body


def _p70(parent, name, typ, label, flags, *vals):
    parent.add('P', name, typ, label, flags, *vals)


def write_fbx(scene, path, texdir='textures', embed=True):
    meshes, mats = build(scene)
    uid = [1000000]
    def nid():
        uid[0] += 1; return _L(uid[0])
    top = []
    hx = _N('FBXHeaderExtension'); hx.add('FBXHeaderVersion', 1003); hx.add('FBXVersion', 7400)
    hx.add('Creator', 'Code K-On! Model Editor'); top.append(hx)
    gs = _N('GlobalSettings'); gs.add('Version', 1000); p = gs.add('Properties70')
    for k, v in (('UpAxis', 1), ('UpAxisSign', 1), ('FrontAxis', 2), ('FrontAxisSign', 1), ('CoordAxis', 0), ('CoordAxisSign', 1)):
        _p70(p, k, 'int', 'Integer', '', v)
    _p70(p, 'UnitScaleFactor', 'double', 'Number', '', 100.0)
    _p70(p, 'TimeMode', 'enum', '', '', 6)                     # eFrames30
    _p70(p, 'CustomFrameRate', 'double', 'Number', '', FPS)
    top.append(gs)
    objs = _N('Objects'); conns = _N('Connections')
    counts = dict(Model=0, Geometry=0, Material=0, Texture=0, Video=0)
    tex_ids = {}; mat_ids = {}
    for ti, t in enumerate(scene.textures):
        if not any(m['texture'] == ti for m in mats):
            continue
        fn = _tex_file(scene, ti, texdir)
        vid = nid(); v = objs.add('Video', vid, t['name'] + '\x00\x01Video', 'Clip'); v.add('Type', 'Clip')
        _p70(v.add('Properties70'), 'Path', 'KString', 'XRefUrl', '', fn)
        v.add('UseMipMap', 0); v.add('Filename', fn); v.add('RelativeFilename', fn)
        if embed:
            v.add('Content', png_bytes(t['rgba'], t['width'], t['height']))
        tid = nid(); tx = objs.add('Texture', tid, t['name'] + '\x00\x01Texture', '')
        tx.add('Type', 'TextureVideoClip'); tx.add('Version', 202); tx.add('TextureName', t['name'] + '\x00\x01Texture')
        tp = tx.add('Properties70'); _p70(tp, 'UseMaterial', 'bool', '', '', 1)
        tx.add('Media', t['name'] + '\x00\x01Video'); tx.add('FileName', fn); tx.add('RelativeFilename', fn)
        tx.add('ModelUVTranslation', 0.0, 0.0); tx.add('ModelUVScaling', 1.0, 1.0); tx.add('Texture_Alpha_Source', 'None')
        tx.add('Cropping', 0, 0, 0, 0)
        conns.add('C', 'OO', vid, tid); tex_ids[ti] = tid
        counts['Video'] += 1; counts['Texture'] += 1
    for mt in mats:
        mid = nid(); m = objs.add('Material', mid, mt['name'] + '\x00\x01Material', '')
        m.add('Version', 102); m.add('ShadingModel', 'lambert'); m.add('MultiLayer', 0)
        mp = m.add('Properties70')
        _p70(mp, 'DiffuseColor', 'Color', '', 'A', 1.0, 1.0, 1.0); _p70(mp, 'DiffuseFactor', 'Number', '', 'A', 1.0)
        mat_ids[mt['name']] = mid; counts['Material'] += 1
        if mt['texture'] is not None and mt['texture'] in tex_ids:
            conns.add('C', 'OP', tex_ids[mt['texture']], mid, 'DiffuseColor')
    skinned = []
    for xm in meshes:
        gid = nid(); g = objs.add('Geometry', gid, xm.name + '\x00\x01Geometry', 'Mesh'); xm.gid = gid
        g.add('Properties70'); g.add('GeometryVersion', 124)
        g.add('Vertices', ('d', [c for p in xm.P for c in p]))
        poly = []; pmat = []; gnames = []
        for gi, (name, tex, idx) in enumerate(xm.groups):
            gnames.append(name)
            for i in range(0, len(idx), 3):
                poly += [idx[i], idx[i + 1], -idx[i + 2] - 1]; pmat.append(gi)
        g.add('PolygonVertexIndex', ('i', poly))
        pv = [i if i >= 0 else -i - 1 for i in poly]
        ln = g.add('LayerElementNormal', 0); ln.add('Version', 101); ln.add('Name', '')
        ln.add('MappingInformationType', 'ByPolygonVertex'); ln.add('ReferenceInformationType', 'Direct')
        ln.add('Normals', ('d', [c for i in pv for c in xm.N[i]]))
        lc = g.add('LayerElementColor', 0); lc.add('Version', 101); lc.add('Name', 'Col')
        lc.add('MappingInformationType', 'ByPolygonVertex'); lc.add('ReferenceInformationType', 'Direct')
        lc.add('Colors', ('d', [c for i in pv for c in (xm.C[i][0] / 255.0, xm.C[i][1] / 255.0, xm.C[i][2] / 255.0, 1.0)]))
        lu = g.add('LayerElementUV', 0); lu.add('Version', 101); lu.add('Name', 'UVMap')
        lu.add('MappingInformationType', 'ByPolygonVertex'); lu.add('ReferenceInformationType', 'Direct')
        lu.add('UV', ('d', [c for i in pv for c in (xm.UV[i][0], 1.0 - xm.UV[i][1])]))
        lm = g.add('LayerElementMaterial', 0); lm.add('Version', 101); lm.add('Name', '')
        lm.add('MappingInformationType', 'ByPolygon'); lm.add('ReferenceInformationType', 'IndexToDirect')
        lm.add('Materials', ('i', pmat))
        layer = g.add('Layer', 0); layer.add('Version', 100)
        for t_ in ('LayerElementNormal', 'LayerElementColor', 'LayerElementUV', 'LayerElementMaterial'):
            le = layer.add('LayerElement'); le.add('Type', t_); le.add('TypedIndex', 0)
        mid_ = nid(); md = objs.add('Model', mid_, xm.name + '\x00\x01Model', 'Mesh')
        md.add('Version', 232); mp = md.add('Properties70')
        _p70(mp, 'Lcl Scaling', 'Lcl Scaling', '', 'A', 1.0, 1.0, 1.0)
        md.add('Shading', True); md.add('Culling', 'CullingOnCW' if getattr(scene, 'cull', True) else 'CullingOff')
        conns.add('C', 'OO', mid_, _L(0)); conns.add('C', 'OO', gid, mid_)
        for name in gnames:
            conns.add('C', 'OO', mat_ids[name], mid_)
        counts['Model'] += 1; counts['Geometry'] += 1
        if xm.skin:
            skinned.append((xm, mid_))
    counts.update(NodeAttribute=0, Deformer=0, Pose=0, AnimationStack=0, AnimationLayer=0, AnimationCurveNode=0, AnimationCurve=0)
    stacks = {}; rig_bones = {}
    for xm, mid_ in skinned:
        sk = xm.skin; nb = len(sk.names); bone_ids = []
        shared = sk.rig in rig_bones
        if shared:
            bone_ids = rig_bones[sk.rig]
        for b in ([] if shared else range(nb)):
            aid = nid(); na = objs.add('NodeAttribute', aid, sk.names[b] + '\x00\x01NodeAttribute', 'LimbNode')
            _p70(na.add('Properties70'), 'Size', 'double', 'Number', '', 10.0); na.add('TypeFlags', 'Skeleton')
            bid = nid(); bone_ids.append(bid)
            bm = objs.add('Model', bid, sk.names[b] + '\x00\x01Model', 'LimbNode'); bm.add('Version', 232)
            bp = bm.add('Properties70')
            _p70(bp, 'Lcl Translation', 'Lcl Translation', '', 'A', *[float(x) for x in sk.bind_t[b]])
            _p70(bp, 'Lcl Rotation', 'Lcl Rotation', '', 'A', *euler_xyz(sk.bind_q[b]))
            _p70(bp, 'Lcl Scaling', 'Lcl Scaling', '', 'A', 1.0, 1.0, 1.0)
            bm.add('Shading', True); bm.add('Culling', 'CullingOff')
            conns.add('C', 'OO', aid, bid); counts['NodeAttribute'] += 1; counts['Model'] += 1
        for b in ([] if shared else range(nb)):
            p = sk.parents[b]
            conns.add('C', 'OO', bone_ids[b], bone_ids[p] if p >= 0 else _L(0))
        rig_bones[sk.rig] = bone_ids
        skid = nid(); sd = objs.add('Deformer', skid, xm.name + '\x00\x01Deformer', 'Skin')
        sd.add('Version', 101); sd.add('Link_DeformAcuracy', 50.0)
        conns.add('C', 'OO', skid, xm.gid); counts['Deformer'] += 1
        per = [([], []) for _ in range(nb)]
        for v, (j, w) in enumerate(zip(sk.joints, sk.weights)):
            for k in range(4):
                if w[k] > 0:
                    per[j[k]][0].append(v); per[j[k]][1].append(float(w[k]))
        for b in range(nb):
            cid = nid(); cl = objs.add('Deformer', cid, sk.names[b] + '\x00\x01SubDeformer', 'Cluster')
            cl.add('Version', 100); cl.add('UserData', '', '')
            cl.add('Indexes', ('i', per[b][0])); cl.add('Weights', ('d', per[b][1]))
            Wm = sk.bind_world[b]; Wi = sk.inv_bind[b]
            cl.add('Transform', ('d', [Wi[r][c] for c in range(4) for r in range(4)]))
            cl.add('TransformLink', ('d', [Wm[r][c] for c in range(4) for r in range(4)]))
            conns.add('C', 'OO', cid, skid); conns.add('C', 'OO', bone_ids[b], cid); counts['Deformer'] += 1
        pid = nid(); po = objs.add('Pose', pid, xm.name + '_BindPose\x00\x01Pose', 'BindPose')
        po.add('Type', 'BindPose'); po.add('Version', 100); po.add('NbPoseNodes', nb + 1)
        ident = [1.0, 0, 0, 0, 0, 1.0, 0, 0, 0, 0, 1.0, 0, 0, 0, 0, 1.0]
        pn = po.add('PoseNode'); pn.add('Node', _L(mid_)); pn.add('Matrix', ('d', [float(x) for x in ident]))
        for b in range(nb):
            Wm = sk.bind_world[b]
            pn = po.add('PoseNode'); pn.add('Node', _L(bone_ids[b])); pn.add('Matrix', ('d', [Wm[r][c] for c in range(4) for r in range(4)]))
        counts['Pose'] += 1
        for clip in ([] if shared else sk.clips):
            if clip['name'] not in stacks:
                stid = nid(); lid = nid(); nf = len(clip['t'])
                st = objs.add('AnimationStack', stid, clip['name'] + '\x00\x01AnimStack', '')
                sp = st.add('Properties70')
                stop = _L(int((nf - 1) * KTIME / FPS))
                _p70(sp, 'LocalStart', 'KTime', 'Time', '', _L(0)); _p70(sp, 'LocalStop', 'KTime', 'Time', '', stop)
                _p70(sp, 'ReferenceStart', 'KTime', 'Time', '', _L(0)); _p70(sp, 'ReferenceStop', 'KTime', 'Time', '', stop)
                objs.add('AnimationLayer', lid, 'BaseLayer\x00\x01AnimLayer', '')
                conns.add('C', 'OO', lid, stid); stacks[clip['name']] = lid
                counts['AnimationStack'] += 1; counts['AnimationLayer'] += 1
            lid = stacks[clip['name']]; nf = len(clip['t'])
            times = [int(fr * KTIME / FPS) for fr in range(nf)]
            for b in range(nb):
                eul = []
                for fr in range(nf):
                    e_ = euler_xyz(clip['q'][fr][b])
                    eul.append(_unwrap(eul[-1], e_) if eul else e_)
                for prop, vals in (('Lcl Translation', [clip['t'][fr][b] for fr in range(nf)]), ('Lcl Rotation', eul)):
                    cnid = nid(); cn = objs.add('AnimationCurveNode', cnid, ('T' if prop == 'Lcl Translation' else 'R') + '\x00\x01AnimCurveNode', '')
                    cp = cn.add('Properties70')
                    for ax in range(3):
                        _p70(cp, 'd|' + 'XYZ'[ax], 'Number', '', 'A', float(vals[0][ax]))
                    conns.add('C', 'OO', cnid, lid); conns.add('C', 'OP', cnid, bone_ids[b], prop)
                    counts['AnimationCurveNode'] += 1
                    for ax in range(3):
                        acid = nid(); ac = objs.add('AnimationCurve', acid, '\x00\x01AnimCurve', '')
                        ac.add('Default', float(vals[0][ax])); ac.add('KeyVer', 4009)
                        ac.add('KeyTime', ('l', times)); ac.add('KeyValueFloat', ('f', [float(v[ax]) for v in vals]))
                        ac.add('KeyAttrFlags', ('i', [4])); ac.add('KeyAttrDataFloat', ('f', [0.0, 0.0, 0.0, 0.0]))
                        ac.add('KeyAttrRefCount', ('i', [nf]))
                        conns.add('C', 'OP', acid, cnid, 'd|' + 'XYZ'[ax]); counts['AnimationCurve'] += 1
    defs = _N('Definitions'); defs.add('Version', 100)
    defs.add('Count', sum(counts.values()) + 1)
    defs.add('ObjectType', 'GlobalSettings').add('Count', 1)
    for k, v in counts.items():
        if v: defs.add('ObjectType', k).add('Count', v)
    top += [_N('Documents', children=[_N('Count', 1)]), _N('References'), defs, objs, conns]
    head = b'Kaydara FBX Binary  \x00\x1a\x00' + struct.pack('<I', 7400)
    body = bytearray()
    for n in top:
        _write_node(body, n, len(head))
    body += bytes(13)
    data = head + bytes(body)
    footer = bytes.fromhex('fa bc ab 09 d0 c8 d4 66 b1 76 fb 83 1c f7 26 7e'.replace(' ', ''))
    pad = (16 - (len(data) + len(footer)) % 16) % 16 or 16
    data += footer + bytes(4) + bytes(pad) + struct.pack('<I', 7400) + bytes(120) + \
        bytes.fromhex('f8 5a 8c 6a de f5 d9 7e ec e9 0c e3 75 8f 29 0b'.replace(' ', ''))
    open(path, 'wb').write(data)
    return [path]


WRITERS = dict(obj=write_obj, gltf=write_gltf, glb=write_gltf, dae=write_dae, smd=write_smd, fbx=write_fbx)


def export(scene, path, fmt=None, texdir='textures', cull=None):
    """cull: back-face culling (the games draw only clockwise/front faces). Default on; pass False to export
    every material double-sided. Ninja outline hulls are always single-sided."""
    if cull is not None:
        scene.cull = cull
    fmt = (fmt or os.path.splitext(path)[1][1:]).lower()
    folder = os.path.dirname(os.path.abspath(path))
    if fmt in ('obj', 'dae', 'smd', 'fbx', 'gltf'):
        write_textures(scene, os.path.join(folder, texdir))
    if fmt == 'glb':
        return write_gltf(scene, path, True, texdir)
    return WRITERS[fmt](scene, path, texdir=texdir)
