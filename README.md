# Code K-On! toolkit

Reverse-engineered tools for two engines:

* **Code Lyoko level packages** (`L1xx`/`L2xx`, PC / PSP / GameCube): characters Odd (L100), Ulrich (L102/L103), Aelita (L104/L105), Yumi (L106/L107), William (L123), the Block monster (L110), plus HUD and gallery levels (L230, L245). Characters carry two-bone skin weights and 30-75 animation clips.
* **Sega Ninja character packs** (`chr_MU_body01.bin`…`20.bin`, PSP, *K-On! Houkago Live*): FMDX containers with `.uno` models, `.una` bone names and `.uvr` textures. Each pack is one of Mugi's 20 outfits (body plus both hands, 107-120 named bones, up to four weights per vertex; no head or animation in these packs).

| Part | File | What it does |
|---|---|---|
| Extractor CLI | `codek_tool.py` + `codek/` | Decompress, inspect, decode textures to PNG, re-inject textures, convert levels to GLB / glTF / FBX / DAE / SMD / OBJ |
| 3ds Max importer | `max/CodeK_Importer.ms` | Native MaxScript; meshes, UVs, vertex colour + alpha, normals, Multi/Sub materials with decoded textures, Bone hierarchy, Skin modifier with the game's weights, and any animation clips keyed on the timeline |
| Model editor | `editor/Code_K-On_Model_Editor.html` | Browser viewer/editor: play the clips, show the skeleton, move vertices (skinned ones too), edit UV/colour/normal, swap textures and material assignments, save the game files, export all six formats with skin and animation |

Python 3.8+ only needs the standard library (Pillow is used if present).

```
python codek_tool.py info  L245.GCN L245tin.pc L245gfx.pc
python codek_tool.py all   <folder with the files> -o export          # every level, every format
python codek_tool.py convert L230.PC -o L230.glb                       # companions found automatically
python codek_tool.py textures L245tin.pc L245gfx.pc -o tex
python codek_tool.py inject L245tin.pc L245gfx.pc 2 new.png -o L245gfx_new.pc
python codek_tool.py unpack L230.PC -o raw     /   pack raw/L230.PC.bin L230.PC [--be]

python codek_tool.py info     chr_MU_body01.bin                           # Ninja pack: file list + models
python codek_tool.py unpack   chr_MU_body01.bin -o raw                    # original PSP_GAME/... folder tree
python codek_tool.py convert  chr_MU_body01.bin -o mugi01.fbx
python codek_tool.py textures chr_MU_body01.bin -o tex
python codek_tool.py inject-pack chr_MU_body01.bin mugi_body01 new.png -o chr_MU_body01_new.bin
```

In 3ds Max pick the `.bin` as the level (texture fields stay empty). In the editor open the `.bin` on its own.

Rigged exports: GLB/glTF (skin + one animation per clip), FBX (LimbNodes, Skin/Cluster deformers, BindPose, one AnimationStack per clip), DAE (skin controller, all clips on one timeline split by `library_animation_clips`) and SMD (weighted reference mesh plus `<name>_<clip>.smd` per clip). OBJ is the static bind pose. Clips are baked at every frame at 30 fps; the frame rate is not stored in the files, and 30 fits the walk and run cycle lengths.

Not recovered: bone names (the files store none, so bones are `Bone00`…`Bone41` in hierarchy order) and where the shield props attach (they import at the origin). The vertex-colour alpha byte is not opacity in this engine, so exports write alpha 1 and keep the raw byte (glTF `_GAME_ALPHA`).

---

## Format specification

### Container: LZSS (every file except `.cp2`)
```
u32 compressed_size      (= file size - 8; platform endian, which is how endianness is detected)
u32 decompressed_size
stream: flag byte, bits LSB-first; 1 = literal byte, 0 = match (2 bytes b0 b1)
        offset = b0 | (b1 & 0xF0) << 4   (absolute position in a 4 KiB ring, zero-filled)
        length = (b1 & 0x0F) + 3          ring write cursor starts at 0xFEE (Okumura LZSS)
```

### Platform ids
`3` = PC (data is PS2-derived: VIF packets, PSMT8 swizzle, alpha 0x80 = opaque), `4` = GameCube (big endian), `6` = PSP.

### Level (`.PC` / `.PSP` / `.GCN`)
Header `u32 version (3), u32 platform, u32 body size`, then chunks `tag[4] u32 size data`. Tags are stored as little-endian FourCCs on PC/PSP (`DLWM` = `MWLD`).

