"use strict";

/**
 * homebridge-occupancy-delay
 *
 * Occupancy sensor linked to one or more switches, with a built-in
 * "not-unoccupied" delay.
 *
 * Forked from archanglmr/homebridge-occupancy-delay to support
 * Homebridge v2.x / HAP-NodeJS v1.x, where `Characteristic` became an
 * ES class and must be instantiated with `new`.
 *
 * v2 notes:
 *  - Custom characteristics are declared as ES subclasses of
 *    `Characteristic`, not via `Characteristic.call(this, ...)` + inherits().
 *  - `Service.addCharacteristic()` accepts a constructor and coerces it.
 *  - `Characteristic` instances are created with
 *    `new Characteristic(displayName, UUID, props)`.
 */

var Service, Characteristic, Formats, Perms, Units;

module.exports = function (homebridge) {
  Service = homebridge.hap.Service;
  Characteristic = homebridge.hap.Characteristic;

  /*
   * HAP-NodeJS v2 moved Formats/Perms/Units off the Characteristic class and
   * onto the top-level hap namespace. Resolve them either way so this plugin
   * works on Homebridge v1.x and v2.x.
   */
  Formats = Characteristic.Formats || homebridge.hap.Formats;
  Perms = Characteristic.Perms || homebridge.hap.Perms;
  Units = Characteristic.Units || homebridge.hap.Units;

  /*
   * HAP-NodeJS v2 renamed the read/write permissions:
   *   v1: Perms.READ / Perms.WRITE
   *   v2: Perms.PAIRED_READ / Perms.PAIRED_WRITE
   * Fall back to the v1 names when the v2 ones are absent.
   */
  const PERM_READ = Perms.PAIRED_READ ?? Perms.READ;
  const PERM_WRITE = Perms.PAIRED_WRITE ?? Perms.WRITE;
  const PERM_NOTIFY = Perms.NOTIFY;

  /**
   * Characteristic "Time Remaining"
   */
  class TimeRemaining extends Characteristic {
    constructor() {
      super('Time Remaining', '1000006D-0000-1000-8000-0026BB765291', {
        format: Formats.UINT64,
        unit: Units.SECONDS,
        maxValue: 3600,
        minValue: 0,
        minStep: 1,
        perms: [PERM_READ, PERM_NOTIFY],
      });
      this.value = this.getDefaultValue();
    }
  }
  TimeRemaining.UUID = '1000006D-0000-1000-8000-0026BB765291';

  /**
   * Characteristic "Timeout Delay"
   */
  class TimeoutDelay extends Characteristic {
    constructor() {
      super('Timeout Delay', '1100006D-0000-1000-8000-0026BB765291', {
        format: Formats.UINT64,
        unit: Units.SECONDS,
        maxValue: 3600,
        minValue: 0,
        minStep: 1,
        perms: [PERM_READ, PERM_WRITE, PERM_NOTIFY],
      });
      this.value = this.getDefaultValue();
    }
  }
  TimeoutDelay.UUID = '1100006D-0000-1000-8000-0026BB765291';

  /**
   * Expose the custom characteristics on the Characteristic namespace so
   * they can be looked up by name, as v1 plugins did.
   */
  Characteristic.TimeRemaining = TimeRemaining;
  Characteristic.TimeoutDelay = TimeoutDelay;

  homebridge.registerAccessory(
    'homebridge-occupancy-delay-v2',
    'OccupancyDelay',
    OccupancyDelay,
  );
};

/**
 * This accessory publishes an Occupancy Sensor as well as 1 or more slave
 * Switches to control the status of the sensor. If any of the slaves are on
 * then this sensor registers as "Occupancy Detected" ("Occupied"). When all
 * slaves are turned off this will remain "Occupied" for as long as the
 * specified delay.
 *
 * Config:
 *
 * name: The name of this Occupancy Sensor and its slave switches. If there
 *      are more than one slave they will become "name 1", "name 2", etc.
 * slaveCount (optional): Will create 1 slave Switch with the same name as the
 *      Occupancy Sensor by default. Change this if you need more than 1 Switch
 *      to control the sensor.
 * delay: If set to less than 1 there will be no delay when all Switches are
 *      turned to off. Specify a number in seconds and the sensor will wait
 *      that long after all switches have been turned off to become
 *      "Un-occupied". If any slave Switch is turned on the counter will clear
 *      and start over once all Switches are off again.
 * overrideSwitch (optional): When true, an additional "Override" Switch is
 *      created alongside the slave Switches. Turning it on forces every slave
 *      Switch on (occupied) and confirms occupancy. Turning it off forces every
 *      slave Switch off (open); the normal delay logic then applies.
 */
