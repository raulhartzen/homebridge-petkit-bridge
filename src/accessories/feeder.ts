import { PlatformAccessory } from 'homebridge';
import { PetkitBridgePlatform } from '../platform';
import { BridgeDevice, FeedAmounts } from '../bridgeClient';

/** Plugin config key that sets each request field. */
const CONFIG_KEY_FOR: Record<keyof FeedAmounts, string> = {
  amount: 'feedAmount',
  amount1: 'feedAmountHopper1',
  amount2: 'feedAmountHopper2',
};

/** "amount1=5, amount2=3" for log lines. */
function describeAmounts(amounts: FeedAmounts): string {
  return Object.entries(amounts)
    .map(([key, value]) => `${key}=${value}`)
    .join(', ');
}

/**
 * Feeder -> a stateless Switch: turning it on dispenses one feed and the
 * switch flips back off after a moment (HomeKit has no native "button
 * you can trigger from automations", the momentary switch is the
 * conventional pattern).
 */
export class FeederAccessory {
  private mealSensor?: import('homebridge').Service;
  private mealResetTimer?: NodeJS.Timeout;

  constructor(
    private readonly platform: PetkitBridgePlatform,
    private readonly accessory: PlatformAccessory,
  ) {
    const { Service, Characteristic } = platform;
    const device = accessory.context.device;

    accessory
      .getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'PetKit (via petkit-bridge)')
      .setCharacteristic(Characteristic.Model, String(device.type ?? 'feeder'))
      .setCharacteristic(Characteristic.SerialNumber, String(device.id));

    const feedName = platform.feedName;
    // Look up by stable subtype ('feed'), never by display name: the name
    // is configurable and must be free to change between restarts.
    const feedSwitch =
      accessory.getServiceById(Service.Switch, 'feed') ||
      accessory.getService('Feed') ||  // legacy pre-0.3.0 cached accessories
      accessory.addService(Service.Switch, feedName, 'feed');
    feedSwitch.setCharacteristic(Characteristic.Name, feedName);
    feedSwitch.addOptionalCharacteristic(Characteristic.ConfiguredName);
    feedSwitch.setCharacteristic(Characteristic.ConfiguredName, feedName);

    // Optional per-feeder "Meal" motion sensor, fired by the events
    // poller when an eat session is reported.
    if (platform.enableMealSensors) {
      const mealName = platform.mealSensorName;
      const meal =
        accessory.getServiceById(Service.MotionSensor, 'meal') ||
        accessory.addService(Service.MotionSensor, mealName, 'meal');
      meal.setCharacteristic(Characteristic.Name, mealName);
      meal.addOptionalCharacteristic(Characteristic.ConfiguredName);
      meal.setCharacteristic(Characteristic.ConfiguredName, mealName);
      this.mealSensor = meal;
    } else {
      const stale = accessory.getServiceById(Service.MotionSensor, 'meal');
      if (stale) {
        accessory.removeService(stale);
      }
    }

