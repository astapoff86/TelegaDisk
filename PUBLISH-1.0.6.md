# Команды для публикации TelegaDisk 1.0.6

Откройте PowerShell в папке проекта и выполните по порядку.

## Шаг 1: Скачать подготовленную версию 1.0.6

```powershell
cd C:\TelegaDiskBuild

# Скачать ветку с исправлениями
git clone -b fix/v1.0.6 https://github.com/astapoff86/TelegaDisk.git TelegaDisk-1.0.6
cd TelegaDisk-1.0.6
```

Если GitHub недоступен (Россия/VPN), сначала включите Amnezia/VPN с доступом к GitHub.

## Шаг 2: Обновить ветку main до актуальной версии

Это сломанный main → правильный код. Выполнять в репозитории на GitHub:

```powershell
# Если клонировали основной репозиторий:
git checkout main
git merge v1.0.6
git push origin main
git push origin v1.0.6
```

Или через GitHub: Settings → Branches → изменить default branch на `fix/v1.0.6`,
затем удалить старую `main` и переименовать `fix/v1.0.6` в `main`.

## Шаг 3: Собрать portable EXE

```powershell
$ErrorActionPreference = "Stop"
Set-Location "C:\TelegaDiskBuild\TelegaDisk-1.0.6"

# Перенести vendor и API-ключ из предыдущей сборки
$Old = "C:\TelegaDiskBuild\TelegaDisk-latest-20261217-203354"
if (Test-Path "$Old\vendor\rclone.exe") {
    New-Item -ItemType Directory -Force -Path "vendor" | Out-Null
    Copy-Item "$Old\vendor\rclone.exe" "vendor\" -Force
    Copy-Item "$Old\vendor\winfsp.msi" "vendor\" -Force
}
if (Test-Path "$Old\src\chave-api.dat") {
    Copy-Item "$Old\src\chave-api.dat" "src\" -Force
}

# Установить зависимости и собрать
$Npm = "C:\Program Files\nodejs\npm.cmd"
& $Npm ci
& $Npm test
& $Npm run dist:portable

Get-ChildItem ".\dist\*Portable.exe" | Select-Object Name, FullName, Length
```

## Шаг 4: Опубликовать Release на GitHub

После сборки загрузите EXE через GitHub:
1. Откройте https://github.com/astapoff86/TelegaDisk/releases/new
2. Tag: `v1.0.6`
3. Title: `TelegaDisk 1.0.6`
4. Перетащите `TelegaDisk-1.0.6-RU-Portable.exe` в раздел Assets
5. Нажмите Publish release

Или через GitHub CLI (если установлен):
```powershell
gh release create v1.0.6 `
  "C:\TelegaDiskBuild\TelegaDisk-1.0.6\dist\TelegaDisk-1.0.6-RU-Portable.exe" `
  --title "TelegaDisk 1.0.6" `
  --notes "Исправления: кнопка загрузки в чат, очистка при выходе, утечки памяти, таймауты, безопасность"
```

## Что исправлено в 1.0.6

| # | Исправление | Тип |
|---|---|---|
| 1 | `configurarDestinoConversa` добавлен в preload — кнопка «Загрузка сюда» работает | 🔴 Критично |
| 2 | Выход очищает кэш, temp, превью, журнал — нет следов использования | 🔴 Безопасность |
| 3 | `_msgCache` — лимит 500 записей с автоочисткой (была утечка памяти) | 🟡 Стабильность |
| 4 | `_regioes` — лимит 200 записей с автоочисткой (была утечка памяти) | 🟡 Стабильность |
| 5 | Минимальный пароль Сейфа: 8 символов вместо 4 | 🟠 Безопасность |
| 6 | WebDAV requestTimeout: 10 минут вместо бесконечного | 🟠 Стабильность |
| 7 | Таймаут бездействия загрузки: 5 минут вместо 30 | 🟠 UX |
| 8 | Абсолютный таймаут загрузки: 1 час вместо 2 | 🟠 UX |
| 9 | Дублирующая `tagParte` переименована в `etagParte` | 🟡 Код |
| 10 | Версия обновлена до 1.0.6, README и CHANGELOG актуализированы | 📋 |

**Тесты:** 31/31 проходят. **npm audit (production):** 0 уязвимостей.