class OccupancyDelay {
  constructor(log, config) {
    this.log = log;
    this.name = config.name || 'OccupancyDelay';
    this.slaveCount = Math.max(1, config.slaveCount || 1);
    this.delay = Math.min(
      3600,
      Math.max(0, parseInt(config.delay, 10) || 0),
    );

    this._timer = null;
    this._timer_started = null;
    this._timer_delay = 0;
    this._interval = null;
    this._interval_last_value = 0;
    this._last_occupied_state = false;

    /* Optional override switch: drives the slave switches into (and out of)
     * the occupied state. */
    this.overrideEnabled = config.overrideSwitch === true;
    this._override_on = false;
    this.overrideService = null;

    /* True while the override is writing to the slave switches, so their
     * change handlers can ignore those writes. */
    this._forcing = false;

    this.switchServices = [];
    this.occupancyService = new Service.OccupancySensor(this.name);

    this.occupancyService.addCharacteristic(Characteristic.TimeoutDelay);
    this.occupancyService.setCharacteristic(
      Characteristic.TimeoutDelay,
      this.delay,
    );
    this.occupancyService
      .getCharacteristic(Characteristic.TimeoutDelay)
      .on('change', (event) => {
        this.log('Setting delay to:', event.newValue);
        this.delay = event.newValue;
      });

    this.occupancyService.addCharacteristic(Characteristic.TimeRemaining);
    this.occupancyService.setCharacteristic(Characteristic.TimeRemaining, 0);

    /* Make the slave Switches */
    if (1 === this.slaveCount) {
      this.log('Making a single slave switch');
      this.switchServices.push(this._createSwitch());
    } else {
      this.log('Making ' + this.slaveCount + ' slave switches');
      for (let i = 0, c = this.slaveCount; i < c; i += 1) {
        this.switchServices.push(this._createSwitch(i + 1));
      }
    }

    /* Make the optional Override Switch */
    if (this.overrideEnabled) {
      this.log('Making override switch');
      this.overrideService = this._createOverrideSwitch();
    }
  }

  /**
   * Internal helper to create the "Override" Switch. Turning it on forces
   * every slave Switch on (occupied); turning it off forces every slave
   * Switch off (open), at which point the normal delay logic applies.
   *
   * @returns {Service.Switch|*}
   * @private
   */
  _createOverrideSwitch() {
    const displayName = this.name + ' Override';
    this.log('Create Switch: ' + displayName);

    const sw = new Service.Switch(displayName, 'Override');
    sw.setCharacteristic(Characteristic.On, false);
    sw.getCharacteristic(Characteristic.On).on('change', (event) => {
      this._override_on = !!event.newValue;
      this.log('Override switched ' + (this._override_on ? 'ON' : 'OFF'));

      this._forceSlaves(this._override_on);
    });

    return sw;
  }

  /**
   * Forces every slave Switch to the given state. While the override is on
   * the slave switches are driven by it rather than by the user or by other
   * automations.
   *
   * @param {boolean} on
   * @private
   */
  _forceSlaves(on) {
    this.log('Forcing slave switches ' + (on ? 'ON (occupied)' : 'OFF (open)'));

    /*
     * Writing to a slave Switch fires that slave's own change handler, which
     * would call checkOccupancy() once per slave. Suppress those calls while
     * we are driving the slaves ourselves, otherwise a single override toggle
     * triggers the occupancy check several times over.
     */
    this._forcing = true;

    for (let i = 0, c = this.slaveCount; i < c; i += 1) {
      const onCharacteristic = this.switchServices[i].getCharacteristic(
        Characteristic.On,
      );

      if (onCharacteristic.value !== on) {
        onCharacteristic.updateValue(on);
      }
    }

    this._forcing = false;

    if (on) {
      /* Confirm occupancy and cancel any running countdown. */
      this.stop();
      this.setOccupancyDetected();
    } else {
      /* All slaves are now open, so the normal delay logic applies. */
      this.checkOccupancy();
    }
  }

  /**
   * Starts the countdown timer.
   */
  start() {
    this.stop();
    this._timer_started = new Date().getTime();
    this.log('Timer started:', this.delay);
    if (this.delay) {
      this._timer = setTimeout(
        this.setOccupancyNotDetected.bind(this),
        this.delay * 1000,
      );
      this._timer_delay = this.delay;
      this._interval = setInterval(() => {
        const elapsed = (new Date().getTime() - this._timer_started) / 1000;
        const newValue = Math.round(this._timer_delay - elapsed);

        if (newValue !== this._interval_last_value) {
          this.occupancyService.setCharacteristic(
            Characteristic.TimeRemaining,
            newValue,
          );
          this._interval_last_value = newValue;
        }
      }, 250);
    } else {
      /* occupancy no longer detected */
      this.setOccupancyNotDetected();
    }
  }

