$ErrorActionPreference = "Stop"

$Project = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$Vendor = Join-Path $Project "vendor"
$Temp = Join-Path $env:TEMP "TelegaDisk-vendor"

New-Item -ItemType Directory -Force -Path $Vendor, $Temp | Out-Null

$RcloneUrl = "https://github.com/rclone/rclone/releases/download/v1.76.1/rclone-v1.76.1-windows-amd64.zip"
$RcloneZip = Join-Path $Temp "rclone.zip"
$WinfspUrl = "https://github.com/winfsp/winfsp/releases/download/v2.2/winfsp-2.2.26323.msi"
$WinfspMsi = Join-Path $Vendor "winfsp.msi"

Write-Host "Downloading rclone..."
Invoke-WebRequest -Uri $RcloneUrl -OutFile $RcloneZip
Expand-Archive -LiteralPath $RcloneZip -DestinationPath $Temp -Force
$RcloneExe = Get-ChildItem -LiteralPath $Temp -Filter "rclone.exe" -File -Recurse | Select-Object -First 1
if (-not $RcloneExe) { throw "rclone.exe was not found in the downloaded archive." }
Copy-Item -LiteralPath $RcloneExe.FullName -Destination (Join-Path $Vendor "rclone.exe") -Force

Write-Host "Downloading WinFsp..."
Invoke-WebRequest -Uri $WinfspUrl -OutFile $WinfspMsi

Set-Location $Project
npm ci
if ($LASTEXITCODE -ne 0) { throw "npm ci failed." }

if ($env:TELEGADISK_API_ID -and $env:TELEGADISK_API_HASH) {
    node -e "const { gravarChaveEmbutida } = require('./src/chave-api'); gravarChaveEmbutida(process.env.TELEGADISK_API_ID, process.env.TELEGADISK_API_HASH);"
    if ($LASTEXITCODE -ne 0) { throw "Failed to create the embedded API key." }
}

npm run dist:portable
if ($LASTEXITCODE -ne 0) { throw "Portable build failed." }

Get-ChildItem (Join-Path $Project "dist") -Filter "*Portable.exe" |
    Sort-Object LastWriteTime -Descending |
    Select-Object Name, FullName, Length
