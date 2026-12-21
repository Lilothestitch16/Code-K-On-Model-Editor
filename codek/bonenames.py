"""Bone names for Code Lyoko: Quest for Infinity skeletons (Wii/GameCube, PSP, PC/PS2).

The game files carry no bone names: a skeleton is only nbones x (s16 offset, parent). The characters were
built on a 3ds Max Biped, and their bones keep Biped's order and hierarchy exactly:

    root, Pelvis, L Thigh, L Calf, L Foot, L Toe0, R Thigh, R Calf, R Foot, R Toe0,
    Spine, Spine1, Neck (parent of the clavicles, at shoulder height), Head,
    L Clavicle, L UpperArm, L Forearm, L Hand, L FingerN + L FingerN1 (two bones per finger, thumb first),
    the same for the right arm, then extras on the pelvis (Odd's tail, Aelita's skirt).

So the names are recovered from that structure (same bone indices on every platform), using Biped's own
naming. The characters face +Z, so their left is +X. Other rigs (weapons, monsters) get names from tables
below, and any unknown rig falls back to Root + chain names by side.
"""


def _children(parents, b):
    return [c for c, p in enumerate(parents) if p == b]


def _chain(parents, b):
    """b and its single-child descendants."""
    out = [b]
    while True:
        k = _children(parents, out[-1])
        if len(k) != 1:
            return out
        out.append(k[0])


def _side(x, left_x):
    return 'L' if (x > 0) == (left_x > 0) else 'R'


def _biped(parents, world):
    n = len(parents)
    roots = [b for b in range(n) if parents[b] < 0]
    if len(roots) != 1 or n < 14:
        return None
    root = roots[0]
    k = _children(parents, root)
    if len(k) != 1:
        return None
    pelvis = k[0]
    pk = _children(parents, pelvis)
    legs = [c for c in pk if len(_chain(parents, c)) == 4 and world[_chain(parents, c)[-1]][1] < world[pelvis][1] * 0.25]
    ups = [c for c in pk if c not in legs and world[c][1] > world[pelvis][1]]
    if len(legs) != 2 or not ups:
        return None
    def top(c):                       # highest point of a branch: the spine reaches the head, a tail doesn't
        stack, best = [c], world[c][1]
        while stack:
            x = stack.pop(); best = max(best, world[x][1]); stack.extend(_children(parents, x))
        return best
    spine0 = max(ups, key=top)
    # facing: toes point forward; left = +X when facing +Z
    toe = _chain(parents, legs[0])[-1]
    foot = _chain(parents, legs[0])[-2]
    facing_z = world[toe][2] - world[foot][2]
    left_x = 1.0 if facing_z >= 0 else -1.0
    names = [None] * n
    names[root] = 'Bip01'
    names[pelvis] = 'Bip01 Pelvis'
    for c in legs:
        s = _side(world[c][0], left_x)
        for b, part in zip(_chain(parents, c), ('Thigh', 'Calf', 'Foot', 'Toe0')):
            names[b] = 'Bip01 %s %s' % (s, part)
    # spine up to the bone that carries the clavicles (Neck)
    b, spine = spine0, []
    while True:
        kids = _children(parents, b)
        sides = [c for c in kids if abs(world[c][0] - world[b][0]) > 30]
        if len(sides) >= 2:
            neck = b
            break
        if len(kids) != 1:
            return None
        spine.append(b)
        b = kids[0]
    for i, s in enumerate(spine):
        names[s] = 'Bip01 Spine' + ('' if i == 0 else str(i))
    names[neck] = 'Bip01 Neck'
    nk = _children(parents, neck)
    arms = [c for c in nk if abs(world[c][0] - world[neck][0]) > 30]
    heads = [c for c in nk if c not in arms]
    for h in heads:
        names[h] = 'Bip01 Head'
        # bones on the head (Yumi's hair): named by where they sit
        for c in _children(parents, h):
            d = [world[c][i] - world[h][i] for i in range(3)]
            fwd = d[2] * (1 if left_x > 0 else -1)
            where = ('Back' if fwd < 0 else 'Front') if abs(fwd) > abs(d[0]) else _side(d[0], left_x)
            for j, x in enumerate(_chain(parents, c)):
                names[x] = 'Bip01 Hair %s%s' % (where, '' if j == 0 else str(j))
    for c in arms:
        s = _side(world[c][0], left_x)
        ch = _chain(parents, c)
        for x, part in zip(ch, ('Clavicle', 'UpperArm', 'Forearm', 'Hand')):
            names[x] = 'Bip01 %s %s' % (s, part)
        if len(ch) >= 4:
            hand = ch[3]
            f = 0
            for fc in _children(parents, hand):
                ch2 = _chain(parents, fc)
                reach = max(abs(world[x][0] - world[hand][0]) + abs(world[x][2] - world[hand][2]) for x in ch2)
                if reach > 2000:          # far longer than a finger: a weapon held in the hand (William's sword)
                    for j, x in enumerate(ch2):
                        names[x] = 'Bip01 %s Weapon%s' % (s, '' if j == 0 else str(j))
                    continue
                for j, x in enumerate(ch2):
                    names[x] = 'Bip01 %s Finger%d%s' % (s, f, '' if j == 0 else str(j))
                f += 1
    # extras on the pelvis: tails (chains going back) and skirt / cloth bones (single bones round the hips)
    extras = [c for c in pk if c not in legs and c != spine0]
    tails = [c for c in extras if len(_chain(parents, c)) > 1]
    for t, c in enumerate(tails):
        for j, x in enumerate(_chain(parents, c)):
            names[x] = 'Bip01 Tail' + ('' if t == 0 else str(t + 1)) + ('' if j == 0 else str(j))
    for c in extras:
        if names[c] is not None:
            continue
        d = [world[c][i] - world[pelvis][i] for i in range(3)]
        fwd = d[2] * (1 if left_x > 0 else -1)
        if abs(d[0]) > 1.5 * abs(fwd):
            where = 'Side'
        else:
            where = 'Front' if fwd > 0 else 'Back'
        names[c] = 'Bip01 Skirt %s %s' % (where, _side(d[0], left_x))
    return names


