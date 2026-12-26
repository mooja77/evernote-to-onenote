'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('desktop sign-in keeps credentials in userData and records sign-out in two places', async () => {
  const profile = path.resolve('test-user-profile');
  const cache = path.join(profile, 'msal-cache.json');
  const home = path.resolve('test-home');
  const source = fs.readFileSync(path.join(__dirname, '../src/auth-desktop.js'), 'utf8');
  const writes = [];
  const moves = [];
  const removals = [];
  const modules = {
    fs: {
      existsSync: () => false,
      lstatSync: () => { throw Object.assign(new Error('Fixture file does not exist'), { code: 'ENOENT' }); },
      writeFileSync: (file) => writes.push(file),
      renameSync: (...files) => moves.push(files),
      rmSync: (file) => removals.push(file),
    },
    electron: {
      app: { getPath: (key) => ({ userData: profile, home })[key] },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (value) => Buffer.from(value),
      },
    },
    '@azure/msal-node': {
      PublicClientApplication: class {
        constructor(config) { this.cachePlugin = config.cache.cachePlugin; }
        async acquireTokenInteractive() {
          await this.cachePlugin.afterCacheAccess({
            cacheHasChanged: true,
            tokenCache: { serialize: () => '{}' },
          });
          return { accessToken: 'offline-fixture' };
        }
      },
    },
  };
  const mod = { exports: {} };
  vm.runInNewContext(source, {
    module: mod,
    __dirname: path.resolve('read-only-install', 'src'),
    process: { env: {} },
    require: (id) => modules[id] ?? require(id),
  });

  await mod.exports.runAuthFlow(async () => {});
  assert.deepEqual(writes, [cache + '.tmp']);
  assert.deepEqual(moves, [[cache + '.tmp', cache]]);
  mod.exports.clearSavedSession();
  const marker = cache + '.signout-pending';
  const profileId = createHash('sha256').update(cache).digest('hex');
  const backup = path.join(home, '.evernote-to-onenote-signout-' + profileId);
  assert.deepEqual(writes, [cache + '.tmp', marker, backup]);
  assert.deepEqual(removals, [cache, cache + '.tmp', marker, backup]);
});
