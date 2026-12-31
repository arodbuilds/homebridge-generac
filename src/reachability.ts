import type { API, Service } from 'homebridge';

/** What a getter throws while the value it would return is not known to be current: the Home app shows No Response (SPEC section 7). */
export function noResponse(api: API): Error {
  return new api.hap.HapStatusError(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
}

/**
 * Makes a restored accessory answer No Response until the first good answer from Mobile Link. Homebridge restores the
 * values of the previous run, and without this a restart during an outage would show them as current. The accessory
 * classes replace these getters as soon as there is a state to show.
 */
export function holdUntilFirstAnswer(api: API, services: Service[]): void {
  const { Service, Characteristic } = api.hap;
  const unknown = (): never => {
    throw noResponse(api);
  };
  for (const svc of services) {
    if (svc.UUID === Service.ContactSensor.UUID) {
      svc.getCharacteristic(Characteristic.ContactSensorState).onGet(unknown);
      if (svc.testCharacteristic(Characteristic.StatusFault)) {
        svc.getCharacteristic(Characteristic.StatusFault).onGet(unknown);
      }
      svc.updateCharacteristic(Characteristic.StatusActive, false);
    } else if (svc.UUID === Service.Battery.UUID) {
      svc.getCharacteristic(Characteristic.BatteryLevel).onGet(unknown);
      svc.getCharacteristic(Characteristic.StatusLowBattery).onGet(unknown);
    }
  }
}
