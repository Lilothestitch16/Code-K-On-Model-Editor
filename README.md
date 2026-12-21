# Code K-On! toolkit

Reverse-engineered tools for two engines:

* **Code Lyoko level packages** (`L1xx`/`L2xx`, PC / PSP / GameCube): characters Odd (L100), Ulrich (L102/L103), Aelita (L104/L105), Yumi (L106/L107), William (L123), the Block monster (L110), plus HUD and gallery levels (L230, L245). Characters carry two-bone skin weights and 30-75 animation clips.
* **Sega Ninja character packs** (`chr_MU_body01.bin`…`20.bin`, PSP, *K-On! Houkago Live*): FMDX containers with `.uno` models, `.una` bone names and `.uvr` textures. `chr_MU_body01`–`22` are Mugi's outfits (body plus both hands, 107-120 named bones, up to four weights per vertex; `body22` holds only the hands). `chr_MU_hair01`–`04` are hairstyles and headpieces (`hair04` is a cat head with a face), rigged to the same skeleton. Load a body and a hair pack together to get one character on one rig. `chr_MU_std`, `chr_AZ_std`, `chr_MI_std`, `chr_RI_std` and `chr_YU_std` are the five band members' complete standard models (body, hands, head and face in one pack). No animation came with these files.
* **Code Lyoko world levels** (L1 test sector with the monster spawners, L2 Desert, L14 Ice): world mesh, platforms, scenery objects, control-point files (`.cp2`) and camera tracks (`CAM.BIN`).

