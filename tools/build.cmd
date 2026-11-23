@echo off
setlocal
pushd "%~dp0.."
set "DLSS_BUILD_DIR=build"
if not "%~1"=="" set "DLSS_BUILD_DIR=%~1"
if defined VCToolsInstallDir goto build
set "VSW=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
for /f "usebackq delims=" %%p in (`"%VSW%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSROOT=%%p"
if not defined VSROOT (
  echo Visual Studio x64 C++ build tools required. 1>&2
  exit /b 1
)
call "%VSROOT%\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 exit /b 1
:build
if not exist .deps\dlss\include\nvsdk_ngx.h (
  echo Fetch the pinned dependencies first. 1>&2
  exit /b 1
)
if not exist .deps\httplib.h (
  echo Fetch the pinned dependencies first. 1>&2
  exit /b 1
)
if not exist .deps\lz4\lz4.c (
  echo Fetch the pinned dependencies first. 1>&2
  exit /b 1
)
if not exist .deps\nvenc-sdk\include\ffnvcodec\nvEncodeAPI.h (
  echo Fetch the pinned dependencies first. 1>&2
  exit /b 1
)
if not exist "%DLSS_BUILD_DIR%" mkdir "%DLSS_BUILD_DIR%"
cl /nologo /TC /O2 /MD /c /Fo:"%DLSS_BUILD_DIR%\lz4.obj" .deps\lz4\lz4.c
if errorlevel 1 exit /b 1
cl /nologo /std:c++20 /EHsc /W4 /O2 /MD /I.deps\dlss\include /I.deps /I.deps\lz4 /I.deps\nvenc-sdk\include\ffnvcodec /Fo:"%DLSS_BUILD_DIR%\host.obj" /Fe:"%DLSS_BUILD_DIR%\dlss-host.exe" native\host.cpp "%DLSS_BUILD_DIR%\lz4.obj" /link /LIBPATH:.deps\dlss\lib\Windows_x86_64\x64 nvsdk_ngx_d.lib d3d11.lib d3dcompiler.lib dxgi.lib bcrypt.lib ws2_32.lib advapi32.lib user32.lib
if errorlevel 1 exit /b 1
copy /y .deps\dlss\lib\Windows_x86_64\rel\nvngx_dlss.dll "%DLSS_BUILD_DIR%\nvngx_dlss.dll" >nul
exit /b %errorlevel%
