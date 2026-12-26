import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { captureFileName, CAPTURES_KEEP, capturesDir, pruneCaptures, writeCapture, redactTank, writeTankCapture } from '../src/captures.js';
import { loadFixture, tmpDir } from './helpers.js';

describe('captures (SPEC section 12)', () => {
  const ready = loadFixture('details-generator-ready.json');

  it('names files by ISO timestamp with dashes for colons and the status', () => {
    assert.equal(captureFileName(new Date('2026-09-19T14:06:20.123Z'), 3), '2026-09-19T14-06-20.123Z-status3.json');
    assert.equal(capturesDir('/s'), '/s/homebridge-generac/captures');
  });

  it('writes the payload atomically with mode 600 and keeps the newest ten', () => {
    const dir = path.join(tmpDir('captures'), 'captures');
    const base = Date.parse('2026-09-19T14:00:00.000Z');
    for (let i = 0; i < CAPTURES_KEEP + 2; i++) {
      const file = writeCapture(dir, { ...ready, apparatusStatus: i % 2 ? 3 : 1 }, i % 2 ? 3 : 1, new Date(base + i * 60_000));
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
    const names = fs.readdirSync(dir).sort();
    assert.equal(names.length, CAPTURES_KEEP);
    assert.equal(names[0], '2026-09-19T14-02-00.000Z-status1.json', 'the two oldest were pruned');
    assert.equal(names[names.length - 1], '2026-09-19T14-11-00.000Z-status3.json');
    assert.ok(names.every((n) => !n.endsWith('.tmp')), 'no temp files left behind');
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, names[0]), 'utf8'));
    assert.equal(parsed.apparatusId, 2053735);
  });

  it('prunes only capture-shaped names and tolerates a missing directory', () => {
    const dir = path.join(tmpDir('captures'), 'captures');
    assert.deepEqual(pruneCaptures(dir), []);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep me');
    for (let i = 0; i < 3; i++) {
      writeCapture(dir, ready, 1, new Date(Date.UTC(2026, 8, 19, 14, i)), 2);
    }
    assert.deepEqual(fs.readdirSync(dir).sort(), ['2026-09-19T14-01-00.000Z-status1.json', '2026-09-19T14-02-00.000Z-status1.json', 'notes.txt']);
  });
});

describe('tank captures (SPEC section 12)', () => {
  const secret = 'PRIVATE';
  const list = {
    apparatusId: 987654, type: 2, name: secret, serialNumber: secret, modelNumber: null, apparatusStatus: 0, isConnected: true, showWarning: false,
    localizedAddress: secret, address: { line1: secret, city: secret, postalCode: 987654 }, preferredDealerName: secret, preferredDealerPhone: 987654,
    somethingNew: secret, nested: { deeper: [secret, { latitude: 987654.5 }] },
    properties: [
      { name: 'Device', type: 3, value: { deviceId: secret, status: 'Offline', batteryLevel: 'good', deviceType: 'lte-tankutility-v2' } },
      { name: 'FuelDealerId', type: 0, value: secret },
      { name: 'FuelLevel', type: 0, value: 24 },
      { name: 'Unknown', type: 0, value: 987654 },
    ],
  };
  const fixture = loadFixture('details-tank-online.json');
  const detail = {
    ...fixture, apparatusId: 987654, name: secret, shortDeviceId: secret, address: { line1: secret }, productInfo: [{ name: 'X', value: secret, type: 0 }],
    tuProperties: fixture.tuProperties!.map((p) => (p.type === 13 || p.type === 3 ? { ...p, value: secret } : p)),
  };

  it('redacts every private and unknown value and keeps what says how the monitor is', () => {
    const out = redactTank(list, detail);
    const written = JSON.stringify(out);
    assert.equal(written.includes(secret), false);
    assert.equal(written.includes('987654'), false);
    const l = out.list as typeof list;
    assert.deepEqual(l.properties[0].value, { deviceId: 'REDACTED', status: 'Offline', batteryLevel: 'good', deviceType: 'lte-tankutility-v2' });
    assert.equal(l.properties[2].value, 24);
    assert.equal(l.isConnected, true);
    assert.equal(l.modelNumber, null);
    const d = out.details as typeof detail;
    const byType = (type: number) => d.tuProperties.find((p) => p.type === type)?.value;
    assert.deepEqual([byType(9), byType(7), byType(11), byType(17)], [24, '30', '2026-12-01T12:00:00Z', 'good']);
    assert.equal(byType(13), 'REDACTED');
  });

  it('writes mode 600, keeps its own newest and leaves generator captures alone', () => {
    const dir = path.join(tmpDir('captures'), 'captures');
    writeCapture(dir, fixture, 1, new Date('2026-12-01T00:00:00Z'), 1);
    for (let i = 1; i <= 3; i++) {
      writeTankCapture(dir, list, detail, i % 2 === 0, new Date(`2026-12-01T00:00:0${i}Z`), 2);
    }
    assert.deepEqual(fs.readdirSync(dir).sort(), [
      '2026-12-01T00-00-00.000Z-status1.json', '2026-12-01T00-00-02.000Z-tank-online.json', '2026-12-01T00-00-03.000Z-tank-offline.json',
    ]);
    assert.equal(fs.statSync(path.join(dir, '2026-12-01T00-00-03.000Z-tank-offline.json')).mode & 0o777, 0o600);
  });
});
