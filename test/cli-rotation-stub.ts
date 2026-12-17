/**
 * Preloaded with `node --import` by test/cli.test.ts, so the real `homebridge-generac status` runs against a token
 * endpoint that rotates refresh tokens and an account without devices, and never touches the network.
 */
import { API_BASE, FakeFetch, json, RotatingAuth0 } from './helpers.js';

const fetcher = new FakeFetch().on(`${API_BASE}/Apparatus/list`, () => json([]));
new RotatingAuth0().install(fetcher);
