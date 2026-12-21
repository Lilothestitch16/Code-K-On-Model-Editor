"""Texture names for Code Lyoko: Quest for Infinity levels (Wii/GameCube, PSP and PC/PS2 builds).

The files store no texture names: a `tin.pc` texture record is only (format, size, width, offset) and its
material records carry a texture index and flags (the extra word is always 0, so no name hash either). What
the files do name is everything that uses a texture: the DYNO objects (`PLAY_AELITA`, `WEAPON_WINGS`), the
MWLD world groups (`LAND_04`, `POCHOIR_03`, `OBMD_TOWER`, `SALLE_06`, `RAIL01`) and the STAO scenery
prototypes (`OBMS_DESERT_TREE01`, via the SONA name table). So each texture is named after what uses it:

  * owner: the object, world group or prototype that draws it. Several owners of one family (`LAND_04`,
    `LAND_07`; `NMI_WILLIAM`, `NMI_WILLIAM2`; `BOSS_DESERT_LINE`, `BOSS_DESERT_LINE_1`) give the family name
    (`LAND`, `NMI_WILLIAM`); otherwise the owner drawing most triangles with it wins. Unnamed world groups
    (`01`, `02`) and the four-triangle floor of character levels are `World`.
  * flip-books: textures their main owner draws mostly as frames of an animated material get `_frameN`
    (their place in the first sequence they play in).
  * body part: when one owner has several textures, skinned ones are told apart by the bones their
    vertices follow: `Head` (head, neck, hair), `Hands`, `Body` on Biped characters; on other rigs the
    single bone a texture sits on (`BOSS_DESERT_HORS_LegFrontRSpike`).
  * anything still equal is numbered `_01`, `_02` in texture order; an unused texture is `unused_NN`, an
    empty slot (offset 0xFFFFFFFF) `empty_NN`.

The animation table's `type` is the flip-book's frame count (1 = a plain material): L104's shield is type 6
over materials 3-8 (textures 4-9), L2's desert sky type 21 over materials 41-61.

Wii and GameCube discs share the .GCN files; the PC files are the PS2 build's data (VIF packets, PSMT8
textures), so the PC names are the PS2 names. A level gives the same names on every platform it was
checked on, except textures a build leaves out (PSP L2's empty slots) and STAO-only textures on PC/PSP,
whose scenery display lists are not decoded there (those keep the GameCube names when the GameCube level
is given as `reference`).
"""
import re
import struct
from collections import Counter, defaultdict


def anim_frames(tin, mat):
    """Material id (index into the tin's animation table) -> [(texture, (animation id, frame) or None)]."""
    anims, mats = tin['anims'], tin['materials']
    if not (0 <= mat < len(anims)):
        return []
    a = anims[mat]
    n = 1 if a['type'] <= 1 else a['type']
    out = []
    for k in range(n):
        mi = a['index'] + k
        if 0 <= mi < len(mats):
            out.append((mats[mi]['texture'], (mat, k) if n > 1 else None))
    return out


def stao_draws(data, e, chunks):
    """GameCube STAO: [(material, prototype name, triangles)] for every STDL display list. Each 0x34-byte prototype
    record holds 8 slot offsets (+0x08, -1 = none) into the STDL area, which starts at the first list."""
    from . import formats as F
    st = [c for c in chunks if c['tag'] == 'STAO']
    so = [c for c in chunks if c['tag'] == 'SONA']
    if not st or not so:
        return []
    st = st[0]
    names = F.parse_sona(data, e, so[0])
    blocks = [b for b in F.find_gx_blocks(data, st['offset'], st['end']) if b['tag'] == 'STDL']
    if not blocks:
        return []
    s = st['data_offset']
    nf, nv, nc, npro, ninst, _ = struct.unpack_from(e + '6I', data, s)
    p = s + 24 + nf * 20 + nv * 12 + nc * 8
    starts = []
    for i in range(npro):
        for k in range(8):
            off = struct.unpack_from(e + 'I', data, p + i * 0x34 + 8 + k * 4)[0]
            if off != 0xFFFFFFFF:
                starts.append((off, names[i] if i < len(names) else 'STAO_%02d' % i))
    starts.sort()
    base = blocks[0]['offset'] - 16
    out = []
    for b in blocks:
        rel = b['offset'] - 16 - base
        owner = 'STAO'
        for off, nm in starts:
            if off <= rel:
                owner = nm
            else:
                break
        tris = 0
        try:
            prims, _ = F.parse_gx_dl(data, b['dl'], b['end'], 0x10000)
            for kind, idx in prims or []:
                tris += len(idx) // 3 if kind == F.GX_TRIS else len(idx) // 2 if kind == F.GX_QUADS else max(0, len(idx) - 2)
        except Exception:
            pass
        out.append((b['material'], owner, max(1, tris)))
    return out


