'use strict';
// Клиентское потоковое шифрование AES-256-GCM с произвольным доступом (по схеме Cryptomator / Streaming AEAD).
// Позволяет прозрачно читать, перематывать видео и редактировать файлы в папке «/Сейф» через Проводник Windows,
// при этом в Telegram хранятся только обезличенные зашифрованные блоки и зашифрованный список имён.
const crypto = require('crypto');
const fs = require('fs');

const VAULT_ROOT = '/Сейф';
const MAGIC = Buffer.from('TDVAULT1'); // 8 байт
const SALT_LEN = 16;
const HEADER_SIZE = MAGIC.length + SALT_LEN; // 24 байта
const PLAIN_BLOCK = 64 * 1024; // 64 КиБ открытого текста на блок
const IV_LEN = 12;
const TAG_LEN = 16;
const CIPHER_OVERHEAD = IV_LEN + TAG_LEN; // 28 байт
const CIPHER_BLOCK = PLAIN_BLOCK + CIPHER_OVERHEAD; // 65564 байта
const VERIFY_TEXT = 'telegadisk-vault-ok-v1';

function derivarChaveMestra(password, saltBuf) {
  return crypto.scryptSync(Buffer.from(String(password), 'utf8'), saltBuf, 32, { N: 16384, r: 8, p: 1 });
}

function cifrarBlob(key, buf) {
  const iv = crypto.randomBytes(IV_LEN);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update(buf), c.final()]);
  const tag = c.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

function decifrarBlob(key, b64) {
  const raw = Buffer.from(String(b64), 'base64');
  if (raw.length < IV_LEN + TAG_LEN) throw new Error('Повреждённые зашифрованные данные');
  const iv = raw.subarray(0, IV_LEN);
  const tag = raw.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const enc = raw.subarray(IV_LEN + TAG_LEN);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]);
}

function cifrarJson(key, obj) {
  return cifrarBlob(key, Buffer.from(JSON.stringify(obj), 'utf8'));
}

function decifrarJson(key, b64) {
  return JSON.parse(decifrarBlob(key, b64).toString('utf8'));
}

function criarCofre(password) {
  const pw = String(password || '');
  if (pw.length < 8) throw new Error('Мастер-пароль должен содержать минимум 8 символов. Рекомендуется 12+ для надёжной защиты.');
  const salt = crypto.randomBytes(SALT_LEN);
  const key = derivarChaveMestra(pw, salt);
  const meta = {
    v: 1,
    salt: salt.toString('base64'),
    verifier: cifrarBlob(key, Buffer.from(VERIFY_TEXT, 'utf8')),
    createdAt: Date.now(),
  };
  return { meta, key, keyHex: key.toString('hex') };
}

function abrirCofre(password, vaultMeta) {
  if (!vaultMeta || !vaultMeta.salt || !vaultMeta.verifier) throw new Error('Сейф ещё не настроен.');
  const salt = Buffer.from(vaultMeta.salt, 'base64');
  const key = derivarChaveMestra(String(password || ''), salt);
  try {
    const check = decifrarBlob(key, vaultMeta.verifier).toString('utf8');
    if (check !== VERIFY_TEXT) throw new Error('bad');
  } catch {
    throw new Error('Неверный мастер-пароль Сейфа.');
  }
  return key;
}

function abrirComChaveHex(keyHex, vaultMeta) {
  try {
    if (!keyHex || !vaultMeta || !vaultMeta.verifier) return null;
    const key = Buffer.from(String(keyHex), 'hex');
    if (key.length !== 32) return null;
    const check = decifrarBlob(key, vaultMeta.verifier).toString('utf8');
    return check === VERIFY_TEXT ? key : null;
  } catch {
    return null;
  }
}

function subChaveArquivo(masterKey, fileSalt) {
  return Buffer.from(crypto.hkdfSync('sha256', masterKey, fileSalt, Buffer.from('telegadisk-file-v1'), 32));
}

function aadBloco(blockIndex, isLast) {
  const b = Buffer.alloc(9);
  b.writeBigUInt64BE(BigInt(blockIndex), 0);
  b[8] = isLast ? 1 : 0;
  return b;
}

function tamanhoCifrado(plainSize) {
  if (plainSize <= 0) return HEADER_SIZE + CIPHER_OVERHEAD;
  const blocks = Math.ceil(plainSize / PLAIN_BLOCK);
  return HEADER_SIZE + plainSize + blocks * CIPHER_OVERHEAD;
}

