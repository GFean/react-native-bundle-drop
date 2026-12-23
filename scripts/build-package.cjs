#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectPublicDeclarations, isDeclaration } = require('./public-declarations.cjs');
const { consumerPackageMetadata } = require('./consumer-package-metadata.cjs');

const root = path.resolve(__dirname, '..');

function npmPack(directory, args) {
  const npmArgs = ['pack', '--ignore-scripts', '--json', ...args];
  const [command, ...argv] = process.platform === 'win32'
    ? [process.execPath, path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...npmArgs]
    : ['npm', ...npmArgs];
  const result = spawnSync(command, argv, {
    cwd: directory,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || 'npm pack failed');
  return JSON.parse(result.stdout)[0];
}

function buildPackage(outputDirectory) {
  const destination = path.resolve(outputDirectory);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-drop-pack-'));
  try {
    const metadata = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const declarations = collectPublicDeclarations(root, metadata);
    const sourceEntries = npmPack(root, ['--dry-run']).files;
    const files = sourceEntries.filter(({ path: file }) =>
      !isDeclaration(file) || declarations.has(file));
    const paths = new Set(files.map(file => file.path));
    for (const declaration of declarations) {
      if (!paths.has(declaration)) throw new Error(`Public declaration excluded from npm package: ${declaration}`);
    }

    for (const { path: file, mode } of files) {
      const target = path.join(stage, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (file === 'package.json') {
        fs.writeFileSync(target, JSON.stringify(consumerPackageMetadata(metadata), null, 2) + '\n');
      } else {
        fs.copyFileSync(path.join(root, file), target);
      }
      fs.chmodSync(target, mode);
    }

    fs.mkdirSync(destination, { recursive: true });
    const result = npmPack(stage, ['--pack-destination', destination]);
    const packedPaths = new Set(result.files.map(file => file.path));
    if (result.files.length !== files.length || files.some(file => !packedPaths.has(file.path))) {
      throw new Error('Isolated npm pack did not produce the selected file list');
    }
    return result;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

module.exports = { buildPackage };

if (require.main === module) {
  if (process.argv.length !== 3) {
    console.error('Usage: node scripts/build-package.cjs <destination directory>');
    process.exit(1);
  }
  try {
    const result = buildPackage(process.argv[2]);
    console.log(path.resolve(process.argv[2], result.filename));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
