import test from 'node:test';
import assert from 'node:assert/strict';
import { isWithinDailyWindow } from '../utils/timeWindow.js';

test('daily entry pause blocks only the selected recurring time window', () => {
  assert.equal(isWithinDailyWindow('14:00', '14:00', '15:00'), true);
  assert.equal(isWithinDailyWindow('14:59', '14:00', '15:00'), true);
  assert.equal(isWithinDailyWindow('15:00', '14:00', '15:00'), false);
  assert.equal(isWithinDailyWindow('13:59', '14:00', '15:00'), false);
});

test('daily entry pause supports a window crossing midnight', () => {
  assert.equal(isWithinDailyWindow('23:00', '22:00', '06:00'), true);
  assert.equal(isWithinDailyWindow('05:59', '22:00', '06:00'), true);
  assert.equal(isWithinDailyWindow('06:00', '22:00', '06:00'), false);
  assert.equal(isWithinDailyWindow('12:00', null, null), false);
});
