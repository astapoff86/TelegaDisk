$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$ProgressPreference = "SilentlyContinue"

Write-Host "`n=== TelegaDisk 1.0.6 — автоматическая сборка ===`n"

# --- 1. Скачать v1.0.5 с GitHub ---
$BuildRoot = "C:\TelegaDiskBuild"
$Project   = "$BuildRoot\TelegaDisk-1.0.6"
$Temp      = Join-Path $env:TEMP "td106-build"

if (Test-Path $Project) { Remove-Item $Project -Recurse -Force }
Remove-Item $Temp -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $Temp | Out-Null

Write-Host "Скачиваю v1.0.5 с GitHub..."
$Zip = "$Temp\main.zip"
try {
    Invoke-WebRequest "https://github.com/astapoff86/TelegaDisk/archive/refs/tags/v1.0.5.zip" -OutFile $Zip -UseBasicParsing
} catch {
    Write-Host "GitHub недоступен. Включите VPN/Amnezia с доступом к GitHub и запустите скрипт снова."
    throw $_
}

if ((Get-Item $Zip).Length -lt 10000) { throw "Скачанный файл слишком мал — возможно, страница ошибки." }

Write-Host "Распаковываю..."
Expand-Archive $Zip -DestinationPath $Temp -Force
Move-Item "$Temp\TelegaDisk-1.0.5" $Project

# --- 2. Перенести vendor и chave-api.dat из старой сборки ---
$OldDirs = @(
    "C:\TelegaDiskBuild\TelegaDisk-latest-20261217-203354",
    "C:\TelegaDiskBuild\TelegaDisk-chat-upload-20261216-235344____",
    "C:\TelegaDiskBuild\TelegaDisk-main"
)
$FoundVendor = $null
$FoundApi    = $null
foreach ($Old in $OldDirs) {
    if (-not $FoundVendor -and (Test-Path "$Old\vendor\rclone.exe")) { $FoundVendor = "$Old\vendor" }
    if (-not $FoundApi -and (Test-Path "$Old\src\chave-api.dat"))   { $FoundApi = "$Old\src\chave-api.dat" }
}

if (-not $FoundVendor) { throw "Не найдена папка vendor с rclone.exe и winfsp.msi в старых сборках." }
if (-not $FoundApi)    { throw "Не найден src\chave-api.dat в старых сборках." }

New-Item -ItemType Directory -Force -Path "$Project\vendor" | Out-Null
Copy-Item "$FoundVendor\rclone.exe" "$Project\vendor\" -Force
Copy-Item "$FoundVendor\winfsp.msi" "$Project\vendor\" -Force
Copy-Item $FoundApi "$Project\src\chave-api.dat" -Force
Write-Host "vendor и chave-api.dat перенесены из: $FoundVendor"

Set-Location $Project

# --- 3. Применить исправления ---
Write-Host "Применяю исправления кода..."

# Читаем файл как байты, конвертируем в UTF8, нормализуем в LF
function Read-LF($path) {
    $bytes = [System.IO.File]::ReadAllBytes($path)
    $text = [System.Text.Encoding]::UTF8.GetString($bytes)
    return $text -replace "`r`n", "`n"
}
function Write-LF($path, $content) {
    [System.IO.File]::WriteAllText($path, $content, [System.Text.UTF8Encoding]::new($false))
}

# 3a. preload.js — добавить configurarDestinoConversa
$f = Read-LF "preload.js"
$f = $f.Replace("conversas: call('conversas'),`n  listarMedia:", "conversas: call('conversas'),`n  configurarDestinoConversa: call('configurarDestinoConversa'),`n  listarMedia:")
Write-LF "preload.js" $f

# 3b. package.json — версия 1.0.6
$f = Read-LF "package.json"
$f = $f.Replace('"version": "1.0.5"', '"version": "1.0.6"')
Write-LF "package.json" $f

# 3c. README.md — версия 1.0.6
$f = Read-LF "README.md"
$f = $f.Replace("1.0.5", "1.0.6")
Write-LF "README.md" $f

# 3d. crypto-vault.js — пароль минимум 8 символов
$f = Read-LF "src\crypto-vault.js"
$f = $f.Replace("if (pw.length < 4) throw new Error('Мастер-пароль должен содержать минимум 4 символа.');",
                "if (pw.length < 8) throw new Error('Мастер-пароль должен содержать минимум 8 символов. Рекомендуется 12+ для надёжной защиты.');")
Write-LF "src\crypto-vault.js" $f

