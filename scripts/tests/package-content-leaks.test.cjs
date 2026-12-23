const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { findPackageContentLeaks } = require('../check-package-content-leaks.cjs');

test('finds nonproduction infrastructure in listed files and in the actual tarball', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-drop-content-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const hostFile = 'package/notes-preview.fixture.bundledrop.app.md';
  const contentFile = 'package/upload.js';
  const environmentFile = 'package/customer.js';
  fs.mkdirSync(path.join(root, 'package'));
  fs.writeFileSync(path.join(root, hostFile), '');
  fs.writeFileSync(path.join(root, contentFile), 'https://preview.bundle-drop-fixture.pages.dev');
  fs.writeFileSync(path.join(root, environmentFile), 'environment: "staging"');
  const files = [hostFile, contentFile, environmentFile];
  assert.deepEqual(findPackageContentLeaks(root, files), [
    `${hostFile}: nonproduction Bundle Drop hostname`,
    `${contentFile}: Bundle Drop infrastructure preview`,
  ]);

  const archive = path.join(root, 'candidate.tgz');
  const tar = spawnSync('tar', ['-czf', archive, '-C', root, ...files], { encoding: 'utf8' });
  assert.equal(tar.status, 0, tar.stderr);
  const inspection = spawnSync(process.execPath, [
    path.join(__dirname, '../inspect-package-tarball.cjs'), archive,
  ], { encoding: 'utf8' });
  assert.equal(inspection.status, 1, inspection.stderr);
  assert.match(inspection.stderr, /blocked content is present/);
  assert.ok(inspection.stderr.includes(hostFile));
  assert.ok(inspection.stderr.includes(contentFile));
  assert.ok(!inspection.stderr.includes(environmentFile));
});
