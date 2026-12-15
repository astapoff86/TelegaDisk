'use strict';
// Встроенный ключ приложения Telegram (api_id / api_hash с my.telegram.org).
// Позволяет входить сразу по QR-коду или номеру телефона без предварительной настройки,
// но при желании пользователь может указать собственные api_id и api_hash в настройках.
const fs = require('fs');
const path = require('path');

const ARQ = path.join(__dirname, 'chave-api.dat');
const K = Buffer.from('XerifeTech-TeleDisco');
const xor = (b) => Buffer.from(b.map((x, i) => x ^ K[i % K.length]));

function lerChaveEmbutida() {
  const envId = process.env.TELEGADISK_API_ID || process.env.TELEDISCO_API_ID;
  const envHash = process.env.TELEGADISK_API_HASH || process.env.TELEDISCO_API_HASH;
  if (envId && envHash) {
    return { apiId: String(envId), apiHash: String(envHash) };
  }
  try {
    const j = JSON.parse(xor(Buffer.from(fs.readFileSync(ARQ, 'utf8').trim(), 'base64')).toString('utf8'));
    if (/^\d+$/.test(String(j.apiId)) && /^[a-f0-9]{32}$/i.test(j.apiHash)) {
      return { apiId: String(j.apiId), apiHash: j.apiHash };
    }
  } catch {}
  return null;
}

function gravarChaveEmbutida(apiId, apiHash, destino) {
  fs.writeFileSync(destino || ARQ, xor(Buffer.from(JSON.stringify({ apiId: String(apiId), apiHash: String(apiHash) }))).toString('base64'));
  return destino || ARQ;
}

module.exports = { lerChaveEmbutida, gravarChaveEmbutida };