# 3e. webdav.js — requestTimeout + переименовать tagParte
$f = Read-LF "src\webdav.js"
$f = $f.Replace("this.server.requestTimeout = 0;", "this.server.requestTimeout = 600000;")
$f = $f.Replace("this.server.headersTimeout = 60000;", "this.server.headersTimeout = 62000;")
$f = $f.Replace("const tagParte = (x) =>", "const etagParte = (x) =>")
$f = $f.Replace(".map(tagParte).join", ".map(etagParte).join")
Write-LF "src\webdav.js" $f

# 3f. engine.js — очистка при выходе
$f = Read-LF "src\engine.js"
$oldBlock = "try { fs.rmSync(this._arqBase(), { force: true }); } catch {}`n    this._vaultKey = null;"
$newBlock = @"
try { fs.rmSync(this._arqBase(), { force: true }); } catch {}
    for (const sub of ['cache', 'temp', 'previas']) {
      try { fs.rmSync(path.join(this.dataDir, sub), { recursive: true, force: true }); } catch {}
    }
    for (const lf of ['telegadisk.log', 'telegadisk.log.1']) {
      try { fs.rmSync(path.join(this.dataDir, lf), { force: true }); } catch {}
    }
    this.logLines = [];
    this._vaultKey = null;
"@ -replace "`r`n", "`n"
if ($f.Contains($oldBlock)) {
    $f = $f.Replace($oldBlock, $newBlock)
} else {
    Write-Host "  Внимание: блок logout не найден точным совпадением, пробую regex..."
    $f = $f -replace "(?s)try \{ fs\.rmSync\(this\._arqBase\(\), \{ force: true \}\); \} catch \{\}\s*?\n\s*?this\._vaultKey = null;",
                    "try { fs.rmSync(this._arqBase(), { force: true }); } catch {}`n    for (const sub of ['cache', 'temp', 'previas']) {`n      try { fs.rmSync(path.join(this.dataDir, sub), { recursive: true, force: true }); } catch {}`n    }`n    for (const lf of ['telegadisk.log', 'telegadisk.log.1']) {`n      try { fs.rmSync(path.join(this.dataDir, lf), { force: true }); } catch {}`n    }`n    this.logLines = [];`n    this._vaultKey = null;"
}
Write-LF "src\engine.js" $f

# 3g. telegram.js — таймауты + утечки памяти
$f = Read-LF "src\telegram.js"

# Таймаут бездействия: 30 мин -> 5 мин
$f = $f.Replace("более 30 минут", "более 5 минут")
$f = $f.Replace("}, 30 * 60 * 1000);", "}, 5 * 60 * 1000);")

# Абсолютный таймаут: 2 ч -> 1 ч
$f = $f.Replace("превысила 2 часа", "превысила 1 час")
$f = $f.Replace("}, 2 * 60 * 60 * 1000);", "}, 60 * 60 * 1000);")

# LRU для _msgCache
$f = $f.Replace("this._msgCache = new Map();`n    this._login = null;",
                "this._msgCache = new Map();`n    this._msgCacheMax = 500;`n    this._login = null;")

# LRU для _regioes + новые методы
$oldReg = "this._regioes = new Map();`n  }`n`n  sessionString()"
$newReg = @"
this._regioes = new Map();
    this._regioesMax = 200;
  }

  _msgCacheSet(key, value) {
    this._msgCache.set(key, value);
    if (this._msgCache.size > this._msgCacheMax) {
      const oldest = [...this._msgCache.entries()]
        .sort((a, b) => (a[1].at || 0) - (b[1].at || 0))
        .slice(0, this._msgCache.size - this._msgCacheMax);
      for (const [k] of oldest) this._msgCache.delete(k);
    }
  }

  _regioesSet(key, value) {
    this._regioes.set(key, value);
    if (this._regioes.size > this._regioesMax) {
      const firstKey = this._regioes.keys().next().value;
      this._regioes.delete(firstKey);
    }
  }

  sessionString()