| Chunk | Meaning |
|---|---|
| `MWLD` | World mesh |
| `STAO`, `SONA` | Small/empty tables (kept raw) |
| `DYNO` | Dynamic objects (named meshes) |
| `VOX1` | 64-byte voxel/sector header (kept raw) |
| `LIGT` | `u32 0, u32 0, u32 n`, then n x (`rgb0`, `u16`, `u16`) light/colour table |
| `ENGD` | End marker |

GameCube display-list sub-blocks inside chunks: tag `LDWM`/`LDYD`/`LDHS` (= MWDL / DYDL / SHDL). The 16 bytes before the tag hold the list size (at tag−16, or at tag−8 when that is 0) and the material (u32 at tag−4); the GX list starts 16 bytes after the tag. Opcodes 0x80 quads, 0x90 triangles, 0x98 strip, 0xA0 fan (low 3 bits = VAT), `u16 count`, then per vertex N × `u16` indices (the first is the vertex index). One DYDL per material; SHDL closes an object.

**Coordinates:** everything lives in one right-handed, Y-up space with clockwise front faces (the GameCube GX convention); Odd stands on y = 0 with his head at about +6500 and faces +Z. World units are 256 per metre; dynamic objects use 4.12 fixed point (4096 = 1). Exports keep positions as they are and reverse the triangle order to counter-clockwise; nothing is mirrored. In 3ds Max (Z-up) positions become `(x, −z, y)`, a pure rotation, so characters face the front viewport. `HUD_` panels face +X. The bytes some vertex formats carry where a normal could be are not reliable normals, so normals are computed from the geometry. **UV:** the texture row measured from the top is `1 + v` (v runs from −1 at the top of the image to 0 at the bottom), so top-left-origin formats get `(u, 1 + v)` and bottom-left ones `(u, −v)`.

**MWLD**
```
u32 nfaces, u32 nverts, u32 ?, u32 ngroups, u32 ?
nfaces x 20  : u32 0, u16 a,pad, u16 b,pad, u16 c,pad, u16 material, u16 flags   (GameCube only; 0 on PC/PSP)
nverts x 16  : s16 x,y,z,w   s16 u,v (4.12)   u8 r,g,b,a          (all platforms)
ngroups x 0xB8 : char name[32] ...
render data  : PC = VIF packets, PSP = GE blocks, GCN = MWDL list
```

**DYNO**
```
u32 nobjects, u32 nclips, u32 nslots
nobjects x 0x2BC records: +0x06 u8 nbones; +0x1C u16 nverts, u16 nfaces;
                          name = 2 chars at +0x1DA, stride 24, up to 8 pieces, ends at the first NUL
GCN/PSP, per object:
  nfaces x 20 : s16 nx,ny,nz,pad  u16 a,b,c,pad  u16 material, u16 flags
  nverts x 32 : s16 x1,y1,z1,1  s16 x2,y2,z2,1  [GCN: rgba8, s8 normal x4 | PSP: s16 normal x4 (4.12)]
                s16 u,v  u8 bone0, bone1, weight0, weight1        (bone1 = 0xFF: single bone; static objects: FF FF 00 00)
  if nbones:   nbones x 8 : s16 x,y,z,pad   bone offset in the parent's space (its length = bone length)
               nbones x u8 parent (0xFF = root), padded to 8 bytes
nslots x u16 clip-slot table, aligned to 4
nclips clips:  u8 5, u8 nbones, u16 1, u32 track_bytes, u16 frames, u16 0, char name[32] ("ODD_Walk_L.ANI")
               per bone: u16 nrot, u16 npos; npos x (u16 frame, s16 x,y,z) unit direction (4096 = 1) x bone length;
                         nrot x (u16 frame, u16 0, s16 x,y,z,w) quaternion / 32767, stored conjugated
               headers keep the first header's 8-byte phase (some clips end with 4 bytes of padding)
then render data (DYDL/SHDL on GCN, GE blocks on PSP, VIF on PC where generic counts are 0)
```
Skinning: positions are stored per influencing bone, so a posed vertex is `(w0·M[bone0]·p1 + w1·M[bone1]·p2) / (w0 + w1)`, with `M = parent_M · T(direction·length) · R(conj(q))`. The bind pose is not stored. The tools recover it from the mesh, because every two-bone vertex must land on one point from both bones: a top-down closed-form Horn fit per bone, then subtree sweeps. Residual is int16 rounding (median 1.1, max 2.5 units, about 0.6 mm). Root bones carry no vertices, so the mesh cannot fix their orientation: they get an upright bind with yaw snapped to 90° so the feet point along +Z. The hips' rotation relative to the root is the same in all clips, as in a Biped rig.