def _owner(name, mesh_names):
    m = re.match(r'^(.*)_(\d+)$', name)
    if m and m.group(1) in mesh_names:          # the readers' suffix for repeated object names
        return m.group(1)
    return name


def _family(name):
    """LAND_04 -> LAND, NMI_WILLIAM2 -> NMI_WILLIAM, OBMS_REVETEMENT_ODD_01_A -> OBMS_REVETEMENT_ODD_A."""
    words = [re.sub(r'\d+$', '', w) for w in name.split('_')]
    return '_'.join(w for w in words if w) or name


def _common_words(names):
    parts = [n.split('_') for n in names]
    out = []
    for ws in zip(*parts):
        if len(set(ws)) != 1:
            break
        out.append(ws[0])
    return out


def _region(bones):
    """bones: Counter of bone name -> weight. Biped: Head / Hands / Body; other rigs: the one bone."""
    tot = sum(bones.values()) or 1.0
    if any(n.startswith('Bip01') for n in bones):
        head = sum(w for n, w in bones.items() if re.search(r'Head|Neck|Hair|Pony', n)) / tot
        hand = sum(w for n, w in bones.items() if re.search(r'Hand|Finger', n)) / tot
        return 'Head' if head >= 0.6 else 'Hands' if hand >= 0.6 else 'Body'
    n, w = bones.most_common(1)[0]
    if w / tot >= 0.9 and n not in ('Root', 'Body'):
        return n.replace(' ', '')
    return None


# Scenery-only textures of the world levels, named from the GameCube files (whose STAO display lists are
# decoded). PC and PSP store the scenery as pre-lit geometry per placed instance, not decoded yet; their
# texture order is the GameCube one (checked on L2), so these names fill in for them.
SCENERY = {
    'L1': {2: 'BLOCK_01', 3: 'BLOCK_02', 4: 'FRELION_01', 5: 'FRELION_02', 6: 'KANKRELA', 7: 'KRABE_01',
           8: 'KRABE_02', 9: 'MEGATANK_01', 10: 'MEGATANK_02', 11: 'MEGATANK_03', 12: 'RAMPANT',
           13: 'TARENTULE_01', 14: 'TARENTULE_02', 15: 'OBMS_TEST_OMBRE'},
    'L2': {12: 'OBMS_DESERT_01', 18: 'OBMS_DESERT_02', 19: 'OBMS_REVETEMENT_ODD_A_frame0',
           20: 'OBMS_REVETEMENT_ODD_A_frame1', 21: 'OBMS_REVETEMENT_ODD_A_frame2', 22: 'OBMS_REVETEMENT_ODD_A_frame3',
           23: 'OBMS_REVETEMENT_ODD_B_frame0', 24: 'OBMS_REVETEMENT_ODD_B_frame1', 25: 'OBMS_REVETEMENT_ODD_B_frame2',
           26: 'OBMS_REVETEMENT_ODD_B_frame3', 27: 'OBMS_DESERT_TREE'},
    'L14': {21: 'OBMS_REVETEMENT_ODD_A_frame0', 22: 'OBMS_REVETEMENT_ODD_A_frame1', 23: 'OBMS_REVETEMENT_ODD_A_frame2',
            24: 'OBMS_REVETEMENT_ODD_A_frame3', 25: 'OBMS_REVETEMENT_ODD_B_frame0', 26: 'OBMS_REVETEMENT_ODD_B_frame1',
            27: 'OBMS_REVETEMENT_ODD_B_frame2', 28: 'OBMS_REVETEMENT_ODD_B_frame3'},
}


