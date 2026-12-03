import test from 'node:test';
import assert from 'node:assert/strict';
import { filterRecordsForExport } from '../src/lib/recordsFilters.js';

const rows = [
  { _id: 'a', purchasedAt: '2026-12-02T19:00:00.000Z', grams: 7.5 },
  { _id: 'b', purchasedAt: '2026-12-03T08:00:00.000Z', grams: 9.25 },
  { _id: 'c', purchasedAt: '2026-12-02T18:59:59.000Z', grams: 10.5 },
];

test('Today PDF contains only the selected Pakistan calendar date', () => {
  const result = filterRecordsForExport(rows, { period: 'today', today: '2026-12-03' });
  assert.deepEqual(result.map((row) => row._id), ['a', 'b']);
});

test('Custom PDF date and gram filters are applied together', () => {
  const result = filterRecordsForExport(rows, {
    period: 'custom',
    from: '2026-12-03',
    to: '2026-12-03',
    minGrams: '8',
    maxGrams: '10',
  });
  assert.deepEqual(result.map((row) => row._id), ['b']);
});

test('All dates leaves the date range open but still applies gram limits', () => {
  const result = filterRecordsForExport(rows, { period: 'all', minGrams: '9', maxGrams: '11' });
  assert.deepEqual(result.map((row) => row._id), ['b', 'c']);
});