The pose the meshes were modelled in is a relaxed T: arms droop and sweep back a few degrees, legs splay slightly (Aelita, Yumi, Ulrich, William). After the solve, humanoid skeletons are straightened: the upper arm, forearm and hand are swung onto ±X, and the thigh and shin onto −Y (shortest swing, so twist is kept). The hand is then twisted so the palm faces straight down, the four fingers are aimed straight along the hand, and the thumb is kept at its own angle but levelled (it hung down 45° on most rigs, and one of William's fingers pointed straight down). Spine and feet keep their modelled shape.

Heads: the neck bone shares no seam vertices with the spine, and on Aelita and Yumi neither does the head, so the solve left them at the idle clip's look-down (Yumi and William looked at the floor). Rigs where the head is tied to the neck by seams share the same head-to-neck relation, and seam-solved heads that look straight ahead (Ulrich, Aelita) sit about 10° behind the pelvis' up axis. Every humanoid now gets that head: the pelvis frame tipped back 10° (`HEAD_TILT`), with no yaw or roll. Where the head is seamed to the neck (Odd, Ulrich, William) the neck is turned instead and the clavicles are re-fitted to the spine, which costs at most 4 mm in animation. Limbs are found from the hierarchy (lowest leaves = feet, outermost high leaves = fingers, first ancestor with 3+ children = hand), so no bone names are needed. Clips store absolute local rotations, so animation is unchanged; the largest vertex error against the game formula grows from 0.17 mm to 2.5 mm, because two-bone seam vertices now average across a slightly different elbow angle.

Skeletons that are not humanoid (the Block, William's Manta, wings, weapons) take their root orientation from the first clip's first frame, snapped to the nearest of the 24 axis-aligned rotations. Characters' clip roots snap to the same facing as above, so monsters face +Z and stand upright the way the game shows them. They are then lifted so their lowest vertex rests on the ground; clips carry their own root position.

The shipped GameCube generic face list can contain corrupt triangles (L245 has one); the display lists are correct and are what the tools use.

**PC VIF batch:** `u32 material`, `UNPACK S-32 n=1` (vertex count), `UNPACK V4-8` (byte 3 = ADC kick flag: 1 = no triangle), `V4-16` position, `V4-16` UV (4.12), `V4-8` colour (unsigned, 0x80 = 1.0) or normal (signed). Objects are separated by MSCNT (`00 00 00 17`). Strips are drawn with PS2 parity.

**PSP GE block:** `u32 size, u32 0, u32 material, u32 vertex format`, then `0x1D000001`, PRIM words (`0x04tt cccc`: type 3 tris / 4 strip / 5 fan), RET `0x0B000000`, then vertices. 12-byte vertices: `u16 u,v (+0x8000, 4.12)`, `u16 RGBA4444`, `s16 x,y,z`. 16-byte vertices add `s8 normal x3 + pad` before the position.

### Texture directory (`<level>tin.pc`)
```
u32 version, u32 platform, u32 nmat, u32 nanim, u32 ntex, pad to 0x20
nmat  x 8  : u16 texture index, u16 flags (0x10), u32
nanim x 16 : u16 type, u16 index, u32, u32, u32 link
ntex  x 16 : u32 format, u32 byte size, u32 width, u32 offset into gfx
```
Format low nibble: `1` = 8-bit palettised (PC/PSP: 1024-byte RGBA palette first) or CMPR/DXT1 (GameCube); `5` = 32-bit RGBA (GameCube: tiled RGBA8). GameCube bit `0x80` means a second CMPR chain follows, whose green channel is alpha. Height and mip count are not stored: they are solved from (format, width, size), with level padding of 128 bytes on PC and 16 on PSP. Swizzles: PC = PS2 PSMT8 plus CSM1 palette order; PSP = 16-byte x 8-row blocks; GameCube = 8x8 CMPR tiles and 4x4 AR/GB tiles.

### Texture bank (`<level>gfx.pc`)
Raw pixel data addressed by the tin offsets (the offsets add up exactly to the bank size).

### `.cp2` (uncompressed, 112 bytes)
`u32 100, u32 2, ...`, name `Node_Standard` at 0x28, a float at 0x5C (1.3546). Parsed and reported; its purpose is unknown.

### Sega Ninja character pack (`chr_MU_bodyNN.bin`, PSP, little endian)
`'FMDX'`, u32 size, u32 file count, u32 1; entries at `0x54 + i*0x90`: `char path[0x80]` (NUL-terminated, the rest is junk), u32 offset, u32 size. Paths are the PSP originals (`PSP_GAME/USRDIR/char/hi/model/MU/body/body01/C03_MU_body01.uno`).

Ninja chunk files (`.uno`, `.una`): `NUIF` header (u32 chunk count, u32 data base = 0x20, data size, NOF0 offset, NOF0 size, 1), then `NUTL` texture list, `NUOB` object or `NUNN` node names, `NOF0` pointer fix-ups, `NFN0` file name, `NEND`. Every pointer is relative to the data base.
* **NUTL**: u32 count, ptr → 20-byte entries (u32 type, ptr name, u16 min/mag filter, 2 × u32).
* **NUOB** object: f32 centre[3], radius; u32 material count/ptr, vertex-list count/ptr, primitive-list count/ptr (unused), node count, max depth, node ptr, matrix-palette size, sub-object count/ptr, texture count.
* **Material**: (u32 flags, ptr) → GE state block; texture slot at +0xBC.
* **Vertex list** (0x30): u32 0x102, u32 GE vertex type (`sceGuVertexType`: uv 0-1, colour 2-4, normal 5-6, position 7-8, weight 9-10, weight count−1 at 14-16; components stored weights, uv, colour, normal, position), u32, u8, u8 stride, u8 strip count, u8, ptr strip lengths, ptr vertices, ptr bone palette, u32 palette size, u32 vertex count. Seen types: `0xC583` (4 × u16 weights, float uv, float xyz, 28 bytes) and `0x4583`/`0x8583` (2 or 3 weights). Weights are u16 / 32768; palette slots are matrix indices (node `matrix` field). Primitives are GE triangle strips with the usual alternating winding; fronts are counter-clockwise.
* **Node** (0x90): u32 type, s16 matrix, s16 parent, s16 child, s16 sibling, f32 translation[3], s32 rotation[3] (BAMS), f32 scale[3], f32 inverse bind matrix[16] (row-vector), f32 centre[3], radius, …  The bind pose is stored (inverse of that matrix), and it is a clean T-pose; vertices are already in bind space.
* **Sub-object**: u32 type, u32 mesh-set count, ptr mesh sets, u32 texture count, ptr texture map. **Mesh set** (0x24): f32 centre[3], radius, u32 node, s32, u32 material, u32 vertex list, u32 primitive list.
* **NUNN** (`.una`): u32 0, u32 count, ptr → (u32 node index, ptr name). Names are Maya/Biped style (`Hips`, `RightForeArm`, `L_I01`, `skirt1`, `hair_back`).

Hands are separate models with their own rigs, but they share the wrist bone (`LeftHand`/`RightHand`, identical bind matrix) with the body. The tools fold them into the body model: finger bones are re-parented under the body's wrists, so one skeleton drives the whole character. Units are centimetres (Mugi's body stands 1.30 m to the neck).

**UVR texture**: `GBIX` (8 bytes), `UVRT` u32 size, u8 palette format (1 = BGR565; 0 = 5551, 2 = 4444, 3 = 8888 decoded too), u8 data format (low nibble 6 = 4-bit, 0xA = 8-bit indices; bit 7 = PSP swizzle, 16-byte × 8-row blocks), u16 0, u16 width, u16 height, palette, indices. Re-encoding keeps the size and format: images with no more colours than the palette keep them exactly, others go through median cut. Every copy of a texture in the pack (the skin texture is stored three times) is rewritten.

---

## Verification done
* The LZSS decoder hits every declared size; the encoder round-trips 2 MB banks.
* Python, C# (inside the MaxScript) and JavaScript (editor) decoders agree: identical meshes on all 3 platforms, and all 31 textures pixel-identical.
* Saving without edits reproduces the decompressed level byte-for-byte; edits to position, UV, colour and normal are written to every stored copy (generic list plus PSP GE / PC VIF render copies) and read back correctly.
* Every export loads in independent parsers: trimesh and pygltflib (GLB/glTF), pycollada (DAE), ufbx (FBX), trimesh (OBJ).
* Skinned exports (Python and editor) were checked against the game's own skinning formula: the GLB and FBX were imported into Blender 5.3 and posed per clip; DAE and SMD were evaluated independently. The largest vertex error across walk, run, climb, death and idle frames is 0.17 mm.
* T-pose straightening and monster roots: Python, JavaScript and C# bind positions agree (within 1e-10 and float precision) for Odd, Ulrich, Aelita, Yumi, William, the Block and the Manta. Blender-posed GLB/FBX match the game formula to within 2.5 mm for characters and 0.1 mm for monsters.
* Ninja packs: Python, JavaScript and C# read all 20 packs identically (positions, faces, UVs, bones, weights, textures). Winding is consistent (no edge used twice in one direction) with positive enclosed volume. Blender renders all 20 outfits textured, and posed GLB and FBX deform the same way. An unedited editor save is byte-identical; a vertex edit lands exactly; re-encoding a decoded texture is pixel-identical.
* The MaxScript was not run inside 3ds Max (none available here). Its embedded C# helper was compiled under C# 5 rules and matches Python (bind positions identical; Max-style linear-blend skinning from its bind and clip matrices is within 0.11 mm of the game formula).
