#!/usr/bin/env python3
"""
Code K-On! extraction tool
--------------------------

  codek_tool.py info      <files...>                 show what each file contains
  codek_tool.py unpack    <files...> -o OUT          LZSS-decompress to OUT/<name>.bin
  codek_tool.py pack      <raw.bin> <out> [--be]     LZSS-compress a raw payload back into game format
  codek_tool.py textures  <tin> <gfx> -o OUT         decode every texture to PNG
  codek_tool.py inject    <tin> <gfx> <index> <png> -o NEWGFX   replace a texture (same size) and recompress
  codek_tool.py convert   <level> [--tin T --gfx G] -o model.(glb|gltf|fbx|dae|smd|obj)
  codek_tool.py all       <folder> -o OUT            auto-pair every level in a folder, export everything

A level is paired with  <name>tin.pc  /  <name>gfx.pc  (any case) in the same folder.
"""
import argparse, os, sys, json, re, glob
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from codek import formats as F, exporters as X, ninja as N


def _find(folder, name, suffix, platform=None, kind=None):
    """Case-insensitive companion lookup. When several files match (e.g. L230TIN.PC and L230tin.pc
    side by side), the one whose platform id matches the level wins."""
    want = (name + suffix).lower()
    hits = [os.path.join(folder, f) for f in sorted(os.listdir(folder or '.')) if f.lower() == want]
    if len(hits) <= 1 or platform is None:
        return hits[0] if hits else None
    for h in hits:
        try:
            data, e, _ = F.load(h)
            if kind == 'tin' and F.parse_tin(data, e)['platform'] == platform:
                return h
            if kind == 'gfx':
                tin = _find(folder, name, 'tin.pc', platform, 'tin')
                if tin:
                    td, te, _ = F.load(tin)
                    texs = F.parse_tin(td, te)['textures']
                    if texs and max(t['offset'] + t['size'] for t in texs) == len(data) and e == te:
                        return h
            if kind == 'cp2' and (e == '>') == (platform == 4):
                return h
        except Exception:
            pass
    return hits[0]


def companions(level):
    folder, fn = os.path.split(level)
    name = fn.rsplit('.', 1)[0]
    data, e, _ = F.load(level)
    plat = F.parse_chunks(data, e)['platform']
    return (_find(folder, name, 'tin.pc', plat, 'tin'), _find(folder, name, 'gfx.pc', plat, 'gfx'),
            _find(folder, name, '.cp2', plat, 'cp2'))


def is_fmdx(path):
    with open(path, 'rb') as f:
        return f.read(4) == b'FMDX'


def load_any(path, tin=None, gfx=None, cp2=None, decode_textures=True):
    if is_fmdx(path):
        return N.load_fmdx(path, decode_textures)
    if tin is None and gfx is None and cp2 is None:
        tin, gfx, cp2 = companions(path)
    return F.load_scene(path, tin, gfx, cp2, decode_textures=decode_textures)


def kind_of(path):
    if is_fmdx(path):
        return 'fmdx', open(path, 'rb').read(), '<', False
    data, e, comp = F.load(path)
    lower = os.path.basename(path).lower()
    if lower.endswith('.cp2'): return 'cp2', data, e, comp
    if 'tin' in lower: return 'tin', data, e, comp
    if 'gfx' in lower: return 'gfx', data, e, comp
    if len(data) >= 16 and data[12:16] in (b'DLWM', b'MWLD'): return 'level', data, e, comp
    return 'unknown', data, e, comp


