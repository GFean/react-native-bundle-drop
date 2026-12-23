const repositoryFields = ['scripts', 'devDependencies', 'resolutions', 'packageManager', 'files'];

function consumerPackageMetadata(metadata) {
  return Object.fromEntries(Object.entries(metadata).filter(([field]) => !repositoryFields.includes(field)));
}

module.exports = { consumerPackageMetadata };