  /**
   * Stops the countdown timer
   */
  stop() {
    if (this._timer) {
      this.log('Timer stopped');
      clearTimeout(this._timer);
      clearInterval(this._interval);
      this._timer = null;
      this._timer_started = null;
      this._timer_delay = null;
      this._interval = null;
    }
  }

  setOccupancyDetected() {
    this._last_occupied_state = true;
    this.occupancyService.setCharacteristic(
      Characteristic.OccupancyDetected,
      Characteristic.OccupancyDetected.OCCUPANCY_DETECTED,
    );
    if (this.delay) {
      this.occupancyService.setCharacteristic(
        Characteristic.TimeRemaining,
        this.delay,
      );
    }
  }

  setOccupancyNotDetected() {
    this._last_occupied_state = false;
    this.stop();
    this.occupancyService.setCharacteristic(
      Characteristic.OccupancyDetected,
      Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED,
    );
    if (this.delay) {
      this.occupancyService.setCharacteristic(Characteristic.TimeRemaining, 0);
    }
  }

  /**
   * Checks all the slave Switches to see if any of them are on. If so this
   * Occupancy Sensor will remain "Occupied". This is used as a callback when
   * the "On" state changes on any of the slave Switches.
   */
  checkOccupancy() {
    let occupied = 0;
    let remaining = this.slaveCount;

    /* callback for when all the switches values have been returned */
    const return_occupancy = (occupied) => {
      if (occupied) {
        if (this._last_occupied_state === !!occupied) {
          this.stop();
        } else {
          this.setOccupancyDetected();
        }
      } else if (null === this._timer) {
        this.start();
      }

      this.log('checkOccupancy: ' + occupied);
    };

    /*
      callback when we check a switches value. keeps track of the switches
      returned value and decides when to finish the function
    */
    const set_value = (value) => {
      remaining -= 1;
      if (value) {
        occupied += 1;
      }

      if (!remaining) {
        return_occupancy(occupied);
      }
    };

    /* look at all the slave switches "on" characteristic and return to callback */
    for (let i = 0; i < this.slaveCount; i += 1) {
      /*
       * HAP-NodeJS v2 removed the callback form of getValue(); the current
       * value is exposed on the .value property instead. Support both.
       */
      const onCharacteristic = this.switchServices[i].getCharacteristic(
        Characteristic.On,
      );

      if (typeof onCharacteristic.getValue === 'function') {
        onCharacteristic.getValue(function (err, value) {
          if (!err) {
            set_value(value);
          }
        });
      } else {
        set_value(onCharacteristic.value);
      }
    }
  }

  /**
   * Homebridge function to return all the Services associated with this
   * Accessory.
   */
  getServices() {
    const informationService = new Service.AccessoryInformation()
      .setCharacteristic(Characteristic.Manufacturer, 'github.com/archanglmr')
      .setCharacteristic(Characteristic.Model, '1.0.2')
      .setCharacteristic(Characteristic.SerialNumber, '20171019');

    return [
      this.occupancyService,
      informationService,
      ...this.switchServices,
      ...(this.overrideService ? [this.overrideService] : []),
    ];
  }

  /**
   * Internal helper function to create a new "Switch" that is tied to the
   * status of this Occupancy Sensor.
   *
   * @param name
   * @returns {Service.Switch|*}
   * @private
   */
  _createSwitch(name) {
    let displayName = (name || '').toString();
    let sw;

    if (displayName.length) {
      displayName = this.name + ' ' + displayName;
    } else {
      displayName = this.name;
    }

    this.log('Create Switch: ' + displayName);
    sw = new Service.Switch(displayName, name);
    sw.setCharacteristic(Characteristic.On, false);
    sw.getCharacteristic(Characteristic.On).on('change', (event) => {
      /* Writes made by the override itself must not trigger the occupancy
       * check; the override already handles it once, after all slaves have
       * been updated. */
      if (this._forcing) {
        this.log('Slave switch changed by the override, ignoring');
        return;
      }

      /* While the override is engaged it owns the slave switches: any attempt
       * to turn them off (from the Home app or another automation) is undone
       * so the slaves stay in the occupied state until the override is
       * released. */
      if (this._override_on && event.newValue !== true) {
        this.log('Slave switch changed while override is on, re-asserting');
        this._forceSlaves(true);
        return;
      }

      this.checkOccupancy();
    });

    return sw;
  }
}