def cmd_info(a):
    for p in a.files:
        k, data, e, comp = kind_of(p)
        if k == 'fmdx':
            print('%s: Sega Ninja FMDX pack (PSP), %d bytes' % (p, len(data)))
            for en in N.fmdx_entries(data):
                print('  %7d  %s' % (en['size'], en['path']))
            sc = N.load_fmdx(p, decode_textures=False)
            for m in sc.meshes:
                print('  model %-20s verts %5d tris %5d bones %3d  textures %s' % (m.name, len(m.positions), len(m.tris),
                      len(m.skeleton.parents), ', '.join(m.meta['textures'])))
            continue
        print('%s: %s, %s endian, %s, %d bytes payload' % (p, k, 'big' if e == '>' else 'little',
                                                            'LZSS' if comp else 'raw', len(data)))
        if k == 'level':
            h = F.parse_chunks(data, e)
            print('  platform %s, chunks: %s' % (F.PLATFORM_NAMES.get(h['platform'], h['platform']),
                                                 ', '.join('%s(%d)' % (c['tag'], c['size']) for c in h['chunks'])))
            sc = F.load_scene(p, decode_textures=False)
            for m in sc.meshes:
                print('  mesh %-22s %-7s %-7s verts %4d tris %4d materials %s' % (m.name, m.kind, m.source, len(m.positions), len(m.tris), m.materials()))
            for ch in h['chunks']:
                if ch['tag'] == 'SONA':
                    print('  static-object prototypes (SONA names, one per STAO prototype): %s' % ', '.join(F.parse_sona(data, e, ch)))
        elif k == 'tin':
            t = F.parse_tin(data, e)
            print('  %d materials, %d anim entries, %d textures' % (len(t['materials']), len(t['anims']), len(t['textures'])))
            for tx in t['textures']:
                L = F.texture_layout(t['platform'], tx['format'], tx['width'], tx['size'])
                print('   tex%02d fmt 0x%08x %4dx%-4d mips %d %s offset 0x%x' % (tx['index'], tx['format'], L['width'], L['height'], L['mips'],
                      'alpha-chain' if L['gx_alpha'] else '', tx['offset']))
        elif k == 'cp2':
            c = F.parse_cp2(data, e)
            if 'points' in c:
                print('  %d groups, %d points, %d links (%d tail bytes)' % (len(c['groups']), len(c['points']), len(c['links']), c['tail_size']))
                for g in c['groups']:
                    print('   group %-12s counts %s' % (g['name'], g['counts']))
            else:
                print('  ', json.dumps({k_: v for k_, v in c.items() if k_ != 'raw'}))


def cmd_unpack(a):
    os.makedirs(a.out, exist_ok=True)
    for p in a.files:
        if is_fmdx(p):                      # extract the pack's files with their original folder tree
            for en in N.fmdx_entries(open(p, 'rb').read()):
                o = os.path.join(a.out, os.path.splitext(os.path.basename(p))[0], *en['path'].split('/'))
                os.makedirs(os.path.dirname(o), exist_ok=True); open(o, 'wb').write(en['data']); print(o, en['size'], 'bytes')
            continue
        data, e, comp = F.load(p)
        o = os.path.join(a.out, os.path.basename(p) + '.bin')
        open(o, 'wb').write(data); print(o, len(data), 'bytes')


def cmd_pack(a):
    raw = open(a.raw, 'rb').read()
    out = F.lzss_compress(raw, '>' if a.be else '<')
    chk, _ = F.lzss_decompress(out)
    assert chk == raw, 'round-trip failed'
    open(a.out, 'wb').write(out); print(a.out, len(out), 'bytes (verified)')


def cmd_textures(a):
    os.makedirs(a.out, exist_ok=True)
    if is_fmdx(a.tin):
        sc = N.load_fmdx(a.tin)
        for t in sc.textures:
            p = os.path.join(a.out, t['name'] + '.png')
            open(p, 'wb').write(X.png_bytes(t['rgba'], t['width'], t['height'])); print(p, '%dx%d' % (t['width'], t['height']))
        return
    sc = F.load_scene(None, a.tin, a.gfx)
    for t in sc.textures:
        p = os.path.join(a.out, t['name'] + '.png')
        open(p, 'wb').write(X.png_bytes(t['rgba'], t['width'], t['height']))
        print(p, '%dx%d' % (t['width'], t['height']))
    json.dump(dict(materials=sc.materials, anims=sc.tin['anims'],
                   textures=[dict(t['header'], height=t['height'], mips=t['layout']['mips'] if t.get('layout') else 0) for t in sc.textures]),
              open(os.path.join(a.out, 'textures.json'), 'w'), indent=1)


def cmd_inject(a):
    tdata, te, _ = F.load(a.tin)
    tin = F.parse_tin(tdata, te)
    gdata, ge, _ = F.load(a.gfx)
    tex = tin['textures'][a.index]
    rgba, w, h = X.png_read(a.png)
    enc = F.encode_texture(tin['platform'], tex, rgba, w, h)
    g = bytearray(gdata); g[tex['offset']:tex['offset'] + tex['size']] = enc
    open(a.out, 'wb').write(F.lzss_compress(bytes(g), ge))
    print('wrote', a.out)


def cmd_inject_pack(a):
    data = open(a.pack, 'rb').read()
    rgba, w, h = X.png_read(a.png)
    e = next((x for x in N.fmdx_entries(data) if x['name'].lower() in (a.texture.lower(), a.texture.lower() + '.uvr')), None)
    if e is None:
        sys.exit('texture %s is not in %s' % (a.texture, a.pack))
    _, tw, th, _ = N.decode_uvr(e['data'])
    if (w, h) != (tw, th):
        sys.exit('%s is %dx%d; the texture is %dx%d' % (a.png, w, h, tw, th))
    out, n = N.replace_texture(data, a.texture, rgba)
    open(a.out, 'wb').write(out); print('wrote', a.out, '(%d copies of %s)' % (n, e['name']))


