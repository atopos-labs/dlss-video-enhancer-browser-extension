$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
New-Item -ItemType Directory -Force .deps | Out-Null
if (!(Test-Path .deps/dlss/.git)) {
    git init .deps/dlss
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
}
git -C .deps/dlss fetch --depth 1 https://github.com/NVIDIA/DLSS.git 9981c6350dc58c0ce21f024fd65e31e851c31689
if ($LASTEXITCODE) { exit $LASTEXITCODE }
git -C .deps/dlss checkout --detach FETCH_HEAD
if ($LASTEXITCODE) { exit $LASTEXITCODE }
Invoke-WebRequest https://raw.githubusercontent.com/yhirose/cpp-httplib/v0.20.0/httplib.h -OutFile .deps/httplib.h
Invoke-WebRequest https://raw.githubusercontent.com/yhirose/cpp-httplib/v0.20.0/LICENSE -OutFile .deps/httplib-LICENSE
New-Item -ItemType Directory -Force .deps/lz4 | Out-Null
foreach ($file in 'lz4.c', 'lz4.h', 'LICENSE') {
    Invoke-WebRequest "https://raw.githubusercontent.com/lz4/lz4/v1.10.0/lib/$file" -OutFile ".deps/lz4/$file"
}
if (!(Test-Path .deps/nvenc-sdk/.git)) {
    git clone --depth 1 --branch n12.2.72.0 https://github.com/FFmpeg/nv-codec-headers.git .deps/nvenc-sdk
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
}
