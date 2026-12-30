'use strict';

const crypto = require('crypto');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const semver = require('semver');
const { APP_VERSION, BASE_DIR } = require('./paths');
const { fetchJson, downloadFile } = require('./net');
const { readJson, writeJsonAtomic } = require('./utils');

const GITHUB_REPO = 'CAIIIEHbKA/uralcraft-launcher';
const RELEASES_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const RELEASES_PAGE = `https://github.com/${GITHUB_REPO}/releases`;
const UPDATE_DIR = path.join(BASE_DIR, 'updates');
const UPDATE_CHECK_CACHE_PATH = path.join(BASE_DIR, 'updates-check.json');
const UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1000;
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

function isLegacyWindows() {
  if (process.platform !== 'win32') return false;
  const major = Number(String(os.release() || '').split('.')[0]);
  return Number.isFinite(major) && major > 0 && major < 10;
}

function chooseAsset(assets, version, { legacyWindows = isLegacyWindows() } = {}) {
  const list = Array.isArray(assets) ? assets : [];
  // Windows 7/8 cannot run the Electron 45 build, so legacy systems must use
  // the dedicated Electron 22 build and never download the regular Setup.
  const prefix = legacyWindows ? 'URALCRAFT-Win7-' : 'URALCRAFT-';
  const exactSetup = list.find((asset) => asset?.name === `${prefix}Setup-${version}.exe`);
  if (exactSetup) return exactSetup;
  const setupRe = legacyWindows
    ? /^URALCRAFT-Win7-Setup-.*\.exe$/i
    : /^URALCRAFT-Setup-.*\.exe$/i;
  const setup = list.find((asset) => setupRe.test(asset?.name || ''));
  if (setup) return setup;
  // Portable is a last-resort fallback. It can still be downloaded and
  // launched, but an installed copy should normally use the Setup asset.
  const portableRe = legacyWindows
    ? /^URALCRAFT-Win7-Portable-.*\.exe$/i
    : /^URALCRAFT-Portable-.*\.exe$/i;
  return list.find((asset) => portableRe.test(asset?.name || '')) || null;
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

async function checkForUpdate({ currentVersion = APP_VERSION, signal, force = false } = {}) {
  const current = cleanVersion(currentVersion);
  const cached = readJson(UPDATE_CHECK_CACHE_PATH, null);
  if (!force
    && cached?.result
    && cached.current === current
    && Number(cached.at)
    && Date.now() - Number(cached.at) < UPDATE_CHECK_TTL_MS) {
    const result = { ...cached.result, fromCache: true, ok: true };
    pendingUpdate = result.available && result.asset ? result : null;
    if (!result.available) downloadedUpdate = null;
    return result;
  }

  let release;
  try {
    release = await fetchJson(RELEASES_API, {
      timeout: 20000,
      signal,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    // Offline / GitHub unavailable: use the last successful check if it is
    // for the same version, so the launcher still knows about known updates.
    if (cached?.result && cached.current === current) {
      const result = { ...cached.result, fromCache: true, stale: true, ok: true };
      pendingUpdate = result.available && result.asset ? result : null;
      if (!result.available) downloadedUpdate = null;
      return result;
    }
    throw error;
  }
  const latest = cleanVersion(release?.tag_name || release?.name);
  if (!semver.valid(latest)) {
    throw new Error('GitHub вернул релиз с некорректной версией');
  }
  const newer = semver.valid(current) ? semver.gt(latest, current) : true;
  const legacyWindows = isLegacyWindows();
  const asset = chooseAsset(release?.assets, latest, { legacyWindows });
  const available = newer && Boolean(asset);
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
  try {
    fs.mkdirSync(BASE_DIR, { recursive: true });
    writeJsonAtomic(UPDATE_CHECK_CACHE_PATH, {
      at: Date.now(),
      current,
      result,
    });
  } catch {
    // Update cache must never break update checks.
  }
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
  chooseAsset,
  isLegacyWindows,
  downloadUpdate,
  launchUpdateInstaller,
  hashFileSha256,
  releasePage,
};
