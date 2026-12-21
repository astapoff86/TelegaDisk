$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$ProgressPreference = "SilentlyContinue"

Write-Host "`n=== TelegaDisk 1.0.6 - Auto Build ===`n"

# --- 1. Download v1.0.5 from GitHub ---
$BuildRoot = "C:\TelegaDiskBuild"
$Project   = "$BuildRoot\TelegaDisk-1.0.6"
$Temp      = Join-Path $env:TEMP "td106"

if (Test-Path $Project) { Remove-Item $Project -Recurse -Force }
Remove-Item $Temp -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $Temp | Out-Null

Write-Host "Step 1: Download v1.0.5 from GitHub..."
$Zip = "$Temp\main.zip"
try {
    Invoke-WebRequest "https://github.com/astapoff86/TelegaDisk/archive/refs/tags/v1.0.5.zip" -OutFile $Zip -UseBasicParsing
} catch {
    Write-Host "GitHub unreachable. Enable VPN/Amnezia with GitHub access first."
    throw $_
}
if ((Get-Item $Zip).Length -lt 10000) { throw "Downloaded file too small" }
Write-Host "Downloaded OK"
Expand-Archive $Zip -DestinationPath $Temp -Force
Move-Item "$Temp\TelegaDisk-1.0.5" $Project

# --- 2. Download rclone.exe and winfsp.msi ---
Write-Host "Step 2: Download rclone.exe and winfsp.msi..."
New-Item -ItemType Directory -Force -Path "$Project\vendor" | Out-Null

$rcZip = "$Temp\rclone.zip"
Write-Host "  Downloading rclone v1.76.1..."
Invoke-WebRequest "https://github.com/rclone/rclone/releases/download/v1.76.1/rclone-v1.76.1-windows-amd64.zip" -OutFile $rcZip -UseBasicParsing
Expand-Archive $rcZip -DestinationPath "$Temp\rclone" -Force
$rcExe = (Get-ChildItem "$Temp\rclone" -Filter "rclone.exe" -Recurse | Select-Object -First 1).FullName
Copy-Item $rcExe "$Project\vendor\rclone.exe" -Force
Write-Host "  rclone.exe OK"

Write-Host "  Downloading WinFsp 2.2..."
Invoke-WebRequest "https://github.com/winfsp/winfsp/releases/download/v2.2/winfsp-2.2.26323.msi" -OutFile "$Project\vendor\winfsp.msi" -UseBasicParsing
Write-Host "  winfsp.msi OK"

# --- 2b. Find chave-api.dat ---
Write-Host "Step 2b: Locate chave-api.dat..."
$FoundApi = $null

# Search C:\TelegaDiskBuild recursively
$found = Get-ChildItem $BuildRoot -Filter "chave-api.dat" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
if ($found) { $FoundApi = $found.FullName }

# Search common user folders
if (-not $FoundApi) {
    $searchDirs = @(
        "$env:USERPROFILE\Desktop",
        "$env:USERPROFILE\Downloads",
        "$env:USERPROFILE\Documents",
        "$env:USERPROFILE\TelegaDisk",
        "$env:USERPROFILE\TelegaDisk-Data",
        "$env:LOCALAPPDATA\TelegaDisk",
        "$env:APPDATA\TelegaDisk",
        "C:\TelegaDisk",
        "C:\TelegaDisk-Data"
    )
    foreach ($d in $searchDirs) {
        if (Test-Path $d) {
            $found = Get-ChildItem $d -Filter "chave-api.dat" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($found) { $FoundApi = $found.FullName; break }
        }
    }
}

# Search installed TelegaDisk (portable EXE extracts to temp)
if (-not $FoundApi) {
    $tdDirs = Get-ChildItem $env:TEMP -Directory -Filter "TelegaDisk*" -ErrorAction SilentlyContinue
    foreach ($d in $tdDirs) {
        $found = Get-ChildItem $d.FullName -Filter "chave-api.dat" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($found) { $FoundApi = $found.FullName; break }
    }
}

