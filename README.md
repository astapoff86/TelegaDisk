# ТелегаДиск v1.0.0 RU

Настольное приложение **ТелегаДиск** для Windows 10/11: Telegram-хранилище, представленное как локальный диск через WebDAV, rclone и WinFsp.

[![Скачать ТелегаДиск для Windows](https://img.shields.io/badge/Скачать-Windows%2010%2F11-blue?style=for-the-badge&logo=windows)](https://github.com/astapoff86/TelegaDisk/releases/latest/download/TelegaDisk-1.0.0-RU-Portable.exe)

Нажмите кнопку, чтобы скачать EXE. Запустите его в Windows и следуйте подсказкам; Node.js и ручной ввод API-ключей не требуются.

[Руководство пользователя](docs/USER-GUIDE.md) · [История изменений](CHANGELOG.md) · [Политика безопасности](SECURITY.md)

## Структура

- `main.js` — главный процесс Electron и обработчики IPC.
- `preload.js` — изолированный мост `contextBridge`.
- `src/engine.js` — центральное ядро приложения.
- `src/crypto-vault.js` — AES-256-GCM для папки `/Сейф`.
- `src/trash.js` — виртуальная «Корзина».
- `src/backup-folders.js` — резервное копирование локальных папок.
- `src/telegram.js` — MTProto-клиент GramJS.
- `src/webdav.js` — локальный WebDAV-сервер.
- `src/index-store.js` — индекс файлов и папок.
- `src/sync.js` — синхронизация.
- `src/pastas.js` — привязка папок к Telegram-каналам.
- `src/mount.js` — монтирование диска через rclone/WinFsp.
- `renderer/` — интерфейс Windows 11 Settings.

## Быстрый запуск

Нажмите кнопку **«Скачать ТелегаДиск для Windows»** вверху страницы. Браузер скачает `TelegaDisk-1.0.0-RU-Portable.exe`. Запустите файл на Windows 10/11; установка Node.js не требуется.

При запросе приложения установите WinFsp. rclone уже включён в EXE. Данные приложения сохраняются в `TelegaDisk-Data` рядом с EXE — не удаляйте эту папку, если хотите сохранить данные.

## Сборка на Windows

На ПК с Node.js 20+ выполните:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\scripts\build-portable.ps1
```

Скрипт скачивает официальные `rclone.exe` и `winfsp.msi`, устанавливает npm-зависимости и создаёт unsigned portable-файл в `dist/`.

Для сборки с общими Telegram API-данными приложения перед запуском задайте переменные окружения:

```powershell
$env:TELEGADISK_API_ID = "123456"
$env:TELEGADISK_API_HASH = "32_hex_characters"
.\scripts\build-portable.ps1
```

API-данные пишутся только в собранную portable-сборку и не публикуются в репозиторий. Пользователь Telegram авторизуется только своим аккаунтом.

## Сборка на Linux

Для unsigned portable-сборки можно использовать Linux-кросс-сборку:

```bash
npm ci
mkdir -p vendor
curl -L https://github.com/rclone/rclone/releases/download/v1.76.1/rclone-v1.76.1-windows-amd64.zip -o /tmp/rclone.zip
unzip -j /tmp/rclone.zip '*/rclone.exe' -d vendor
curl -L https://github.com/winfsp/winfsp/releases/latest/download/winfsp-2.2.26323.msi -o vendor/winfsp.msi
npm run dist:portable:unsigned
```

Результат: `dist/TelegaDisk-1.0.0-RU-Portable.exe`.
