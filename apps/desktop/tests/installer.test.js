'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { build } = require('../package.json');

test('Windows setup uses one-click per-user installation and keeps saved progress', () => {
  assert.equal(build.nsis.oneClick, true);
  assert.equal(build.nsis.perMachine, false);
  assert.equal(build.nsis.packElevateHelper, false);
  assert.equal(build.nsis.runAfterFinish, true);
  assert.equal(build.nsis.createStartMenuShortcut, true);
  assert.equal(build.nsis.deleteAppDataOnUninstall, false);
  assert.equal(build.appId, 'com.jmsdevlab.evernote-to-onenote');
});

test('Windows build and README agree on the primary installer and separate portable download', () => {
  const readme = fs.readFileSync(path.resolve(__dirname, '../../../README.md'), 'utf8');
  for (const [target, config] of [['nsis', build.nsis], ['zip', build.win]]) {
    assert.ok(build.win.target.includes(target));
    const extension = target === 'nsis' ? 'exe' : target;
    const filename = config.artifactName.replace('${ext}', extension);
    assert.ok(readme.includes(`releases/latest/download/${filename}`));
  }
});

test('setup never runs a wizard-era uninstaller or recursively clears an install folder', () => {
  assert.ok(build.nsis.script);
  const script = fs.readFileSync(path.resolve(__dirname, '..', build.nsis.script), 'utf8');
  assert.match(script, /EvernoteToOneNote-Windows/);
  assert.match(script, /CheckOwnership/);
  assert.match(script, /\$1 <> 0x10/);
  assert.match(script, /GetFullPathNameW/);
  assert.match(script, /!insertmacro RemovePayload/);
  assert.doesNotMatch(script, /RMDir\s+\/r|uninstallOldVersion/);
  assert.match(script, /ExecShell "open" "\$INSTDIR\\\$\{PRODUCT_FILENAME\}\.exe"/);
});

test('Windows setup and portable ZIP carry app, dependency and FFmpeg source notices', () => {
  const desktop = path.resolve(__dirname, '..');
  const appLicense = build.extraFiles.find((entry) => entry.to === 'LICENSE.txt');
  assert.match(fs.readFileSync(path.resolve(desktop, appLicense.from), 'utf8'), /MIT License/);
  const notices = build.extraFiles.find((entry) => entry.to === 'Third-party notices');
  const folder = path.resolve(desktop, notices.from);
  assert.match(fs.readFileSync(path.join(folder, 'FFmpeg.txt'), 'utf8'), /ad41607c61898cf7150e0fb20fe4bbabd44922a3/);
  assert.match(fs.readFileSync(path.join(folder, 'LGPL-2.1.txt'), 'utf8'), /Version 2\.1/);
  assert.match(fs.readFileSync(path.join(folder, 'tr46-0.0.3.txt'), 'utf8'), /Copyright \(c\) Sebastian Mayr/);
});
