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
- `src/telegram.js` — MTProto-клиент на teleproto, прокси и передача файлов.
- `src/webdav.js` — локальный WebDAV-сервер.
- `src/transfer-queue.js` — очередь передач с восстановлением после перезапуска.
- `src/index-store.js` — индекс файлов, история версий и метаданные Сейфа.
- `src/sync.js` — синхронизация и сохранение конфликтующих копий.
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
