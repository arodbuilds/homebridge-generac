import type { PlatformAccessory, Service } from 'homebridge';
import type { TankState } from './model.js';
import type { GeneracPlatform } from './platform.js';
import { noResponse } from './reachability.js';

const LOW_FUEL = 'Low Fuel';

/**
 * One propane tank monitor as a HomeKit accessory (SPEC section 7).
 *
 *   Low Fuel   contact OPEN while the tank is at or below its Mobile Link threshold
 *   Battery    tank level as the battery level, plus the low-battery flag
 *
 * HomeKit has no tank level service. The Battery service shows the percentage but cannot trigger an automation,
 * which is what the contact sensor is for.
 */
export class TankAccessory {
  private readonly lowFuel: Service;
  private readonly battery: Service;
  private state: TankState | null = null;
  /** The last level Mobile Link reported, kept while a payload carries none. */
  private level: number | null = null;
  private low = false;
  /** False once the state is too old to pass on as current; the next good answer makes it true again. */
  private reachable = false;
  private displayName: string;

  constructor(
    private readonly platform: GeneracPlatform,
    readonly accessory: PlatformAccessory,
    initial: TankState,
    displayName: string,
  ) {
    const { Service, Characteristic } = platform.api.hap;
    this.displayName = accessory.displayName;

    accessory
      .getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Generac')
      .setCharacteristic(Characteristic.Model, initial.model)
      .setCharacteristic(Characteristic.SerialNumber, initial.serial)
      .setCharacteristic(Characteristic.FirmwareRevision, platform.firmware);

    const name = `${this.displayName} ${LOW_FUEL}`;
    this.lowFuel =
      accessory.getServiceById(Service.ContactSensor, 'low-fuel') ?? accessory.addService(Service.ContactSensor, name, 'low-fuel');
    this.lowFuel.setCharacteristic(Characteristic.Name, name);
    if (!this.lowFuel.testCharacteristic(Characteristic.ConfiguredName)) {
      this.lowFuel.addOptionalCharacteristic(Characteristic.ConfiguredName);
    }
    if (!this.lowFuel.getCharacteristic(Characteristic.ConfiguredName).value) {
      this.lowFuel.setCharacteristic(Characteristic.ConfiguredName, name);
    }
    this.lowFuel.addOptionalCharacteristic(Characteristic.StatusActive);
    this.lowFuel.getCharacteristic(Characteristic.ContactSensorState).onGet(() => this.whenCurrent(() => this.contactState()));

    this.battery =
      accessory.getService(Service.Battery) ?? accessory.addService(Service.Battery, `${this.displayName} Fuel`);
    this.battery.setCharacteristic(Characteristic.ChargingState, Characteristic.ChargingState.NOT_CHARGEABLE);
    // A restored accessory keeps its cached level and low flag until a payload carries a level.
    this.low = this.battery.getCharacteristic(Characteristic.StatusLowBattery).value === Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW;
    this.battery.getCharacteristic(Characteristic.BatteryLevel).onGet(() => this.whenCurrent(() => this.batteryLevel()));
    this.battery.getCharacteristic(Characteristic.StatusLowBattery).onGet(() => this.whenCurrent(() => this.lowBattery()));

    this.setDisplayName(displayName);
    this.update(initial);
  }

  /** Same rules as a generator's: a name given in the Home app sticks. Returns true when anything changed. */
  setDisplayName(name: string): boolean {
    if (name === this.displayName) {
      return false;
    }
    const { Characteristic } = this.platform.api.hap;
    const oldName = `${this.displayName} ${LOW_FUEL}`;
    const newName = `${name} ${LOW_FUEL}`;
    this.displayName = name;
    this.accessory.displayName = name;
    this.lowFuel.updateCharacteristic(Characteristic.Name, newName);
    const configured = this.lowFuel.getCharacteristic(Characteristic.ConfiguredName).value;
    if (!configured || configured === oldName) {
      this.lowFuel.updateCharacteristic(Characteristic.ConfiguredName, newName);
    }
    this.battery.updateCharacteristic(Characteristic.Name, `${name} Fuel`);
    return true;
  }

  /** The value while the state is current, else No Response. */
  private whenCurrent<T>(value: () => T): T {
    if (!this.reachable) {
      throw noResponse(this.platform.api);
    }
    return value();
  }

  private batteryLevel(): number {
    const { Characteristic } = this.platform.api.hap;
    return this.level ?? Number(this.battery.getCharacteristic(Characteristic.BatteryLevel).value ?? 0);
  }

  private contactState(): number {
    const { ContactSensorState } = this.platform.api.hap.Characteristic;
    return this.low ? ContactSensorState.CONTACT_NOT_DETECTED : ContactSensorState.CONTACT_DETECTED;
  }

  private lowBattery(): number {
    const { StatusLowBattery } = this.platform.api.hap.Characteristic;
    return this.low ? StatusLowBattery.BATTERY_LEVEL_LOW : StatusLowBattery.BATTERY_LEVEL_NORMAL;
  }

  /** Push a fresh state into HomeKit. */
  update(next: TankState): void {
    const { Characteristic } = this.platform.api.hap;
    const prev = this.state;
    this.state = next;
    this.reachable = true;
    if (next.fuelPercent !== null) {
      this.level = Math.round(next.fuelPercent);
      this.low = next.low;
    }

    this.battery.updateCharacteristic(Characteristic.BatteryLevel, this.batteryLevel());
    this.battery.updateCharacteristic(Characteristic.StatusLowBattery, this.lowBattery());
    this.lowFuel.updateCharacteristic(Characteristic.ContactSensorState, this.contactState());
    this.lowFuel.updateCharacteristic(Characteristic.StatusActive, next.connected && next.fuelPercent !== null);

    if (!prev || prev.fuelPercent !== next.fuelPercent || prev.low !== next.low || prev.connected !== next.connected) {
      const fuel = next.fuelPercent === null ? 'unknown' : `${next.fuelPercent}%`;
      this.platform.log.info(`${this.displayName}: fuel=${fuel}${next.low ? ' low' : ''} connected=${next.connected}`);
    }
  }

  /** The last state pushed to HomeKit. */
  get current(): TankState | null {
    return this.state;
  }

  /** The last state is no longer current: the sensors answer No Response until the next good answer. */
  markUnreachable(): void {
    this.reachable = false;
    this.lowFuel.updateCharacteristic(this.platform.api.hap.Characteristic.StatusActive, false);
  }
}
