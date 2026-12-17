import fs from 'node:fs';
import path from 'node:path';

/**
 * Write a file atomically: write to a temp file in the same directory, fsync,
 * then rename over the target. A reader never sees a half-written file. Run as
 * root, it keeps the owner of the file it replaces, so `sudo homebridge-generac
 * status` cannot lock the Homebridge user out of its own credentials.
 */
export function writeFileAtomic(file: string, data: string, mode: number): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(tmp, mode);
    const previous = process.getuid?.() === 0 ? fs.statSync(file, { throwIfNoEntry: false }) : undefined;
    if (previous && previous.uid !== 0) {
      fs.chownSync(tmp, previous.uid, previous.gid);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
