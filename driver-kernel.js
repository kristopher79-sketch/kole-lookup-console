'use strict';

const crypto = require('node:crypto');

const DEFAULT_DRIVER_KERNEL_FOLDER_PATH = '/TMS Kernels/DriverInformation';
const DRIVER_KERNEL_RETRY_MS = 7 * 24 * 60 * 60 * 1000;
const DRIVER_KERNEL_FIELD_NAMES = [
  'TMSName', 'Operator_x002f_TeamName', 'DriverType', 'SoloorTeam', 'Trucks',
  'CellPhone1', 'CellPhone2', 'TrailerType', 'BOLLetterPrefix', 'EmailAddress1', 'EmailAddress2'
];

function driverKernelError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode, safeForClient: true });
}

function getDriverKernelValues(fields = {}) {
  const values = DRIVER_KERNEL_FIELD_NAMES.map((name) => {
    const value = String(fields[name] ?? '').trim();
    // The legacy flow splits on pipes and builds its email snapshots with json(concat(...)).
    if (value.length > 255 || /[|"\\\u0000-\u001f\u007f]/.test(value)) {
      throw driverKernelError('Driver setup fields cannot contain pipes, double quotes, backslashes, or line breaks, and must be at most 255 characters.');
    }
    return value;
  });
  if (!values[0] || !values[4]) throw driverKernelError('TMS Name and truck number are required for the driver setup request.');
  if (/[/:*?<>]/.test(values[0]) || /[. ]$/.test(values[0]) || values[0] === '.') {
    throw driverKernelError('TMS Name must be a valid OneDrive folder name.');
  }
  return values;
}

function buildDriverKernel(action, item, date, formatEasternTimestampText) {
  if (!['ADD', 'INACTIVATE'].includes(action)) throw driverKernelError('Invalid driver setup action.');
  const rosterId = String(item?.id || '');
  if (!/^\d+$/.test(rosterId)) throw driverKernelError('A saved Driver Roster record is required for the driver setup request.');
  const values = getDriverKernelValues(item.fields);
  const timestamp = formatEasternTimestampText(date).replace(' 24:', ' 00:').replace(/[-: ]/g, '');
  if (!/^\d{14}$/.test(timestamp)) throw driverKernelError('Unable to determine the driver setup request time.');
  const reference = action === 'ADD' ? 'NEW' : `ID${rosterId}`;
  return {
    rosterId,
    action,
    timestamp,
    generatedAt: date.toISOString(),
    termDate: action === 'INACTIVATE' ? String(item.fields?.TermDate || '').slice(0, 10) : '',
    filename: `DriverKernel_${action}_${reference}_${timestamp.slice(0, 8)}_${timestamp.slice(8)}.txt`,
    // Slots 1 and 2 remain blank on ADD; slot 2 is intentionally blank on every action (no PIN).
    content: [action, action === 'ADD' ? '' : rosterId, '', ...values].join('|') + '\r\n'
  };
}

function createDriverKernelService({ graphGet, graphPutBinary, getDriveId, getRetrySecret,
  formatEasternTimestampText, getFolderPath = () => DEFAULT_DRIVER_KERNEL_FOLDER_PATH,
  now = () => new Date() }) {
  const inFlight = new Map();

  function getKey() {
    const secret = String(getRetrySecret() || '');
    if (!secret) throw driverKernelError('Driver setup delivery is not configured on the server.', 503);
    return crypto.createHash('sha256').update('kole-driver-kernel-retry-v1\0').update(secret).digest();
  }

  function assertConfig() {
    getKey();
    if (!String(getDriveId() || '').trim()) throw driverKernelError('Driver setup storage is not configured on the server.', 503);
    const path = String(getFolderPath() || '').replace(/^\/+|\/+$/g, '');
    if (!path || path.split('/').some((part) => !part || part === '.' || part === '..') || /[\\\u0000-\u001f]/.test(path)) {
      throw driverKernelError('Driver setup storage is not configured correctly.', 503);
    }
    return path;
  }

  function seal(event) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
    const data = Buffer.from(JSON.stringify({ ...event, expiresAt: now().getTime() + DRIVER_KERNEL_RETRY_MS }));
    const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
  }

  function unseal(ticket) {
    try {
      if (typeof ticket !== 'string' || ticket.length > 20000 || !/^[\w-]+$/.test(ticket)) throw new Error();
      const bytes = Buffer.from(ticket, 'base64url');
      const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      const event = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
      if (!Number.isFinite(event.expiresAt) || event.expiresAt < now().getTime()) throw new Error();
      return event;
    } catch {
      throw driverKernelError('This driver setup retry has expired or is invalid. Reload the driver and have the request checked before resending.', 409);
    }
  }

  async function readExisting(token, url, expectedContent) {
    let item;
    try { item = await graphGet(token, `${url}?$select=id,size,file`); }
    catch (error) { if (Number(error.graphStatus) === 404) return 'missing'; throw error; }
    if (!item.file || Number(item.size) !== Buffer.byteLength(expectedContent)) return 'different';
    const content = await graphGet(token, `${url}:/content`, {}, 'text');
    return content === expectedContent ? 'same' : 'different';
  }

  async function deliver(token, event, retryToken = seal(event)) {
    const key = crypto.createHash('sha256').update(event.filename).update(event.content).digest('hex');
    if (inFlight.has(key)) return inFlight.get(key);
    const work = (async () => {
      try {
        const path = assertConfig();
        const drive = `https://graph.microsoft.com/v1.0/drives/${encodeURIComponent(getDriveId())}`;
        const folder = await graphGet(token, `${drive}/root:/${path.split('/').map(encodeURIComponent).join('/')}?$select=id,folder`);
        if (!folder.id || !folder.folder) throw new Error('Driver kernel folder unavailable.');
        // A second timestamp slot is used only for a confirmed different file, never for an uncertain PUT.
        // The same event always starts at the same filename, including after a server restart.
        for (let offset = 0; offset < 30; offset += 1) {
          const date = new Date(new Date(event.generatedAt).getTime() + offset * 1000);
          const digits = formatEasternTimestampText(date).replace(' 24:', ' 00:').replace(/[-: ]/g, '');
          const stamp = `${digits.slice(0, 8)}_${digits.slice(8)}`;
          const filename = event.filename.replace(/\d{8}_\d{6}\.txt$/, `${stamp}.txt`);
          const itemUrl = `${drive}/items/${encodeURIComponent(folder.id)}:/${encodeURIComponent(filename)}`;
          const existing = await readExisting(token, itemUrl, event.content);
          if (existing === 'same') return { status: 'queued', message: 'Driver setup request is saved. Power Automate will process it.' };
          if (existing === 'different') continue;
          try {
            await graphPutBinary(token, `${itemUrl}:/content?@microsoft.graph.conflictBehavior=fail`,
              Buffer.from(event.content, 'utf8'), 'text/plain; charset=utf-8', { 'If-None-Match': '*' });
            return { status: 'queued', message: 'Driver setup request saved. Power Automate will process it.' };
          } catch (error) {
            const confirmed = await readExisting(token, itemUrl, event.content);
            if (confirmed === 'same') return { status: 'queued', message: 'Driver setup request is saved. Power Automate will process it.' };
            if (confirmed === 'different' && [409, 412].includes(Number(error.graphStatus))) continue;
            throw error;
          }
        }
        throw new Error('No free driver kernel filename.');
      } catch {
        return { status: 'pending', retryToken,
          message: 'The roster is saved, but delivery of its driver setup request could not be confirmed. Retry request delivery; do not create or terminate the driver again.' };
      }
    })();
    inFlight.set(key, work);
    try { return await work; } finally { inFlight.delete(key); }
  }

  return {
    validate(fields) { assertConfig(); getDriverKernelValues(fields); },
    send(token, action, item) { return deliver(token, buildDriverKernel(action, item, now(), formatEasternTimestampText)); },
    async retry(token, retryToken, item) {
      const event = unseal(retryToken);
      const current = buildDriverKernel(event.action, item, now(), formatEasternTimestampText);
      const active = String(item.fields?.Status || '').trim().toLowerCase() === 'active' && !item.fields?.TermDate;
      const inactive = ['inactive', 'terminated'].includes(String(item.fields?.Status || '').trim().toLowerCase()) && Boolean(item.fields?.TermDate);
      if (event.rosterId !== current.rosterId || event.content !== current.content || event.termDate !== current.termDate ||
          (event.action === 'ADD' ? !active : !inactive)) {
        throw driverKernelError('The driver changed after this setup request. Have the original request checked before resending.', 409);
      }
      return deliver(token, event, retryToken);
    }
  };
}

module.exports = { buildDriverKernel, createDriverKernelService, getDriverKernelValues };
