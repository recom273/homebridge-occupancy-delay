"use strict";
/**
 * homebridge-occupancy-delay — test suite
 *
 * Run against a specific Homebridge version by setting the harness path:
 *   HB_TEST_HARNESS=../harness-v2 node test.js
 *   HB_TEST_HARNESS=../harness-v1 node test.js
 *
 * Covers:
 *   1. Construction, services, custom characteristics
 *   2. Normal operation (slave on -> occupied, off -> delay window)
 *   3. Override semantics (forces slaves occupied / open)
 *   4. Regression: the override must trigger exactly ONE occupancy check
 *   5. Backwards compatibility (overrideSwitch omitted)
 */

const path = require('path');
const assert = require('assert');

const HARNESS = process.env.HB_TEST_HARNESS || './harness-v2';
const HAP_DIR = path.resolve(__dirname, HARNESS, 'node_modules');
const isV1 = HARNESS.includes('v1');

const hap = isV1
  ? require(path.join(HAP_DIR, 'hap-nodejs'))
  : require(path.join(HAP_DIR, '@homebridge/hap-nodejs'));

const PLUGIN = path.resolve(__dirname, '..');

const registered = [];
const fakeHomebridge = {
  hap,
  registerAccessory: (plugin, name, ctor) => registered.push({ plugin, name, ctor }),
};

require(PLUGIN)(fakeHomebridge);

console.log(`=== homebridge-occupancy-delay test suite (${isV1 ? 'hap-nodejs v1' : 'hap-nodejs v2'}) ===`);
assert.strictEqual(registered.length, 1, 'expected exactly one accessory');
console.log('registered accessories:', registered.length);

const { ctor } = registered[0];
const logs = [];
const log = (...a) => logs.push(a.join(' '));

const acc = new ctor(log, {
  name: 'OccupancyDelay',
  delay: 120,
  slaveCount: 2,
  overrideSwitch: true,
});

const services = acc.getServices();
console.log('services:', services.map((s) => s.constructor.name).join(', '));
assert.strictEqual(services.length, 5, 'occupancy + information + 2 slaves + override');

const occ = acc.occupancyService;
const timeout = occ.getCharacteristic(hap.Characteristic.TimeoutDelay);
const remaining = occ.getCharacteristic(hap.Characteristic.TimeRemaining);
const occDetected = occ.getCharacteristic(hap.Characteristic.OccupancyDetected);

assert.ok(timeout && remaining, 'custom characteristics attached');
assert.strictEqual(timeout.UUID, '1100006D-0000-1000-8000-0026BB765291');
assert.strictEqual(remaining.UUID, '1000006D-0000-1000-8000-0026BB765291');
assert.strictEqual(timeout.value, 120, 'delay seeded from config');
assert.strictEqual(remaining.value, 0, 'time remaining starts at 0');

assert.ok(acc.overrideService, 'override service created');
const overrideOn = acc.overrideService.getCharacteristic(hap.Characteristic.On);
assert.strictEqual(overrideOn.value, false, 'override starts off');

const slave = (i) => acc.switchServices[i].getCharacteristic(hap.Characteristic.On);
const state = () => [slave(0).value, slave(1).value];
const DETECTED = hap.Characteristic.OccupancyDetected.OCCUPANCY_DETECTED;
const NOT_DETECTED = hap.Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED;

/*
 * The slave change handlers are bound to the original checkOccupancy at
 * construction time, so wrapping acc.checkOccupancy would not observe them.
 * Count via the plugin's own log output instead.
 */
const countChecks = () => logs.filter((l) => l.includes('checkOccupancy:')).length;
const since = (n) => countChecks() - n;

/*
 * hap-nodejs v1 resolves getValue() asynchronously, so the occupancy state
 * lands a tick after the switch change. v2 is synchronous. settle() lets the
 * same assertions run against both.
 */
const settle = () => new Promise((resolve) => setTimeout(resolve, isV1 ? 120 : 0));

