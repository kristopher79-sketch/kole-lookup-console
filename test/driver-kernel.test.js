'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { buildDriverKernel, createDriverKernelService, getDriverKernelValues } = require('../driver-kernel');

const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
function extract(name) {
  const start = source.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf('\n}', start) + 2);
}
const timeContext = vm.createContext({ getCachedDateFormatter: (locale, options) => new Intl.DateTimeFormat(locale, options) });
vm.runInContext(extract('formatEasternTimestampText'), timeContext);
const formatEastern = timeContext.formatEasternTimestampText;
const date = new Date('2026-05-27T18:51:29Z');
const fields = {
  TMSName: 'Synthetic Driver', Operator_x002f_TeamName: '', PIN: 'DO-NOT-EXPORT',
  DriverType: '%', SoloorTeam: 'Solo', Trucks: '0042', CellPhone1: '555-0100', CellPhone2: '',
  TrailerType: "48' Stepdeck (Solo)", BOLLetterPrefix: 'Z', EmailAddress1: 'driver@example.test',
  EmailAddress2: '', Status: 'Active'
};
function item(overrides = {}) { return { id: '20', eTag: '"v1"', fields: { ...fields, ...overrides } }; }

test('ADD exactly preserves the legacy 14-field format, blank slots, CRLF, and constructed Eastern filename', () => {
  const result = buildDriverKernel('ADD', item(), date, formatEastern);
  assert.equal(result.filename, 'DriverKernel_ADD_NEW_20260527_145129.txt');
  assert.equal(result.content, "ADD|||Synthetic Driver||%|Solo|0042|555-0100||48' Stepdeck (Solo)|Z|driver@example.test|\r\n");
  assert.equal(result.content.trimEnd().split('|').length, 14);
  assert.equal(result.content.includes(fields.PIN), false);
});

test('INACTIVATE includes the roster ID and leaves the third field blank', () => {
  const result = buildDriverKernel('INACTIVATE', item({ Status: 'Inactive', TermDate: '2026-05-29' }),
    new Date('2026-05-29T19:03:24Z'), formatEastern);
  assert.equal(result.filename, 'DriverKernel_INACTIVATE_ID20_20260529_150324.txt');
  assert.equal(result.content.split('|')[1], '20');
  assert.equal(result.content.split('|')[2], '');
});

test('filename boundaries use Eastern dates and 00 at midnight, including winter offset', () => {
  assert.equal(buildDriverKernel('ADD', item(), new Date('2026-01-01T04:59:59Z'), formatEastern).filename,
    'DriverKernel_ADD_NEW_20251231_235959.txt');
  assert.equal(buildDriverKernel('ADD', item(), new Date('2026-01-01T05:00:00Z'), formatEastern).filename,
    'DriverKernel_ADD_NEW_20260101_000000.txt');
});

test('kernel validation prevents delimiter, flow-JSON, folder-path and control-character corruption', () => {
  for (const value of ['a|b', 'a"b', 'a\\b', 'a\nb', 'a\0b', 'a'.repeat(256)]) {
    assert.throws(() => getDriverKernelValues({ ...fields, TrailerType: value }));
  }
  for (const name of ['', '..', 'path/name', 'bad:name', 'bad?', 'trailing.']) {
    assert.throws(() => getDriverKernelValues({ ...fields, TMSName: name }));
  }
  assert.throws(() => buildDriverKernel('REMOVE', item(), date, formatEastern));
  assert.throws(() => buildDriverKernel('ADD', { id: '../bad', fields }, date, formatEastern));
});