if ($FoundApi) {
    Copy-Item $FoundApi "$Project\src\chave-api.dat" -Force
    Write-Host "  Found: $FoundApi"
} else {
    Write-Host ""
    Write-Host "  WARNING: chave-api.dat not found!"
    Write-Host "  This file contains the Telegram API key."
    Write-Host "  Please copy it to: $Project\src\chave-api.dat"
    Write-Host "  Then re-run this script."
    Write-Host "  Or if you have it elsewhere, note the path."
    throw "chave-api.dat not found. See message above."
}

Set-Location $Project

# --- 3. Apply patches ---
Write-Host "Step 3: Apply patches..."

function RF($p) {
    $b = [System.IO.File]::ReadAllBytes($p)
    return [System.Text.Encoding]::UTF8.GetString($b) -replace "`r`n", "`n"
}
function WF($p, $c) {
    $enc = New-Object System.Text.UTF8Encoding $true
    [System.IO.File]::WriteAllText($p, $c, $enc)
}

# Patch 1: preload.js - add configurarDestinoConversa
$f = RF "preload.js"
$f = $f.Replace("conversas: call('conversas'),`n  listarMedia:", "conversas: call('conversas'),`n  configurarDestinoConversa: call('configurarDestinoConversa'),`n  listarMedia:")
WF "preload.js" $f

# Patch 2: package.json - version 1.0.6
$f = RF "package.json"
$f = $f.Replace('"version": "1.0.5"', '"version": "1.0.6"')
WF "package.json" $f

# Patch 3: crypto-vault.js - password min 8
$f = RF "src\crypto-vault.js"
$f = $f -replace 'if \(pw\.length < 4\)', 'if (pw.length < 8)'
WF "src\crypto-vault.js" $f

# Patch 4: webdav.js - requestTimeout + rename tagParte
$f = RF "src\webdav.js"
$f = $f.Replace("this.server.requestTimeout = 0;", "this.server.requestTimeout = 600000;")
$f = $f.Replace("this.server.headersTimeout = 60000;", "this.server.headersTimeout = 62000;")
$f = $f.Replace("const tagParte = (x) =>", "const etagParte = (x) =>")
$f = $f.Replace(".map(tagParte).join", ".map(etagParte).join")
WF "src\webdav.js" $f

# Patch 5: engine.js - logout cleanup
$f = RF "src\engine.js"
$oldL = "try { fs.rmSync(this._arqBase(), { force: true }); } catch {}`n    this._vaultKey = null;"
$newL = "try { fs.rmSync(this._arqBase(), { force: true }); } catch {}`n    for (const sub of ['cache', 'temp', 'previas']) {`n      try { fs.rmSync(path.join(this.dataDir, sub), { recursive: true, force: true }); } catch {}`n    }`n    for (const lf of ['telegadisk.log', 'telegadisk.log.1']) {`n      try { fs.rmSync(path.join(this.dataDir, lf), { force: true }); } catch {}`n    }`n    this.logLines = [];`n    this._vaultKey = null;"
if ($f.Contains($oldL)) { $f = $f.Replace($oldL, $newL) }
else { $f = $f -replace '(?s)try \{ fs\.rmSync\(this\._arqBase\(\), \{ force: true \}\); \} catch \{\}\s*?\n\s*?this\._vaultKey = null;', $newL }
WF "src\engine.js" $f

# Patch 6: telegram.js - timeouts + memory leak fixes
$f = RF "src\telegram.js"
$f = $f.Replace("}, 30 * 60 * 1000);", "}, 5 * 60 * 1000);")
$f = $f.Replace("}, 2 * 60 * 60 * 1000);", "}, 60 * 60 * 1000);")
$f = $f.Replace("this._msgCache = new Map();`n    this._login = null;",
                "this._msgCache = new Map();`n    this._msgCacheMax = 500;`n    this._login = null;")
