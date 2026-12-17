# Политика безопасности

Сообщайте о подозрительных уязвимостях через приватный channel/security advisory GitHub репозитория, если доступно. Не публикуйте секреты, API-хэши, Telegram session или приватные индексы в issue и pull request.

## Хранение данных

- Telegram session шифруется средствами Windows при доступности safeStorage.
- API-ключи приложения не дают доступ к Telegram-аккаунту пользователя.
- Сейф использует AES-256-GCM.
- Portable-данные сохраняются в `TelegaDisk-Data` рядом с EXE.
