const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const isDeclaration = file => /\.d\.[cm]?ts$/.test(file);

function collectPublicDeclarations(root, metadata) {
  const library = path.join(root, 'lib');
  const entries = new Set([
    metadata.types,
    ...Object.values(metadata.exports).map(entry => entry?.types).filter(Boolean),
  ]);
  const options = { moduleResolution: ts.ModuleResolutionKind.Node16 };
  const visited = new Set();

  function visit(file) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    if (visited.has(relative)) return;
    if (!file.startsWith(library + path.sep) || !isDeclaration(file)) {
      throw new Error(`Public types reference a file outside the declaration tree: ${relative}`);
    }
    visited.add(relative);
    const references = ts.preProcessFile(fs.readFileSync(file, 'utf8'), true);
    for (const reference of references.referencedFiles) {
      visit(path.resolve(path.dirname(file), reference.fileName));
    }
    for (const reference of references.importedFiles) {
      if (!reference.fileName.startsWith('.')) continue;
      const result = ts.resolveModuleName(reference.fileName, file, options, ts.sys).resolvedModule;
      if (!result) {
        throw new Error(`Missing declaration dependency ${reference.fileName} from ${relative}`);
      }
      visit(result.resolvedFileName);
    }
  }

  for (const entry of entries) visit(path.resolve(root, entry));
  return visited;
}

module.exports = { collectPublicDeclarations, isDeclaration };