| Part | File | What it does |
|---|---|---|
| Extractor CLI | `codek_tool.py` + `codek/` | Decompress, inspect, decode textures to PNG, re-inject textures, convert levels to GLB / glTF / FBX / DAE / SMD / OBJ |
| 3ds Max importer | `max/CodeK_Importer.ms` | Native MaxScript; meshes, UVs, vertex colour + alpha, normals, Multi/Sub materials with decoded textures, Bone hierarchy, Skin modifier with the game's weights, and any animation clips keyed on the timeline; *Export (last import)* writes GLB / glTF / FBX / DAE / SMD |
| Blender add-on | `blender/codek_io.zip` | File > Import > Code Lyoko / K-On!: levels (.gcn / .pc / .psp, textures found next to them) and K-On! character packs (.bin), with materials, armatures, skin weights and every clip as an Action. File > Export > Code Lyoko / K-On! game files converts picked game files to GLB / glTF / FBX / DAE / SMD |
| Model editor | `editor/Code_K-On_Model_Editor.html` | Browser viewer/editor: play the clips, show the skeleton, move vertices (skinned ones too), edit UV/colour/normal, swap textures and material assignments, save the game files, export all six formats with skin and animation, plus Wii BRRES (MDL0 v9 + TEX0 + CHR0) and MikuMikuDance PMX 2.0 |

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
python codek_tool.py convert  chr_MU_body01.bin chr_MU_hair01.bin -o mugi.fbx   # body + hair, one rig
python codek_tool.py textures chr_MU_body01.bin -o tex
python codek_tool.py inject-pack chr_MU_body01.bin mugi_body01 new.png -o chr_MU_body01_new.bin
```

**K-On! normals:** the K-On! files store no normals (no PSP vertex format in them has a normal field; the game draws the characters unlit), so every tool computes them from the geometry: averaged over faces at the same position, with a 135 degree crease so spiky hair shades smoothly while the inward copies of two-sided hair cards stay apart. (Code Lyoko models use 60 degrees.)

**Normals in 3ds Max:** the game splits vertices wherever the UVs have a seam. The importer welds the geometry back together where position and normal match (UVs and colours keep their own map vertices), so 3ds Max smooths across UV seams, while vertices the game split for a hard edge stay apart. *Explicit game normals* (on by default) additionally locks the game's normals per face corner with Edit_Normals (applied after the build, before Skin); turn it off to let 3ds Max smooth the welded mesh itself. Explicit normals do not turn with Skin deformation in 3ds Max, so leave it off for animated characters.

**Level chunks (3ds Max):** the Options group has one checkbox per level chunk:
* *MWLD world mesh* and *DYNO objects* (on by default) import the world and the characters/objects.
* *STAO scenery prototypes* adds a `STAO_prototypes` group with one marker per static-object prototype. Their geometry and placement are not decoded yet, so the markers sit at the level root.
* *SONA names* labels those markers (`OBMS_DESERT_TREE01`, `BLOCK`, ...) and stores the list on the level root (`codek_sona`).
* *VOX1 collision* adds `World_01_collision`: the collision-only faces (material 0xFFFF), see-through and not rendered. The VOX1 grid header is stored on the root (`codek_vox1`).
* *LIGT lights* adds an Omni light per LIGT record with the game's colour, switched off and lined up under `LIGT_lights`. The raw position is kept in each light's user properties (`codek_raw_position`) because the mapping onto the world is not solved.
* *ENGD ambient colour* sets the scene's ambient colour to the level's ENGD colour (L2 37,42,79; character levels 158,158,158).

**Blender add-on (`blender/codek_io.zip`):** Blender 4.2 and later: *Edit > Preferences > Get Extensions > Install from Disk* (or drag the zip into Blender); older versions (3.6+): *Preferences > Add-ons > Install*. *File > Export > Code Lyoko / K-On! game files (glTF, GLB, FBX, DAE, SMD)* picks game files like the import does and converts them with the toolkit's writers (the files `Extract.bat` writes), one subfolder per level or character in the chosen output folder (default: `export` next to the game files); tick any of the five formats. Blender's own glTF / FBX exporters also work on an imported scene. Import: *File > Import > Code Lyoko / K-On! (.gcn .pc .psp .bin)*; select several files to import several levels, or a K-On! body + hair (+ other parts) to combine them into one character (two full characters import side by side). The add-on bundles the toolkit's Python readers.
* Levels: the `<level>tin.pc` / `<level>gfx.pc` next to the level are found automatically (any letter case; with both GameCube and PC banks in one folder the one of the level's platform is used). One collection per file; one object per model with a material slot per game material.
* Meshes: game positions in metres (x, -z, y for Blender's Z-up), the game's normals as custom split normals, UVs, vertex colours (`Col`, multiplied into the material).
* Materials: Principled BSDF (roughness 1, no specular) with the decoded texture packed into the .blend; soft alpha blends, other alpha is dithered; backface culling as the games do (outline hulls always).
* Rigs: one armature per rig with the recovered bone names (no model prefix), vertex groups with the game's weights and an Armature modifier. *Bone axis*: *Along the chain* (default, bones point down the chain) or *Game axes*.
* Animations: every clip becomes an Action at 30 fps (fake user set; the first one is assigned; the leftover `.ANI` of the game's 31-character names is dropped); *First clip* or *None* are options. Blender 4.4+ layered actions and older actions are both handled.
* K-On!: the smile / failure / blush faces come in hidden; the packs have no animations.
Checked in Blender 5.3 (bpy): L104, L100 (PC), L123, L150, L2 and K-On! packs import; on clip frames of Aelita, her wings, PC Odd and the Desert boss horse the deformed mesh matches standard linear skinning of the game's data exactly (worst 3 mm from the game's own two-position formula on Aelita and Odd, the same as every export format; 0.2 mm on the wings and the horse); K-On! rest poses match to 3e-7 m; the zip installs as an extension.

**Animations (3ds Max):** *Import animations: key every clip on import* (in *Animation clips*) keys all of a Code Lyoko level's clips on the timeline as part of the import, back to back at 30 fps, with a note key naming each clip; it also applies to *Import selected* in the level list (each level starts at frame 0). Off, pick clips in the list and press *Key selected*. K-On! Houkagou Live!! character packs hold no motion data (only models `.uno`, bone names `.una` and textures `.uvr`), so there is nothing to key for them yet.

**Exporting from 3ds Max:** the *Export (last import)* section writes what the last import brought in (a whole level, the picked models, or each K-On! character), one file set per root bone, named after it (`L104_GCN.glb`), into the chosen folder (default: 3ds Max's export folder). Tick any of GLB, glTF, FBX, DAE and SMD and press *Export*.
* **GLB / glTF / SMD** are written by the importer's C# helper from the game data, the same files as the Model Editor and `Extract.bat`: metres, Y-up for glTF (Z-up centimetres for SMD), the game's bone axes, textures (inside the GLB; a `textures` folder for glTF), skins, and every clip of every rig (one glTF animation per clip name; SMD writes a reference file plus `<name>_<clip>.smd` per clip). Edits made in 3ds Max are not included. Bone names are the 3ds Max ones (no model prefix).
* **FBX / DAE** go through 3ds Max's own exporters on the root bone and everything under it, so they carry the scene as it is now, edits and keyed clips included (key clips first with *Key selected* or *Import animations* to get animation). FBX uses Autodesk's FBX exporter (Y up, metres, skin, embedded textures); DAE uses an installed OpenCOLLADA exporter, or the FBX plug-in's Collada writer when that is the only one. Hidden alternate faces are exported and hidden again.
Failures are listed in the MAXScript Listener (F11).

**Yellow wire bones (3ds Max):** with *Yellow wire bones* on (the default), each bone is a tiny yellow Bone object at its joint with 3ds Max's link display turned on, so the skeleton draws as yellow wire shapes from joint to joint, the usual look of imported game skeletons; bones with no children are a little larger so they still show. Off gives standard purple Bone objects. Either way Skin binds to the Bone objects directly and the clips key them. Bone names have no model prefix (`Bip01 L Thigh`, not `PLAY_ODD_Bip01 L Thigh`); when a level has several rigs (Odd and his wireframe copy, the William variants) their bones share names, each rig under its own model.

**K-On! packs in 3ds Max:** the importer has a *K-On! character packs (.bin)* section. *Add packs...* opens a multi-select file dialog (body, hair, std, instruments). *Add matching hair* adds `chr_XX_hair*.bin` for each body or std pack. With *Combine into one character* on, body/std + hair come in as one character on one rig, with the face expressions as hidden objects. If more than one full character (a `body` or `std` pack) is in the list, each pack is imported on its own instead, one metre apart. The Options above (scale, textures, colours, normals, Bones + Skin, culling, Split objects) apply. A single `.bin` can still be picked in the Level field.

**Scene names (3ds Max):** nothing the importer creates carries a `CodeK_` prefix. Each level or K-On! character hangs under a root bone named after the file (`L100_GCN`, `L104_PC`, `chr_MU_body01_chr_MU_hair02`), drawn like the other bones (yellow with link display, or purple), with the models and rigs as its children; moving it moves the whole import. The level-wide Multi/Sub (when that option is on) is named after the level, and the camera / entity import sits under `CAM_DATA (own coordinate space)`.

**Materials (3ds Max):** each game material becomes its own Standard material (`<level>_matNN`, textured, single- or double-sided per the culling option). Objects are not given one merged material: an object that uses one game material gets that material itself, and an object with several (with *Split objects* set to *By triangle set* or *Off*) gets its own Multi/Sub (`<object>_materials`) holding only the materials it uses, with the faces keeping the game's material number + 1 as their ID. Objects that use the same game material share it. *One Multi/Sub material for the whole level* restores the old behaviour, where every object shares one Multi/Sub holding all of the level's materials.

**Importer window (3ds Max):** the importer opens in a rollout floater sized to fit the screen; when its sections are taller than the window, scroll with the scroll bar, the mouse wheel, or by dragging an empty spot of the panel. The window can be resized.

**Code Lyoko levels (3ds Max):** the importer's *Code Lyoko levels* section lists every level file in a folder and its subfolders (`L*.gcn`, `L*.pc`, `L*.psp`), sorted by level, with what it holds and its platform, for example `L104  Aelita  (GameCube)` or `L2  Desert sector  (PSP)`; a level whose `tin.pc` / `gfx.pc` aren't next to it is marked `[no textures found]`. Names: L1 test sector, L2 Desert sector, L14 Ice sector, L100/L101 Odd (and boss), L102/L103 Ulrich, L104/L105 Aelita, L106/L107 Yumi, L110 Block monster, L123 William, L230 HUD images, L245 gallery; any other level shows as `Level N`. *Use in Files* (or double-clicking a level) fills the Level / TIN / GFX fields and lists its models for single-model import. *Import selected* imports each selected level whole with the Options, two metres apart.

**Importing single models (3ds Max):** the importer's *Models in this level* section lists every model in the picked level (`.gcn`, `.pc` or `.psp`) with its kind, triangle count, bones and clips, for example `PLAY_AELITA (object, 1546 tris, 48 bones, 55 clips)` or `World_01_collision`. Press *List models*, pick one or more, turn on *Import only the selected models* and press *Import*; or double-click a model to import just that one. Only those models come in (with their textures, bones, skin and clips), whatever the MWLD / DYNO / VOX1 checkboxes say, and the extra chunks (STAO, SONA, LIGT, ENGD) are skipped. The `.cp2` file holds control points, not models, so it isn't listed.

**Importing single K-On! parts (3ds Max):** the *K-On! character packs* section has a *Parts* list. After adding packs, press *List parts* to see the models stored in them, for example `chr_MU_body01: C03_MU_body01 (911 tris, 100 bones)`, `C03_MU_Rhand01`, `C03_MU_Lhand01`, `chr_MU_hair02: C03_MU_hair02`, or a std pack's `C04_AZ_guitar`, `C04_AZ_face` and `C04_AZ_hair05`. Pick some, turn on *Import only the selected parts* and press *Import K-On! packs*, or double-click a part to import just that one. Picked parts of one character still combine onto one rig (body + hair, body without hands, and so on); a part imported alone gets its own rig. A picked face still comes in as head, face and outline with the expressions hidden. The list follows *Combine into one character*: with several full characters, each pack's parts import separately, one metre apart. Selecting every part gives exactly the same result as a normal import.

**Splitting objects (3ds Max):** the importer's *Split objects* list breaks each mesh into several objects. *By material* (the default) gives one object per material (`World_01_mat12`). *By triangle set* gives one object per game draw batch: a world group on big levels (37 on L2), a display-list block on characters and objects, a mesh set on Mugi's packs (`_set03`). *Off* keeps one object per mesh. Skinned pieces each get their own Skin modifier on the shared bones, with the original weights.

**Back-face culling** is on everywhere by default, as in the game: the editor has a *Backface culling* toggle that also sets what the exports write, the Max importer has a *Backface culling* checkbox (object `backfacecull`, materials one-sided), and the CLI writes one-sided materials unless `--double-sided` is given (`convert` and `all`). Lyoko worlds are built to be seen from inside; drawn double-sided from outside they look like a ball of spikes.

**Faces and outlines (Ninja std packs):** each face stores every expression at once. The tools split it: `<model>_face` (neutral face with the eyes) is shown, `smile_face`, `failure_face` and `hi_face` (blush) come in as hidden meshes on the same rig, so you switch an expression by toggling visibility. `*_OL` nodes are inverted-hull cartoon outlines; they become `<model>_outline` meshes with one-sided materials, so they only draw as a rim when culling is on.

In 3ds Max pick the body `.bin` as the level; the TIN and GFX fields can each hold an extra pack (a matching `_hair` pack is filled in automatically) and they import as one rigged mesh. In the editor open one pack, or a body and its hair together: the file panel then offers the combined character, and saving writes each `.bin` back separately.

**Bone names.** The game files store no bone names: a skeleton is only offsets and parents, the same bone indices on Wii/GameCube, PSP and PC (the PC files use the PS2's VIF layout; no PS2 discs were checked). The characters were built on a 3ds Max Biped and keep its bone order and hierarchy exactly, so the tools recover Biped's own names from the structure (`codek/bonenames.py`, mirrored in the editor and `CodeKLib.cs`; the three give identical names on all 45 skinned models checked):

| Rig | Names |
| --- | --- |
| Characters (Odd, Ulrich, Aelita, Yumi, William and their boss / wireframe copies) | `Bip01`, `Bip01 Pelvis`, `Bip01 L Thigh` / `Calf` / `Foot` / `Toe0` (and R), `Bip01 Spine`, `Bip01 Spine1`, `Bip01 Neck` (the clavicles' parent, at shoulder height), `Bip01 Head`, `Bip01 L Clavicle` / `UpperArm` / `Forearm` / `Hand`, `Bip01 L Finger0` + `Finger01` (thumb) to `Finger4` + `Finger41` (Odd has four fingers per hand) |
| Extras | Odd's tail `Bip01 Tail`-`Tail3`; Aelita's skirt `Bip01 Skirt Side L` / `Front L` / `Back L` (and R); Yumi's hair `Bip01 Hair Back`, `Hair L`, `Hair R`, `Hair R1`; William2's sword `Bip01 L Weapon`-`Weapon2` |
| Desert boss (L150) | Horse: `Body`, `Leg Front L Upper` / `Lower` / `Ankle` / `Spike` / `Spike Tip` (Front / Back, L / R), `Neck`-`Neck2`, `Horn L` / `R`, `Head`, `Head1`, `Face`, `Jaw`, `Face L` / `R`, `Tail`-`Tail3`; arm: `Body`, `Arm`, `Arm Plate 1`-`4` (from the arm out), `Spike 1`-`6` + `Tip`; cross: `Cross Root`, `Cross Arm 1`-`4`; spike and mine: `Root` |
| Other rigs | Aelita's wings `Wings Root`, `Wing L Base` / `Arm` / `Tip` / `Feather` / `Feather Tip`; Yumi's fan `Fan Root`, `Fan Blade L` / `R`; the Block `Body`, `Top`, `Leg Front L Upper` / `Lower` (Front / Mid / Back, L / R); William's Manta `Manta Root`, `Manta Body`, `Manta Head`, `Manta Wing L 1`-`3`, `Manta Tail`-`Tail3`; one-bone weapons `Root` |

The characters face +Z, so their left is +X. 3ds Max uses the names as they are (`Bip01 L Thigh`); the file exports prefix each name with the model (`PLAY_ODD_Bip01 L Thigh`) so several rigs can sit in one file. A rig the rules don't recognise gets `Root` plus `ChainNN L/R/C n` names.

**Texture names.** The files store no texture names either: a `tin.pc` texture record is only format, size, width and offset, and the material records' extra word is always 0 (no name hash). What the files do name is everything that draws a texture: the DYNO objects, the MWLD world groups (`LAND_04`, `POCHOIR_03`, `OBMD_TOWER`, `SALLE_06`, `RAIL01`, `VOLUMETRIQUE_02`) and the STAO scenery prototypes (SONA names such as `OBMS_DESERT_TREE01`). So every texture is named after what draws it (`codek/texnames.py`, mirrored in the editor and `CodeKLib.cs`; the three give identical names on all 37 level files checked, GameCube, PC and PSP):
* the owner drawing it: the object, world group or scenery prototype. Several owners of one family give the family (`LAND_04` + `LAND_07` -> `LAND`, `NMI_WILLIAM` + `NMI_WILLIAM2` -> `NMI_WILLIAM`, the wall panels `OBMS_REVETEMENT_ODD_01_A` ... `05_A` -> `OBMS_REVETEMENT_ODD_A`); owners that share two or more leading words give those (`BOSS_DESERT`); otherwise the owner drawing most triangles with it. Unnamed world groups (`01`, `02`) and the floor of the character levels are `World`. Owners with under 2 % of a texture's triangles don't count.
* flip-book frames get `_frameN`, their place in the first sequence they play in (`WEAPON_SHIELD_OD_frame0` ... `frame5`, `ENV_DESERT_frame0` ... `frame20`, `RAIL01_frame0` ... `frame2`).
* textures of one owner are told apart by the bones their vertices follow: `Head` (head, neck, hair) / `Hands` / `Body` on Biped characters (`PLAY_ODD_Head`, `PLAY_ODD_Body`, `PLAY_YUMI_Head`), the single bone on other rigs (`BOSS_DESERT_HORS_LegFrontRSpike`); anything still equal is numbered `_01`, `_02` in texture order (`PLAY_AELITA_Body_01`, `World_03`).
* a texture nothing draws is `unused_NN` (only L14's texture 0), an empty slot `empty_NN` (L150's texture 19, PSP L2's 16 and 17).

Examples: L100 `World`, `PLAY_ODD_Head`, `PLAY_ODD_Body`, `WEAPON_SHIELD_OD_frame0`-`frame5`, `PLAY_ODD_WIREFRA`, `WEAPON_SHIELD_OD`; L150 `BOSS_DESERT_HORS_Body` ... `BOSS_DESERT_LINE`, `BOSS_DESERT_WALL`, `NMI_MINE_BOSS_DE`; L1's monster spawner previews `BLOCK_01`, `KANKRELA`, `MEGATANK_02`, `TARENTULE_01`. The names are the same on every platform of a level: texture order is the same on Wii/GameCube, PC (= the PS2 build's data) and PSP. Scenery props are read from the GameCube STAO display lists (each 0x34-byte prototype record holds 8 slot offsets, +0x08, into the STDL area); PC and PSP store scenery as pre-lit geometry per placed instance, which is not decoded, so their scenery-only textures take the GameCube names from a table for L1, L2 and L14, and scenery only names textures no object or world group draws. A level loaded without its level file (tin/gfx alone) keeps `texNN`. Exported texture files, glTF/DAE/FBX/SMD materials, the editor's texture panel and the 3ds Max bitmaps all use the names.

**PSP world groups:** each 0x94-byte group record holds 8 slot offsets at +0x64 (-1 = none) to its GE block chains, relative to the first block. A group can have more than one chain (L2's `LAND_03` has two), so counting chains put every later group one off; the tools now assign blocks by these offsets, and every PSP L2 group matches GameCube except the stencils the PSP build leaves out.

**BRRES export (editor).** *Export > BRRES* writes one Wii `.brres` with one MDL0 version 9 model per model of the level, not merged (`World_01`, `PLAY_ODD`, `WEAPON_SHIELD_OD`, `PLAY_ODD_WIREFRA`; the Brawl-era layout BrawlBox / BrawlCrate read), TEX0 version 1 textures (each once, shared by the models) and CHR0 version 4 animations:
* Bones: each model has its own skeleton: a root bone named after the model, then its rig with the names above, without a model prefix (`Bip01 Pelvis`, as in 3ds Max); local scale / rotation (Euler XYZ degrees) / translation plus world and inverse-bind matrices.
* Objects: one per material within each model, float position / normal / UV arrays and RGBA8 colours, 16-bit indices, triangle lists with the game's clockwise fronts. One-bone objects are bound to their bone; skinned ones use bone nodes plus envelope nodes (NodeMix) and draw batches that load up to 10 matrices.
* Materials: one TEV stage, texture x vertex colour, lighting off (the game's colours are baked); textures with soft alpha are translucent (DrawXlu, blending, no depth writes), other alpha is cut out at 0.25; back faces culled unless the editor's culling toggle is off (outline hulls always cull).
* Textures: RGBA8, one level, repeat wrap, linear filtering.
* Animations: names lose what is left of `.ANI` after the game's 31-character cut, and names that still repeat (`..._BuriedCharg` for the `_B` and `_E` clips) are numbered (`_2`); rotation as one value per frame (L4), translation as keys on every frame (I12), fixed axes stored once; clips ending `_L` loop. Each skinned model's own clips; CHR0s drive bones by name, so a clip another model already has with the same motion is written once (Odd's and Aelita's wireframe doubles play the character's clips), and same-named clips with different motion are numbered.
* Units are metres, as in the other exports.

The writer was checked with an independent reader (`tools/brres_check.py`; `python tools/brres_check.py file.brres` prints what it finds) that resolves every name through the index-group trees as the console does, walks all offsets, decodes the display lists with their matrix loads and envelopes and rebuilds each vertex: with every model its own MDL0, each model's triangles match the editor's on L100.PC, L104, L123, L150 and PSP L2; before that split, on L104 (Aelita), L100.PC, L123 (William and the Manta), L2 (GameCube and PSP) and the K-On! Mugi body + hair and Azusa std packs every vertex matches the editor within 4e-7 m, normals, UVs, colours and textures exactly, bone SRT composes to the world matrix, and the CHR0 frames rebuild the editor's poses within 0.0025 (frames near the Euler +-90 degree pitch). It was not tested on a console or in BrawlBox.

**PMX export (editor).** *Export > PMX* writes a zip with `<name>.pmx` (PMX 2.0, as MikuMikuDance, MikuMikuMoving, PMXEditor / PmxEditor and mmd_tools read it) and the textures in `textures/`:
* Left-handed Y-up with z negated, so models face -Z as MMD models do; 1 MMD unit = 8 cm (12.5 units per metre: Aelita is about 18 units tall).
* Bones: `全ての親` (Root) at the origin, then every rig with the recovered bone names (without the model prefix when the names stay unique, else `PLAY_ODD_Bip01 ...`); bone tails point at the first child; root bones can move. Weights: BDEF1 / BDEF2 / BDEF4 from the game's (up to 4) weights.
* One material per model x game material (texture, white diffuse, ambient 0.5, toon01, self-shadow on; double-sided when the editor's culling toggle is off, outline hulls always single-sided). The game's vertex colours are kept in additional UV 1 (PMX has no colour channel; the baked lighting of level meshes is not applied to the material).
* K-On!: the smile / failure / blush faces are included but transparent, switched by material morphs `笑い` (smile), `困る` (failure) and `照れ` (blush) in the 表情 display frame; smile and failure also hide the neutral face.
* Display frames: Root, 表情, then one frame per rig. No rigid bodies or joints; no animations (PMX holds none; VMD export would be a separate file).
Checked with an independent reader (`tools/pmx_check.py`): on L104, L150 (PSP), L2, Mugi body + hair and Azusa std every vertex position, normal, UV, colour and weight matches the editor within float rounding, each weight points at the bone at the right place, and read the way mmd_tools reads PMX 99.7-100 % of the triangles face the way their normals do (the rest also face against their normals in the game data). Not opened in MikuMikuDance itself.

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
Some files are stored instead (PC `L104.PC`, `L104TIN.PC`, `L104GFX.PC`): `u32 0, u32 size`, then the raw payload. All tools read both, and the editor writes a file back in the container it came in.

### Platform ids
`3` = PC (data is PS2-derived: VIF packets, PSMT8 swizzle, alpha 0x80 = opaque), `4` = GameCube (big endian), `6` = PSP.

### Level (`.PC` / `.PSP` / `.GCN`)
Header `u32 version (3), u32 platform, u32 body size`, then chunks `tag[4] u32 size data`. Tags are stored as little-endian FourCCs on PC/PSP (`DLWM` = `MWLD`).

| Chunk | Meaning |
|---|---|
| `MWLD` | World mesh |
| `STAO` | Static scenery objects (see below; empty on character levels) |
| `SONA` | One NUL-separated name per STAO prototype (`OBMS_DESERT_ROCHE01E`, `OBMS_DESERT_TREE01`; in L1 the monster spawners `BLOCK`, `KANKRELA`, `MEGATANK`, …) |
| `DYNO` | Dynamic objects (named meshes) |
| `VOX1` | Collision voxel grid (64-byte header, then cells; kept raw) |
| `LIGT` | u32 nlights, u32 0, u32 nvalues; nlights x 32 (s32 x,y,z raw, u8 r,g,b,a, u32 flags 0x100, 12 bytes 0); then nvalues x 8 (colour + u32) |
| `ENGD` | u32 4, u32 4, u8 r,g,b,a: level colour (ambient); last chunk |

GameCube display-list sub-blocks inside chunks: tag `LDWM`/`LDYD`/`LDHS`/`LDTS` (= MWDL / DYDL / SHDL / STDL). The 16 bytes before the tag hold the list size (at tag−16, or at tag−8 when that is 0) and the material (u32 at tag−4); the GX list starts 16 bytes after the tag. Opcodes 0x80 quads, 0x90 triangles, 0x98 strip, 0xA0 fan (low 3 bits = VAT), `u16 count`, then per vertex N × `u16` indices (the first is the vertex index). One DYDL per material; SHDL closes an object.

**Coordinates:** everything lives in one right-handed, Y-up space with clockwise front faces (the GameCube GX convention); Odd stands on y = 0 with his head at about +6500 and faces +Z. World units are 256 per metre; dynamic objects use 4.12 fixed point (4096 = 1). Exports keep positions as they are and reverse the triangle order to counter-clockwise; nothing is mirrored. In 3ds Max (Z-up) positions become `(x, −z, y)`, a pure rotation, so characters face the front viewport. `HUD_` panels face +X. The bytes some vertex formats carry where a normal could be are not reliable normals, so normals are computed from the geometry. **UV:** the texture row measured from the top is `1 + v` (v runs from −1 at the top of the image to 0 at the bottom), so top-left-origin formats get `(u, 1 + v)` and bottom-left ones `(u, −v)`.

**MWLD**
```
u32 nfaces, u32 nverts, u32 nplanes, u32 ngroups, u32 ?
nfaces x 20  : u32 flags, u16 a,pad, u16 b,pad, u16 c,pad, u16 material, u16 flags   (GameCube only; 0 on PC/PSP)
nverts x 16  : s16 x,y,z,w   s16 u,v (4.12)   u8 r,g,b,a          (all platforms)
nplanes x 8  : s16 nx,ny,nz (4.12 unit normal), u16              (collision planes; only when nfaces > 0)
ngroups x 0x94 : char name[16] ("01", "02", ...), ..., +0x24 u32 vertex base, +0x28 u32 first face,
                 +0x2C u16 face count, ..., +0x70 u32 display-list offset (-1 on some levels)
