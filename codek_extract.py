#!/usr/bin/env python3
"""Code K-On! extractor: pulls everything out of Code Lyoko level files in one go.

    python codek_extract.py FILE [FILE ...] [-o OUTDIR] [-f glb,fbx,obj] [--no-models] [--double-sided]

Accepted inputs (any mix, any platform):
  L*.GCN / L*.PC / L*.PSP   level            -> decompressed data, every chunk raw, level.json,
                                                 models (world + objects, bones, clips) in the chosen formats,
                                                 textures (PNG) when the level's tin/gfx files sit next to it
  L*tin.pc / L*gfx.pc       texture pair     -> every texture as PNG + textures.json (materials, anim table)
  L*.cp2                    control points   -> cp2.json (groups, points, links) + cp2.obj (points and links)
  chr_*.bin                 K-On! pack       -> the pack's files in their folder tree + models + textures
  CAM.BIN                   cameras          -> cam.json (position, zone, yaw, pitch, zoom, ...) + cam.obj
  DATA.BIN / DATAB.BIN      entity tables    -> data.json (sections, entity kinds and positions) + data.obj + raw sections
On Windows you can also drop files onto Extract.bat.
"""
import argparse, glob, json, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from codek import formats as F, exporters as X, ninja as N   # noqa: E402

PLATFORMS = {3: 'PC', 4: 'GameCube', 6: 'PSP'}


def _write(path, data, log):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    mode = 'w' if isinstance(data, str) else 'wb'
    with open(path, mode, **({'encoding': 'utf-8'} if mode == 'w' else {})) as f:
        f.write(data)
    log.append(path)


def _json(path, obj, log):
    _write(path, json.dumps(obj, indent=1, default=lambda o: list(o) if isinstance(o, (tuple, set)) else str(o)), log)


def _is_fmdx(path):
    with open(path, 'rb') as f:
        return f.read(4) == b'FMDX'


def _kind(path):
    if _is_fmdx(path):
        return 'fmdx'
    low = os.path.basename(path).lower()
    if low.endswith('.cp2'): return 'cp2'
    if low.startswith('cam') and low.endswith('.bin'): return 'cam'
    if low.startswith('data') and low.endswith('.bin'): return 'databin'
    if low.endswith('tin.pc'): return 'tin'
    if low.endswith('gfx.pc'): return 'gfx'
    data, e, _ = F.load(path)
    if len(data) >= 16 and data[12:16] in (b'DLWM', b'MWLD'): return 'level'
    if 'tin' in low: return 'tin'
    if 'gfx' in low: return 'gfx'
    return 'unknown'


def _sibling(path, suffixes):
    """L2.GCN -> L2tin.pc / L2gfx.pc / L2.cp2 next to it (case-insensitive)."""
    folder, fn = os.path.split(os.path.abspath(path))
    stem = fn.rsplit('.', 1)[0].lower()
    for s in suffixes:
        s = s.lower()
        if stem.endswith(('tin', 'gfx')):
            stem2 = stem[:-3]
        else:
            stem2 = stem
        for cand in os.listdir(folder):
            if cand.lower() == stem2 + s:
                return os.path.join(folder, cand)
    return None


def _textures(sc, folder, log):
    for t in getattr(sc, 'textures', []) or []:
        if t.get('rgba') is None:
            continue
        _write(os.path.join(folder, t['name'] + '.png'), X.png_bytes(t['rgba'], t['width'], t['height']), log)


def _models(sc, folder, name, formats, cull, log):
    os.makedirs(folder, exist_ok=True)
    for fmt in formats:
        try:
            for p in X.export(sc, os.path.join(folder, name + '.' + fmt), cull=cull):
                log.append(p)
        except Exception as ex:                     # one format failing should not stop the rest
            print('   %s export failed: %s' % (fmt, ex))