function setup() {
  const files = new Map();
  const writes = [];
  let instant = date;
  let putFailure = false;
  let lostPutResponse = false;
  let contentReadFailure = false;
  const dependencies = {
    formatEasternTimestampText: formatEastern,
    getDriveId: () => 'synthetic-drive', getRetrySecret: () => 'synthetic-server-secret',
    now: () => instant,
    graphGet: async (_token, url, _headers, responseType) => {
      if (url.includes('/root:/')) return { id: 'kernel-folder', folder: {} };
      const contentRead = url.endsWith(':/content');
      const key = contentRead ? url.slice(0, -':/content'.length) : url.split('?')[0];
      if (!files.has(key)) throw Object.assign(new Error('synthetic upstream failure'), { graphStatus: 404 });
      if (contentRead) {
        assert.equal(responseType, 'text');
        if (contentReadFailure) throw new Error('synthetic content outage');
        return files.get(key);
      }
      return { id: 'synthetic-file', file: {}, size: Buffer.byteLength(files.get(key)) };
    },
    graphPutBinary: async (_token, url, body, type, headers) => {
      assert.equal(type, 'text/plain; charset=utf-8');
      assert.equal(headers['If-None-Match'], '*');
      assert.ok(url.endsWith(':/content?@microsoft.graph.conflictBehavior=fail'));
      if (putFailure) throw new Error('synthetic write outage');
      const key = url.split(':/content?')[0];
      if (files.has(key)) throw Object.assign(new Error('synthetic conflict'), { graphStatus: 409 });
      writes.push(url);
      files.set(key, body.toString('utf8'));
      if (lostPutResponse) throw new Error('synthetic lost response');
      return { id: 'synthetic-file' };
    }
  };
  return {
    files, writes, dependencies, service: createDriverKernelService(dependencies),
    set time(value) { instant = value; }, set failPut(value) { putFailure = value; },
    set losePutResponse(value) { lostPutResponse = value; }, set failContentRead(value) { contentReadFailure = value; }
  };
}

test('delivery reuses the same file and coalesces simultaneous deliveries', async () => {
  const env = setup();
  const results = await Promise.all([env.service.send('synthetic', 'ADD', item()), env.service.send('synthetic', 'ADD', item())]);
  assert.ok(results.every((r) => r.status === 'queued'));
  assert.equal(env.writes.length, 1);
  assert.equal((await env.service.send('synthetic', 'ADD', item())).status, 'queued');
  assert.equal(env.writes.length, 1);
});

test('a filename collision does not overwrite another driver, including across an Eastern date boundary', async () => {
  const env = setup();
  env.time = new Date('2026-01-01T04:59:59Z');
  const base = 'https://graph.microsoft.com/v1.0/drives/synthetic-drive/items/kernel-folder:/';
  env.files.set(base + 'DriverKernel_ADD_NEW_20251231_235959.txt', 'another request');
  const result = await env.service.send('synthetic', 'ADD', item());
  assert.equal(result.status, 'queued');
  assert.ok(env.writes[0].includes('DriverKernel_ADD_NEW_20260101_000000.txt'));
  assert.equal(env.files.get(base + 'DriverKernel_ADD_NEW_20251231_235959.txt'), 'another request');
});

test('uncertain PUTs are reconciled without writing a second kernel', async () => {
  const env = setup(); env.losePutResponse = true;
  const result = await env.service.send('synthetic', 'ADD', item());
  assert.equal(result.status, 'queued');
  assert.equal(env.writes.length, 1);
});

test('failed delivery returns an opaque retry, survives restart and retains its original timestamp', async () => {
  const env = setup(); env.failPut = true;
  const pending = await env.service.send('synthetic', 'ADD', item());
  assert.equal(pending.status, 'pending');
  assert.ok(pending.retryToken);
  assert.equal(pending.retryToken.includes(fields.TMSName), false);
  assert.equal(JSON.stringify(pending).includes('synthetic write outage'), false);
  env.failPut = false; env.time = new Date('2026-05-28T20:00:00Z');
  const restarted = createDriverKernelService(env.dependencies);
  const result = await restarted.retry('synthetic', pending.retryToken, item());
  assert.equal(result.status, 'queued');
  assert.ok(env.writes[0].includes('DriverKernel_ADD_NEW_20260527_145129.txt'));
  await restarted.retry('synthetic', pending.retryToken, item());
  assert.equal(env.writes.length, 1);
});

test('an uploaded file with unconfirmed content stays pending and retries reconcile before writing', async () => {
  const env = setup(); env.losePutResponse = true; env.failContentRead = true;
  const pending = await env.service.send('synthetic', 'ADD', item());
  assert.equal(pending.status, 'pending'); assert.equal(env.writes.length, 1);
  env.failContentRead = false;
  assert.equal((await env.service.retry('synthetic', pending.retryToken, item())).status, 'queued');
  assert.equal(env.writes.length, 1);
});

test('tampered, expired, different-driver and stale-state retries never upload', async () => {
  const env = setup(); env.failPut = true;
  const pending = await env.service.send('synthetic', 'ADD', item());
  env.failPut = false;
  for (const changed of [{ ...item(), id: '21' }, item({ TMSName: 'Changed Driver' }), item({ Status: 'Inactive', TermDate: '2026-05-28' })]) {
    await assert.rejects(env.service.retry('synthetic', pending.retryToken, changed), /changed/);
  }
  await assert.rejects(env.service.retry('synthetic', 'bad-ticket', item()), /invalid/);
  env.time = new Date('2026-06-05T20:00:00Z');
  await assert.rejects(env.service.retry('synthetic', pending.retryToken, item()), /expired/);
  assert.equal(env.writes.length, 0);
});

