import RNFS from '../native/fs';

export async function ensureDir(dir: string) {
  if (!(await RNFS.exists(dir))) {
    await RNFS.mkdir(dir);
  }
}

export async function atomicWriteJson(path: string, data: any) {
  const tmp = `${path}.${Date.now()}_${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await RNFS.writeFile(tmp, JSON.stringify(data), 'utf8');
    try { await RNFS.unlink(path); } catch { /* already removed by concurrent writer */ }
    await RNFS.moveFile(tmp, path);
  } catch {
    // Atomic rename failed (concurrent writer moved/removed our tmp); fall back to direct write.
    await RNFS.writeFile(path, JSON.stringify(data), 'utf8');
    try { await RNFS.unlink(tmp); } catch { /* clean up orphaned tmp if it exists */ }
  }
}