# ------------------------------------------------------------------------------------------------ levels
def extract_level(path, out, formats, cull):
    name = os.path.basename(path).rsplit('.', 1)[0]
    folder = os.path.join(out, name); log = []
    data, e, comp = F.load(path)
    h = F.parse_chunks(data, e)
    _write(os.path.join(folder, name + '_decompressed.bin'), data, log)
    info = dict(file=os.path.basename(path), platform=PLATFORMS.get(h['platform'], h['platform']),
                endian='big' if e == '>' else 'little', compressed=bool(comp), version=h['version'], chunks=[])
    for i, ch in enumerate(h['chunks']):
        raw = data[ch['data_offset']:ch['end']]
        _write(os.path.join(folder, 'chunks', '%02d_%s.bin' % (i, ch['tag'])), raw, log)
        entry = dict(tag=ch['tag'], offset=ch['offset'], size=ch['size'], bytes_to_next=len(raw))
        try:
            if ch['tag'] == 'SONA':
                entry['names'] = F.parse_sona(data, e, ch)
            elif ch['tag'] == 'LIGT':
                entry['lights'] = F.parse_ligt(data, e, ch)
        except Exception as ex:
            entry['error'] = str(ex)
        info['chunks'].append(entry)
    for blk in F.find_gx_blocks(data, 12, len(data)):
        info.setdefault('gx_display_lists', {}).setdefault(blk['tag'], 0)
        info['gx_display_lists'][blk['tag']] += 1

    tin = _sibling(path, ['tin.pc']); gfx = _sibling(path, ['gfx.pc']); cp2 = _sibling(path, ['.cp2'])
    info['companions'] = dict(tin=tin and os.path.basename(tin), gfx=gfx and os.path.basename(gfx), cp2=cp2 and os.path.basename(cp2))
    sc = F.load_scene(path, tin, gfx, None, decode_textures=bool(tin and gfx))
    info['meshes'] = []
    for m in sc.meshes:
        md = dict(name=m.name, kind=m.kind, source=m.source, vertices=len(m.positions), triangles=len(m.tris),
                  materials=m.materials())
        meta = getattr(m, 'meta', {}) or {}
        if meta.get('groups'):
            md['world_groups'] = [dict(name=g['name'], vertex_base=g['vertex_base'], face_start=g['face_start'],
                                       face_count=g['face_count']) for g in meta['groups']]
        skel = getattr(m, 'skeleton', None)
        if skel is not None:
            md['bones'] = len(skel.parents)
        if getattr(m, 'clips', None):
            md['clips'] = [dict(name=c.get('name'), frames=c.get('frames')) for c in m.clips]
        info['meshes'].append(md)
    _textures(sc, os.path.join(folder, 'textures'), log)
    if formats:
        _models(sc, os.path.join(folder, 'models'), name, formats, cull, log)
    _json(os.path.join(folder, 'level.json'), info, log)
    if cp2:
        log += extract_cp2(cp2, folder, quiet=True)
    return log


# ------------------------------------------------------------------------------------------------ textures
def extract_textures(path, out, done):
    """tin.pc + gfx.pc are a pair: either one brings the other along."""
    kind = _kind(path)
    tin = path if kind == 'tin' else _sibling(path, ['tin.pc'])
    gfx = path if kind == 'gfx' else _sibling(path, ['gfx.pc'])
    key = (tin and os.path.abspath(tin), gfx and os.path.abspath(gfx))
    if key in done:
        return None
    done.add(key)
    name = os.path.basename(tin or gfx).rsplit('.', 1)[0]
    name = name[:-3] if name.lower().endswith(('tin', 'gfx')) else name
    folder = os.path.join(out, name + '_textures'); log = []
    for p in (tin, gfx):
        if p:
            data, e, comp = F.load(p)
            _write(os.path.join(folder, os.path.basename(p) + '_decompressed.bin'), data, log)
    if not (tin and gfx):
        print('   %s: its %s partner was not found next to it; only the raw data was written'
              % (os.path.basename(path), 'gfx.pc' if tin else 'tin.pc'))
        if tin:
            data, e, _ = F.load(tin)
            _json(os.path.join(folder, 'tin.json'), F.parse_tin(data, e), log)
        return log
    sc = F.load_scene(None, tin, gfx)
    _textures(sc, folder, log)
    _json(os.path.join(folder, 'textures.json'), dict(
        materials=sc.materials, anims=sc.tin['anims'],
        textures=[dict(t['header'], name=t['name'], width=t['width'], height=t['height'], mips=t['layout']['mips'] if t.get('layout') else 0, unused=bool(t.get('unused')))
                  for t in sc.textures]), log)
    return log


