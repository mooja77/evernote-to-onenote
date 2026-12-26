'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

async function inventory(root, parent = '') {
  const files = [];
  const directories = [];
  for (const entry of await fs.readdir(path.join(root, parent), { withFileTypes: true })) {
    const relative = path.join(parent, entry.name);
    if (/["\r\n]/.test(relative)) throw new Error('Unsupported installer path: ' + relative);
    if (entry.isDirectory()) {
      directories.push(relative);
      const children = await inventory(root, relative);
      files.push(...children.files);
      directories.push(...children.directories);
    } else if (entry.isFile()) {
      files.push(relative);
    } else {
      throw new Error('Installer payload contains a link or unsupported file: ' + relative);
    }
  }
  return { files, directories };
}

module.exports = async function installerFiles({ appOutDir, electronPlatformName }) {
  if (electronPlatformName !== 'win32') return;
  const { files, directories } = await inventory(appOutDir);
  const target = (relative) => '"$INSTDIR\\' + relative.replaceAll('$', () => '$$') + '"';
  const manifest = path.join(path.dirname(appOutDir), 'installer-files.nsh');
  await fs.writeFile(manifest, [
    '!macro CheckPayloadDirectories',
    ...directories.map((dir) => '  !insertmacro CheckDirectory ' + target(dir)),
    '!macroend',
    '!macro CheckPayloadFiles',
    ...files.map((file) => '  !insertmacro CheckFileAbsent ' + target(file)),
    '!macroend',
    '!macro RemovePayload',
    ...files.map((file) => '  !insertmacro RemoveFile ' + target(file)),
    ...directories.reverse().map((dir) => '  RMDir ' + target(dir)),
    '!macroend',
    '',
  ].join('\n'));
  process.env.E2O_NSIS_PAYLOAD = appOutDir;
  process.env.E2O_NSIS_MANIFEST = manifest;
};
