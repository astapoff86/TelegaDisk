# Участие в разработке

## Требования

- Node.js 22.12+
- Windows 10/11 для полного интеграционного тестирования диска

## Проверка

```bash
npm ci
npm test
node --check main.js
node --check preload.js
node --check src/engine.js
node --check src/telegram.js
node --check src/webdav.js
```

Не публикуйте `src/chave-api.dat`, локальные индексы, session-конфигурации и vendor-бинарники.