test('inactivation retry is tied to the original termination date', async () => {
  const env = setup(); env.failPut = true;
  const inactive = item({ Status: 'Inactive', TermDate: '2026-05-27' });
  const pending = await env.service.send('synthetic', 'INACTIVATE', inactive);
  env.failPut = false;
  await assert.rejects(env.service.retry('synthetic', pending.retryToken, item({ Status: 'Inactive', TermDate: '2026-05-28' })), /changed/);
  assert.equal((await env.service.retry('synthetic', pending.retryToken, inactive)).status, 'queued');
});

function routeSetup(options = {}) {
  const calls = [];
  let rosterItem = item({ StartDate: '2026-01-01', ...options.fields });
  let created = false;
  const candidate = { spId: '7', candidateId: 'CAND-SYNTHETIC', status: 'Qualified', relationshipType: 'Percentage',
    displayName: 'Synthetic Driver', type: 'Solo', ...options.candidate };
  const auth = () => {};
  const handlers = {};
  const context = vm.createContext({
    app: {
      post(route, middleware, handler) { assert.equal(middleware, auth); handlers[route] = handler; },
      patch(route, middleware, handler) { assert.equal(middleware, auth); handlers[route] = handler; }
    },
    requireLookupAccess: auth,
    inFlightDriverRosterEdits: new Set(), inFlightDriverRosterTruckEdits: new Set(), inFlightRecruitingRosterCreates: new Set(),
    DRIVER_ROSTER_UNIT_MAX_LENGTH: 17,
    DRIVER_FUNCTION_OPTIONS: ['Solo', 'Team', 'Absentee - Solo', 'Absentee - Team'],
    DRIVER_FUNCTION_BY_KEY: new Map(['Solo', 'Team', 'Absentee - Solo', 'Absentee - Team'].map((v) => [v.toLowerCase(), v])),
    RECRUITING_CANDIDATE_STATUS: { QUALIFIED: 'Qualified' }, RECRUITING_ROSTER_HANDOFF_STATUS: { CREATED: 'Created' },
    driverRosterEditError: (message, statusCode = 400) => Object.assign(new Error(message), { statusCode, safeForClient: true }),
    normalizeText: (value) => String(value || '').trim().toLowerCase(),
    cleanRecruitingString: (value) => String(value || '').trim(),
    formatEasternDate: () => '2026-05-29',
    isValidDateInput: (value) => /^\d{4}-\d{2}-\d{2}$/.test(value),
    getGraphToken: async () => 'synthetic',
    assertRecruitingConfig: () => ({ siteId: 'synthetic', lists: { candidates: 'candidates', notes: 'notes' } }),
    assertDriverRosterConfig: () => ({ siteId: 'synthetic', listId: 'roster' }),
    getRecruitingProfile: async () => {
      if (created && options.failProfileRefresh) throw new Error('synthetic private detail');
      return { candidate: { ...candidate }, requirements: [], notes: [] };
    },
    findActiveDriverRosterMatchByTruck: async () => options.existing || null,
    getDriverRosterItemById: async () => {
      calls.push('read');
      if ((created || rosterItem.fields.Status === 'Inactive') && options.failRosterRefresh) throw new Error('synthetic private detail');
      return rosterItem;
    },
    clearDriverRosterMutationCaches: () => calls.push('invalidate'),
    buildCandidateNoteFields: () => ({ NoteBody: 'Synthetic system note' }),
    graphPost: async (_token, url, body) => {
      if (url.includes('/lists/roster/')) {
        calls.push('create');
        if (options.failCreate) throw new Error('synthetic private upstream content');
        if (options.waitForCreate) await options.waitForCreate();
        created = true;
        rosterItem = { ...rosterItem, fields: { ...body.fields } };
        return rosterItem;
      }
      calls.push('note'); return { id: '1' };
    },
    graphPatch: async (_token, url, body, headers) => {
      if (url.includes('/lists/roster/')) {
        calls.push('terminate');
        assert.equal(headers['If-Match'], '"v1"');
        if (options.failPatch) throw Object.assign(new Error('synthetic private upstream content'), { graphStatus: 412 });
        rosterItem = { ...rosterItem, fields: { ...rosterItem.fields, ...body } };
      } else {
        calls.push('link');
        if (options.failLink) throw new Error('synthetic private upstream content');
        candidate.linkedDriveRosterTruck = body.LinkedDriveRosterTruck;
        candidate.rosterHandoffStatus = body.RosterHandoffStatus;
      }
    },
    driverKernelService: {
      validate: (value) => { calls.push('validate'); getDriverKernelValues(value); },
      send: async (_token, action, value) => {
        calls.push(`kernel:${action}`);
        assert.equal(action === 'ADD' ? created : rosterItem.fields.Status === 'Inactive', true);
        assert.equal(value.id, '20');
        return options.pending ? { status: 'pending', retryToken: 'synthetic-retry' } : { status: 'queued', message: 'Synthetic setup queued.' };
      },
      retry: async () => { calls.push('retry'); return { status: 'queued' }; }
    }
  });
  const names = ['cleanDriverRosterDraftText', 'limitDriverRosterUnitText', 'getDefaultTrailerUnitNumberForTruck',
    'normalizeDriverRosterDriverType', 'normalizeDriverFunction', 'getDriverRosterDraftValue', 'getDriverRosterDraftText',
    'getDriverRosterDraftDate', 'getDriverRosterDraftNumber', 'setRosterTextField', 'setRosterNumberField',
    'buildDriverRosterFieldsFromRecruitingCandidate', 'normalizeTruckKey', 'cleanPhoneText', 'cleanRosterText',
    'cleanDriverRosterItem', 'getDriverRosterDateOnly', 'getDriverRosterTerminationDate', 'getDriverRosterEditETag', 'getDriverRosterEditItemId'];
  vm.runInContext(names.map(extract).join('\n'), context);
  for (const prefix of ["app.post('/recruiting/candidates/:candidateId/driver-roster',", "app.patch('/driver-roster/:itemId/terminate',", "app.post('/driver-roster/:itemId/kernel/retry',"]) {
    const start = source.indexOf(prefix);
    vm.runInContext(source.slice(start, source.indexOf('\n});', start) + 4), context);
  }
  return { calls, handlers, context };
}

