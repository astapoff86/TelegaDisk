'use strict';
const { app, BrowserWindow, ipcMain, Tray, Menu, shell, safeStorage, nativeImage, nativeTheme, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { Engine } = require('./src/engine');
const { spawn } = require('child_process');
const { winfspInstalled } = require('./src/mount');
const { lerChaveEmbutida } = require('./src/chave-api');
const { showForegroundMessageBox } = require('./src/foreground-dialog');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

const exeDir = path.dirname(process.execPath);
const portableMarker = app.isPackaged && fs.existsSync(path.join(exeDir, 'portable.mode'));
const portableDir = process.env.PORTABLE_EXECUTABLE_DIR || (portableMarker ? exeDir : null);
const dataDir = portableDir ? path.join(portableDir, 'TelegaDisk-Data') : path.join(app.getPath('userData'), 'data');
fs.mkdirSync(dataDir, { recursive: true });
const configFile = path.join(dataDir, 'config.json');
const rclonePath = app.isPackaged ? path.join(process.resourcesPath, 'vendor', 'rclone.exe') : path.join(__dirname, 'vendor', 'rclone.exe');
const iconPath = path.join(__dirname, 'assets', 'icon.ico');
const winfspMsi = app.isPackaged ? path.join(process.resourcesPath, 'vendor', 'winfsp.msi') : path.join(__dirname, 'vendor', 'winfsp.msi');

const SECRET_KEYS = ['apiHash', 'session', 'proxyPass', 'proxySecret', 'vaultKey'];
const arqRegistro = path.join(dataDir, 'telegadisk.log');

function registrar(line) {
  try {
    const st = fs.statSync(arqRegistro);
    if (st.size > 1024 * 1024) fs.renameSync(arqRegistro, arqRegistro + '.1');
  } catch {}
  try { fs.appendFileSync(arqRegistro, line + '\r\n'); } catch {}
}

function loadConfig() {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') registrar('Ошибка чтения config.json: ' + e.message); }
  const cfg = { ...raw };
  registrar(`--- Запуск ТелегаДиск v${app.getVersion()} (${portableDir ? 'портативный' : app.isPackaged ? 'установленный' : 'dev'}) данные=${dataDir} шифрование=${safeStorage.isEncryptionAvailable()}`);
  for (const k of SECRET_KEYS) {
    if (raw[k + 'Enc']) {
      try { cfg[k] = safeStorage.decryptString(Buffer.from(raw[k + 'Enc'], 'base64')); }
      catch (e) { cfg[k] = ''; registrar(`${k}: ошибка расшифровки: ${e.message}`); }
      delete cfg[k + 'Enc'];
    }
  }
  return cfg;
}

function saveConfig(cfg) {
  const out = { ...cfg };
  for (const k of SECRET_KEYS) {
    delete out[k + 'Enc'];
    if (out[k] && safeStorage.isEncryptionAvailable()) {
      out[k + 'Enc'] = safeStorage.encryptString(String(out[k])).toString('base64');
      delete out[k];
    }
  }
  const tmp = configFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2));
  fs.renameSync(tmp, configFile);
}

function clearLocalUsageData() {
  for (const entry of fs.readdirSync(dataDir, { withFileTypes: true })) {
    if (entry.name === path.basename(configFile)) continue;
    fs.rmSync(path.join(dataDir, entry.name), { recursive: true, force: true });
  }
}

let win = null;
let tray = null;
let engine = null;
let quitting = false;
let config = {};

function send(ch, data) { if (win && !win.isDestroyed()) win.webContents.send(ch, data); }

function temaEfetivo() {
  const pref = config.theme || 'system';
  const dark = pref === 'dark' || (pref === 'system' && nativeTheme.shouldUseDarkColors);
  return { source: pref, dark };
}

function aplicarTemaJanela() {
  const pref = config.theme || 'system';
  nativeTheme.themeSource = ['system', 'light', 'dark'].includes(pref) ? pref : 'system';
  const t = temaEfetivo();
  if (win && !win.isDestroyed()) {
    try { win.setBackgroundColor(t.dark ? '#202020' : '#f3f3f3'); } catch {}
    send('tema', t);
  }
}

