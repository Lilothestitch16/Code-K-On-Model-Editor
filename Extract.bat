@echo off
rem Drop Code Lyoko levels (.gcn/.pc/.psp), tin.pc/gfx.pc, .cp2 or K-On! .bin files (or folders) onto this file.
rem Everything is written to an "extracted" folder next to the first file.
python "%~dp0codek_extract.py" %*
pause