    feedSwitch
      .getCharacteristic(Characteristic.On)
      .onGet(() => false)
      .onSet(async (value) => {
        if (!value) {
          return;
        }
        try {
          await this.dispense(accessory, device);
        } finally {
          // Flip the momentary switch back off shortly after.
          setTimeout(() => {
            feedSwitch.updateCharacteristic(Characteristic.On, false);
          }, 1000);
        }
      });
  }

  /**
   * Dispenses food. Single-hopper feeders get `amount` = feedAmount.
   * Dual-hopper feeders (flagged by petkit-bridge 1.6.0+) get `amount1` =
   * feedAmountHopper1 and `amount2` = feedAmountHopper2, each left out when
   * set to 0. If the bridge rejects an amount, its error lists the model's
   * valid values (e.g. d4h accepts only 10, 20, 30, 40 or 50): each invalid
   * amount is replaced with the smallest valid one and the request is
   * retried once.
   */
  private async dispense(
    accessory: PlatformAccessory,
    device: BridgeDevice,
  ): Promise<void> {
    const amounts = this.feedAmounts(device);
    if (Object.keys(amounts).length === 0) {
      this.platform.log.error(
        '[%s] feed skipped: "feedAmountHopper1" and "feedAmountHopper2" are both 0. ' +
          'Set at least one of them in the plugin config.',
        accessory.displayName,
      );
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
    try {
      await this.platform.client.feed(device.id, amounts);
      this.platform.log.info(
        '[%s] feed dispensed (%s)',
        accessory.displayName,
        describeAmounts(amounts),
      );
      return;
    } catch (err) {
      const message = String(err);
      if (amounts.amount !== undefined && message.includes('dual hopper feeder')) {
        // Bridge older than 1.6.0: it doesn't flag dual-hopper feeders in
        // /devices and can't dispense on them, so a retry can't help.
        this.platform.log.error(
          '[%s] feed failed: this feeder has two hoppers, which needs ' +
            'petkit-bridge 1.6.0 or later. Bridge response: %s',
          accessory.displayName,
          message,
        );
        throw new this.platform.api.hap.HapStatusError(
          this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
        );
      }
      const retry = this.retryAmounts(amounts, message);
      if (retry === undefined) {
        this.platform.log.error(
          '[%s] feed failed: %s',
          accessory.displayName,
          message,
        );
        throw new this.platform.api.hap.HapStatusError(
          this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
        );
      }
      this.platform.log.warn(
        '[%s] %s rejected by the bridge; retrying with %s. ' +
          'Set %s to %s in the plugin config to silence this.',
        accessory.displayName,
        describeAmounts(amounts),
        describeAmounts(retry.amounts),
        retry.configKeys.map((key) => `"${key}"`).join(' and '),
        retry.configKeys.length > 1 ? 'valid values' : 'a valid value',
      );
      try {
        await this.platform.client.feed(device.id, retry.amounts);
        this.platform.log.info(
          '[%s] feed dispensed (%s)',
          accessory.displayName,
          describeAmounts(retry.amounts),
        );
      } catch (err2) {
        this.platform.log.error(
          '[%s] feed retry failed: %s',
          accessory.displayName,
          String(err2),
        );
        throw new this.platform.api.hap.HapStatusError(
          this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
        );
      }
    }
  }

  /** Request body for this feeder, from the plugin config. */
  private feedAmounts(device: BridgeDevice): FeedAmounts {
    if (device.dual_hopper === true) {
      const amounts: FeedAmounts = {};
      if (this.platform.feedAmountHopper1 > 0) {
        amounts.amount1 = this.platform.feedAmountHopper1;
      }
      if (this.platform.feedAmountHopper2 > 0) {
        amounts.amount2 = this.platform.feedAmountHopper2;
      }
      return amounts;
    }
    return { amount: this.platform.feedAmount };
  }

  /**
   * Builds the retry body: every amount the model doesn't accept is
   * replaced with the smallest valid value. Returns undefined when the
   * error carries no valid values or no amount needs changing (the
   * rejection had another cause, so retrying would fail the same way).
   */
  private retryAmounts(
    amounts: FeedAmounts,
    message: string,
  ): { amounts: FeedAmounts; configKeys: string[] } | undefined {
    const valid = this.extractValidAmounts(message);
    if (valid === undefined) {
      return undefined;
    }
    const smallest = Math.min(...valid);
    const retry: FeedAmounts = { ...amounts };
    const configKeys: string[] = [];
    for (const key of Object.keys(retry) as Array<keyof FeedAmounts>) {
      const value = retry[key];
      if (value !== undefined && value > 0 && !valid.includes(value)) {
        retry[key] = smallest;
        configKeys.push(CONFIG_KEY_FOR[key]);
      }
    }
    return configKeys.length ? { amounts: retry, configKeys } : undefined;
  }

  /**
   * Pulls the valid amounts out of a bridge error such as
   * {"error": "...", "valid_values": [10, 20, 30]}. Zero is left out: it is
   * never a useful amount to dispense.
   */
  private extractValidAmounts(message: string): number[] | undefined {
    const m = message.match(/valid_values"?\s*:\s*\[([\d,\s]+)\]/);
    if (!m) {
      return undefined;
    }
    const values = m[1]
      .split(',')
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n) && n > 0);
    return values.length ? values : undefined;
  }

  /** Fires the Meal sensor (no-op when disabled). */
  triggerMeal(detail: string): void {
    if (!this.mealSensor) {
      return;
    }
    const { Characteristic } = this.platform;
    this.platform.log.info('[%s] meal: %s', this.accessory.displayName, detail);
    this.mealSensor.updateCharacteristic(Characteristic.MotionDetected, true);
    if (this.mealResetTimer) {
      clearTimeout(this.mealResetTimer);
    }
    this.mealResetTimer = setTimeout(() => {
      this.mealSensor!.updateCharacteristic(Characteristic.MotionDetected, false);
    }, this.platform.motionResetSeconds * 1000);
  }
}
