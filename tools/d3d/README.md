# Checking shaders against Direct3D's compiler (on Linux)

On Windows, browsers turn WebGL into Direct3D 11 (ANGLE), and Microsoft's HLSL compiler (fxc,
`d3dcompiler_47.dll`) has bugs some shader shapes trip ("internal error: invalid access of unbound
variable"; see **Shader code Direct3D accepts** in `docs/DECISIONS.md`). This runs that compiler here.

1. `apt-get install wine64 gcc-mingw-w64-x86-64`
2. The DLL: `pip download --no-deps --only-binary=:all: --platform win_amd64 --python-version 3.12 PyQt5-Qt5==5.15.2`,
   then unzip `PyQt5/Qt5/bin/d3dcompiler_47.dll` from the wheel next to `fxc.exe`.
3. `x86_64-w64-mingw32-gcc -O1 -o fxc.exe tools/d3d/fxc.c`
4. Run it with a clean environment (Wine crashed here with the full one) and the native DLL:

```
env -i HOME=/tmp PATH=/usr/bin:/bin WINEPREFIX=/tmp/wineprefix WINEDEBUG=-all \
  "WINEDLLOVERRIDES=mscoree,mshtml=;d3dcompiler_47=n" /usr/lib/wine/wine64 fxc.exe shader.hlsl ps_5_0
```

The HLSL comes from a Windows machine: `webgl-check.html` shows every engine shader as the browser
hands it over (`WEBGL_debug_shaders`), with Copy. ANGLE then fills in `@@ PIXEL OUTPUT @@`,
`@@ PIXEL MAIN PARAMETERS @@` and `@@ MAIN PROLOGUE @@`: a `PS_OUTPUT` struct with `SV_TARGET0/1` and a
`generateOutput()` copying `out_*`, the inputs as `SV_Position` plus `TEXCOORDn` (`nointerpolation` for
flat varyings), and a prologue setting `gl_FragCoord` and the `_uv*` varyings from them. Writing those
by hand reproduced the laptop's error at the same line. Pasted text may hold no-break spaces: replace
them (`sed -i 's/\xc2\xa0/ /g'`).