function createWindow() {
  const t = temaEfetivo();
  const opts = {
    width: 1080,
    height: 740,
    minWidth: 820,
    minHeight: 560,
    backgroundColor: t.dark ? '#202020' : '#f3f3f3',
    title: 'ТелегаДиск',
    icon: iconPath,
    autoHideMenuBar: true,
    show: !process.argv.includes('--oculto') && !process.argv.includes('--hidden'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  };
  if (process.platform === 'win32') opts.backgroundMaterial = 'mica';

  win = new BrowserWindow(opts);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.on('did-finish-load', () => send('tema', temaEfetivo()));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!config.trayHintShown && tray) {
      tray.displayBalloon({
        title: 'ТелегаДиск',
        content: 'Программа свёрнута в область уведомлений. Виртуальный диск остаётся подключённым.',
        iconType: 'info',
      });
      config.trayHintShown = true;
      saveConfig(config);
    }
  });
}

function fmtBps(bps) {
  if (!bps || bps < 1024) return '';
  const mb = bps / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1).replace('.', ',')} МБ/с` : `${Math.round(bps / 1024)} КБ/с`;
}

function updateTray(state) {
  if (!tray) return;
  const m = state && state.mounted;
  const sp = state && state.speed;
  const spStr = sp && (sp.downBps > 2048 || sp.upBps > 2048)
    ? ` (${sp.downBps > 2048 ? '↓ ' + fmtBps(sp.downBps) : ''}${sp.downBps > 2048 && sp.upBps > 2048 ? ' ' : ''}${sp.upBps > 2048 ? '↑ ' + fmtBps(sp.upBps) : ''})`
    : '';
  tray.setToolTip(m ? `ТелегаДиск — диск ${m.letter}:${m.readOnly ? ' (только чтение)' : ''}${spStr}` : 'ТелегаДиск');

  const tpl = [{ label: 'Открыть ТелегаДиск', click: () => { win.show(); win.focus(); } }, { type: 'separator' }];
  if (m) {
    tpl.push({ label: `Открыть диск ${m.letter}: в Проводнике`, click: () => shell.openPath(`${m.letter}:\\`) });
    tpl.push({ label: 'Режим «Только чтение»', type: 'checkbox', checked: !!m.readOnly, click: (item) => engine.setReadOnly(item.checked).catch(() => {}) });
    if (state.vault && state.vault.configured) {
      tpl.push({ label: state.vault.unlocked ? 'Заблокировать Сейф (/Сейф)' : 'Сейф заблокирован (открыть окно)', click: () => {
        if (state.vault.unlocked) engine.trancarCofre(false);
        else { win.show(); win.focus(); }
      } });
    }
    tpl.push({ label: 'Отключить диск', click: () => engine.unmount() });
  } else {
    tpl.push({ label: 'Подключить диск', enabled: !!(state && state.status === 'conectado'), click: () => doMount() });
  }
  tpl.push({ type: 'separator' });
  tpl.push({ label: 'Выход', click: () => quitApp() });
  tray.setContextMenu(Menu.buildFromTemplate(tpl));
}

let instalandoWinfsp = null;
function instalarWinfsp() {
  if (winfspInstalled()) return Promise.resolve(true);
  if (!fs.existsSync(winfspMsi)) return Promise.resolve(false);
  if (instalandoWinfsp) return instalandoWinfsp;
  engine.log('Установка компонента WinFsp. Подтвердите запрос прав администратора Windows...');
  instalandoWinfsp = new Promise((resolve) => {
    const p = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'msiexec.exe'), ['/i', winfspMsi, '/passive', '/norestart'], { windowsHide: false });
    p.on('error', () => resolve(-1));
    p.on('exit', (code) => resolve(code));
  }).then((code) => {
    const ok = winfspInstalled();
    engine.log(ok ? 'WinFsp установлен: ограничение на размер файлов снято.' : `WinFsp не установлен (код ${code}). Диск работает в базовом режиме (до 50 МБ на файл).`);
    instalandoWinfsp = null;
    engine._emit();
    return ok;
  });
  return instalandoWinfsp;
}

async function doMount(letter) {
  if (engine.mounter.letter) return engine.state();
  if (!winfspInstalled() && !config.winfspPerguntado) {
    config.winfspPerguntado = true; saveConfig(config);
    await instalarWinfsp();
  }
  try { return await engine.mount(letter); }
  catch (e) { engine.log('Ошибка подключения диска:', e.message); throw e; }
}

async function quitApp() {
  const busy = engine && ((engine.server && [...engine.server.active.values()].some((a) => a.type === 'enviando' || a.type === 'recebendo')) || engine.backups.rodando);
  if (busy) {
    const r = await showForegroundMessageBox(dialog, win, {
      type: 'warning', buttons: ['Подождать', 'Выйти всё равно'], defaultId: 0, cancelId: 0,
      title: 'Выполняется передача файлов',
      message: 'Сейчас отправляются файлы в Telegram. Если выйти сейчас, незавершённые файлы придётся отправить повторно.',
    });
    if (r.response === 0) return;
  }
  quitting = true;
  try { await engine.shutdown(); } catch {}
  app.quit();
}

app.whenReady().then(async () => {
  app.setAppUserModelId('ru.telegadisk.app');
  config = loadConfig();
  nativeTheme.themeSource = ['system', 'light', 'dark'].includes(config.theme) ? config.theme : 'system';
  nativeTheme.on('updated', () => {
    const t = temaEfetivo();
    if (win && !win.isDestroyed()) {
      try { win.setBackgroundColor(t.dark ? '#202020' : '#f3f3f3'); } catch {}
      send('tema', t);
    }
  });

  engine = new Engine({
    dataDir, rclonePath, config,
    saveConfig: (c) => { config = c; saveConfig(c); },
    confirmDelete: async ({ path: filePath, count }) => {
      const result = await showForegroundMessageBox(dialog, win, {
        type: 'warning',
        buttons: ['Удалить безвозвратно', 'Отмена'],
        defaultId: 1,
        cancelId: 1,
        title: 'Безвозвратное удаление',
        message: `Удалить ${count} файл(ов) из «${filePath}»?`,
        detail: 'Файлы будут удалены с диска и из Telegram без Корзины. Свои сообщения приложение удалит при наличии прав; чужие сообщения останутся.',
      });
      return result.response === 0;
    },
    log: (line) => { console.log(line); registrar(line); },
    onState: (s) => { send('estado', s); updateTray(s); },
  });
  engine.onLoggedIn = () => { if (config.autoMount !== false) doMount().then(() => engine.refreshLetters()).catch(() => {}); };
  createWindow();
  tray = new Tray(nativeImage.createFromPath(iconPath));
  tray.on('click', () => { win.show(); win.focus(); });
  updateTray(engine.state());
  engine.refreshLetters();

  try { await engine.resume(); } catch (e) { engine.log('Не удалось переподключиться:', e.message); }
  engine.refreshLetters();
});

app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });
app.on('before-quit', (e) => { if (!quitting) { e.preventDefault(); quitApp(); } });

const wrap = (fn) => async (_e, ...args) => {
  try { return { ok: true, data: await fn(...args) }; }
  catch (e) { const m = traduz(e); if (engine) engine.log('Ошибка:', m); return { ok: false, error: m }; }
};

function traduz(e) {
  const m = e.errorMessage || e.message || String(e);
  const map = {
    PHONE_NUMBER_INVALID: 'Некорректный номер телефона. Укажите номер с кодом страны, например: +7 900 000-00-00',
    PHONE_CODE_INVALID: 'Неверный код подтверждения.',
    PHONE_CODE_EXPIRED: 'Срок действия кода истёк. Запросите новый код.',
    PASSWORD_HASH_INVALID: 'Неверный облачный пароль двухэтапной аутентификации (2FA).',
    API_ID_INVALID: 'Недействительный ключ Telegram API (api_id / api_hash). Проверьте ключ в параметрах.',
    FLOOD_WAIT: 'Слишком много попыток. Подождите несколько минут.',
    PHONE_NUMBER_BANNED: 'Этот номер телефона заблокирован в Telegram.',
  };
  for (const k of Object.keys(map)) if (m.includes(k)) return map[k];
  return m;
}

function caminhoWindowsDisco(relPath) {
  if (!engine || !engine.mounter.letter) throw new Error('Сначала подключите виртуальный диск.');
  const winRel = String(relPath || '/').replace(/\//g, '\\');
  return `${engine.mounter.letter}:${winRel.startsWith('\\') ? winRel : '\\' + winRel}`;
}

ipcMain.handle('estado', wrap(async () => ({ ...engine.state(), theme: temaEfetivo() })));
ipcMain.handle('enviarCodigo', wrap((phone) => engine.sendCode(phone)));
ipcMain.handle('entrar', wrap((code) => engine.signIn(code)));
ipcMain.handle('senha', wrap((pw) => engine.checkPassword(pw)));
ipcMain.handle('qrIniciar', wrap(() => { engine.startQr().catch((e) => send('erro', traduz(e))); return true; }));
ipcMain.handle('qrCancelar', wrap(() => engine.cancelQr()));
ipcMain.handle('pararReconexao', wrap(() => engine.pararReconexao()));
ipcMain.handle('limparPrevias', wrap(() => engine.limparPrevias()));
ipcMain.handle('montar', wrap((letter) => doMount(letter)));
ipcMain.handle('desmontar', wrap(() => engine.unmount()));
ipcMain.handle('setSomenteLeitura', wrap((ro) => engine.setReadOnly(ro)));
ipcMain.handle('instalarWinfsp', wrap(async () => {
  const ok = await instalarWinfsp();
  if (!ok) throw new Error('WinFsp не установлен. Попробуйте снова и нажмите «Да» в запросе прав администратора Windows.');
  if (engine.mounter.letter && engine.mounter.mode !== 'rclone') { const L = engine.mounter.letter; await engine.unmount(); await doMount(L); }
  return true;
}));
ipcMain.handle('abrirUnidade', wrap(() => { if (engine.mounter.letter) shell.openPath(`${engine.mounter.letter}:\\`); }));
ipcMain.handle('abrirItemDisco', wrap(async (p) => {
  const alvo = caminhoWindowsDisco(p);
  const err = await shell.openPath(alvo);
  if (err) throw new Error(err);
  return true;
}));
ipcMain.handle('mostrarItemDisco', wrap((p) => {
  shell.showItemInFolder(caminhoWindowsDisco(p));
  return true;
}));
ipcMain.handle('letras', wrap(() => engine.refreshLetters()));
ipcMain.handle('backup', wrap(() => engine.backupNow()));
ipcMain.handle('conversas', wrap(() => engine.listarConversas()));
ipcMain.handle('listarMedia', wrap(() => engine.listarMedia()));
ipcMain.handle('createMediaUrl', wrap((filePath) => engine.createMediaUrl(filePath)));
ipcMain.handle('salvarSync', wrap((o) => engine.salvarSync(o)));
ipcMain.handle('configurarDestinoConversa', wrap((key, enabled) => engine.configurarDestinoConversa(key, enabled)));
ipcMain.handle('sincronizar', wrap(() => { engine.sincronizar().catch((e) => send('erro', traduz(e))); return true; }));
ipcMain.handle('buscarMudancas', wrap(() => engine.buscarMudancas()));
ipcMain.handle('concluirConfiguracaoSync', wrap((conversas) => engine.concluirConfiguracaoSync(conversas)));
ipcMain.handle('reativarPasta', wrap((k) => engine.reativarPasta(k)));
ipcMain.handle('pesquisar', wrap((o) => engine.pesquisar(o?.q, o?.cat)));
ipcMain.handle('cofreConfigurar', wrap((o) => engine.configurarCofre(o?.password, !!o?.remember)));
ipcMain.handle('cofreDestrancar', wrap((o) => engine.destrancarCofre(o?.password, o?.remember)));
ipcMain.handle('cofreTrancar', wrap((o) => engine.trancarCofre(!!o?.forget)));
ipcMain.handle('lixeiraRestaurar', wrap((id) => engine.restaurarDaLixeira(id)));
ipcMain.handle('lixeiraExcluir', wrap((id) => engine.excluirDaLixeira(id)));
ipcMain.handle('lixeiraEsvaziar', wrap(() => engine.esvaziarLixeira()));
ipcMain.handle('escolherPastaLocal', wrap(async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Выберите папку для резервного копирования на ТелегаДиск', properties: ['openDirectory'] });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
}));
ipcMain.handle('bkpAdicionar', wrap((o) => engine.backups.adicionar(o?.localPath, o?.intervalMin)));
ipcMain.handle('bkpAtualizar', wrap((o) => engine.backups.atualizar(o?.id, o || {})));
ipcMain.handle('bkpRemover', wrap((id) => engine.backups.remover(id)));
ipcMain.handle('bkpExecutar', wrap((id) => { engine.backups.executar(id || null).catch((e) => send('erro', traduz(e))); return true; }));
ipcMain.handle('bkpCancelar', wrap(() => { engine.backups.cancelar(); return true; }));
ipcMain.handle('infoProxy', wrap(() => {
  const p = config.proxy || {};
  return { enabled: !!p.enabled, type: p.type || 'socks5', host: p.host || '', port: p.port || '', user: p.user || '', hasPass: !!config.proxyPass, secret: config.proxySecret || p.secret || '' };
}));
ipcMain.handle('salvarProxy', wrap((o) => engine.salvarProxy(o)));
ipcMain.handle('transferirRetry', wrap((id) => engine.transferRetry(id)));
ipcMain.handle('transferirCancelar', wrap((id) => engine.transferCancel(id)));
ipcMain.handle('transferirRemover', wrap((id) => engine.transferRemove(id)));
ipcMain.handle('previewPath', wrap((p) => engine.previewPath(p)));
ipcMain.handle('previewTrash', wrap((id) => engine.previewTrash(id)));
ipcMain.handle('previewTransfer', wrap((id) => engine.previewTransfer(id)));
ipcMain.handle('diagnosticar', wrap(() => engine.diagnosticar()));
ipcMain.handle('listarVersoes', wrap((p) => engine.listVersions(p)));
ipcMain.handle('restaurarVersao', wrap((p, id) => engine.restoreVersion(p, id)));
ipcMain.handle('infoChaveApi', wrap(() => ({ custom: !!(config.apiId && config.apiHash), apiId: config.apiId ? String(config.apiId) : '', hasBuiltin: !!lerChaveEmbutida() })));
ipcMain.handle('salvarChaveApi', wrap((o) => {
  const apiId = String((o && o.apiId) || '').trim();
  const apiHash = String((o && o.apiHash) || '').trim();
  if (!apiId && !apiHash) { delete config.apiId; delete config.apiHash; saveConfig(config); engine.atualizarChaveApi(); return { custom: false, apiId: '', hasBuiltin: !!lerChaveEmbutida() }; }
  if (!/^\d+$/.test(apiId) || !/^[a-f0-9]{32}$/i.test(apiHash)) throw new Error('Укажите корректные API ID (только цифры) и API Hash (32 шестнадцатеричных символа) с сайта my.telegram.org.');
  config.apiId = apiId; config.apiHash = apiHash; saveConfig(config); engine.atualizarChaveApi();
  return { custom: true, apiId, hasBuiltin: !!lerChaveEmbutida() };
}));
ipcMain.handle('definirTema', wrap((modo) => {
  config.theme = ['system', 'light', 'dark'].includes(modo) ? modo : 'system'; saveConfig(config); aplicarTemaJanela(); return temaEfetivo();
}));
ipcMain.handle('opcoes', wrap(() => ({
  theme: config.theme || 'system', autoMount: config.autoMount !== false,
  autoStart: app.getLoginItemSettings().openAtLogin, cacheSizeGB: config.cacheSizeGB || 10,
  bwLimitMBps: Number(config.bwLimitMBps) || 0, miniaturas: config.miniaturas !== false,
  trashDays: Number(config.trashDays) || 30, portable: !!portableDir,
})));
ipcMain.handle('salvarOpcoes', wrap((o) => {
  if ('autoMount' in o) config.autoMount = !!o.autoMount;
  if ('cacheSizeGB' in o) engine.setCacheSize(o.cacheSizeGB);
  if ('bwLimitMBps' in o) engine.setBwLimit(o.bwLimitMBps);
  if ('miniaturas' in o) engine.setMiniaturas(o.miniaturas);
  if ('trashDays' in o) config.trashDays = Math.max(1, Math.min(365, Number(o.trashDays) || 30));
  if ('theme' in o) { config.theme = ['system', 'light', 'dark'].includes(o.theme) ? o.theme : 'system'; aplicarTemaJanela(); }
  if ('autoStart' in o) app.setLoginItemSettings({ openAtLogin: !!o.autoStart, path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, args: ['--oculto'] });
  saveConfig(config); engine._emit(); return true;
}));
ipcMain.handle('sair', wrap(async () => {
  const result = await showForegroundMessageBox(dialog, win, {
    type: 'warning',
    buttons: ['Выйти и закрыть', 'Отмена'],
    defaultId: 1,
    cancelId: 1,
    title: 'Выход из аккаунта',
    message: 'Выйти из Telegram и закрыть ТелегаДиск?',
    detail: 'Локальная сессия, журнал, кэш и индекс будут удалены. Файлы в Telegram и настройки приложения сохранятся. Для следующего входа потребуется снова авторизоваться в Telegram.',
  });
  if (result.response !== 0) return false;
  await engine.logout();
  clearLocalUsageData();
  quitting = true;
  app.quit();
  return true;
}));
ipcMain.handle('abrirDados', wrap(() => shell.openPath(dataDir)));