# ------------------------------------------------------------------------------------------------ cp2
def extract_cp2(path, out, quiet=False):
    name = os.path.basename(path).rsplit('.', 1)[0]
    folder = out if quiet else os.path.join(out, name + '_cp2'); log = []
    data, e, comp = F.load(path)
    c = F.parse_cp2(data, e)
    c.pop('raw', None)
    _json(os.path.join(folder, name + '_cp2.json'), c, log)
    if c.get('points'):
        # points as vertices, links as edges (coordinates as stored; they do not line up with the world mesh)
        ids = {}
        lines = ['# %s control points: %d points, %d links' % (os.path.basename(path), len(c['points']), len(c['links']))]
        for k, pt in enumerate(c['points']):
            ids[pt['id']] = k + 1
            lines.append('v %g %g %g' % tuple(pt['pos']))
        for g in range(len(c['groups'])):
            members = [ids[pt['id']] for pt in c['points'] if pt['group'] == g]
            if members:
                lines.append('o %s' % (c['groups'][g]['name'] or 'group%02d' % g))
                lines.append('p ' + ' '.join(map(str, members)))
        links = [(ids[l['src']], ids[l['dst']]) for l in c['links'] if l['src'] in ids and l['dst'] in ids]
        if links:
            lines.append('o links')
            lines += ['l %d %d' % ab for ab in links]
        _write(os.path.join(folder, name + '_cp2.obj'), '\n'.join(lines) + '\n', log)
    return log


# ------------------------------------------------------------------------------------------------ CAM.BIN / DATA.BIN
def _cam_forward(yaw, pitch):
    # assumed convention: yaw about +Y from +Z, pitch down from horizontal (degrees)
    import math
    y, p = math.radians(yaw), math.radians(pitch)
    return [math.sin(y) * math.cos(p), -math.sin(p), math.cos(y) * math.cos(p)]


def extract_cam(path, out):
    name = os.path.basename(path).rsplit('.', 1)[0]; folder = os.path.join(out, name + '_cam'); log = []
    cams = F.parse_cam(open(path, 'rb').read())
    _json(os.path.join(folder, name + '.json'), cams, log)
    lines = ['# %s: %d cameras (positions in metres, own coordinate space; lines = assumed view direction)' % (os.path.basename(path), len(cams))]
    vi = 1
    for zone in sorted({c['zone'] for c in cams}):
        lines.append('o zone_%02d' % zone)
        for c in cams:
            if c['zone'] != zone: continue
            f = _cam_forward(c['yaw'], c['pitch'])
            lines.append('v %g %g %g' % tuple(c['pos'])); lines.append('v %g %g %g' % tuple(c['pos'][k] + 2 * f[k] for k in range(3)))
            lines.append('l %d %d' % (vi, vi + 1)); vi += 2
    _write(os.path.join(folder, name + '.obj'), '\n'.join(lines) + '\n', log)
    return log


def extract_databin(path, out):
    name = os.path.basename(path).rsplit('.', 1)[0]; folder = os.path.join(out, name + '_data'); log = []
    d = F.parse_data_bin(open(path, 'rb').read())
    _json(os.path.join(folder, name + '.json'), d, log)
    lines = ['# %s: entity positions per section (metres, CAM.BIN coordinate space)' % os.path.basename(path)]
    for sec in d['sections']:
        if not sec['entities']: continue
        lines.append('o section_%02d' % sec['index'])
        start = sum(len(x['entities']) for x in d['sections'][:sec['index']]) + 1
        for e in sec['entities']: lines.append('v %g %g %g' % tuple(e['pos']))
        lines.append('p ' + ' '.join(str(start + k) for k in range(len(sec['entities']))))
    _write(os.path.join(folder, name + '.obj'), '\n'.join(lines) + '\n', log)
    for i, sec in enumerate(d['sections']):
        if sec['size']:
            _write(os.path.join(folder, 'sections', '%02d.bin' % i), open(path, 'rb').read()[sec['offset']:sec['offset'] + sec['size']], log)
    return log


