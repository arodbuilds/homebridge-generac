import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ApiError, backoffMs, credentialsTokenStore, InvalidGrantError, MobileLinkClient, readCredentials, writeCredentials } from '../src/api.js';
import { API_BASE, FakeFetch, json, makeCredentials, RotatingAuth0, tmpDir, TOKEN_URL, tokenRoute } from './helpers.js';

describe('credentials on disk', () => {
  it('returns null for a missing or incomplete file', () => {
    const dir = tmpDir('creds');
    assert.equal(readCredentials(path.join(dir, 'missing.json')), null);
    const partial = path.join(dir, 'partial.json');
    fs.writeFileSync(partial, JSON.stringify({ email: 'x', refresh_token: 'rt' }));
    assert.equal(readCredentials(partial), null);
  });

  it('throws on unparseable content so the platform can warn', () => {
    const dir = tmpDir('creds');
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{not json');
    assert.throws(() => readCredentials(bad));
  });

  it('writes atomically with mode 600 in a 700 directory and reads back', () => {
    const dir = path.join(tmpDir('creds'), 'homebridge-generac');
    const file = path.join(dir, 'credentials.json');
    const creds = makeCredentials();
    writeCredentials(file, creds);
    assert.deepEqual(readCredentials(file), creds);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.deepEqual(fs.readdirSync(dir), ['credentials.json'], 'no temp file left behind');
    // Overwrite in place keeps the mode and the directory clean.
    writeCredentials(file, { ...creds, created_at: '2026-09-16T00:00:00Z' });
    assert.equal(readCredentials(file)?.created_at, '2026-09-16T00:00:00Z');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dir), ['credentials.json']);
  });
});

describe('writeCredentials as root', { skip: process.getuid?.() !== 0 }, () => {
  it('keeps the owner of the file it replaces', () => {
    const file = path.join(tmpDir('owner'), 'credentials.json');
    writeCredentials(file, makeCredentials());
    fs.chownSync(file, 1000, 1000);
    writeCredentials(file, makeCredentials());
    const { uid, gid } = fs.statSync(file);
    assert.deepEqual([uid, gid], [1000, 1000]);
  });
});

