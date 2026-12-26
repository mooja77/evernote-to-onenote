'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('desktop sign-in writes and clears its cache only under Electron userData', async () => {
  const profile = path.resolve('test-user-profile');
  const cache = path.join(profile, 'msal-cache.json');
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
      app: { getPath: (key) => { assert.equal(key, 'userData'); return profile; } },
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
  assert.deepEqual(writes, [cache + '.tmp', marker]);
  assert.deepEqual(removals, [cache, cache + '.tmp', marker]);
});