# ------------------------------------------------------------------------------------------------ K-On! packs
def extract_pack(path, out, formats, cull):
    name = os.path.basename(path).rsplit('.', 1)[0]
    folder = os.path.join(out, name); log = []
    for en in N.fmdx_entries(open(path, 'rb').read()):
        _write(os.path.join(folder, 'files', *en['path'].split('/')), en['data'], log)
    sc = N.load_fmdx(path)
    _textures(sc, os.path.join(folder, 'textures'), log)
    if formats:
        _models(sc, os.path.join(folder, 'models'), name, formats, cull, log)
    return log


def main(argv=None):
    ap = argparse.ArgumentParser(description='Extract Code Lyoko levels (.gcn/.pc/.psp), texture files (tin.pc/gfx.pc), '
                                             'control points (.cp2) and K-On! packs (.bin).')
    ap.add_argument('files', nargs='+', help='files or folders (folders are scanned)')
    ap.add_argument('-o', '--out', default=None, help='output folder (default: <first file folder>/extracted)')
    ap.add_argument('-f', '--formats', default='glb,fbx', help='model formats: glb,gltf,fbx,dae,smd,obj (default glb,fbx)')
    ap.add_argument('--no-models', action='store_true', help='skip model export')
    ap.add_argument('--double-sided', action='store_true', help='export materials double-sided (no back-face culling)')
    a = ap.parse_args(argv)

    files = []
    for p in a.files:
        files += sorted(glob.glob(os.path.join(p, '*'))) if os.path.isdir(p) else [p]
    files = [p for p in files if os.path.isfile(p)]
    if not files:
        sys.exit('no files')
    out = a.out or os.path.join(os.path.dirname(os.path.abspath(files[0])), 'extracted')
    formats = [] if a.no_models else [f.strip().lower() for f in a.formats.split(',') if f.strip()]
    cull = not a.double_sided
    tex_done = set(); total = 0
    # a level's .cp2 is written into the level's folder; skip it when it is also in the list
    cp2_done = set()
    for p in files:
        if os.path.basename(p).lower().endswith(('.gcn', '.pc', '.psp')) and not os.path.basename(p).lower().endswith(('tin.pc', 'gfx.pc')):
            c = _sibling(p, ['.cp2'])
            if c: cp2_done.add(os.path.abspath(c))
    for p in files:
        try:
            k = _kind(p)
        except Exception as ex:
            print('skip %s (%s)' % (p, ex)); continue
        print('%s  [%s]' % (os.path.basename(p), k))
        try:
            if k == 'level':
                log = extract_level(p, out, formats, cull)
            elif k in ('tin', 'gfx'):
                log = extract_textures(p, out, tex_done)
                if log is None:
                    print('   written with its tin/gfx partner'); continue
            elif k == 'cp2':
                if os.path.abspath(p) in cp2_done:
                    print('   written with its level'); continue
                log = extract_cp2(p, out)
            elif k == 'fmdx':
                log = extract_pack(p, out, formats, cull)
            elif k == 'cam':
                log = extract_cam(p, out)
            elif k == 'databin':
                log = extract_databin(p, out)
            else:
                data, e, comp = F.load(p)
                log = []
                _write(os.path.join(out, os.path.basename(p) + ('_decompressed.bin' if comp else '.bin')), data, log)
        except Exception as ex:
            print('   failed: %s' % ex); continue
        total += len(log)
        print('   %d files' % len(log))
    print('done: %d files in %s' % (total, out))


if __name__ == '__main__':
    main()
