'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const semver = require('semver');
const { APP_VERSION, BASE_DIR } = require('./paths');
const { fetchJson, downloadFile } = require('./net');

const GITHUB_REPO = 'CAIIIEHbKA/uralcraft-launcher';
const RELEASES_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const RELEASES_PAGE = `https://github.com/${GITHUB_REPO}/releases`;
const UPDATE_DIR = path.join(BASE_DIR, 'updates');
const UPDATE_ASSET_RE = /^URALCRAFT-(Setup|Portable)-.*\.exe$/i;

let pendingUpdate = null;
let downloadedUpdate = null;

function cleanVersion(value) {
  return String(value || '').trim().replace(/^v/i, '');
}

function assetSha256(asset) {
  const digest = String(asset?.digest || '').trim().toLowerCase();
  if (!digest) return null;
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
}

function chooseAsset(assets, version) {
  const list = Array.isArray(assets) ? assets : [];
  const exactSetup = list.find((asset) => asset?.name === `URALCRAFT-Setup-${version}.exe`);
  if (exactSetup) return exactSetup;
  const setup = list.find((asset) => /^URALCRAFT-Setup-.*\.exe$/i.test(asset?.name || ''));
  if (setup) return setup;
  // Portable is a last-resort fallback. It can still be downloaded and
  // launched, but an installed copy should normally use the Setup asset.
  return list.find((asset) => /^URALCRAFT-Portable-.*\.exe$/i.test(asset?.name || '')) || null;
}

async function hashFileSha256(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function checkForUpdate({ currentVersion = APP_VERSION, signal } = {}) {
  const current = cleanVersion(currentVersion);
  const release = await fetchJson(`${RELEASES_API}?ts=${Date.now()}`, {
    timeout: 20000,
    signal,
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  const latest = cleanVersion(release?.tag_name || release?.name);
  if (!semver.valid(latest)) {
    throw new Error('GitHub вернул релиз с некорректной версией');
  }
  const available = semver.valid(current) ? semver.gt(latest, current) : true;
  const asset = chooseAsset(release?.assets, latest);
  const digest = asset ? assetSha256(asset) : null;
  const result = {
    ok: true,
    current,
    latest,
    available,
    releaseUrl: release?.html_url || RELEASES_PAGE,
    releaseName: release?.name || release?.tag_name || '',
    notes: String(release?.body || '').slice(0, 4000),
    asset: asset ? {
      name: asset.name,
      url: asset.browser_download_url,
      size: Number(asset.size) || null,
      sha256: digest,
      portable: /Portable/i.test(asset.name || ''),
    } : null,
  };
  pendingUpdate = available && asset ? result : null;
  if (!available) downloadedUpdate = null;
  return result;
}

async function downloadUpdate({ signal, onProgress } = {}) {
  if (!pendingUpdate?.asset) {
    throw new Error('Нет доступного обновления для скачивания');
  }
  const { asset, latest } = pendingUpdate;
  if (!asset.sha256) {
    throw new Error('В релизе GitHub нет SHA-256 для установщика — обновление отменено');
  }
  fs.mkdirSync(UPDATE_DIR, { recursive: true });
  const dest = path.join(UPDATE_DIR, asset.name);

  try {
    if (fs.existsSync(dest) && (await hashFileSha256(dest)) === asset.sha256) {
      downloadedUpdate = { path: dest, name: asset.name, size: fs.statSync(dest).size, version: latest, cached: true };
      return { ok: true, ...downloadedUpdate };
    }
  } catch {
    // A damaged cached installer is replaced below.
  }

  await downloadFile({
    url: asset.url,
    dest,
    expectedSize: asset.size,
    signal,
    timeout: 15 * 60 * 1000,
    retries: 3,
    checkExisting: false,
    onProgress: (progress) => {
      if (typeof onProgress === 'function') onProgress(progress);
    },
  });

  const actual = await hashFileSha256(dest);
  if (actual !== asset.sha256) {
    await fs.promises.rm(dest, { force: true }).catch(() => {});
    throw new Error('SHA-256 скачанного установщика не совпал с релизом GitHub');
  }

  downloadedUpdate = {
    path: dest,
    name: asset.name,
    size: fs.statSync(dest).size,
    version: latest,
    cached: false,
  };
  return { ok: true, ...downloadedUpdate };
}

function launchUpdateInstaller({ silent = true } = {}) {
  if (process.platform !== 'win32') {
    throw new Error('Автоустановка обновления доступна только в Windows');
  }
  if (!downloadedUpdate?.path || !fs.existsSync(downloadedUpdate.path)) {
    throw new Error('Установщик обновления не скачан');
  }
  // NSIS assisted installer: /S installs silently, --force-run starts the new
  // version right after the silent install finishes.
  const args = silent ? ['/S', '--force-run'] : [];
  const child = spawn(downloadedUpdate.path, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: silent,
  });
  child.unref();
  return { ok: true, path: downloadedUpdate.path, version: downloadedUpdate.version, silent, args };
}

function releasePage() {
  return RELEASES_PAGE;
}

module.exports = {
  GITHUB_REPO,
  RELEASES_API,
  RELEASES_PAGE,
  UPDATE_ASSET_RE,
  checkForUpdate,
  downloadUpdate,
  launchUpdateInstaller,
  hashFileSha256,
  releasePage,
};
