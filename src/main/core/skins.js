'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
// Electron 22 (Windows 7 build) runs Node 16 without a global fetch().
// Requiring net.js installs the undici fetch polyfill as a side effect.
require('./net');
const { APP_VERSION } = require('./paths');
const { sanitizeNickname } = require('./utils');

const SKINS_DIR = path.join(__dirname, '..', '..', 'renderer', 'assets', 'skins');
const PRESETS_PATH = path.join(SKINS_DIR, 'presets.json');

// ntfy.sh topics are shared with server/ural-skins-agent.py.
const NTFY_URL = 'https://ntfy.sh';
const CMD_TOPIC = 'uralcraft-skins-cmd-8a3e09c1d2d250db';
const STATUS_TOPIC = 'uralcraft-skins-status-e52ec17a5b03ac38';
const USER_AGENT = `URALCRAFT/${APP_VERSION}`;
const ALLOWED_MODELS = new Set(['classic', 'slim']);
const NICK_RE = /^[A-Za-z0-9_]{1,16}$/;
const SKIN_RE = /^[A-Za-z0-9_]{1,16}$/;

let presetCache = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 9000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function readPresetsRaw() {
  const parsed = JSON.parse(fs.readFileSync(PRESETS_PATH, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error('presets.json: ожидается массив');
  return parsed
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      id: String(item.id || '').trim(),
      name: String(item.name || '').trim(),
      premium: String(item.premium || '').trim(),
      model: ALLOWED_MODELS.has(item.model) ? item.model : 'classic',
      tag: String(item.tag || '').trim(),
      description: String(item.description || '').trim(),
      file: path.basename(String(item.file || '')),
      holiday: item.holiday === true,
    }))
    .filter((item) => item.id && item.name && SKIN_RE.test(item.premium) && item.file);
}

function listPresets() {
  if (presetCache) return presetCache;
  presetCache = readPresetsRaw().map((item) => {
    let dataUrl = '';
    try {
      const png = fs.readFileSync(path.join(SKINS_DIR, item.file));
      if (png.length > 8 && png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47) {
        dataUrl = `data:image/png;base64,${png.toString('base64')}`;
      }
    } catch {
      // A missing preview file should not break the whole gallery.
    }
    return { ...item, dataUrl };
  });
  return presetCache;
}

function getPreset(presetId) {
  const id = String(presetId || '').trim();
  return listPresets().find((item) => item.id === id) || null;
}

async function publishCommand(payload) {
  const response = await fetchWithTimeout(`${NTFY_URL}/${CMD_TOPIC}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache': 'yes',
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify(payload),
  }, 9000);
  if (!response.ok) {
    throw new Error(`Сервис скинов ответил кодом ${response.status}`);
  }
  await response.text();
}

async function pollStatus(requestId, startedAt, timeoutMs = 16000) {
  const deadline = Date.now() + timeoutMs;
  const since = Math.max(0, Math.floor(startedAt / 1000) - 5);
  while (Date.now() < deadline) {
    try {
      const response = await fetchWithTimeout(`${NTFY_URL}/${STATUS_TOPIC}/json?poll=1&since=${since}`, {
        headers: { 'User-Agent': USER_AGENT },
      }, 4500);
      if (response.ok) {
        const text = await response.text();
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const event = JSON.parse(line);
            if (event?.event !== 'message') continue;
            const data = JSON.parse(String(event.message || ''));
            if (data && data.requestId === requestId) return data;
          } catch {
            // Ignore malformed / unrelated ntfy events.
          }
        }
      }
    } catch {
      // Network hiccup while polling: try again until the deadline.
    }
    await sleep(450);
  }
  return null;
}

async function applySkin({ nick, presetId } = {}) {
  const safeNick = sanitizeNickname(nick);
  if (!safeNick) return { ok: false, error: 'Сначала укажи ник в настройках.' };
  if (!NICK_RE.test(safeNick)) {
    return { ok: false, error: 'Скин можно применить только на сервере URALCRAFT: ник должен быть латиницей, цифрами или _ (до 16 символов).' };
  }
  const preset = getPreset(presetId);
  if (!preset) return { ok: false, error: 'Скин не найден в коллекции.' };

  const requestId = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : crypto.randomBytes(16).toString('hex');
  const startedAt = Date.now();
  try {
    await publishCommand({
      type: 'apply',
      requestId,
      nick: safeNick,
      skin: preset.premium,
    });
  } catch (error) {
    return {
      ok: false,
      error: `Не удалось связаться с сервером скинов. ${error?.message || 'Проверь интернет и попробуй ещё раз.'}`,
    };
  }

  const status = await pollStatus(requestId, startedAt, 18000);
  if (!status) {
    return { ok: false, error: 'Сервер скинов не ответил вовремя. Попробуй ещё раз чуть позже.' };
  }
  if (!status.ok) {
    return { ok: false, error: String(status.message || 'Не удалось применить скин.') };
  }
  return {
    ok: true,
    presetId: preset.id,
    message: String(status.message || `Скин «${preset.name}» применён.`),
  };
}

module.exports = {
  listPresets,
  getPreset,
  applySkin,
};
