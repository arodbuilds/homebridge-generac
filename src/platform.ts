import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { API, DynamicPlatformPlugin, Logger, PlatformAccessory, PlatformConfig } from 'homebridge';
import { GeneratorAccessory } from './accessory.js';
import { ApiError, backoffMs, credentialsTokenStore, InvalidGrantError, MobileLinkClient, readCredentials } from './api.js';
import { ATTENTION_NAME, AttentionAccessory } from './attention.js';
import { capturesDir, writeCapture, writeTankCapture } from './captures.js';
import { ExerciseTracker, inWatchWindow, msUntilWatchWindow, parseHHMM } from './exercise.js';
import { isActive, toGeneratorState, toTankState, type GeneratorState } from './model.js';
import {
  credentialCandidates,
  dataDir,
  displayNameFor,
  firmwareVersion,
  PLATFORM_NAME,
  PLUGIN_NAME,
  pluginVersion,
  RESET_MARKER,
  resolveConfig,
  statePath,
  type GeneracConfig,
  type ResolvedConfig,
} from './settings.js';
import { holdUntilFirstAnswer } from './reachability.js';
import {
  buildStateFile,
  readStateFile,
  toGeneratorSnapshot,
  toTankSnapshot,
  writeStateFile,
  type AccountSnapshot,
  type AccountState,
  type GeneratorSnapshot,
  type OtherDevice,
} from './state.js';
import { TankAccessory } from './tank.js';
import { DEVICE_TYPE, DEVICE_TYPE_LABEL, type RawApparatus, type StoredCredentials } from './types.js';

/** How often the credentials file is re-read (SPEC section 4.4): for a sign-in while there is no working client, and for a Disconnect while there is one. */
export const CREDENTIAL_CHECK_MS = 60 * 1000;
/** Retry interval after `invalid_grant` (SPEC section 4.3). */
export const RECONNECT_RETRY_MS = 60 * 60 * 1000;
/** Backoff cap for other poll failures (SPEC section 8). */
export const BACKOFF_MAX_MS = 30 * 60 * 1000;

/** After this many failures in a row, of the whole poll or of one device, the last values no longer count as current (SPEC section 8). */
export const UNREACHABLE_AFTER = 3;
/** A device is removed only when this many good lists in a row ... */
export const REMOVE_AFTER_LISTS = 3;
/** ... over at least this long leave it out: a wrong answer must not cost the user rooms and automations. */
export const REMOVE_AFTER_MS = 24 * 60 * 60 * 1000;

interface LoadedCredentials {
  file: string;
  signature: string;
  email: string;
}