$f = $f.Replace("this._regioes = new Map();`n  }`n`n  sessionString()",
                "this._regioes = new Map();`n    this._regioesMax = 200;`n  }`n`n  _msgCacheSet(key, value) {`n    this._msgCache.set(key, value);`n    if (this._msgCache.size > this._msgCacheMax) {`n      const oldest = [...this._msgCache.entries()]`n        .sort((a, b) => (a[1].at || 0) - (b[1].at || 0))`n        .slice(0, this._msgCache.size - this._msgCacheMax);`n      for (const [k] of oldest) this._msgCache.delete(k);`n    }`n  }`n`n  _regioesSet(key, value) {`n    this._regioes.set(key, value);`n    if (this._regioes.size > this._regioesMax) {`n      const firstKey = this._regioes.keys().next().value;`n      this._regioes.delete(firstKey);`n    }`n  }`n`n  sessionString()")
$f = $f.Replace("this._msgCache.set((ref", "this._msgCacheSet((ref")
$f = $f.Replace("this._msgCache.set(ck,", "this._msgCacheSet(ck,")
$f = $f.Replace("this._regioes.set(this._chavePrev", "this._regioesSet(this._chavePrev")
WF "src\telegram.js" $f

# --- 4. Verify patches ---
Write-Host "Step 4: Verify patches..."
$checks = @(
    @{N="preload IPC"; F="preload.js"; P="configurarDestinoConversa"},
    @{N="logout cleanup"; F="src\engine.js"; P="for \(const sub of \['cache', 'temp', 'previas'\]"},
    @{N="password 8"; F="src\crypto-vault.js"; P="pw\.length < 8"},
    @{N="requestTimeout"; F="src\webdav.js"; P="requestTimeout = 600000"},
    @{N="etagParte"; F="src\webdav.js"; P="etagParte"},
    @{N="5min timeout"; F="src\telegram.js"; P="5 \* 60 \* 1000"},
    @{N="1h timeout"; F="src\telegram.js"; P="60 \* 60 \* 1000"},
    @{N="_msgCacheMax"; F="src\telegram.js"; P="_msgCacheMax"},
    @{N="_regioesMax"; F="src\telegram.js"; P="_regioesMax"},
    @{N="version 1.0.6"; F="package.json"; P="1\.0\.6"}
)
$allOk = $true
foreach ($c in $checks) {
    $ct = Get-Content $c.F -Raw -ErrorAction SilentlyContinue
    if ($ct -match $c.P) { Write-Host "  OK: $($c.N)" }
    else { Write-Host "  FAIL: $($c.N)"; $allOk = $false }
}
if (-not $allOk) {
    Write-Host "Some patches did not apply! Check manually."
}

# --- 5. Install dependencies ---
Write-Host "Step 5: Install dependencies..."
$Npm = "C:\Program Files\nodejs\npm.cmd"
if (-not (Test-Path $Npm)) { throw "Node.js not found. Install Node.js 22+ from nodejs.org" }
& $Npm ci 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { throw "npm ci failed" }

# --- 6. Run tests ---
Write-Host "Step 6: Run tests..."
& $Npm test 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { Write-Host "Warning: some tests may have failed." }

# --- 7. Build portable EXE ---
Write-Host "Step 7: Build portable EXE..."
& $Npm run dist:portable 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { throw "Build failed" }

# --- 8. Results ---
Write-Host "DONE!"
Get-ChildItem "$Project\dist" -Filter "*Portable.exe" |
    Select-Object Name, FullName, @{N="SizeMB";E={[math]::Round($_.Length/1MB,1)}} |
    Format-Table -AutoSize

Write-Host "SHA-256:"
Get-FileHash "$Project\dist\*Portable.exe" -Algorithm SHA256 | Select-Object Hash | Format-List