async function callRoute(env, route, body = {}) {
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; return this; } };
  await env.handlers[route]({ params: { itemId: '20', candidateId: 'CAND-SYNTHETIC' }, body }, res);
  return res;
}
const portRoute = '/recruiting/candidates/:candidateId/driver-roster';
const terminateRoute = '/driver-roster/:itemId/terminate';

test('qualified roster save emits ADD only after creating the row and returns a separate pending-delivery result', async () => {
  const env = routeSetup({ pending: true });
  const res = await callRoute(env, portRoute, { truck: '0042', driverType: 'Per Mile Team' });
  assert.equal(res.statusCode, 201); assert.equal(res.data.success, true);
  assert.equal(res.data.roster.driverType, 'Per Mile Team');
  assert.equal(res.data.driverKernel.status, 'pending');
  assert.ok(env.calls.indexOf('create') < env.calls.indexOf('kernel:ADD'));
});

test('all four requested driver types are accepted unchanged; an unsupported relationship requires selection', async () => {
  for (const driverType of ['%', 'Salaried', 'Per Mile Solo', 'Per Mile Team']) {
    const res = await callRoute(routeSetup(), portRoute, { truck: '0042', driverType });
    assert.equal(res.statusCode, 201); assert.equal(res.data.roster.driverType, driverType);
  }
  const env = routeSetup({ candidate: { relationshipType: 'Company' } });
  const res = await callRoute(env, portRoute, { truck: '0042' });
  assert.equal(res.statusCode, 400); assert.equal(env.calls.includes('create'), false);
});