render data  : PC = VIF packets, PSP = GE blocks, GCN = MWDL lists, in group order
```
**Groups:** big world levels are split into groups (L1 has 5, L2 37, L14 18), and every group's face and display-list indices count from 0 at its own vertex base. The first versions read all indices against vertex 0, so only the first group was right and every other group was drawn with the wrong vertices: L1, L2 and L14 came out as a crumpled ball of spikes. The tools now add the group's vertex base. Multi-group worlds are built from the generic face list (with material `0xFFFF` collision faces left out), which holds exactly the triangles the display lists draw; single-group levels keep using the display lists. Character levels have one group, so they are unchanged.

On world levels the generic face list also holds collision-only faces (material `0xFFFF`, long thin triangles); the display lists hold only drawn faces, and every drawn triangle is in the generic list (checked on L1, L2, L14).

**Materials go through the tin animation table.** A mesh's material id is an index into the tin's `nanim` table, not the material table: entry type 1 = one material (`index`), any other type is a flip-book whose frame count is the type itself (L104's shield: type 6 over materials 3-8, textures 4-9; L2's desert sky: type 21 over materials 41-61), starting at material `index`. The tools draw the first frame. Character levels L1xx mostly have an identity table, which hid this; on L2 and L14 reading the id as a material gave the wrong (dark) textures, and on Aelita's level the wings and floor showed the energy-orb texture.

**STAO** (static scenery)
```
u32 nfaces, u32 nverts, u32 ncolours (= 2·nverts), u32 nprototypes (= SONA name count), u32 ninstances, u32 ?
nfaces x 20 : u32 0, u16 a,b,c (at +2/+4/+6), ..., u16 flags at +16
nverts x 12 : s16 x, 0, z, w, u, v     (y is always 0: a 2D table, not prop geometry)
ncolours x 8
prototype records (0x34) and instance records (0x90: +0x28 s16 extents, +0x72 prototype index,
  +0x74 s32 x3 16.16 position, +0x80 s32 x3 rotation, 4096 = one turn, +0x8C colour offset)
