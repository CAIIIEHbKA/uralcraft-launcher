'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { LauncherEngine } = require('../src/main/core/engine');
const { VERSIONS_DIR, CACHE_DIR } = require('../src/main/core/paths');
const { getConfig } = require('../src/main/core/config');
const { fetchVersion } = require('../src/main/core/version');
const { listPresets } = require('../src/main/core/skins');
const { chooseAsset } = require('../src/main/core/updates');

async function verifyCaches() {
  const config = getConfig();
  const versionId = config.version || '26.4.1';

  const presets = listPresets();
  assert(presets.length >= 21, `ожидалось >= 21 скин (13 премиум + 8 новогодних), получено ${presets.length}`);
  assert(presets.some((item) => item.id === 'mrbeastwhite'), 'в коллекции нет mrbeastwhite');
  const holiday = presets.filter((item) => item.holiday);
  assert(holiday.length >= 8, `ожидалось >= 8 новогодних скинов, получено ${holiday.length}`);
  assert(presets.slice(0, 8).every((item) => item.holiday), 'новогодние скины должны идти первыми');
  assert(holiday.every((item) => String(item.dataUrl || '').startsWith('data:image/png;base64,')), 'новогодние скины не загрузились');

  const versionFile = path.join(VERSIONS_DIR, versionId, `${versionId}.json`);
  assert(fs.existsSync(versionFile), `нет кэша версии ${versionFile}`);
  const t0 = Date.now();
  const cachedVersion = await fetchVersion(versionId);
  assert(cachedVersion?.id === versionId, 'кэш версии не прочитался');
  assert(Date.now() - t0 < 3000, 'кэш версии читался слишком долго');

  const assetsState = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, 'assets-state.json'), 'utf8'));
  assert(assetsState.count > 0 && assetsState.key, 'assets-state.json пустой или повреждён');

  const javaCache = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, 'java.json'), 'utf8'));
  const javaEntry = Object.values(javaCache).find((entry) => entry && entry.path);
  assert(javaEntry && fs.existsSync(javaEntry.path), 'кэш Java не указывает на существующий файл');

  const modsStatePath = path.join(CACHE_DIR, 'mods-state.json');
  if (config.animations || config.shaders || config.voiceChat) {
    const modsState = JSON.parse(fs.readFileSync(modsStatePath, 'utf8'));
    assert(modsState && typeof modsState === 'object', 'mods-state.json повреждён');
  }

  const assets = [{ name: 'URALCRAFT-Setup-9.9.9.exe' }, { name: 'URALCRAFT-Win7-Setup-9.9.9.exe' }];
  assert.strictEqual(chooseAsset(assets, '9.9.9', { legacyWindows: true }).name, 'URALCRAFT-Win7-Setup-9.9.9.exe');
  assert.strictEqual(chooseAsset(assets, '9.9.9', { legacyWindows: false }).name, 'URALCRAFT-Setup-9.9.9.exe');

  console.log('CACHE_TESTS_OK');
}

async function main() {
  const engine = new LauncherEngine();
  engine.on('log', (entry) => {
    console.log(`[${entry.level}] ${entry.message}`);
  });
  engine.on('progress', (payload) => {
    process.stdout.write(`\r${String(payload.percent).padStart(3)}%  ${payload.phaseLabel}: ${payload.detail}`.slice(0, 150).padEnd(150));
  });
  engine.on('game-state', (payload) => {
    console.log(`\nSTATE ${payload.status}${payload.message ? `: ${payload.message}` : ''}`);
  });
  console.log('URALCRAFT core verification');
  try {
    const result = await engine.verify();
    if (result.ok) await verifyCaches();
    console.log('\nRESULT', result);
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    console.error('\nFAILED', error);
    process.exitCode = 1;
  }
}

main();