function sha256(value: unknown): string {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

export class GeneracPlatform implements DynamicPlatformPlugin {
  readonly config: ResolvedConfig;
  readonly version = pluginVersion();
  /** What the accessories report as FirmwareRevision (SPEC section 7). */
  readonly firmware = firmwareVersion(this.version);

  private readonly storagePath: string;
  private readonly credentialsPath: string | undefined;
  private readonly attentionUuid: string;

  private readonly cached = new Map<string, PlatformAccessory>();
  private readonly generators = new Map<number, GeneratorAccessory>();
  private readonly tanks = new Map<number, TankAccessory>();
  /** When each tank's details were last read. Cleared when the tanks are marked unreachable. */
  private readonly tankReadAt = new Map<number, number>();
  /** Polls in a row that brought no data for a device, by accessory UUID: its details failed, or the list left it out. */
  private readonly deviceFailures = new Map<string, number>();
  /** Devices the last good lists left out, by accessory UUID. */
  private readonly missing = new Map<string, { lists: number; since: number }>();
  /** Exercise detection per generator (SPEC section 7), seeded from state.json on start. */
  private readonly trackers = new Map<number, ExerciseTracker>();
  private readonly holdTimers = new Map<number, NodeJS.Timeout>();
  /** `lastExerciseAt` per generator as state.json held it on start; a missing entry means first run for that unit. */
  private readonly persistedExercise = new Map<number, string | null>();
  private others = new Map<number, OtherDevice>();
  private attention: AttentionAccessory | null = null;

  private client: MobileLinkClient | null = null;
  private credentials: LoadedCredentials | null = null;
  /** Hash of a saved key that could not be used, so the same file is reported once and not tried again. */
  private damagedKey: string | null = null;
  private accountState: AccountState = 'not_connected';
  private lastChecked: string | undefined;
  private reconnectLogged = false;

  private pollTimer: NodeJS.Timeout | null = null;
  private credentialTimer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private failures = 0;
  private stopped = false;

  /** Delay of the most recently scheduled poll in milliseconds, for the debug log and tests. */
  nextPollMs: number | null = null;

  /** The clock, replaceable by tests (the hold timer and the watch window read it). */
  now: () => number = Date.now;

  constructor(
    readonly log: Logger,
    rawConfig: PlatformConfig,
    readonly api: API,
  ) {
    const raw = rawConfig as GeneracConfig;
    this.config = resolveConfig(raw);
    this.credentialsPath = raw.credentialsPath;
    this.storagePath = api.user.storagePath();
    this.attentionUuid = api.hap.uuid.generate(`${PLUGIN_NAME}:attention`);

    // No global uncaughtException handler here: that was the original plugin's
    // way of swallowing its own auth errors for the whole Homebridge process.

    api.on('didFinishLaunching', () => this.guard(this.start()));
    api.on('shutdown', () => this.shutdown());
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory);
    if (accessory.UUID !== this.attentionUuid) {
      holdUntilFirstAnswer(this.api, accessory.services);
    }
  }

  /** For work nothing awaits: an unexpected error is logged here and never reaches Homebridge as an unhandled rejection. */
  private guard(work: Promise<void>): void {
    work.catch((err: unknown) => this.log.error(`Unexpected error (${(err as Error)?.name ?? 'unknown'}). Restart Homebridge if the sensors stop updating.`));
  }

  /** Account state as the settings page sees it. */
  get account(): AccountState {
    return this.accountState;
  }

  /**
   * Runs once Homebridge has restored cached accessories. Public so tests can
   * await the first poll.
   */
  async start(): Promise<void> {
    this.applyResetMarker();
    this.setupAttention();
    this.loadPersistedExercise();
    if (this.loadCredentials()) {
      await this.poll();
    } else {
      this.writeState();
    }
    this.scheduleCredentialCheck();
  }

  shutdown(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.credentialTimer) {
      clearTimeout(this.credentialTimer);
      this.credentialTimer = null;
    }
    for (const timer of this.holdTimers.values()) {
      clearTimeout(timer);
    }
    this.holdTimers.clear();
    this.attention?.dispose();
  }

  /**
   * The settings page's Reset dialog leaves a marker (SPEC section 11.3 E, "Removes every generator and its sensors
   * from the Home app"): every cached accessory goes on this start, once, and the marker with it.
   */
  private applyResetMarker(): void {
    const marker = path.join(dataDir(this.storagePath), RESET_MARKER);
    if (!fs.existsSync(marker)) {
      return;
    }
    const accessories = [...this.cached.values()];
    if (accessories.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, accessories);
      this.cached.clear();
    }
    fs.rmSync(marker, { force: true });
    this.log.info(`Reset from the settings page: removed ${accessories.length} cached accessor${accessories.length === 1 ? 'y' : 'ies'}.`);
  }

  // ---------------------------------------------------------------------------
  // Attention needed sensor (SPEC section 7)
  // ---------------------------------------------------------------------------

  private setupAttention(): void {
    const existing = this.cached.get(this.attentionUuid);
    if (this.config.attentionSensor) {
      let acc = existing;
      if (!acc) {
        acc = new this.api.platformAccessory(ATTENTION_NAME, this.attentionUuid, this.api.hap.Categories.SENSOR);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
        this.cached.set(this.attentionUuid, acc);
        this.log.info(`Added the "${ATTENTION_NAME}" sensor`);
      }
      this.attention = new AttentionAccessory(this, acc);
      this.attention.set(this.accountState === 'reconnect_needed');
    } else if (existing) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [existing]);
      this.cached.delete(this.attentionUuid);
      this.log.info(`Removed the "${ATTENTION_NAME}" sensor (attentionSensor is off)`);
    }
  }

  // ---------------------------------------------------------------------------
  // Credentials (SPEC section 4.4)
  // ---------------------------------------------------------------------------

  private findCredentials(): { file: string; creds: StoredCredentials } | null {
    for (const file of credentialCandidates(this.storagePath, this.credentialsPath)) {
      try {
        const creds = readCredentials(file);
        if (creds) {
          return { file, creds };
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EACCES') {
          this.once(
            `eacces-${file}`,
            'warn',
            `Credentials at ${file} exist but are not readable by this user. Fix the file's permissions or sign in again as the user Homebridge runs as.`,
          );
        } else if (fs.existsSync(file)) {
          // The parser's own message can quote the file, so it stays out of the log.
          const reason = (err as NodeJS.ErrnoException).code ?? 'not a valid credentials file';
          this.once(`parse-${file}-${reason}`, 'warn', `Could not read credentials at ${file}: ${reason}`);
        }
      }
    }
    return null;
  }

  private static signatureOf(file: string, creds: StoredCredentials): string {
    if (creds.created_at) {
      return `${file}|${creds.created_at}`;
    }
    // Not the file's mtime: the plugin rewrites the file itself when Mobile Link rotates the refresh token. The key is new with every sign-in.
    return `${file}|key:${sha256(creds.dpop_private_key_pem)}`;
  }

  /**
   * Load credentials when a usable file exists and differs from what is loaded
   * (compared by `created_at`). Returns true when a new client was created.
   */
  private loadCredentials(): boolean {
    const found = this.findCredentials();
    if (!found) {
      if (!this.client) {
        const looked = credentialCandidates(this.storagePath, this.credentialsPath).join(', ');
        this.once(
          'no-credentials',
          'error',
          'No Mobile Link credentials found. Connect your account from the plugin\'s settings page, ' +
            `or run \`homebridge-generac login\` in a terminal as the user Homebridge runs as. Looked in: ${looked}`,
        );
      }
      return false;
    }
    const signature = GeneracPlatform.signatureOf(found.file, found.creds);
    if (this.credentials && this.credentials.signature === signature) {
      return false;
    }
    const keyHash = sha256(found.creds.dpop_private_key_pem);
    if (this.damagedKey === keyHash) {
      return false;
    }
    let client: MobileLinkClient;
    try {
      client = this.createClient(found.file, found.creds);
    } catch {
      this.credentialsDamaged(found.file, keyHash);
      return false;
    }
    this.client = client;
    this.damagedKey = null;
    this.credentials = { file: found.file, signature, email: found.creds.email };
    this.failures = 0;
    this.reconnectLogged = false;
    this.log.info(`Using the Mobile Link sign-in saved in ${found.file}`);
    return true;
  }

  /** Throws when the saved key is damaged. */
  private createClient(file: string, creds: StoredCredentials): MobileLinkClient {
    return MobileLinkClient.fromCredentials(creds, {
      log: (step, msg) => this.debug(`[auth] ${step}: ${msg}`),
      store: credentialsTokenStore(file, creds),
      onSaveFailed: (err) =>
        this.once(
          `save-${file}-${(err as NodeJS.ErrnoException).code ?? err.message}`,
          'warn',
          `Could not save the renewed Mobile Link sign-in to ${file}: ${err.message}. ` +
            'Updates continue, but after a restart you would have to sign in again. Check the file\'s permissions and free disk space.',
        ),
    });
  }

  /** The saved key cannot be used: only a new sign-in helps, so this is Reconnect needed (SPEC section 4.4). */
  private credentialsDamaged(file: string, keyHash: string): void {
    this.log.error(
      `The Mobile Link sign-in saved in ${file} is damaged. ` +
        'Sign in again from the plugin\'s settings page or with `homebridge-generac login`.',
    );
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.client = null;
    this.credentials = null;
    this.damagedKey = keyHash;
    this.accountState = 'reconnect_needed';
    this.markUnreachable();
    this.attention?.set(true);
    this.writeState();
  }

  private scheduleCredentialCheck(): void {
    if (this.stopped || this.credentialTimer) {
      return;
    }
    this.credentialTimer = setTimeout(() => {
      this.credentialTimer = null;
      this.guard(this.checkCredentials());
    }, CREDENTIAL_CHECK_MS);
    this.credentialTimer.unref();
  }

  /**
   * Re-read the credentials file. When a new or changed file is usable, poll
   * immediately so a sign-in takes effect without a restart; when the file the
   * client came from is gone (Disconnect), stop. Runs every 60 s. Public for tests.
   */
  async checkCredentials(): Promise<void> {
    if (this.stopped) {
      return;
    }
    try {
      if ((this.client || this.damagedKey) && !this.findCredentials()) {
        this.credentialsRemoved();
        return;
      }
      if (this.loadCredentials()) {
        if (this.pollTimer) {
          clearTimeout(this.pollTimer);
          this.pollTimer = null;
        }
        await this.poll();
      }
    } finally {
      this.scheduleCredentialCheck();
    }
  }

  /**
   * The credentials file disappeared (the settings page's Disconnect, or a hand delete): stop polling, drop the
   * client, report not_connected, mark the sensors not responding, and keep checking the file every 60 s.
   */
  private credentialsRemoved(): void {
    this.log.warn('Mobile Link credentials were removed. Polling stopped until you connect again from the settings page or with `homebridge-generac login`.');
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.client = null;
    this.credentials = null;
    this.damagedKey = null;
    this.accountState = 'not_connected';
    this.lastChecked = undefined;
    this.failures = 0;
    this.reconnectLogged = false;
    // The "no credentials found" error is for a start without a sign-in; after a deliberate Disconnect it is noise.
    this.onceKeys.add('no-credentials');
    this.markUnreachable();
    this.attention?.set(false);
    this.writeState();
  }

  // ---------------------------------------------------------------------------
  // Polling (SPEC section 8)
  // ---------------------------------------------------------------------------

  private markUnreachable(): void {
    for (const accessory of [...this.generators.values(), ...this.tanks.values()]) {
      accessory.markUnreachable();
    }
    this.tankReadAt.clear();
  }

  /** One more poll without data for a device. After three its sensors answer No Response, whatever the other devices do. */
  private deviceFailed(uuid: string): void {
    const failures = (this.deviceFailures.get(uuid) ?? 0) + 1;
    this.deviceFailures.set(uuid, failures);
    if (failures !== UNREACHABLE_AFTER) {
      return;
    }
    for (const gen of this.generators.values()) {
      if (gen.accessory.UUID === uuid) {
        gen.markUnreachable();
      }
    }
    for (const [id, tank] of this.tanks) {
      if (tank.accessory.UUID === uuid) {
        tank.markUnreachable();
        this.tankReadAt.delete(id);
      }
    }
  }

  /** Handles the devices a good list left out, and removes one only after REMOVE_AFTER_LISTS lists over REMOVE_AFTER_MS. */
  private reconcile(seen: Set<string>): void {
    for (const uuid of seen) {
      this.missing.delete(uuid);
    }
    const now = this.now();
    for (const [uuid, acc] of this.cached) {
      if (uuid === this.attentionUuid || seen.has(uuid)) {
        continue;
      }
      const gone = this.missing.get(uuid) ?? { lists: 0, since: now };
      gone.lists++;
      this.missing.set(uuid, gone);
      if (gone.lists === 1) {
        this.log.warn(`Mobile Link did not list "${acc.displayName}". It is removed from HomeKit if it stays missing for a day.`);
      }
      if (gone.lists < REMOVE_AFTER_LISTS || now - gone.since < REMOVE_AFTER_MS) {
        this.deviceFailed(uuid);
        continue;
      }
      this.log.info(`Removing "${acc.displayName}": it is no longer on the Mobile Link account`);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
      this.cached.delete(uuid);
      this.missing.delete(uuid);
      this.deviceFailures.delete(uuid);
      this.forget(uuid);
    }
  }

  /** Drops what the platform holds for a removed accessory. */
  private forget(uuid: string): void {
    for (const [id, gen] of this.generators) {
      if (gen.accessory.UUID === uuid) {
        this.generators.delete(id);
        this.trackers.delete(id);
        clearTimeout(this.holdTimers.get(id));
        this.holdTimers.delete(id);
      }
    }
    for (const [id, tank] of this.tanks) {
      if (tank.accessory.UUID === uuid) {
        this.tanks.delete(id);
        this.tankReadAt.delete(id);
      }
    }
  }

  private schedule(ms: number): void {
    if (this.stopped) {
      return;
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
    }
    this.nextPollMs = ms;
    this.pollTimer = setTimeout(() => this.guard(this.poll()), ms);
    this.pollTimer.unref();
  }

  /** One poll: /Apparatus/list, then details for each generator and tank monitor. Public for tests. */
  poll(): Promise<void> {
    if (!this.inFlight) {
      this.inFlight = this.doPoll().finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  private async doPoll(): Promise<void> {
    if (!this.client || this.stopped) {
      return;
    }
    if (!this.findCredentials()) {
      // Disconnected between two polls: never poll with a sign-in the user has removed.
      this.credentialsRemoved();
      return;
    }
    const started = Date.now();
    let anyActive = false;
    let count = 0;
    try {
      const list = await this.client.listApparatus();
      const seen = new Set<string>();
      const others = new Map<number, OtherDevice>();

      for (const raw of list) {
        const label = DEVICE_TYPE_LABEL[raw.type] ?? `type ${raw.type}`;
        if (raw.type === DEVICE_TYPE.GENERATOR) {
          const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:generator:${raw.apparatusId}`);
          seen.add(uuid);
          count++;
          const active = await this.syncGenerator(raw, uuid);
          anyActive ||= active;
          continue;
        }
        if (raw.type === DEVICE_TYPE.PROPANE_MONITOR) {
          const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:tank:${raw.apparatusId}`);
          seen.add(uuid);
          await this.syncTank(raw, uuid);
          continue;
        }
        others.set(raw.apparatusId, { type: raw.type, name: raw.name, apparatusId: raw.apparatusId });
        if (raw.type === DEVICE_TYPE.LINKED_ECOBEE) {
          this.once(
            `ecobee-${raw.apparatusId}`,
            'info',
            `Skipping ${label} "${raw.name}". It is already a native HomeKit device; Generac's details endpoint 500s on it.`,
          );
        } else {
          this.once(`unknown-${raw.apparatusId}`, 'info', `Skipping ${label} "${raw.name}".`);
        }
      }
      this.others = others;

      this.reconcile(seen);

      this.failures = 0;
      this.reconnectLogged = false;
      this.accountState = 'connected';
      this.lastChecked = new Date().toISOString();
      this.attention?.set(false);
    } catch (err) {
      if (err instanceof InvalidGrantError) {
        this.accountState = 'reconnect_needed';
        const msg =
          `Mobile Link signed this plugin out (${err.message}). ` +
          'Sign in again from the plugin\'s settings page or with `homebridge-generac login`. Retrying hourly.';
        if (this.reconnectLogged) {
          this.debug(msg);
        } else {
          this.log.error(msg);
          this.reconnectLogged = true;
        }
        this.markUnreachable();
        this.attention?.set(true);
        this.writeState();
        this.schedule(RECONNECT_RETRY_MS);
        this.scheduleCredentialCheck();
        return;
      }
      this.failures++;
      const wait = backoffMs(this.failures, this.config.pollActiveSeconds * 1000, BACKOFF_MAX_MS);
      const status = err instanceof ApiError ? ` (HTTP ${err.status})` : '';
      this.log.warn(`Poll failed${status}: ${(err as Error).message}. Retry in ${Math.round(wait / 1000)}s (failure ${this.failures}).`);
      if (this.failures >= UNREACHABLE_AFTER) {
        this.markUnreachable();
      }
      this.writeState();
      this.schedule(wait);
      return;
    }

    const intervalMs = this.nextInterval(anyActive);
    this.debug(
      `Poll finished in ${Date.now() - started} ms: ${count} generator(s), ${this.tanks.size} tank(s), ${anyActive ? 'active' : 'idle'}, ` +
        `next poll in ${Math.round(intervalMs / 1000)}s`,
    );
    this.writeState();
    this.schedule(intervalMs);
  }

  /**
   * The delay until the next poll (SPEC section 8): the active interval while any generator is active or the
   * exercise watch window is open, else the idle interval, cut short so the next poll lands when the window opens.
   */
  private nextInterval(anyActive: boolean): number {
    const active = this.config.pollActiveSeconds * 1000;
    const idle = this.config.pollIdleMinutes * 60 * 1000;
    const minutes = this.exerciseMinutes();
    if (minutes === null) {
      return anyActive ? active : idle;
    }
    const now = new Date(this.now());
    if (inWatchWindow(minutes, now)) {
      return active;
    }
    return Math.min(anyActive ? active : idle, msUntilWatchWindow(minutes, now));
  }

  /**
   * The exercise time the watch window follows, as minutes past local midnight: the `exerciseTime` setting,
   * else the first generator's Exercise Minutes from the API, else null (no window).
   */
  exerciseMinutes(): number | null {
    const configured = parseHHMM(this.config.exerciseTime);
    if (configured !== null) {
      return configured;
    }
    for (const gen of this.generators.values()) {
      const fromApi = parseHHMM(gen.current?.exerciseTimeFromApi);
      if (fromApi !== null) {
        return fromApi;
      }
    }
    return null;
  }

  /** Returns true when the generator is in an "active" state that warrants faster polling. */
  private async syncGenerator(raw: RawApparatus, uuid: string): Promise<boolean> {
    let detail;
    try {
      detail = await this.client!.apparatusDetails(raw.apparatusId);
    } catch (err) {
      // Per-apparatus tolerance: one bad details call must not stall the rest.
      this.log.warn(`Details for "${raw.name}" failed: ${(err as Error).message}`);
      this.deviceFailed(uuid);
      return false;
    }
    if (!detail) {
      this.deviceFailed(uuid);
      return false;
    }
    this.deviceFailures.delete(uuid);
    const state = toGeneratorState(detail, raw, this.config);
    const displayName = displayNameFor(this.config, raw.apparatusId, state.name);

    let gen = this.generators.get(raw.apparatusId);
    const previousStatus = gen?.current?.status;
    if (!gen) {
      let acc = this.cached.get(uuid);
      let restored = false;
      if (!acc) {
        acc = new this.api.platformAccessory(displayName, uuid);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
        this.cached.set(uuid, acc);
        this.log.info(`Added generator "${displayName}" (${state.model})`);
      } else {
        restored = true;
        this.log.info(`Restored generator "${acc.displayName}" from cache`);
      }
      const previousName = acc.displayName;
      gen = new GeneratorAccessory(this, acc, state, displayName);
      this.generators.set(raw.apparatusId, gen);
      if (restored && acc.displayName !== previousName) {
        this.api.updatePlatformAccessories([acc]);
        this.log.info(`Renamed "${previousName}" to "${displayName}"`);
      }
    } else {
      const previousName = gen.accessory.displayName;
      if (gen.setDisplayName(displayName)) {
        this.api.updatePlatformAccessories([gen.accessory]);
        this.log.info(`Renamed "${previousName}" to "${displayName}"`);
      }
      gen.update(state);
    }
    const retroactive = this.observeExercise(raw.apparatusId, gen, state);
    const statusChanged = previousStatus !== undefined && previousStatus !== state.status;
    if (this.config.debug && (statusChanged || retroactive)) {
      this.capture(gen.accessory.displayName, (dir) => writeCapture(dir, detail, state.status, new Date(this.now())));
    }
    return isActive(state);
  }

  /**
   * A tank level changes slowly, so its details are read at most once per idle interval, also while a
   * generator is active (SPEC section 8). It never makes the plugin poll faster.
   */
  private async syncTank(raw: RawApparatus, uuid: string): Promise<void> {
    const readAt = this.tankReadAt.get(raw.apparatusId);
    if (readAt !== undefined && this.now() - readAt < this.config.pollIdleMinutes * 60 * 1000) {
      return;
    }
    const startedAt = this.now();
    let detail;
    try {
      detail = await this.client!.apparatusDetails(raw.apparatusId);
    } catch (err) {
      this.log.warn(`Details for "${raw.name}" failed: ${(err as Error).message}`);
      this.deviceFailed(uuid);
      return;
    }
    if (!detail) {
      this.deviceFailed(uuid);
      return;
    }
    this.tankReadAt.set(raw.apparatusId, startedAt);
    this.deviceFailures.delete(uuid);
    const state = toTankState(detail, raw);
    const displayName = displayNameFor(this.config, raw.apparatusId, state.name);

    const tank = this.tanks.get(raw.apparatusId);
    // Also when the first look finds it offline: that payload has not been seen yet (SPEC section 16).
    if (this.config.debug && (tank?.current?.connected ?? true) !== state.connected) {
      this.capture(displayName, (dir) => writeTankCapture(dir, raw, detail, state.connected, new Date(this.now())));
    }
    if (tank) {
      const previousName = tank.accessory.displayName;
      if (tank.setDisplayName(displayName)) {
        this.api.updatePlatformAccessories([tank.accessory]);
        this.log.info(`Renamed "${previousName}" to "${displayName}"`);
      }
      tank.update(state);
      return;
    }
    const cached = this.cached.get(uuid);
    const acc = cached ?? new this.api.platformAccessory(displayName, uuid);
    const previousName = acc.displayName;
    this.tanks.set(raw.apparatusId, new TankAccessory(this, acc, state, displayName));
    if (!cached) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
      this.cached.set(uuid, acc);
      this.log.info(`Added propane tank monitor "${displayName}"`);
      return;
    }
    this.log.info(`Restored propane tank monitor "${previousName}" from cache`);
    if (previousName !== displayName) {
      this.api.updatePlatformAccessories([acc]);
      this.log.info(`Renamed "${previousName}" to "${displayName}"`);
    }
  }

  /** A debug capture of a payload (SPEC section 12). Never blocks a poll: a write failure is warned about once. */
  private capture(name: string, write: (dir: string) => string): void {
    const dir = capturesDir(this.storagePath);
    try {
      const file = write(dir);
      this.debug(`${name}: captured the details payload to ${file}`);
    } catch (err) {
      this.once(`capture-${(err as Error).message}`, 'warn', `Could not write a capture under ${dir}: ${(err as Error).message}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Exercising sensor (SPEC section 7, service 6)
  // ---------------------------------------------------------------------------

  private loadPersistedExercise(): void {
    const state = readStateFile(statePath(this.storagePath));
    for (const g of state?.generators ?? []) {
      if (typeof g.id === 'number') {
        this.persistedExercise.set(g.id, typeof g.lastExerciseAt === 'string' ? g.lastExerciseAt : null);
      }
    }
  }

  /** Feeds one poll into the generator's tracker and drives the sensor. Returns true on a retroactive detection. */
  private observeExercise(id: number, gen: GeneratorAccessory, state: GeneratorState): boolean {
    let tracker = this.trackers.get(id);
    if (!tracker) {
      tracker = new ExerciseTracker(this.persistedExercise.get(id), this.config.exerciseHoldMinutes * 60 * 1000);
      this.trackers.set(id, tracker);
    }
    const now = this.now();
    const result = tracker.observe(state.status, state.lastExerciseAt, now);
    if (result.triggered) {
      const how = result.retroactive
        ? `Mobile Link reports an exercise finished at ${state.lastExerciseAt?.toISOString() ?? 'unknown'}`
        : 'status is Exercising';
      this.log.info(`${gen.accessory.displayName}: exercise detected (${how})`);
      this.scheduleHoldExpiry(id, gen, tracker);
    }
    gen.setExercising(result.open);
    return result.retroactive;
  }

  /** Closes the sensor when the hold runs out between polls. */
  private scheduleHoldExpiry(id: number, gen: GeneratorAccessory, tracker: ExerciseTracker): void {
    const existing = this.holdTimers.get(id);
    if (existing) {
      clearTimeout(existing);
      this.holdTimers.delete(id);
    }
    const remaining = tracker.holdRemaining(this.now());
    if (remaining === null || this.stopped) {
      return;
    }
    const timer = setTimeout(() => {
      this.holdTimers.delete(id);
      gen.setExercising(tracker.isOpen(this.now()));
    }, remaining);
    timer.unref();
    this.holdTimers.set(id, timer);
  }

  /** Re-evaluates every Exercising sensor against the clock. Public for tests, which drive the clock by hand. */
  refreshExerciseSensors(): void {
    for (const [id, gen] of this.generators) {
      const tracker = this.trackers.get(id);
      if (tracker) {
        gen.setExercising(tracker.isOpen(this.now()));
      }
    }
  }

  // ---------------------------------------------------------------------------
  // State file (SPEC section 10)
  // ---------------------------------------------------------------------------

  /** The last state of every generator, for the state file and tests. */
  get generatorStates(): GeneratorState[] {
    return [...this.generators.values()].map((g) => g.current).filter((s): s is GeneratorState => s !== null);
  }

  /** The generator states as the state file carries them, with the persisted `lastExerciseAt` per unit. */
  private snapshots(): GeneratorSnapshot[] {
    const out: GeneratorSnapshot[] = [];
    for (const [id, gen] of this.generators) {
      const state = gen.current;
      if (state) {
        const tracker = this.trackers.get(id);
        out.push(toGeneratorSnapshot(state, tracker ? tracker.lastExerciseAt : (this.persistedExercise.get(id) ?? null)));
      }
    }
    return out;
  }

  private writeState(): void {
    const file = statePath(this.storagePath);
    const account: AccountSnapshot = { state: this.accountState, email: this.credentials?.email, lastChecked: this.lastChecked };
    try {
      const tanks = [...this.tanks.values()].flatMap((t) => (t.current ? [toTankSnapshot(t.current)] : []));
      writeStateFile(file, buildStateFile(account, this.snapshots(), this.others.values(), new Date(), tanks));
    } catch (err) {
      this.once(`state-${(err as Error).message}`, 'warn', `Could not write ${file}: ${(err as Error).message}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Logging (SPEC section 12)
  // ---------------------------------------------------------------------------

  /**
   * Debug lines. Sent through log.debug so Homebridge's own -D shows them;
   * with the plugin's `debug` setting on they are raised to info so they show
   * without -D, since Homebridge drops log.debug output otherwise.
   */
  private debug(msg: string): void {
    if (this.config.debug) {
      this.log.info(msg);
    } else {
      this.log.debug(msg);
    }
  }

  private readonly onceKeys = new Set<string>();
  private once(key: string, level: 'info' | 'warn' | 'error', msg: string): void {
    if (!this.onceKeys.has(key)) {
      this.onceKeys.add(key);
      this.log[level](msg);
    }
  }
}
