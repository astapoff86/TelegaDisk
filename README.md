# ТелегаДиск v1.0.0 RU

Исходный код настольного приложения **ТелегаДиск** (Electron + teleproto + локальный WebDAV + rclone/WinFsp) для Windows 11.

## Структура

- `main.js` — главный процесс Electron и обработчики IPC.
- `preload.js` — изолированный мост `contextBridge`.
- Telegram-клиент — `teleproto`; формат сохранённой GramJS-сессии поддерживается для повторного входа без новой авторизации.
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

## Сборка

На ПК с Node.js 20+:

```bash
npm install
npm start
npm run dist
```

Перед сборкой положите `rclone.exe` и `winfsp.msi` в каталог `vendor/`.

Подробное руководство: [docs/USER-GUIDE.md](docs/USER-GUIDE.md).