STDL display lists (tag LDTS): 8 per drawn prototype, u32 before the tag = slot 0-7
```
Not solved: the STDL lists use a vertex array that is not the one above, and instance positions do not land on the world under any clean scale/axis, so scenery props are not exported yet.

**MWLD on PC world levels** (`L2.PC`): the face list holds only the collision faces (11,389 on L2, material 0xFFFF, the same as on GameCube); the vertex table is the same. The drawn world is VIF packets per group, after the group table and `unk1 x 64` bytes, laid out like PC DYNO objects (8 slot headers per group, sub headers with the material). World batch rows: V4-8 flags (byte2 bit 0x20 winding, byte3 bit 0 no triangle), V4-16 absolute position, V4-16 uv (/4096), V4-8 colour (0x80 = 1.0). L2.PC gives the same 29,346 triangles and materials as L2.GCN. In the editor an edited world vertex also moves the collision vertices at the same position. On PC objects the last V4-8 row is a normal on textured characters and a vertex colour (0x80 = 1.0) on everything else (told apart by the values' length).

**MWLD on PSP world levels** (`L2.PSP`): as on PC, the face list holds only the collision faces (11,837 on PSP L2, all material 0xFFFF). The drawn world is GE blocks after the group table and `unk1 x 64` bytes: each group is a chain of blocks whose second header word is the offset to the next block (`size + 16`), 0 on the group's last block (80 blocks, 12-byte vertices). L2.PSP gives 28,957 triangles: every material matches L2.GCN within a few triangles except world materials 47 and 48 (366 and 77 triangles on PC/GameCube), which the PSP build leaves out: their vertices are not in the file, and their textures (16 and 17 in `L2tin.pc`) are unused slots with offset 0xFFFFFFFF. Winding matches GameCube, and UVs match up to whole-tile offsets. In the editor an edited world vertex also moves the collision vertices at the same position.

**DYNO on PC** (L100-L107.PC): the object records carry no generic faces or vertices (`nverts = nfaces = 0`); each object is stored as PS2 VIF packets. After the records, from the next 16-byte boundary, per object in record order:
```
8 slot headers, 16 bytes each: u32 0x6000_0000 | qwc, 0, 0, 0       (qwc 0 = empty slot)
  a non-empty slot is followed by qwc x 16 bytes of sub-meshes:
    sub header: u32 0x6000_0000 | qwc, u32 0, u32 ?, u32 material      then qwc x 16 bytes of VIF batches
