[CmdletBinding()]
param([string]$Ref = 'HEAD')

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$commit = git -C $root rev-parse --verify --end-of-options "$Ref^{commit}"
if ($LASTEXITCODE -ne 0) { throw "Could not resolve release ref '$Ref'." }

$manifest = git -C $root show "${commit}:extension/manifest.json"
if ($LASTEXITCODE -ne 0) { throw "Commit $commit has no extension manifest." }
$version = ($manifest | Out-String | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "Invalid release version '$version'." }

$name = "DLSS-Video-Enhancer-$version"
$directory = New-Item -ItemType Directory -Path (Join-Path $root "build/release/v$version") -Force
$source = Join-Path $directory.FullName "$name-source.zip"
$chrome = Join-Path $directory.FullName "$name-chrome.zip"

git -C $root archive --format=zip "--output=$source" "--prefix=$name/" $commit
if ($LASTEXITCODE -ne 0) { throw 'Could not package the source archive.' }
$commitTime = git -C $root show -s --format=%cI $commit
if ($LASTEXITCODE -ne 0) { throw 'Could not read release timestamp.' }
git -C $root archive --format=zip "--mtime=$commitTime" "--output=$chrome" "${commit}:extension"
if ($LASTEXITCODE -ne 0) { throw 'Could not package the Chrome archive.' }

Get-FileHash -Algorithm SHA256 -LiteralPath $chrome, $source | ForEach-Object {
    "$($_.Hash.ToLowerInvariant())  $([IO.Path]::GetFileName($_.Path))"
} | Set-Content -LiteralPath (Join-Path $directory.FullName 'SHA256SUMS.txt') -Encoding ascii

Write-Output "Packaged $name from $commit in $($directory.FullName)"
