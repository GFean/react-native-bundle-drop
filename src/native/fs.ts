import { NativeModules } from 'react-native';

const { BundleDrop } = NativeModules;

function assertModule(): void {
  if (!BundleDrop) {
    throw new Error(
      'BundleDrop native module is not linked. ' +
      'Run pod install (iOS) or rebuild (Android).',
    );
  }
}

async function exists(path: string): Promise<boolean> {
  assertModule();
  return BundleDrop.fsExists(path);
}

async function readFile(path: string, encoding: 'utf8' | 'base64' = 'utf8'): Promise<string> {
  assertModule();
  return BundleDrop.fsReadFile(path, encoding);
}

async function writeFile(path: string, content: string, encoding: 'utf8' | 'base64' = 'utf8'): Promise<void> {
  assertModule();
  return BundleDrop.fsWriteFile(path, content, encoding);
}

async function mkdir(path: string): Promise<void> {
  assertModule();
  return BundleDrop.fsMkdir(path);
}

async function unlink(path: string): Promise<void> {
  assertModule();
  return BundleDrop.fsUnlink(path);
}

async function moveFile(src: string, dest: string): Promise<void> {
  assertModule();
  return BundleDrop.fsMoveFile(src, dest);
}

const BundleDropFS = {
  DocumentDirectoryPath: (BundleDrop?.DocumentDirectoryPath ?? '') as string,
  LibraryDirectoryPath: (BundleDrop?.LibraryDirectoryPath ?? '') as string,
  exists,
  readFile,
  writeFile,
  mkdir,
  unlink,
  moveFile,
};

export default BundleDropFS;