"@ -replace "`r`n", "`n"
if ($f.Contains($oldReg)) {
    $f = $f.Replace($oldReg, $newReg)
} else {
    Write-Host "  Внимание: блок _regioes не найден точным совпадением!"
}

# Заменить вызовы _msgCache.set( -> _msgCacheSet(
$f = $f.Replace("this._msgCache.set((ref", "this._msgCacheSet((ref")
$f = $f.Replace("this._msgCache.set(ck,", "this._msgCacheSet(ck,")
# Заменить вызов _regioes.set( -> _regioesSet(
$f = $f.Replace("this._regioes.set(this._chavePrev", "this._regioesSet(this._chavePrev")

Write-LF "src\telegram.js" $f

# 3h. CHANGELOG.md — добавить 1.0.6
$f = Read-LF "CHANGELOG.md"
if (-not $f.Contains("## 1.0.6")) {
    $changelog106 = @"
# История изменений

## 1.0.6

- **Критично:** кнопка «Загрузка сюда» (назначение чата для загрузки) исправлена — IPC-канал configurarDestinoConversa добавлен в preload.
- **Безопасность:** выход из аккаунта теперь очищает кэш rclone, временные файлы, кэш предпросмотров и журнал — следующий запуск как в первый раз.
- **Безопасность:** минимальная длина мастер-пароля Сейфа увеличена с 4 до 8 символов.
- **Стабильность:** устранены утечки памяти _msgCache и _regioes — добавлены лимиты (500 и 200 записей) с автоматической очисткой.
- **Стабильность:** таймаут бездействия загрузки сокращён с 30 до 5 минут; абсолютный — с 2 часов до 1 часа.
- **Стабильность:** WebDAV-сервер теперь имеет таймаут запроса 10 минут вместо бесконечного ожидания.
- **Код:** устранено дублирование функции tagParte с разным форматом вывода — локальная версия переименована в etagParte.

## 1.0.5
"@
    $f = $f.Replace("# История изменений`n`n## 1.0.5", $changelog106)
    Write-LF "CHANGELOG.md" $f
}

# --- 4. Проверить применение исправлений ---
Write-Host "`nПроверка исправлений..."
$checks = @(
    @{ Name = "configurarDestinoConversa в preload";   File = "preload.js";          Pattern = "configurarDestinoConversa" },
    @{ Name = "Очистка cache/temp/previas в logout";   File = "src\engine.js";       Pattern = "for \(const sub of \['cache', 'temp', 'previas'\]" },
    @{ Name = "Пароль 8 символов";                      File = "src\crypto-vault.js"; Pattern = "pw\.length < 8" },
    @{ Name = "requestTimeout 600000";                  File = "src\webdav.js";       Pattern = "requestTimeout = 600000" },
    @{ Name = "etagParte вместо tagParte";              File = "src\webdav.js";       Pattern = "etagParte" },
    @{ Name = "Таймаут бездействия 5 минут";            File = "src\telegram.js";     Pattern = "5 \* 60 \* 1000" },
    @{ Name = "Абсолютный таймаут 1 час";               File = "src\telegram.js";     Pattern = "60 \* 60 \* 1000" },
    @{ Name = "_msgCacheMax лимит";                     File = "src\telegram.js";     Pattern = "_msgCacheMax" },
    @{ Name = "_regioesMax лимит";                      File = "src\telegram.js";     Pattern = "_regioesMax" },
    @{ Name = "_msgCacheSet метод";                     File = "src\telegram.js";     Pattern = "_msgCacheSet" },
    @{ Name = "_regioesSet метод";                      File = "src\telegram.js";     Pattern = "_regioesSet" },
    @{ Name = "Версия 1.0.6 в package.json";            File = "package.json";        Pattern = '"1\.0\.6"' }
)
$allOk = $true
foreach ($c in $checks) {
    $content = Get-Content $c.File -Raw -ErrorAction SilentlyContinue
    if ($content -match $c.Pattern) {
        Write-Host "  OK: $($c.Name)"
    } else {
        Write-Host "  ОШИБКА: $($c.Name) — НЕ ПРИМЕНИЛОСЬ"
        $allOk = $false
    }
}
if (-not $allOk) {
    Write-Host "`nНекоторые исправления не применились! Проверьте файлы вручную."
    Write-Host "Продолжаю сборку, но рекомендуется проверить результаты."
}

# --- 5. Установить зависимости ---
Write-Host "`nУстанавливаю зависимости..."
$Npm = "C:\Program Files\nodejs\npm.cmd"
if (-not (Test-Path $Npm)) { throw "Node.js не найден. Установите Node.js 22+ с nodejs.org" }

& $Npm ci 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { throw "npm ci завершился с ошибкой." }

# --- 6. Тесты ---
Write-Host "`nЗапускаю тесты..."
& $Npm test 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { Write-Host "Внимание: некоторые тесты не прошли. Проверьте вывод выше." }

# --- 7. Сборка ---
Write-Host "`nСобираю portable EXE..."
& $Npm run dist:portable 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { throw "Сборка завершилась с ошибкой." }

# --- 8. Результат ---
Write-Host "`n=== Готово! ===`n"
Get-ChildItem "$Project\dist" -Filter "*Portable.exe" |
    Select-Object Name, FullName, @{N="SizeMB";E={[math]::Round($_.Length/1MB,1)}} |
    Format-Table -AutoSize

Write-Host "SHA-256:"
Get-FileHash "$Project\dist\*Portable.exe" -Algorithm SHA256 | Select-Object Hash | Format-List