/** Шифрует локальный временный файл блоками по 64 КиБ с индивидуальным ключом HKDF и тегами GCM. */
async function cifrarArquivo(masterKey, srcPath, dstPath) {
  const st = await fs.promises.stat(srcPath);
  const plainSize = st.size;
  const fileSalt = crypto.randomBytes(SALT_LEN);
  const subKey = subChaveArquivo(masterKey, fileSalt);

  const fhIn = await fs.promises.open(srcPath, 'r');
  const fhOut = await fs.promises.open(dstPath, 'w');
  let cipherSize = 0;
  try {
    const header = Buffer.concat([MAGIC, fileSalt]);
    await fhOut.write(header);
    cipherSize += header.length;

    if (plainSize === 0) {
      const iv = crypto.randomBytes(IV_LEN);
      const c = crypto.createCipheriv('aes-256-gcm', subKey, iv);
      c.setAAD(aadBloco(0, true));
      const enc = Buffer.concat([c.update(Buffer.alloc(0)), c.final()]);
      const out = Buffer.concat([iv, enc, c.getAuthTag()]);
      await fhOut.write(out);
      cipherSize += out.length;
    } else {
      const totalBlocks = Math.ceil(plainSize / PLAIN_BLOCK);
      const buf = Buffer.allocUnsafe(PLAIN_BLOCK);
      let pos = 0;
      for (let bIdx = 0; bIdx < totalBlocks; bIdx++) {
        const toRead = Math.min(PLAIN_BLOCK, plainSize - pos);
        const { bytesRead } = await fhIn.read(buf, 0, toRead, pos);
        pos += bytesRead;
        const slice = buf.subarray(0, bytesRead);
        const iv = crypto.randomBytes(IV_LEN);
        const c = crypto.createCipheriv('aes-256-gcm', subKey, iv);
        c.setAAD(aadBloco(bIdx, bIdx === totalBlocks - 1));
        const enc = Buffer.concat([c.update(slice), c.final()]);
        const out = Buffer.concat([iv, enc, c.getAuthTag()]);
        await fhOut.write(out);
        cipherSize += out.length;
      }
    }
  } finally {
    await fhIn.close().catch(() => {});
    await fhOut.close().catch(() => {});
  }
  return { plainSize, cipherSize };
}

/**
 * Потоково расшифровывает произвольный диапазон открытых байт [start, end] (включительно).
 * @param {Buffer} masterKey
 * @param {object} part  объект части из IndexStore ({ size, cipherSize, ... })
 * @param {(s:number, e:number)=>AsyncGenerator<Buffer>} readCipherRange
 * @param {number} start
 * @param {number} end
 */
async function* decifrarIntervalo(masterKey, part, readCipherRange, start, end) {
  const plainSize = part.plainSize !== undefined ? part.plainSize : part.size;
  if (plainSize <= 0 || end < start) return;
  const cipherTotal = part.cipherSize || tamanhoCifrado(plainSize);

  let fileSalt = part._fileSalt;
  if (!fileSalt) {
    const hChunks = [];
    for await (const ch of readCipherRange(0, HEADER_SIZE - 1)) hChunks.push(ch);
    const hdr = Buffer.concat(hChunks);
    if (hdr.length < HEADER_SIZE || !hdr.subarray(0, 8).equals(MAGIC)) {
      throw new Error('Некорректный заголовок зашифрованного файла Сейфа');
    }
    fileSalt = hdr.subarray(8, HEADER_SIZE);
    Object.defineProperty(part, '_fileSalt', { value: fileSalt, enumerable: false, configurable: true });
  }
  const subKey = subChaveArquivo(masterKey, fileSalt);

  const totalBlocks = Math.ceil(plainSize / PLAIN_BLOCK);
  const b0 = Math.floor(start / PLAIN_BLOCK);
  const b1 = Math.min(totalBlocks - 1, Math.floor(end / PLAIN_BLOCK));
  const cStart = HEADER_SIZE + b0 * CIPHER_BLOCK;
  const cEnd = Math.min(cipherTotal - 1, HEADER_SIZE + (b1 + 1) * CIPHER_BLOCK - 1);

  let curBlock = b0;
  let acc = Buffer.alloc(0);

  const expectedCipherLen = (bIdx) => {
    if (bIdx < totalBlocks - 1) return CIPHER_BLOCK;
    const remPlain = plainSize - bIdx * PLAIN_BLOCK;
    return remPlain + CIPHER_OVERHEAD;
  };

  const decryptOne = (raw, bIdx) => {
    const iv = raw.subarray(0, IV_LEN);
    const tag = raw.subarray(raw.length - TAG_LEN);
    const enc = raw.subarray(IV_LEN, raw.length - TAG_LEN);
    const d = crypto.createDecipheriv('aes-256-gcm', subKey, iv);
    d.setAAD(aadBloco(bIdx, bIdx === totalBlocks - 1));
    d.setAuthTag(tag);
    const plain = Buffer.concat([d.update(enc), d.final()]);
    const blockPlainStart = bIdx * PLAIN_BLOCK;
    const s = Math.max(0, start - blockPlainStart);
    const e = Math.min(plain.length, end - blockPlainStart + 1);
    return s < e ? plain.subarray(s, e) : null;
  };

  for await (const chunk of readCipherRange(cStart, cEnd)) {
    acc = acc.length ? Buffer.concat([acc, chunk]) : chunk;
    while (curBlock <= b1) {
      const need = expectedCipherLen(curBlock);
      if (acc.length < need) break;
      const raw = acc.subarray(0, need);
      acc = acc.subarray(need);
      const out = decryptOne(raw, curBlock);
      curBlock++;
      if (out && out.length) yield out;
    }
  }
  if (curBlock <= b1 && acc.length === expectedCipherLen(curBlock)) {
    const out = decryptOne(acc, curBlock);
    if (out && out.length) yield out;
  }
}

function dentroDoCofre(p) {
  const k = String(p || '').replace(/\\/g, '/').toLowerCase();
  const vk = VAULT_ROOT.toLowerCase();
  return k === vk || k.startsWith(vk + '/');
}

module.exports = {
  VAULT_ROOT,
  HEADER_SIZE,
  PLAIN_BLOCK,
  CIPHER_BLOCK,
  criarCofre,
  abrirCofre,
  abrirComChaveHex,
  cifrarJson,
  decifrarJson,
  cifrarArquivo,
  decifrarIntervalo,
  tamanhoCifrado,
  dentroDoCofre,
};