test('qualification form exposes the four driver types and does not silently reinterpret an unsupported relationship', () => {
  const client = fs.readFileSync(path.join(__dirname, '../client/client/src/App.jsx'), 'utf8');
  const optionDeclaration = client.match(/const DRIVER_ROSTER_PORT_DRIVER_TYPE_OPTIONS = .*?;/)[0];
  const names = ['normalizeDriverRosterPortDriverType', 'getRecruitingDriverRosterFunction', 'limitDriverRosterPortUnitValue',
    'getRecruitingDriverRosterPortTrailerUnitNumber', 'getRecruitingCandidateDisplayName', 'createRecruitingDriverRosterPortDraft'];
  const clientContext = vm.createContext({ DRIVER_ROSTER_PORT_UNIT_MAX_LENGTH: 17,
    DRIVER_FUNCTION_OPTIONS: ['Solo', 'Team', 'Absentee - Solo', 'Absentee - Team'],
    getEasternDateInputValue: () => '2026-05-29' });
  const functions = names.map((name) => {
    const start = client.indexOf(`function ${name}(`);
    return client.slice(start, client.indexOf('\n}', start) + 2);
  });
  vm.runInContext([optionDeclaration, ...functions].join('\n'), clientContext);
  for (const relationshipType of ['%', 'Salaried', 'Per Mile Solo', 'Per Mile Team']) {
    assert.equal(clientContext.createRecruitingDriverRosterPortDraft({ relationshipType }).driverType, relationshipType);
  }
  assert.equal(clientContext.createRecruitingDriverRosterPortDraft({ relationshipType: 'Percentage' }).driverType, '%');
  assert.equal(clientContext.createRecruitingDriverRosterPortDraft({ relationshipType: 'Company' }).driverType, '');
});

test('create failures and duplicates emit no kernel and do not expose upstream details', async () => {
  for (const options of [{ failCreate: true }, { existing: { truck: '0042' } }, { candidate: { linkedDriveRosterTruck: '0042' } },
    { candidate: { status: 'Applied' } }]) {
    const env = routeSetup(options);
    const res = await callRoute(env, portRoute, { truck: '0042' });
    assert.equal(res.data.success, false);
    assert.equal(env.calls.includes('kernel:ADD'), false);
    assert.doesNotMatch(JSON.stringify(res.data), /private upstream/);
    if (options.failCreate) assert.equal(res.data.requiresReload, true);
  }
});

test('post-create refresh and handoff failures retain the saved roster and still deliver its kernel', async () => {
  const env = routeSetup({ failRosterRefresh: true, failLink: true, failProfileRefresh: true });
  const res = await callRoute(env, portRoute, { truck: '0042' });
  assert.equal(res.statusCode, 201); assert.equal(res.data.created, true);
  assert.equal(res.data.roster.truck, '0042'); assert.equal(res.data.driverKernel.status, 'queued');
  assert.ok(res.data.warning); assert.equal(env.calls.filter((v) => v === 'create').length, 1);
  assert.doesNotMatch(JSON.stringify(res.data), /private upstream/);
});

test('concurrent qualification submissions cannot create two roster rows or two kernels', async () => {
  let enter; let release;
  const entered = new Promise((resolve) => { enter = resolve; });
  const env = routeSetup({ waitForCreate: async () => { enter(); await new Promise((resolve) => { release = resolve; }); } });
  const first = callRoute(env, portRoute, { truck: '0042' }); await entered;
  assert.equal((await callRoute(env, portRoute, { truck: '0042' })).statusCode, 409);
  release(); assert.equal((await first).statusCode, 201);
  assert.equal(env.calls.filter((v) => v === 'create').length, 1);
  assert.equal(env.calls.filter((v) => v === 'kernel:ADD').length, 1);
});

test('termination emits INACTIVATE after the version-checked update and never repeats it for an already-inactive driver', async () => {
  const env = routeSetup({ pending: true, failRosterRefresh: true });
  const res = await callRoute(env, terminateRoute, { terminationDate: '2026-05-29' });
  assert.equal(res.data.success, true); assert.equal(res.data.roster.status, 'Inactive');
  assert.equal(res.data.driverKernel.status, 'pending');
  assert.ok(env.calls.indexOf('terminate') < env.calls.indexOf('kernel:INACTIVATE'));
  const already = routeSetup({ fields: { Status: 'Inactive', TermDate: '2026-05-29' } });
  assert.equal((await callRoute(already, terminateRoute, { terminationDate: '2026-05-29' })).data.alreadyTerminated, true);
  assert.equal(already.calls.includes('kernel:INACTIVATE'), false);
});

test('failed termination emits no kernel and the protected retry route performs no roster mutation', async () => {
  const env = routeSetup({ failPatch: true });
  const failed = await callRoute(env, terminateRoute, { terminationDate: '2026-05-29' });
  assert.equal(failed.statusCode, 409); assert.equal(failed.data.requiresReload, true);
  assert.equal(env.calls.includes('kernel:INACTIVATE'), false);
  const retryEnv = routeSetup();
  const retry = await callRoute(retryEnv, '/driver-roster/:itemId/kernel/retry', { retryToken: 'synthetic-retry' });
  assert.equal(retry.data.driverKernel.status, 'queued');
  assert.deepEqual(retryEnv.calls, ['read', 'retry']);
});