skinned objects: skeleton (nbones x 8: s16 x,y,z,0; u8 parents padded to 8), padded to 16
...after the last object: u16 clip slot table, then the clips (same layout as GameCube)
```
A VIF batch is `UNPACK S-32 @VU 0xC000` (vertex count), unpack rows ordered by VU address, then `MSCNT`:

| Row | Format | Contents |
|---|---|---|
| 1 | V4-8 | flags: byte0 = first bone x 4, byte2 bit 0x20 = triangle winding (set: a,b,c; clear: b,a,c), byte3 bit 0 = no triangle at this vertex (two in a row start a new strip) |
| 2 | V4-16 | first bone-local position; w = first weight x 4096 |
| 3 | V4-16 | second bone-local position; w = second weight x 4096 (skinned two-bone objects only) |
| 4 | V4-16 | u, v (/4096); w = second bone x 4 |
| 5 | V4-8 | normal (signed /127) |

These are the GameCube skin vertices (two bone-local positions, two bones, two weights) in VIF form; strips repeat vertices, and the tools merge identical ones, giving the GameCube vertex counts. Checked against the GameCube versions of the same levels: every triangle, bone, weight, clip and texture matches, and bind positions agree within 5 mm.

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
nclips clips:  u8 5, u8 nbones, u8 0, u8 1, u32 track_bytes, u16 frames, u16 0, char name[32] ("ODD_Walk_L.ANI")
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

**PSP GE block:** `u32 size, u32 next (0, or size + 16 inside a PSP world group's chain), u32 material, u32 count`, then `0x1D000001`, PRIM words (`0x04tt cccc`: type 3 tris / 4 strip / 5 fan), RET `0x0B000000`, then vertices. 12-byte vertices: `u16 u,v (+0x8000, 4.12)`, `u16 RGBA4444`, `s16 x,y,z`. 16-byte vertices add `s8 normal x3 + pad` before the position.

Normals: the files carry no usable normals, so they are computed. The game splits vertices at texture and material seams; each copy used to average only its own faces, which showed as patchy seams (Odd's torso and legs). Normals now average every face touching the same position, weighted by corner angle, and leave out faces more than 60° away from the vertex's own faces (`CREASE_DEG`), so seams shade smoothly and real creases (hems, soles, ear tips) stay sharp. Ninja models use the same rule.

### Texture directory (`<level>tin.pc`)
```
u32 version, u32 platform, u32 nmat, u32 nanim, u32 ntex, pad to 0x20
nmat  x 8  : u16 texture index, u16 flags (0x10), u32
nanim x 16 : u16 type, u16 index, u32, u32, u32 link
ntex  x 16 : u32 format, u32 byte size, u32 width, u32 offset into gfx
```
A texture offset of 0xFFFFFFFF marks an unused slot (PSP L2): it is skipped when decoding, matching the gfx file and saving.

Format low nibble: `1` = 8-bit palettised (PC/PSP: 1024-byte RGBA palette first) or CMPR/DXT1 (GameCube); `5` = 32-bit RGBA (GameCube: tiled RGBA8). GameCube bit `0x80` means a second CMPR chain follows, whose green channel is alpha. Height and mip count are not stored: they are solved from (format, width, size), with level padding of 128 bytes on PC and 16 on PSP. Swizzles: PC = PS2 PSMT8 plus CSM1 palette order; PSP = 16-byte x 8-row blocks; GameCube = 8x8 CMPR tiles and 4x4 AR/GB tiles.

### Texture bank (`<level>gfx.pc`)
Raw pixel data addressed by the tin offsets (the offsets add up exactly to the bank size).

### `.cp2` (uncompressed control points)
`u32 100, u32 record count`, then 48-byte records, type at +12:
* `4` group: u16 x4 counts at +24, name at +32 (`Plateforme`, `teleport`, `PFdebut`, `PFfinal`, `NODE_TMP_PLAYER_`)
* `1` point: u16 kind at +18, u32 id at +20, f32 x,y,z at +28, two u32 params at +40
* `5` link: u32 from-id and to-id at +28/+32, then f32 x3 at +36 (100.0, 0.5, 0.5): path edges between points
* a tail section follows (752 bytes in L1).
Character levels carry a 112-byte file with one `Node_Standard` point. `codek_tool.py info L1.cp2` lists the groups. The point coordinates do not match the world mesh under any clean scale or axis mapping, so they are reported, not placed.

### `CAM.BIN` (cameras; little-endian on every platform, identical bytes on PC and GameCube)
48-byte records (`CAM.BIN` 272, the smaller one 27):
```
+0  s32 x3  position (16.16, metres)          +12 u32 zone (low 16 bits; 0x10000 flags a special camera)
+16 s32     yaw (degrees, 0..359)             +20 s32 pitch (degrees, 0..359; 355 = -5)
+24 s16 x2  range pair (-4,6 / -2,5 / 0,5)     +28 u32 0
+32 s32     zoom / distance (16.16: 1.0 .. 3.25) +36 s32 flags
+40 f32     1.25 (field of view, radians)     +44 f32 speed / blend (1.0, 0.5, 0.3, 0.2)
```
Zones 0-11 are contiguous areas that march through one space about 210 x 48 x 290 m.

### `DATA.BIN`, `DATAB.BIN` (entity tables; big-endian on every platform, identical on PC and GameCube; PSP differs only in some rotations)
`u32 count (25)`, `count x u32 section sizes`, then the sections (84 bytes of tail). Sections hold variable-length entity records; a placed entity is a 3x3 rotation matrix (`9 x s16`, 4.12 fixed point, rows; mostly a yaw about +Y; stored with low precision, so rows can be 1-2% short of unit length), a `u16 0` pad, then `s32 x3` position (16.16 metres); the `u32` before the matrix gives its kind (8, 12, 16, 17, 22 seen). `DATA.BIN` has 198 entities in 20 sections (90 of them rotated), `DATAB.BIN` (a variant) 181 (87 rotated). Earlier versions of the tools only found the 106 / 92 entities with an identity matrix. The positions share the `CAM.BIN` space. The PSP `Data.bin` / `DataB.bin` have the same entities, kinds and positions as PC/GameCube; only some yaw angles differ (20 and 19 entities), and in `DataB.bin` two u32 fields just before entity records are -1 on PSP and 0 on PC.

That space belongs to a level that is not L1, L2 or L14: it is flat and about 210 x 290 m, while those worlds are roughly cube-shaped and 70-130 m across, and no scale, axis order or offset fits the cameras or entities onto them consistently. The tools therefore show cameras and entities in their own space:
* **3ds Max:** *Cameras and entities (CAM.BIN / DATA.BIN)* creates a Free camera per record (field of view from the record, direction from yaw/pitch with an assumed convention) under `CAM_zone_NN` dummies, and a Point helper per entity under `DATA_section_NN` (coloured by kind, rotated by the entity's matrix), all under `CAM_DATA (own coordinate space)`. Record values are kept in user properties.
* **Editor:** opening `CAM.BIN` or `DATA.BIN` shows camera pyramids per zone or entity diamonds per section (rotated by the entity's matrix, the long spike is its local +Z), coloured by zone or kind, and exports them like a level (saving is off for these).
* **Extractor:** `CAM.json` / `CAM.obj` and `DATA.json` / `DATA.obj` (plus each section raw); `DATA.json` holds each entity's matrix and yaw.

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

Hands and hair are separate models with their own rigs, but they share bones with the body by name and with identical bind matrices (`LeftHand`/`RightHand` for hands; the hair packs carry the whole 92-100 bone body rig and weight to `head` and `hair_*`). The tools fold every model into the one with the fullest rig: bones it lacks (fingers) are re-parented under it, so one skeleton drives the whole character. Seen vertex types: also `0x583` (one weight, 24 bytes) in `hair04`; textures can be non-square (256×64, 64×256). Hair cards are modelled two-sided (each card is duplicated facing inward), so they render correctly with culling on. Units are centimetres (Mugi's body stands 1.30 m to the neck).

**UVR texture**: `GBIX` (8 bytes), `UVRT` u32 size, u8 palette format (1 = BGR565; 0 = 5551, 2 = 4444, 3 = 8888 decoded too), u8 data format (low nibble 6 = 4-bit, 0xA = 8-bit indices; bit 7 = PSP swizzle, 16-byte × 8-row blocks), u16 0, u16 width, u16 height, palette, indices. Re-encoding keeps the size and format: images with no more colours than the palette keep them exactly, others go through median cut. Every copy of a texture in the pack (the skin texture is stored three times) is rewritten.

---

## Extractor (`codek_extract.py`, `Extract.bat`)
One command pulls everything out of the game files. On Windows, drop files or a whole folder onto `Extract.bat`; it asks for the model formats (press Enter for all five: `glb,gltf,fbx,dae,smd`; add `obj` or list fewer) and writes to an `extracted` folder next to the first file. The Model Editor's *Export* menu has the same five (plus OBJ, BRRES and PMX).
```
python codek_extract.py L2.GCN L2tin.pc L2gfx.pc L2.cp2          # or just the folder
python codek_extract.py C:\game\levels -o C:\out -f glb,fbx,obj
```
| Input | Written |
|---|---|
| level `.GCN` / `.PC` / `.PSP` | `<name>_decompressed.bin`, `chunks/NN_TAG.bin` (each chunk raw), `level.json` (platform, chunks, SONA names, lights, meshes with world groups, bones and clip names, display-list counts), `textures/*.png` and `models/` (default GLB + FBX, with bones and every clip; SMD writes one file per clip) when the level's `tin.pc`/`gfx.pc` sit next to it, and the level's `.cp2` |
| `tin.pc` / `gfx.pc` | both files decompressed, every texture as PNG, `textures.json` (materials, animation table, texture headers). Either file brings its partner. |
| `.cp2` | `_cp2.json` (groups, points, links) and `_cp2.obj` (points per group, links as lines; coordinates as stored) |
| K-On! `.bin` | the pack's files in their folder tree, textures, models |
| anything else (`CAM.BIN`, `data.BIN`) | decompressed copy |

Options: `-f` model formats (`glb,gltf,fbx,dae,smd,obj`), `--no-models`, `--double-sided`.

## Verification done
* The LZSS decoder hits every declared size; the encoder round-trips 2 MB banks.
* Python, C# (inside the MaxScript) and JavaScript (editor) decoders agree: identical meshes on all 3 platforms, and all 31 textures pixel-identical.
* Saving without edits reproduces the decompressed level byte-for-byte; edits to position, UV, colour and normal are written to every stored copy (generic list plus PSP GE / PC VIF render copies) and read back correctly.
* Every export loads in independent parsers: trimesh and pygltflib (GLB/glTF), pycollada (DAE), ufbx (FBX), trimesh (OBJ).
* Skinned exports (Python and editor) were checked against the game's own skinning formula: the GLB and FBX were imported into Blender 5.3 and posed per clip; DAE and SMD were evaluated independently. The largest vertex error across walk, run, climb, death and idle frames is 0.17 mm.
* T-pose straightening and monster roots: Python, JavaScript and C# bind positions agree (within 1e-10 and float precision) for Odd, Ulrich, Aelita, Yumi, William, the Block and the Manta. Blender-posed GLB/FBX match the game formula to within 2.5 mm for characters and 0.1 mm for monsters.
* Ninja packs: Python, JavaScript and C# read all 20 packs identically (positions, faces, UVs, bones, weights, textures). Winding is consistent (no edge used twice in one direction) with positive enclosed volume. Blender renders all 20 outfits textured, and posed GLB and FBX deform the same way. An unedited editor save is byte-identical; a vertex edit lands exactly; re-encoding a decoded texture is pixel-identical.
* Levels with several animated rigs (Aelita and her wings) export clips by name: SMD and DAE pair `WEAPON_WINGS_Flight_Begin` with `AELITA_Flight_Begin`, and rigs with no matching clip hold their bind pose (this used to crash the SMD export).
* Normals, hair packs and combined packs: Python, JavaScript and C# agree on all 26 Ninja packs, the body+hair combinations and the Code Lyoko levels (positions, faces, normals within 1e-7). Combined editor saves reproduce each pack byte-for-byte; an edit lands only in its own pack.
* PSP L100/L102/L104/L106 (stored uncompressed): they carry the same generic faces, vertices, skeletons and clips as GameCube, so every object, triangle, winding, UV, clip and bind position matches the GameCube versions exactly; Python, JavaScript and C# agree; editor saves without edits are byte-identical. PSP generic vertices have no colour field, so PSP objects get white vertex colours (the GameCube shields have grey/black ones); the PSP GE render copies do not give reliable colours for them.
* PSP L101/L103/L105/L107 (boss versions): L103, L105 and L107 match the GameCube versions exactly. L101's PLAY_ODD_BOSS is a slightly different export from the PC one (1,170 vs 1,150 vertices, positions within 2.5 of about 6,600 units); every triangle, skeleton and clip lines up. Python, JavaScript and C# agree; editor saves without edits are byte-identical.
* PSP L2 (stored uncompressed): world 28,957 triangles (see MWLD on PSP world levels), collision mesh 11,837 faces, PLATFORM_TEST and ENV_DESERT 10 and 264 triangles, 48 of 50 textures (the other two are unused slots); Python, JavaScript and C# agree; editor saves without edits are byte-identical and a moved world vertex reads back. PSP `CAM.BIN` is byte-identical to PC; PSP `Data.bin` / `DataB.bin` differ from PC only in 20 and 19 entity rotations (plus two u32 fields in `DataB.bin`, -1 instead of 0).
* PSP and PC L123 (William and the Manta): PSP matches GameCube on every object (triangles, winding, UVs, skeletons, 39 / 9 clips, bind pose), except that NMI_WILLIAM2 carries 4 extra zero-area triangles on PSP. PC has the same triangles, winding, skeletons and clips, with bind positions within 2.1 of 7,363 units (PC vertices are stored per strip and merged). Bone names are identical on all three platforms. Python, JavaScript and C# agree; editor saves without edits are byte-identical (PSP stored, PC LZSS); BRRES exports of both pass the checker.
* L150 (Desert sector boss) on GameCube, PSP and PC: the boss is a horse (`BOSS_DESERT_HORS`, 36 bones, 31 clips), two arms (`BOSS_DESERT_BRAS`, `_1`, 18 bones, 62 clips), a cross (`BOSS_DESERT_CROS`, 5 bones, 14 clips), a spike, a mine and the walls / ground lines of its arena. PSP and PC match GameCube on every object (triangles, winding, clips; PC within 0.01). Texture 19 is an unused slot (offset 0xFFFFFFFF) on all three; Python now decodes such slots as an empty image (the GameCube decoder used to stop on it). Fixing the PC reader for this level: vertices repeated along a strip are merged on (bone, positions, UV), the bone was missing from that key, so the boss's mirrored left / right vertices (same local position and UV, bones 7 and 17) were merged and 6 triangles of the horse pointed across the body; with the bone in the key every PC level still lines up with GameCube (within 2.1 units). Python, JavaScript and C# agree on all three; editor saves without edits are byte-identical; BRRES exports pass the checker.
* PC L2 (stored uncompressed): world 29,346 triangles with the same materials as L2.GCN; PLATFORM_TEST and ENV_DESERT match GameCube (10 and 264 triangles, vertex colours within 1); collision mesh 11,389 faces; Python, JavaScript and C# agree; editor saves without edits are byte-identical. `CAM.BIN`, `DATA.BIN`, `DATAB.BIN` from the PC folder are byte-identical to the GameCube ones.
* PC levels L101/L103/L105/L107 (boss outfits) load with the same code: against the GameCube L103/L105/L107, triangles, winding, clips (50/55/65) and bind positions (within 1 unit) match; the only difference is the game data itself: PC L105 ships the standard energy ball from L104 (160 triangles) where GameCube L105 has its own 96-triangle one. Python, JavaScript and C# agree; saves without edits are byte-identical.
* PC levels (L100/L102/L104/L106): triangle counts, winding, clips (54/50/55/65), bones and textures match the GameCube versions; Python, JavaScript and C# build identical meshes; editor saves without edits are byte-identical (L104 stays stored), and an edited skinned vertex moves by the requested amount after save and reload.
* World groups: with the vertex bases applied, the generic drawn faces and the display lists are the same triangle set on L1, L2 and L14 (9,435, 29,346 and 29,887 triangles; differences of 5-9 faces). Python, JavaScript and C# build identical world meshes; editor saves stay byte-identical.
* Level materials through the anim table: Python, JavaScript (editor) and C# resolve the same texture for every material id on L1, L2, L14, L100 and L104; L2 renders as sand and L14 as ice. Back-face culling: editor exports write `doubleSided: false` with the toggle on and `true` with it off; C# level positions match Python within 1.3e-6.
* 3ds Max export: the C# GLB of L104 imported into Blender poses identically to the Python export (0.00 mm on Aelita's run, death and idle frames; same 58 animations); its SMD reference and clip files match the Python ones (positions exact, rotations within 0.0003 rad). The Blender add-on's export writes all five formats for L104 and K-On! packs, and its GLB and FBX import back into Blender with every clip.
* The MaxScript was not run inside 3ds Max (none available here); in particular the FBX / DAE export through 3ds Max's exporters is untested. Its embedded C# helper was compiled under C# 5 rules and matches Python (bind positions identical; Max-style linear-blend skinning from its bind and clip matrices is within 0.11 mm of the game formula).