def texture_names(sc, data=None, e=None, chunks=None, reference=None):
    """One name per texture of the scene's tin (see the module notes). reference: names from the same
    level on another platform, used for textures this file gives no owner (PC/PSP scenery)."""
    tin = getattr(sc, 'tin', None)
    if not tin:
        return []
    ntex = len(tin['textures'])
    mesh_names = set(m.name for m in sc.meshes)
    use = defaultdict(Counter)         # texture -> (owner, frame) -> triangles
    bones = defaultdict(Counter)       # (texture, owner) -> bone -> weight
    for m in sc.meshes:
        if m.kind == 'collision':
            continue
        sk = m.skeleton if m.skin_verts else None
        ranges = m.meta.get('group_tris') if m.kind == 'world' else None
        for gname, a, b in (ranges or [('' if m.kind == 'world' else m.name, 0, len(m.tris))]):
            if m.kind == 'world':
                owner = gname if gname and not re.match(r'^\d*$', gname) else 'World'
            else:
                owner = _owner(m.name, mesh_names)
            for t in m.tris[a:b]:
                fr = anim_frames(tin, t[3])
                for ti, k in fr:
                    use[ti][(owner, k)] += 1
                if sk:
                    for ti, k in fr:
                        C = bones[(ti, owner)]
                        for v in t[:3]:
                            p1, p2, b0, b1, w0, w1 = m.skin_verts[v]
                            if b1 == 255 or w1 == 0:
                                C[sk.names[b0]] += 1.0
                            else:
                                tw = float(w0 + w1) or 1.0
                                C[sk.names[b0]] += w0 / tw; C[sk.names[b1]] += w1 / tw
    if data is not None and chunks is not None and getattr(sc, 'platform', None) == 4:
        scen = defaultdict(Counter)
        for mat, owner, ntri in stao_draws(data, e, chunks):
            for ti, k in anim_frames(tin, mat):
                scen[ti][(owner, k)] += ntri
        # scenery names only textures no object or world group draws, so every platform agrees
        # (PC/PSP scenery is not decoded)
        for ti, c in scen.items():
            if ti not in use or sum(use[ti].values()) < 0.05 * (sum(use[ti].values()) + sum(c.values())):
                use[ti] = c

    names, dominant = [], []
    for ti in range(ntex):
        hdr = tin['textures'][ti]
        if hdr.get('offset') == 0xFFFFFFFF:
            names.append('empty_%02d' % ti); dominant.append(None); continue
        u = use.get(ti)
        if reference is None and getattr(sc, 'platform', None) != 4:
            ref = SCENERY.get(str(getattr(sc, 'name', '')).upper(), {}).get(ti)
            if ref:
                names.append(ref); dominant.append(None); continue
        if not u:
            ref = reference[ti] if reference and ti < len(reference) else None
            names.append(ref if ref and not ref.startswith(('unused_', 'empty_')) else 'unused_%02d' % ti)
            dominant.append(None); continue
        by_owner = Counter()
        for (o, k), n in u.items():
            by_owner[o] += n
        total = sum(by_owner.values())
        stray = [o for o, n in by_owner.items() if n < 0.02 * total]
        if len(stray) < len(by_owner):              # a few stray triangles don't decide a name
            for o in stray:
                del by_owner[o]
            u = Counter({(o, k): n for (o, k), n in u.items() if o in by_owner})
        fams = set(_family(o) for o in by_owner)
        top = by_owner.most_common(1)[0][0]
        common = _common_words(list(by_owner))
        if len(by_owner) > 1 and len(fams) == 1:
            base = fams.pop()                       # LAND, NMI_WILLIAM, OBMS_REVETEMENT_ODD_A
        elif len(by_owner) > 1 and len(common) >= 2 and not all(o == 'World' for o in by_owner):
            base = '_'.join(common)                 # BOSS_DESERT, OBMS_DESERT
        else:
            base = top                              # the owner drawing most with it
        # mostly a flip-book frame for its main owner: its place in the first sequence it plays in
        fr = [(k, n) for (o, k), n in u.items() if o == top and k is not None]
        if fr and sum(n for _, n in fr) > sum(n for (o, k), n in u.items() if o == top and k is None):
            base += '_frame%d' % min(k for k, _ in fr)[1]
        names.append(base); dominant.append(top if len(by_owner) == 1 else None)

    # tell apart textures that got the same name: body part first, then numbers
    groups = defaultdict(list)
    for ti, n in enumerate(names):
        groups[n].append(ti)
    for n, tis in groups.items():
        if len(tis) < 2:
            continue
        for ti in tis:
            o = dominant[ti]
            r = _region(bones[(ti, o)]) if o and bones.get((ti, o)) else None
            if r:
                names[ti] = n + '_' + r
    groups = defaultdict(list)
    for ti, n in enumerate(names):
        groups[n].append(ti)
    for n, tis in groups.items():
        if len(tis) > 1:
            for j, ti in enumerate(tis):
                names[ti] = '%s_%02d' % (n, j + 1)
    return [re.sub(r'[^A-Za-z0-9_]', '_', n) for n in names]
