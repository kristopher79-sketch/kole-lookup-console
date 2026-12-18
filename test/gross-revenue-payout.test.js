'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Load only the report functions, without starting Express or contacting Graph.
const source = fs.readFileSync(require.resolve('../server'), 'utf8');
const report = vm.createContext({
  cachedDateFormatters: new Map(),
  getEasternParts: () => ({ year: 2026, month: 12 }),
  formatEasternTimestamp: () => '12/31/2026'
});
const names = [
  'getCachedDateFormatter', 'normalizeText', 'getChoiceValue', 'normalizeTruckKey',
  'parseBoolean', 'isOrderEditSettled', 'getNumberValue', 'parseContractNumber',
  'parsePaperworkSubmittedTimestamp', 'getEasternComparableFromDateParts',
  'formatIsoDateParts', 'formatDisplayDateParts', 'getPayrollDatePartsFromCutoff', 'addDaysToDateParts',
  'getBidReportItemSourceList', 'getMonthName', 'getShortMonthName', 'getUtcYearMonth',
  'getElapsedMonthCountForReportYear', 'safeAverage', 'formatShortDate',
  'getGrossRevenueFieldSelect', 'getGrossRevenueLoadFieldSelect', 'getGrossRevenueSettlementDate',
  'getGrossRevenuePayout', 'getGrossRevenueReportItem', 'buildGrossRevenueTotalsResponse'
];
vm.runInContext(names.map((name) => {
  const start = source.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf('\n}', start) + 2);
}).join('\n'), report);

const live = { label: 'Bid Listing', listId: 'live', year: 'Current' };
const archive = { label: 'Bid Listing Archive 2026', listId: 'archive', year: '2026' };

test('gross revenue selects pay and paperwork on both sources without widening the projection', () => {
  for (const list of [live, archive]) {
    const fields = report.getGrossRevenueLoadFieldSelect(list).split(',');
    for (const field of [
      'Processed', 'FinalSettleSent', 'PpwrkSubmitted', 'PpwrkSubmittedTime',
      'NetPayabletoDriver', 'EstimatedDriverPay', 'LinehaulDriverPay',
      'FuelSurchargeDriverPay', 'TarpingDriverPay', 'AdditionalDriverPay'
    ]) assert.ok(fields.includes(field), field);
    assert.equal(fields.includes('AdminFee'), list === live);
  }
  assert.doesNotMatch(report.getGrossRevenueFieldSelect(), /Pay|Ppwrk/);
});

test('paperwork through Thursday noon Eastern settles the next Wednesday, including across DST and year end', () => {
  for (const [date, time, expected] of [
    ['2026-03-05T00:00:00Z', '11:59 AM', '2026-03-11'],
    ['12/17/2026', '12:00 PM', '2026-12-23'],
    ['12/17/26', '12:00:01 PM', '2026-12-30'],
    ['2026-12-18', '08:00', '2026-12-30'],
    ['2026-12-23', '23:59:59', '2026-12-30'],
    ['2026-12-24', '12:01', '2027-01-06'],
    ['2026-12-31', '12:00 AM', '2027-01-06'],
    ['2026-12-31', '', ''], ['', '10:00', ''], ['2026-02-30', '10:00', ''],
    ['2026-12-31', '25:00', '']
  ]) {
    assert.equal(report.getGrossRevenueSettlementDate({
      PpwrkSubmitted: date, PpwrkSubmittedTime: time
    }), expected, date + ' ' + time);
  }
});

test('net overrides components and estimates, preserving zero and signed adjustments', () => {
  const fields = {
    FinalSettleSent: 'Yes', NetPayabletoDriver: 0, EstimatedDriverPay: 980,
    LinehaulDriverPay: '$1,024.50', FuelSurchargeDriverPay: 0,
    TarpingDriverPay: ' ', AdditionalDriverPay: -30
  };
  assert.deepEqual({ ...report.getGrossRevenuePayout(fields) }, {
    processed: true, linehaul: 1024.5, fuelSurcharge: 0, tarping: null, additional: -30,
    amount: 0, basis: 'net', settlementDate: ''
  });
  const subtotal = report.getGrossRevenuePayout({ ...fields, NetPayabletoDriver: null });
  assert.equal(subtotal.amount, 994.5);
  assert.equal(subtotal.basis, 'components');
  const pending = report.getGrossRevenuePayout({ ...fields, FinalSettleSent: false });
  assert.equal(pending.amount, 980);
  assert.equal(pending.basis, 'estimate');
  assert.equal(report.getGrossRevenuePayout({}).amount, null);
});

test('a January settlement stays with its December pickup, with revenue and order source unchanged', () => {
  const fields = {
    Status: 'Won', Truck_x0020_Number: '0001', Pickup_x0020_Offer_x0020_Date: '2026-12-15',
    Quoted_x0020_Total: 1200, Permits_x002f_Escort_x0020_Fees_: 100, Processed: true,
    PpwrkSubmitted: '2026-12-28', PpwrkSubmittedTime: '09:45', NetPayabletoDriver: 800
  };
  const items = [
    { id: '1', fields, KoleSourceList: archive },
    { id: '2', fields: { ...fields, Status: 'TONU', Processed: false } },
    { id: '3', fields: { ...fields, Status: 'Lost' } }
  ];
  const result = report.buildGrossRevenueTotalsResponse(items, live, 2026);
  const truck = result.trucks[0];
  assert.equal(truck.monthTotals[12], 2200);
  assert.equal(truck.monthLoadCounts[12], 2);
  assert.equal(truck.loads[0].SourceListId, 'archive');
  assert.equal(truck.loads[0].DriverPayout.settlementDate, '2027-01-06');
  assert.equal(truck.loads[0].DriverPayout.basis, 'net');
  assert.equal(truck.loads[1].DriverPayout.settlementDate, '2027-01-06');
  assert.equal(truck.loads[1].DriverPayout.basis, 'estimate');
  const projection = report.buildGrossRevenueTotalsResponse(items, live, 2026, new Map(), false);
  assert.equal(projection.trucks[0].loads[0].DriverPayout, undefined);
  assert.deepEqual(projection.totals, result.totals);
});