# rigs that aren't Bipeds, by model name (the part after PLAY_/NMI_/WEAPON_ is matched)
def _table(name, parents, world):
    n = len(parents)
    up = name.upper()
    if n == 1:
        return ['Root']
    if 'WINGS' in up and n == 11:
        names = ['Wings Root'] + [None] * 10
        for c in _children(parents, 0):
            s = _side(world[c][0], 1.0)
            base = c
            names[base] = 'Wing %s Base' % s
            mid = _children(parents, base)[0]
            names[mid] = 'Wing %s Arm' % s
            k = _children(parents, mid)
            tip = min(k, key=lambda x: len(_children(parents, x)))
            names[tip] = 'Wing %s Tip' % s
            for x in k:
                if x != tip:
                    names[x] = 'Wing %s Feather' % s
                    for j, y in enumerate(_children(parents, x)):
                        names[y] = 'Wing %s Feather Tip' % s
        return names if None not in names else None
    if 'FAN' in up and n == 3:
        names = ['Fan Root', None, None]
        for c in _children(parents, 0):
            names[c] = 'Fan Blade %s' % _side(world[c][0], 1.0)
        return names
    if 'BLOCK' in up and n == 14:
        names = ['Body'] + [None] * 13
        for c in _children(parents, 0):
            k = _children(parents, c)
            if not k:
                names[c] = 'Top'
                continue
            z = world[c][2]
            row = 'Front' if z > 300 else ('Back' if z < -300 else 'Mid')
            s = _side(world[c][0], 1.0)
            names[c] = 'Leg %s %s Upper' % (row, s)
            names[k[0]] = 'Leg %s %s Lower' % (row, s)
        return names if None not in names else None
    if 'DESERT_HORS' in up and n == 36:          # Desert boss horse (L150): body, 4 legs, neck / head, tail
        return _desert_horse(parents, world)
    if 'DESERT_BRAS' in up and n == 18:          # Desert boss arm (L150): body, arm with 4 plates, 6 spikes
        names = ['Body'] + [None] * 17
        k = _children(parents, 0)
        arm = [c for c in k if _children(parents, c) and len(_children(parents, c)) > 1]
        if len(arm) != 1:
            return None
        names[arm[0]] = 'Arm'
        plates = sorted(_children(parents, arm[0]), key=lambda c: sum((world[c][i] - world[arm[0]][i]) ** 2 for i in range(3)))   # nearest first
        for i, c in enumerate(plates):
            names[c] = 'Arm Plate %d' % (i + 1)
        for i, c in enumerate(x for x in k if x != arm[0]):
            names[c] = 'Spike %d' % (i + 1)
            for y in _children(parents, c):
                names[y] = 'Spike %d Tip' % (i + 1)
        return names if None not in names else None
    if 'DESERT_CROS' in up and n == 5:           # Desert boss cross (L150): four arms on one pivot
        return ['Cross Root'] + ['Cross Arm %d' % i for i in range(1, 5)]
    if up.endswith('_MAN') and n == 13:          # William's Manta
        names = ['Manta Root'] + [None] * 12
        for c in _children(parents, 0):
            if world[c][2] > world[0][2]:        # body, forward
                names[c] = 'Manta Body'
                for x in _children(parents, c):
                    k = _chain(parents, x)
                    if len(k) == 1:
                        names[x] = 'Manta Head'
                    else:
                        s = _side(world[x][0], 1.0)
                        for j, y in enumerate(k):
                            names[y] = 'Manta Wing %s %d' % (s, j + 1)
            else:
                for j, y in enumerate(_chain(parents, c)):
                    names[y] = 'Manta Tail' + ('' if j == 0 else str(j))
        return names if None not in names else None
    return None