// ---------------------------------------------------------------------------
// 1. Normal operation
// ---------------------------------------------------------------------------
async function main() {
slave(0).updateValue(true);
await settle();
console.log('\n[1] slave 1 ON  -> OccupancyDetected =', occDetected.value);
assert.strictEqual(occDetected.value, DETECTED, 'slave on -> occupied');

slave(0).updateValue(false);
await settle();
console.log('[2] slave 1 OFF -> OccupancyDetected =', occDetected.value, '(persists through the delay window)');
assert.strictEqual(occDetected.value, DETECTED, 'occupancy persists through the delay window');

// ---------------------------------------------------------------------------
// 2. Override forces the slaves occupied
// ---------------------------------------------------------------------------
slave(1).updateValue(false);
await settle();
let n = countChecks();
overrideOn.updateValue(true);
await settle();
console.log('[3] override ON -> slaves =', state(), '| OccupancyDetected =', occDetected.value);
assert.deepStrictEqual(state(), [true, true], 'override ON forces every slave ON (occupied)');
assert.strictEqual(occDetected.value, DETECTED, 'override confirms occupancy');

// ---------------------------------------------------------------------------
// 3. REGRESSION: no duplicate occupancy checks
//
// Before the fix, _forceSlaves() wrote to each slave, each write fired that
// slave's change handler -> checkOccupancy(), so one override toggle produced
// 4 occupancy checks (2 slaves + 1 explicit + the override handler).
//
// After the fix the override owns those writes, so the slave handlers stay
// quiet:
//   - override ON  -> 0 checks (it sets occupancy detected explicitly)
//   - override OFF -> 1 check  (this is the one that starts the delay)
// ---------------------------------------------------------------------------
console.log('[4] regression: override ON triggered', since(n), 'occupancy check(s) (expected 0)');
assert.strictEqual(since(n), 0, 'override ON must not trigger a redundant occupancy check');

n = countChecks();
overrideOn.updateValue(false);
await settle();
console.log('[5] override OFF -> slaves =', state(), '| occupancy checks =', since(n), '(expected 1)');
assert.deepStrictEqual(state(), [false, false], 'override OFF returns every slave to open');
assert.strictEqual(since(n), 1, 'override OFF must trigger exactly ONE occupancy check');

// ---------------------------------------------------------------------------
// 4. A manual slave change still triggers exactly one check
// ---------------------------------------------------------------------------
n = countChecks();
slave(0).updateValue(true);
await settle();
console.log('[6] manual slave change -> occupancy checks =', since(n), '(expected 1)');
assert.strictEqual(since(n), 1, 'a manual slave change must trigger exactly one occupancy check');

// ---------------------------------------------------------------------------
// 5. External attempt to clear a slave while the override is on
// ---------------------------------------------------------------------------
overrideOn.updateValue(true);
await settle();
n = countChecks();
slave(0).updateValue(false);
await settle();
console.log('[7] external clear during override -> slaves =', state(), '| occupancy checks =', since(n));
assert.deepStrictEqual(state(), [true, true], 'override holds the slaves occupied');
assert.ok(since(n) <= 1, 're-assertion must not storm checkOccupancy, got ' + since(n));

// ---------------------------------------------------------------------------
// 6. Occupancy clears once the delay expires
// ---------------------------------------------------------------------------
const accShort = new ctor(log, { name: 'Short', delay: 1, slaveCount: 1, overrideSwitch: true });
const occShort = accShort.occupancyService.getCharacteristic(hap.Characteristic.OccupancyDetected);
const ovShort = accShort.overrideService.getCharacteristic(hap.Characteristic.On);

ovShort.updateValue(true);
await settle();
console.log('\n[8] short-delay instance: override ON -> slaves =', [accShort.switchServices[0].getCharacteristic(hap.Characteristic.On).value]);
assert.strictEqual(occShort.value, DETECTED);

await new Promise((r) => setTimeout(r, 200));
ovShort.updateValue(false);
await settle();
console.log('[9] override OFF -> OccupancyDetected =', occShort.value, '(still occupied during the 1s delay)');
assert.strictEqual(occShort.value, DETECTED);

await new Promise((r) => setTimeout(r, 1400));
console.log('[10] after the delay -> OccupancyDetected =', occShort.value);
assert.strictEqual(occShort.value, NOT_DETECTED, 'occupancy clears once the delay expires');

// ---------------------------------------------------------------------------
// 7. Backwards compatibility: no override switch
// ---------------------------------------------------------------------------
const acc2 = new ctor(log, { name: 'NoOverride', delay: 5, slaveCount: 1 });
console.log('\n[11] overrideSwitch omitted -> services =', acc2.getServices().length);
assert.strictEqual(acc2.getServices().length, 3, 'no override service when not enabled');
assert.strictEqual(acc2.overrideService, null, 'overrideService null when disabled');

// ---------------------------------------------------------------------------
// 8. Multiple instances coexist (config.schema.json singular: false)
// ---------------------------------------------------------------------------
const accA = new ctor(log, { name: 'Bathroom', delay: 5, slaveCount: 1, overrideSwitch: true });
const accB = new ctor(log, { name: 'Hallway', delay: 5, slaveCount: 1, overrideSwitch: true });
console.log('\n[12] two instances -> services =', accA.getServices().length, '/', accB.getServices().length);
assert.notStrictEqual(accA.occupancyService, accB.occupancyService, 'each instance has its own occupancy service');
assert.notStrictEqual(accA.occupancyService.displayName, accB.occupancyService.displayName, 'occupancy services are named per instance');
assert.strictEqual(accA.occupancyService.displayName, 'Bathroom', 'instance A keeps its own name');
assert.strictEqual(accB.occupancyService.displayName, 'Hallway', 'instance B keeps its own name');

const occA = accA.occupancyService.getCharacteristic(hap.Characteristic.OccupancyDetected);
const occB = accB.occupancyService.getCharacteristic(hap.Characteristic.OccupancyDetected);
const slaveA = (i) => accA.switchServices[i].getCharacteristic(hap.Characteristic.On);
const slaveB = (i) => accB.switchServices[i].getCharacteristic(hap.Characteristic.On);
slaveA(0).updateValue(true);
await settle();
console.log('[13] A slave ON -> A occupied =', occA.value, '| B occupied =', occB.value);
assert.strictEqual(occA.value, DETECTED, 'instance A becomes occupied');
assert.strictEqual(occB.value, NOT_DETECTED, 'instance B is unaffected by instance A');

// B must be independently controllable.
slaveB(0).updateValue(true);
await settle();
console.log('[14] B slave ON -> A occupied =', occA.value, '| B occupied =', occB.value);
assert.strictEqual(occB.value, DETECTED, 'instance B becomes occupied independently');
assert.strictEqual(occA.value, DETECTED, 'instance A stays occupied');

// B's override must not drive A's slaves.
accB.overrideService.getCharacteristic(hap.Characteristic.On).updateValue(true);
await settle();
const bSlaves = accB.switchServices.map((s) => s.getCharacteristic(hap.Characteristic.On).value);
console.log('[15] B override ON -> B slaves =', bSlaves, '| A slave =', slaveA(0).value);
assert.deepStrictEqual(bSlaves, [true], "B's override drives B's own slaves");
assert.strictEqual(slaveA(0).value, true, "B's override does not touch A's slaves");

console.log('\nALL ASSERTIONS PASSED');
process.exit(0);
}

main().catch((err) => {
  console.error('\nTEST FAILED:', err.message);
  process.exit(1);
});
