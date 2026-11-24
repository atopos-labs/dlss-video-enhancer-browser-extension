param(
    [Parameter(Mandatory)][ValidatePattern('^[a-p]{32}$')][string]$ExtensionId,
    [string]$Helper,
    [switch]$Chromium
)
$ErrorActionPreference = 'Stop'
if (!$Helper) { $Helper = Join-Path $PSScriptRoot '..\build\dlss-host.exe' }
$helperPath = (Resolve-Path -LiteralPath $Helper).Path
$manifestPath = Join-Path (Split-Path -Parent $helperPath) 'com.dlss_for_youtube.host.json'
$manifest = @{
    name = 'com.dlss_for_youtube.host'
    description = 'DLSS Video Enhancer'
    path = $helperPath
    type = 'stdio'
    allowed_origins = @("chrome-extension://$ExtensionId/")
}
$manifest | ConvertTo-Json | Set-Content -LiteralPath $manifestPath -Encoding ascii
$browser = if ($Chromium) { 'Chromium' } else { 'Google\Chrome' }
$key = "HKCU:\Software\$browser\NativeMessagingHosts\com.dlss_for_youtube.host"
New-Item -Path $key -Force | Out-Null
Set-Item -LiteralPath $key -Value $manifestPath
Write-Output "Registered $manifestPath for $ExtensionId"
