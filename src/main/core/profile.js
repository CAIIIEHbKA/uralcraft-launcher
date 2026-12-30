'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { AVATARS_DIR } = require('./paths');
const { APP_VERSION } = require('./paths');

const AVATAR_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function cachePath(nick) {
  const hash = crypto.createHash('md5').update(String(nick).toLowerCase()).digest('hex');
  return path.join(AVATARS_DIR, `${hash}.png`);
}

async function fetchAvatar(nick) {
  const name = String(nick || '').trim();
  if (!name) return null;
  fs.mkdirSync(AVATARS_DIR, { recursive: true });
  const file = cachePath(name);
  let staleDataUrl = null;
  try {
    const stat = fs.statSync(file);
    if (stat.size > 100) {
      const dataUrl = `data:image/png;base64,${fs.readFileSync(file).toString('base64')}`;
      if (Date.now() - stat.mtimeMs < AVATAR_CACHE_TTL_MS) return dataUrl;
      staleDataUrl = dataUrl;
    }
  } catch {
    // no cache
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await fetch(`https://mc-heads.net/avatar/${encodeURIComponent(name)}/160`, {
      headers: {
        'User-Agent': `URALCRAFT/${APP_VERSION}`,
        Accept: 'image/png,image/*',
      },
      signal: controller.signal,
    });
    if (!response.ok) return staleDataUrl;
    const type = response.headers.get('content-type') || '';
    if (!type.startsWith('image/')) return staleDataUrl;
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length < 100) return staleDataUrl;
    fs.writeFileSync(file, data);
    return `data:image/png;base64,${data.toString('base64')}`;
  } catch {
    return staleDataUrl;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  fetchAvatar,
};