def cmd_convert(a):
    if all(is_fmdx(p) for p in a.level):
        sc = N.load_fmdx(a.level)                     # several packs (body + hair) combine into one character
    else:
        if len(a.level) > 1:
            sys.exit('only Ninja character packs (.bin) can be combined')
        a.level = a.level[0]
        tin, gfx, cp2 = companions(a.level)
        sc = F.load_scene(a.level, a.tin or tin, a.gfx or gfx, a.cp2 or cp2)
    for p in X.export(sc, a.out, cull=not a.double_sided):
        print('wrote', p)


def cmd_all(a):
    os.makedirs(a.out, exist_ok=True)
    for p in sorted(glob.glob(os.path.join(a.folder, '*'))):
        k, data, e, comp = kind_of(p)
        if k == 'fmdx':
            sc = N.load_fmdx(p); tin = gfx = cp2 = None
        elif k != 'level':
            continue
        else:
            tin, gfx, cp2 = companions(p)
            sc = F.load_scene(p, tin, gfx, cp2)
        name = os.path.basename(p).replace('.', '_')
        d = os.path.join(a.out, name); os.makedirs(d, exist_ok=True)
        X.write_textures(sc, os.path.join(d, 'textures'))
        for fmt in a.formats.split(','):
            X.export(sc, os.path.join(d, '%s.%s' % (name, fmt)), cull=not a.double_sided)
        json.dump(dict(platform=F.PLATFORM_NAMES.get(sc.platform), chunks=sc.chunks, lights=sc.lights, nodes=sc.nodes,
                       materials=sc.materials, meshes=[dict(name=m.name, kind=m.kind, source=m.source, verts=len(m.positions),
                                                            tris=len(m.tris), materials=m.materials()) for m in sc.meshes]),
                  open(os.path.join(d, 'scene.json'), 'w'), indent=1, default=str)
        print('%-12s -> %s  (%s, tin=%s gfx=%s)' % (os.path.basename(p), d, 'Ninja FMDX' if k == 'fmdx' else F.PLATFORM_NAMES.get(sc.platform),
                                                     os.path.basename(tin or '-'), os.path.basename(gfx or '-')))


def main():
    ap = argparse.ArgumentParser(description='Code K-On! extraction tool')
    sp = ap.add_subparsers(dest='cmd', required=True)
    s = sp.add_parser('info'); s.add_argument('files', nargs='+'); s.set_defaults(f=cmd_info)
    s = sp.add_parser('unpack'); s.add_argument('files', nargs='+'); s.add_argument('-o', '--out', default='unpacked'); s.set_defaults(f=cmd_unpack)
    s = sp.add_parser('pack'); s.add_argument('raw'); s.add_argument('out'); s.add_argument('--be', action='store_true'); s.set_defaults(f=cmd_pack)
    s = sp.add_parser('textures', help='decode textures: TIN GFX, or a character pack .bin'); s.add_argument('tin'); s.add_argument('gfx', nargs='?'); s.add_argument('-o', '--out', default='textures'); s.set_defaults(f=cmd_textures)
    s = sp.add_parser('inject'); s.add_argument('tin'); s.add_argument('gfx'); s.add_argument('index', type=int); s.add_argument('png')
    s.add_argument('-o', '--out', required=True); s.set_defaults(f=cmd_inject)
    s = sp.add_parser('inject-pack', help='replace a texture inside a Ninja FMDX character pack (.bin)')
    s.add_argument('pack'); s.add_argument('texture'); s.add_argument('png'); s.add_argument('-o', '--out', required=True); s.set_defaults(f=cmd_inject_pack)
    s = sp.add_parser('convert'); s.add_argument('level', nargs='+', help='a level, or one or more character packs'); s.add_argument('--tin'); s.add_argument('--gfx'); s.add_argument('--cp2')
    s.add_argument('-o', '--out', required=True)
    s.add_argument('--double-sided', action='store_true', help='turn off back-face culling (every material two-sided)'); s.set_defaults(f=cmd_convert)
    s = sp.add_parser('all'); s.add_argument('folder'); s.add_argument('-o', '--out', default='export')
    s.add_argument('--formats', default='glb,gltf,fbx,dae,smd,obj')
    s.add_argument('--double-sided', action='store_true', help='turn off back-face culling (every material two-sided)'); s.set_defaults(f=cmd_all)
    a = ap.parse_args(); a.f(a)


if __name__ == '__main__':
    main()