describe('MobileLinkClient', () => {
  let fetcher: FakeFetch;
  const realNow = Date.now;
  afterEach(() => {
    fetcher?.restore();
    Date.now = realNow;
  });

  const listRoute = (f: FakeFetch, body: unknown = [{ apparatusId: 1, type: 0, name: 'G' }]) => f.on(`${API_BASE}/Apparatus/list`, () => json(body));

  it('sends Bearer (never DPoP) to the API and a DPoP proof only to the token endpoint', async () => {
    fetcher = new FakeFetch();
    tokenRoute(fetcher);
    listRoute(fetcher);
    const client = MobileLinkClient.fromCredentials(makeCredentials());
    const list = await client.listApparatus();
    assert.equal(list.length, 1);

    const [token] = fetcher.callsTo(TOKEN_URL);
    assert.ok(token.headers.dpop);
    assert.equal('authorization' in token.headers, false);

    const [api] = fetcher.callsTo(`${API_BASE}/Apparatus/list`);
    assert.equal(api.headers.authorization, 'Bearer access-0');
    assert.equal('dpop' in api.headers, false);
    assert.equal(api.headers.accept, 'application/json');
  });

  it('caches the access token until 120 s before expiry', async () => {
    fetcher = new FakeFetch();
    tokenRoute(fetcher, { expiresIn: 7200 });
    listRoute(fetcher);
    const client = MobileLinkClient.fromCredentials(makeCredentials());
    const t0 = realNow();
    Date.now = () => t0;

    await client.listApparatus();
    await client.listApparatus();
    assert.equal(fetcher.callsTo(TOKEN_URL).length, 1);

    // 7200 s lifetime, 120 s skew: at 7079 s the token is still good, at 7081 s it is not.
    Date.now = () => t0 + 7079 * 1000;
    await client.listApparatus();
    assert.equal(fetcher.callsTo(TOKEN_URL).length, 1);

    Date.now = () => t0 + 7081 * 1000;
    await client.listApparatus();
    assert.equal(fetcher.callsTo(TOKEN_URL).length, 2);
    assert.equal(fetcher.callsTo(`${API_BASE}/Apparatus/list`).at(-1)?.headers.authorization, 'Bearer access-1');
  });

  it('concurrent calls share one refresh', async () => {
    fetcher = new FakeFetch();
    tokenRoute(fetcher, { delayMs: 20 });
    listRoute(fetcher);
    fetcher.on(`${API_BASE}/Apparatus/details/`, () => json({ apparatusId: 1 }));
    const client = MobileLinkClient.fromCredentials(makeCredentials());
    await Promise.all([client.listApparatus(), client.apparatusDetails(1), client.listApparatus()]);
    assert.equal(fetcher.callsTo(TOKEN_URL).length, 1);
  });

  it('a 401 clears the token so the next call refreshes', async () => {
    fetcher = new FakeFetch();
    tokenRoute(fetcher);
    let calls = 0;
    fetcher.on(`${API_BASE}/Apparatus/list`, () => (++calls === 2 ? new Response('', { status: 401 }) : json([])));
    const client = MobileLinkClient.fromCredentials(makeCredentials());
    await client.listApparatus();
    await assert.rejects(client.listApparatus(), (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 401);
      assert.equal(err.endpoint, '/Apparatus/list');
      return true;
    });
    assert.equal(fetcher.callsTo(TOKEN_URL).length, 1);
    await client.listApparatus();
    assert.equal(fetcher.callsTo(TOKEN_URL).length, 2);
  });

  it('propagates invalid_grant from the refresh', async () => {
    fetcher = new FakeFetch().on(TOKEN_URL, () => json({ error: 'invalid_grant', error_description: 'Unknown or invalid refresh token.' }, 403));
    listRoute(fetcher);
    const client = MobileLinkClient.fromCredentials(makeCredentials());
    await assert.rejects(client.listApparatus(), InvalidGrantError);
    assert.equal(fetcher.callsTo(`${API_BASE}/Apparatus/list`).length, 0);
  });

  it('details: 204 is null, 500 is an ApiError with the status, non-JSON is an ApiError', async () => {
    fetcher = new FakeFetch();
    tokenRoute(fetcher);
    fetcher
      .on(`${API_BASE}/Apparatus/details/204`, () => new Response(null, { status: 204 }))
      .on(`${API_BASE}/Apparatus/details/500`, () => new Response('Internal Server Error', { status: 500 }))
      .on(`${API_BASE}/Apparatus/details/777`, () => new Response('<html>', { status: 200 }));
    const client = MobileLinkClient.fromCredentials(makeCredentials());
    assert.equal(await client.apparatusDetails(204), null);
    await assert.rejects(client.apparatusDetails(500), (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 500);
      assert.equal(err.endpoint, '/Apparatus/details/500');
      return true;
    });
    await assert.rejects(client.apparatusDetails(777), /non-JSON/);
  });

  it('gives up on an answer that never comes, and every request carries a limit', async () => {
    fetcher = new FakeFetch();
    tokenRoute(fetcher);
    fetcher.on(`${API_BASE}/Apparatus/list`, (call) => new Promise<Response>((_resolve, reject) => {
      const signal = call.init.signal!;
      signal.addEventListener('abort', () => reject(signal.reason as Error));
    }));
    // The limit's own timer does not keep the process alive.
    const alive = setTimeout(() => undefined, 5000);
    try {
      const client = MobileLinkClient.fromCredentials(makeCredentials(), { requestTimeoutMs: 20 });
      await assert.rejects(client.listApparatus(), /GET \/Apparatus\/list: no answer within 0 s/);
    } finally {
      clearTimeout(alive);
    }
    assert.equal(fetcher.calls.length, 2);
    assert.ok(fetcher.calls.every((c) => c.init.signal instanceof AbortSignal));
  });

  it('list must be an array', async () => {
    fetcher = new FakeFetch();
    tokenRoute(fetcher);
    listRoute(fetcher, { unexpected: true });
    await assert.rejects(MobileLinkClient.fromCredentials(makeCredentials()).listApparatus(), /expected an array/);
  });
});