def _desert_horse(parents, world):
    names = [None] * len(parents)
    names[0] = 'Body'
    for c in _children(parents, 0):
        ch = _chain(parents, c)
        d = [world[c][i] - world[0][i] for i in range(3)]
        if len(ch) == 5 and abs(d[0]) > 500:                     # legs: front = +Z, left = +X
            where = '%s %s' % ('Front' if d[2] > 0 else 'Back', _side(d[0], 1.0))
            for x, part in zip(ch, ('Upper', 'Lower', 'Ankle', 'Spike', 'Spike Tip')):
                names[x] = 'Leg %s %s' % (where, part)
        elif world[c][1] > world[0][1]:                          # neck up to the head
            x, j = c, 0
            while len(_children(parents, x)) == 1:
                names[x] = 'Neck' + ('' if j == 0 else str(j)); j += 1; x = _children(parents, x)[0]
            names[x] = 'Neck' + ('' if j == 0 else str(j))
            for y in _children(parents, x):
                if not _children(parents, y):
                    names[y] = 'Horn %s' % _side(world[y][0] - world[x][0], 1.0)
                else:
                    h = _chain(parents, y)
                    for z, part in zip(h, ('Head', 'Head1', 'Face')):
                        names[z] = part
                    for z in _children(parents, h[-1]):
                        dz = [world[z][i] - world[h[-1]][i] for i in range(3)]
                        names[z] = 'Jaw' if abs(dz[0]) < 300 else 'Face %s' % _side(dz[0], 1.0)
        else:                                                    # tail, going back
            for j, x in enumerate(_chain(parents, c)):
                names[x] = 'Tail' + ('' if j == 0 else str(j))
    return names if None not in names else None


def _generic(parents, world):
    n = len(parents)
    names = [None] * n
    for b in range(n):
        if parents[b] < 0:
            names[b] = 'Root' if sum(1 for p in parents if p < 0) == 1 else 'Root%d' % b
    count = 0
    for b in range(n):
        p = parents[b]
        if p >= 0 and (names[p] is not None and (len(_children(parents, p)) > 1 or parents[p] < 0)) and names[b] is None:
            count += 1
            s = 'C' if abs(world[b][0]) < 30 else _side(world[b][0], 1.0)
            for j, x in enumerate(_chain(parents, b)):
                names[x] = 'Chain%02d %s %d' % (count, s, j + 1)
    for b in range(n):
        if names[b] is None:
            names[b] = 'Bone%02d' % b
    return names


def bone_names(model_name, parents, world):
    """Names for a skeleton: parents (-1 for roots) and bind-pose world positions (game units)."""
    names = _biped(parents, world) or _table(model_name or '', parents, world) or _generic(parents, world)
    # any bone the rules missed keeps its index name; make names unique
    seen = {}
    out = []
    for b, nm in enumerate(names):
        nm = nm or 'Bone%02d' % b
        if nm in seen:
            seen[nm] += 1
            nm = '%s %d' % (nm, seen[nm])
        else:
            seen[nm] = 0
        out.append(nm)
    return out
