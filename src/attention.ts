import type { PlatformAccessory, Service } from 'homebridge';
import type { GeneracPlatform } from './platform.js';

export const ATTENTION_NAME = 'Generac Attention Needed';

/** After a start, the sensor never turns on earlier than this, so home hubs have time to reconnect (SPEC section 7). */
export const ATTENTION_MIN_HOLD_MS = 2 * 60 * 1000;
/** ... nor earlier than this after the first HomeKit controller subscribes, so it has read "not detected" first. */
export const ATTENTION_SETTLE_MS = 10 * 1000;
/** ... and it stops waiting for a subscriber after this. */
export const ATTENTION_MAX_HOLD_MS = 10 * 60 * 1000;

/**
 * Optional platform-level OccupancySensor (SPEC section 7). Occupancy is
 * detected while the plugin is in Reconnect needed, so a HomeKit automation or
 * notification can tell the user to sign in again.
 *
 * Automations run on a change, and HAP sends a change only to controllers that
 * are connected and subscribed. The first poll runs before Homebridge has even
 * published the bridge, so a sign-out found on start is held back: the sensor
 * reads "not detected" until a controller has had the chance to see that, then
 * turns on.
 */
export class AttentionAccessory {
  private readonly sensor: Service;
  private readonly startedAt = Date.now();
  private needed = false;
  private holdTimer: NodeJS.Timeout | null = null;
  private subscribed = false;

  constructor(
    private readonly platform: GeneracPlatform,
    readonly accessory: PlatformAccessory,
  ) {
    const { Service, Characteristic } = platform.api.hap;
    accessory
      .getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Generac for Homebridge')
      .setCharacteristic(Characteristic.Model, 'Attention needed')
      .setCharacteristic(Characteristic.SerialNumber, 'attention')
      .setCharacteristic(Characteristic.FirmwareRevision, platform.firmware);

    this.sensor = accessory.getService(Service.OccupancySensor) ?? accessory.addService(Service.OccupancySensor, ATTENTION_NAME);
    this.sensor.setCharacteristic(Characteristic.Name, ATTENTION_NAME);
    const occupancy = this.sensor.getCharacteristic(Characteristic.OccupancyDetected);
    occupancy.onGet(() => this.value());
    occupancy.on('subscribe' as Parameters<typeof occupancy.on>[0], () => this.onSubscribed());
    this.hold(ATTENTION_MAX_HOLD_MS);
    this.publish();
  }

  private value(): number {
    const { Characteristic } = this.platform.api.hap;
    return this.needed && !this.holdTimer ? Characteristic.OccupancyDetected.OCCUPANCY_DETECTED : Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED;
  }

  private publish(): void {
    this.sensor.updateCharacteristic(this.platform.api.hap.Characteristic.OccupancyDetected, this.value());
  }

  set(needed: boolean): void {
    this.needed = needed;
    this.publish();
  }

  /** Ends the hold early once a controller listens. Only the first subscription since the start counts. */
  private onSubscribed(): void {
    if (!this.holdTimer || this.subscribed) {
      return;
    }
    this.subscribed = true;
    const remaining = this.startedAt + ATTENTION_MIN_HOLD_MS - Date.now();
    this.hold(Math.max(ATTENTION_SETTLE_MS, remaining));
  }

  private hold(ms: number): void {
    this.dispose();
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      this.publish();
    }, ms);
    this.holdTimer.unref();
  }

  dispose(): void {
    if (this.holdTimer) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
  }
}
