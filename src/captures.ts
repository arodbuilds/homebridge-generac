/**
 * Debug captures (SPEC section 12): the raw details payload on every status change or new lastExerciseAt,
 * so a real Exercising payload can become the second fixture. Written atomically; the newest ten are kept.
 * The payload is the API's own JSON and never carries a token (tokens live in headers, never in bodies).
 *
 * A tank monitor gets a capture when its connection changes, redacted (`redactTank`), so it can be shared as it is.
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './files.js';
import { dataDir } from './settings.js';
import type { RawApparatus, RawApparatusDetail } from './types.js';

export const CAPTURES_KEEP = 10;

export function capturesDir(storagePath: string): string {
  return path.join(dataDir(storagePath), 'captures');
}

/** `{ISO timestamp with colons replaced by dashes}-status{n}.json`, which also sorts chronologically by name. */
export function captureFileName(now: Date, status: number): string {
  return `${now.toISOString().replace(/:/g, '-')}-status${status}.json`;
}

const CAPTURE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-status\d+\.json$/;

const TANK_CAPTURE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-tank-(?:online|offline)\.json$/;

/** Removes every capture matching `pattern` beyond the newest `keep`. Returns the file names removed. */
export function pruneCaptures(dir: string, keep = CAPTURES_KEEP, pattern = CAPTURE_PATTERN): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => pattern.test(n));
  } catch {
    return [];
  }
  names.sort();
  const stale = names.slice(0, Math.max(0, names.length - keep));
  for (const name of stale) {
    fs.rmSync(path.join(dir, name), { force: true });
  }
  return stale;
}

/** Writes one capture and prunes. Returns the file written. */
export function writeCapture(dir: string, detail: RawApparatusDetail, status: number, now: Date, keep = CAPTURES_KEEP): string {
  const file = path.join(dir, captureFileName(now, status));
  writeFileAtomic(file, JSON.stringify(detail, null, 2) + '\n', 0o600);
  pruneCaptures(dir, keep);
  return file;
}

/** Text a tank capture keeps, by key: what says how the monitor is. All other text is redacted, so an unknown field cannot leak. */
const SAFE_TEXT_KEYS = new Set([
  'status', 'statusLabel', 'statusText', 'deviceType', 'networkType', 'batteryLevel', 'signalStrength', 'lastSeen', 'connectionTimestamp', 'timestamp',
]);
/** Properties whose value a tank capture keeps: by name in the list summary, by numeric type in `tuProperties` (SPEC section 6). */
const SAFE_LIST_PROPERTIES = new Set(['FuelType', 'Orientation', 'Capacity', 'LastReading', 'FuelLevel']);
const SAFE_TANK_PROPERTIES = new Set([0, 1, 2, 7, 9, 11, 17, 18, 19, 20]);
/** Numbers that identify the account, the device or the place. */
const PRIVATE_NUMBER_KEY = /id$|number$|phone|code$|^lat|^lon|^lng/i;

export const REDACTED = 'REDACTED';

function redact(value: unknown, key: string): unknown {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return PRIVATE_NUMBER_KEY.test(key) ? REDACTED : value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => redact(v, key));
  }
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]));
  }
  return SAFE_TEXT_KEYS.has(key) ? value : REDACTED;
}

/** Property entries keep their name and type; a plain value stays only when `safe` says so. */
function redactProperties(props: Array<{ name: string; type: number; value: unknown }> | undefined, safe: (name: string, type: number) => boolean): unknown {
  return props?.map(({ name, type, value }) => {
    const plain = value === null || typeof value !== 'object';
    return { name, type, value: plain && safe(name, type) ? value : plain && value !== null ? REDACTED : redact(value, '') };
  });
}

/** Both payloads of a tank monitor without names, addresses, ids, dealers or anything else not known to be safe. */
export function redactTank(list: RawApparatus, detail: RawApparatusDetail): { list: unknown; details: unknown } {
  const byName = (name: string): boolean => SAFE_LIST_PROPERTIES.has(name);
  return {
    list: { ...(redact(list, '') as object), properties: redactProperties(list.properties, byName) },
    details: {
      ...(redact(detail, '') as object),
      properties: redactProperties(detail.properties, byName),
      tuProperties: redactProperties(detail.tuProperties, (_name, type) => SAFE_TANK_PROPERTIES.has(type)),
      productInfo: redactProperties(detail.productInfo, () => false),
    },
  };
}

/** Writes one redacted tank capture and prunes the tank captures. Generator captures are counted separately. Returns the file written. */
export function writeTankCapture(dir: string, list: RawApparatus, detail: RawApparatusDetail, connected: boolean, now: Date, keep = CAPTURES_KEEP): string {
  const file = path.join(dir, `${now.toISOString().replace(/:/g, '-')}-tank-${connected ? 'online' : 'offline'}.json`);
  writeFileAtomic(file, JSON.stringify(redactTank(list, detail), null, 2) + '\n', 0o600);
  pruneCaptures(dir, keep, TANK_CAPTURE_PATTERN);
  return file;
}
