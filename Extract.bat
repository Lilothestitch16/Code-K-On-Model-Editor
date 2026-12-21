@echo off
rem Drop Code Lyoko levels (.gcn/.pc/.psp), tin.pc/gfx.pc, .cp2 or K-On! .bin files (or folders) onto this file.
rem Everything is written to an "extracted" folder next to the first file.
rem Model formats: glb, gltf, fbx, dae, smd, obj (comma separated). Press Enter for glb,gltf,fbx,dae,smd.
set "CODEK_FORMATS=glb,gltf,fbx,dae,smd"
set /p "CODEK_FORMATS=Model formats [glb,gltf,fbx,dae,smd]: "
set "CODEK_FORMATS=%CODEK_FORMATS: =%"
python "%~dp0codek_extract.py" %* -f %CODEK_FORMATS%
pause