describe('refresh token rotation (SPEC section 4.2)', () => {
  let fetcher: FakeFetch;
  const realNow = Date.now;
  afterEach(() => {
    fetcher?.restore();
    Date.now = realNow;
  });

  /** A credentials file, a rotating token endpoint and a clock that a test moves past each access token. */
  function setup() {
    fetcher = new FakeFetch();
    const auth0 = new RotatingAuth0();
    auth0.install(fetcher);
    fetcher.on(`${API_BASE}/Apparatus/list`, () => json([]));
    const file = path.join(tmpDir('rotate'), 'credentials.json');
    const creds = makeCredentials();
    writeCredentials(file, creds);
    let clock = realNow();
    Date.now = () => clock;
    const errors: Error[] = [];
    const logged: string[] = [];
    const open = (c = readCredentials(file)!) =>
      MobileLinkClient.fromCredentials(c, {
        store: credentialsTokenStore(file, c),
        onSaveFailed: (err) => errors.push(err),
        log: (step, msg) => logged.push(`${step} ${msg}`),
      });
    return { auth0, file, creds, errors, logged, open, expire: () => (clock += 7200 * 1000) };
  }

  it('spends each refresh token once and saves the replacement, keeping the rest of the file', async () => {
    const t = setup();
    const client = t.open();
    for (let i = 0; i < 4; i++) {
      await client.listApparatus();
      t.expire();
    }
    assert.deepEqual(t.auth0.spent, ['refresh-token-value', 'rotated-1', 'rotated-2', 'rotated-3']);
    assert.deepEqual(readCredentials(t.file), { ...t.creds, refresh_token: 'rotated-4' }, 'email, key and created_at unchanged');
    assert.equal(fs.statSync(t.file).mode & 0o777, 0o600);
    assert.ok(t.logged.includes('token Mobile Link replaced the refresh token'));
    assert.equal(t.logged.some((l) => /rotated-|refresh-token-value/.test(l)), false, 'no token value in the log');
  });

  it('survives a restart: a new client carries on from the file', async () => {
    const t = setup();
    await t.open().listApparatus();
    await t.open().listApparatus();
    await t.open().listApparatus();
    assert.equal(t.auth0.revoked, false);
  });

  it('picks up a token another process rotated in the meantime', async () => {
    const t = setup();
    const platform = t.open();
    await platform.listApparatus();
    await t.open().listApparatus(); // `homebridge-generac status`
    t.expire();
    await platform.listApparatus();
    assert.equal(t.auth0.revoked, false);
  });

  it('does not write when the server does not rotate', async () => {
    const t = setup();
    tokenRoute(fetcher);
    const before = fs.statSync(t.file).ino;
    await t.open().listApparatus();
    assert.equal(fs.statSync(t.file).ino, before);
  });

  it('never overwrites a newer sign-in, and never recreates a removed file', async () => {
    const t = setup();
    const client = t.open();
    await client.listApparatus();
    const newer = makeCredentials({ refresh_token: 'newer', created_at: '2026-12-17T00:00:00Z' });
    writeCredentials(t.file, newer);
    t.expire();
    await client.listApparatus();
    assert.deepEqual(readCredentials(t.file), newer);

    fs.rmSync(t.file);
    t.expire();
    await client.listApparatus();
    assert.equal(fs.existsSync(t.file), false);
    assert.deepEqual(t.errors, []);
  });

  it('keeps working when the save fails, reports it, and saves on a later request without spending a stale token', async () => {
    const t = setup();
    const real = credentialsTokenStore(t.file, t.creds);
    let broken = true;
    const client = MobileLinkClient.fromCredentials(t.creds, {
      store: {
        read: real.read,
        save: (token) => {
          if (broken) {
            throw new Error('ENOSPC');
          }
          real.save(token);
        },
      },
      onSaveFailed: (err) => t.errors.push(err),
    });
    await client.listApparatus();
    t.expire();
    await client.listApparatus();
    assert.equal(t.auth0.revoked, false, 'the stale token on disk was not used');
    assert.equal(readCredentials(t.file)!.refresh_token, 'refresh-token-value');
    assert.ok(t.errors.length > 0);

    broken = false;
    await client.listApparatus();
    assert.equal(t.auth0.spent.length, 2, 'saved without another refresh');
    assert.equal(readCredentials(t.file)!.refresh_token, t.auth0.valid);
  });

  it('writes through a symlinked credentials file', async () => {
    const t = setup();
    const link = path.join(tmpDir('link'), 'credentials.json');
    fs.symlinkSync(t.file, link);
    const client = MobileLinkClient.fromCredentials(t.creds, { store: credentialsTokenStore(link, t.creds) });
    await client.listApparatus();
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(readCredentials(t.file)!.refresh_token, 'rotated-1');
  });
});

describe('backoffMs', () => {
  it('starts at the base with 20 percent jitter, doubles, and caps', () => {
    for (let i = 0; i < 50; i++) {
      const first = backoffMs(1, 90_000, 1_800_000);
      assert.ok(first >= 72_000 && first <= 108_000, `first ${first}`);
      const second = backoffMs(2, 90_000, 1_800_000);
      assert.ok(second >= 144_000 && second <= 216_000, `second ${second}`);
      assert.ok(backoffMs(20, 90_000, 1_800_000) <= 1_800_000);
      assert.ok(backoffMs(0, 90_000, 1_800_000) <= 108_000);
    }
  });
});
