require('dotenv').config();

const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const multer = require('multer');
const webpush = require('web-push');
const { createMemoryCacheBudget, runWithWorkloadSlot, mapSequentialSettled } = require('./server-memory');
const { createTransferMonitor, coalesceLookupJson } = require('./server-transfer');
const { buildDriverRosterEditSchema, buildDriverRosterEditPatch, driverRosterEditError } = require('./driver-roster-edit');
const { createDriverKernelService } = require('./driver-kernel');
const { createPhotoLibraryService, normalizeEngineName } = require('./photo-library-service');
const { createFavoritesService } = require('./favorites-service');
const { createCustomerPortalRoutes } = require('./customer-portal');

// Reuse native date formatters across rows and refreshes; bound future variants.
const cachedDateFormatters = new Map();
function getCachedDateFormatter(locale, options) {
  const key = JSON.stringify([locale, options]);
  let formatter = cachedDateFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options);
    if (cachedDateFormatters.size >= 32) cachedDateFormatters.delete(cachedDateFormatters.keys().next().value);
    cachedDateFormatters.set(key, formatter);
  }
  return formatter;
}

const {
  DRIVER_IMPACTING_FIELDS,
  createBidListingNotificationEvents,
  findActiveMobileDriverForTruck
} = require('./notification-events');
const {
  MOBILE_PUSH_DELIVERY_STATUSES,
  buildMobilePushPublicConfiguration,
  createMobilePushError,
  createMobilePushService
} = require('./mobile-push');
const {
  getMobileAvailableLoadItem,
  getMobileProximityNoticeKey,
  isMobileLoadEligibleForRoster,
  isMobileLoadStatusEligible,
  shouldKeepMobileLoadVisible
} = require('./mobile-home');
const {
  cleanMobileStopEventItem,
  deriveMobileStopState,
  createMobileCheckinError,
  createMobileCheckinService,
  getMobileCheckinAvailableAt,
  toMobileStopEventResponse,
  validateMobileStopEventInput
} = require('./mobile-checkin');
const {
  cleanLoadPaperworkFiles,
  findLoadPaperworkLoadFolder,
  findLoadPaperworkTmsFolder,
  getUniqueLoadPaperworkFileName,
  sanitizeLoadPaperworkFileName
} = require('./load-paperwork');
const {
  createMobilePaperworkService,
  getMobilePaperworkErrorResponse
} = require('./mobile-paperwork');
const {
  CUSTOMER_TRACKING_SESSION_MAX_AGE_SECONDS,
  buildCustomerTrackingPayload,
  createCustomerTrackingSessionToken,
  getCustomerTrackingSessionCookie,
  getTrackingPasskeyFingerprint,
  normalizeTrackingPasskey,
  serializeCustomerTrackingSessionClearCookie,
  serializeCustomerTrackingSessionCookie,
  trackingPasskeysMatch,
  verifyCustomerTrackingSessionToken
} = require('./customer-tracking');

const app = express();
const transferMonitor = createTransferMonitor();
// Cumulative process totals, fixed route templates only; never a public endpoint.
const transferLogTimer = setInterval(() => {
  console.info('Transfer totals (application body bytes; upstream declared lengths)', transferMonitor.snapshot());
}, 5 * 60 * 1000);
transferLogTimer.unref();
app.use(transferMonitor.middleware);
app.use(cors());
app.use(express.json({ limit: '256kb' }));
app.use((req, res, next) => {
  const startedAt = process.hrtime.bigint();
  const originalWriteHead = res.writeHead;

  res.writeHead = function writeHeadWithTiming(...args) {
    if (!res.headersSent) {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      res.setHeader('Server-Timing', `app;dur=${durationMs.toFixed(1)}`);
    }
    return originalWriteHead.apply(this, args);
  };

  next();
});

const PORT = process.env.PORT || 5000;
const MOBILE_PUSH_SEND_TIMEOUT_MS = 5000;
const MOBILE_PUSH_TTL_SECONDS = 24 * 60 * 60;
let mobilePushConfigured = false;

function configureMobileWebPush() {
  const subject = String(process.env.VAPID_SUBJECT || '').trim();
  const publicKey = String(process.env.VAPID_PUBLIC_KEY || '').trim();
  const privateKey = String(process.env.VAPID_PRIVATE_KEY || '').trim();

  if (!subject || !publicKey || !privateKey) {
    console.warn('Mobile Web Push delivery is disabled because VAPID configuration is incomplete.');
    return;
  }

  try {
    webpush.setVapidDetails(subject, publicKey, privateKey);
    mobilePushConfigured = true;
  } catch {
    console.warn('Mobile Web Push delivery is disabled because VAPID configuration is invalid.');
  }
}

configureMobileWebPush();

const ARCHIVE_YEAR_MIN = 2024;
const SALES_LEAD_YEAR_MAX = 2030;
const SALES_LEAD_YEARS = Object.freeze(
  Array.from({ length: SALES_LEAD_YEAR_MAX - ARCHIVE_YEAR_MIN + 1 }, (_, index) => ARCHIVE_YEAR_MIN + index)
);
const DEFAULT_UPLOAD_DIGEST_LIST_ID = 'c9e907f9-cdac-4657-9da6-cc6ecfaa19a8';
const DEFAULT_KOLE_AUTO_UPDATER_LIST_ID = 'fd5b0d2f-b0e7-4445-a36d-af753825a3ea';
const DEFAULT_SALES_LEADS_LIST_ID = '86cc3352-fb75-421d-a5e4-4b16d011fd1e';
const DEFAULT_SALES_LEADS_NOTES_LIST_NAME = 'Sales Leads Notes Log';
const DEFAULT_SERVICE_LOCATIONS_LIST_NAME = 'Service Locations';
const DEFAULT_SERVICE_LOCATION_NOTES_LIST_NAME = 'Service Location Notes';
const DEFAULT_CHECK_IN_TIMES_LIST_NAME = 'Check In Times';
const DEFAULT_OPERATOR_RATE_TEXTS_LIST_ID = 'b57c9a12-0896-4e0c-a00c-c26ea542e5f1';
const ORDER_NOTES_DEFAULT_CACHE_MS = 60 * 1000;
const ORDER_NOTE_MAX_LENGTH = 20000;
const DEFAULT_CUSTOMER_BOOKING_TRENDS_LIST_ID = 'f899ef92-6489-43b1-9a9f-19c5f0ee83b9';
const DEFAULT_NO_AVAILABILITY_MAIN_LIST_ID = '38f3bf2a-30d2-48eb-8b6f-8f5c05e5f1d7';
const DEFAULT_NO_AVAILABILITY_2025_LIST_ID = '138431f5-a32d-452d-abf4-05adbd0ab50d';
const DEFAULT_NO_AVAILABILITY_2024_LIST_ID = '8336e21e-38bb-47c0-bc01-6fea891b7cf6';
const DEFAULT_AVAILABLE_TRUCKS_SINGLE_LINE_LIST_ID = '67edb153-a389-474a-a7dd-d3bc0d746952';
const DEFAULT_AVAILABLE_EQUIPMENT_SOURCE_LIST_ID = '96af7972-58ff-4bb8-b5a6-ca86f4d19ee6';
const DEFAULT_AVAILABLE_TRUCKS_EMAIL_LIST_ID = '2458883d-ea8b-4761-8047-a04e35e9f93f';
const DEFAULT_CONTRACT_LANES_LIST_NAME = 'Contract Lanes';
const DEFAULT_DOE_DIESEL_LIST_NAME = 'DOE Average Diesel Price';
const DRIVER_TIME_OFF_DEFAULT_REPORT_YEARS_BACK = 3;
const DRIVER_TIME_OFF_UPCOMING_DAYS = 30;
const AVAILABLE_TRUCKS_DEFAULT_LOOKBACK_DAYS = 30;
const AVAILABLE_TRUCKS_DEFAULT_ASSIGNMENT_LOOKAHEAD_DAYS = Number(process.env.AVAILABLE_TRUCKS_ASSIGNMENT_LOOKAHEAD_DAYS || 2);
const SALES_LEAD_NOTE_MAX_LENGTH = 63000;
const SALES_LEAD_SNOOZE_NOTE_MAX_LENGTH = 4000;
const SALES_LEAD_SNOOZE_ALLOWED_DAYS = Object.freeze([30, 60, 90]);
const SALES_LEAD_SNOOZE_CACHE_MS = 30 * 60 * 1000;
const QUOTE_ENGINE_STANDARD_ALL_MILE_RATE = 3.25;
const QUOTE_ENGINE_HIGH_DEADHEAD_ALL_MILE_RATE = 3.10;
const QUOTE_ENGINE_HIGH_DEADHEAD_THRESHOLD_MILES = 250;
const QUOTE_ENGINE_UNKNOWN_DATE = '2100-01-01';
const QUOTE_ENGINE_SCHEMA_CACHE_MS = 5 * 60 * 1000;
const QUOTE_ENGINE_OPTIONS_CACHE_MS = 5 * 60 * 1000;
const QUOTE_ENGINE_COMPARABLE_CACHE_MS = 5 * 60 * 1000;
const LIST_READ_PAGE_SIZE = 200;
const QUOTE_ENGINE_PUBLISH_CACHE_MS = 30 * 60 * 1000;
const CONTRACT_LANES_CACHE_MS = 5 * 60 * 1000;
const LOAD_PAPERWORK_ROOT_CACHE_MS = 5 * 60 * 1000;
const DEFAULT_LOAD_PAPERWORK_FOLDER_NAME = 'Load Paperwork';
const CONTRACT_LANE_TEAM_SERVICE_RATE = 0.25;
const QUOTE_ENGINE_BID_ID_POLL_TIMEOUT_MS = Math.min(
  60 * 1000,
  Math.max(5 * 1000, Number(process.env.QUOTE_ENGINE_BID_ID_POLL_TIMEOUT_MS) || 20 * 1000)
);
const QUOTE_ENGINE_BID_ID_POLL_INTERVAL_MS = Math.min(
  5 * 1000,
  Math.max(500, Number(process.env.QUOTE_ENGINE_BID_ID_POLL_INTERVAL_MS) || 1000)
);

function getLoadPicturesFolderId() {
  return (
    process.env.LOAD_PICTURES_FOLDER_ID ||
    process.env.LOAD_PHOTOS_FOLDER_ID ||
    process.env.LOAD_PICTURES_AND_BOLS_FOLDER_ID ||
    ''
  );
}


// These are estimated retained-object budgets, not an RSS limit. Oversized
// results are returned in full; bounded lossless compaction is attempted before
// rejecting them. Compaction never extends the existing freshness windows.
const largeCacheBudget = createMemoryCacheBudget({ maxBytes: 32 * 1024 * 1024, maxEntryBytes: 8 * 1024 * 1024 });
const cachedLargeReports = largeCacheBudget.createCache({ name: 'reports', compactOversized: true });
let cachedBidLists = null;
let cachedBidListsAt = 0;
let cachedSalesLeadsNotesListId = null;
let cachedSalesLeadsNotesListIdAt = 0;
let cachedSalesLeadsBaseReportAt = 0;
let cachedServiceLocationsListId = null;
let cachedServiceLocationsListIdAt = 0;
let cachedServiceLocationsReportAt = 0;
let cachedServiceLocationNotesListId = null;
let cachedServiceLocationNotesListIdAt = 0;
let cachedServiceLocationNotesByKeyAt = 0;
let cachedCheckInTimesListId = '';
let cachedCheckInTimesListIdAt = 0;
let cachedCheckInTimesSchema = null;
let cachedCheckInTimesSchemaAt = 0;
let cachedGraphToken = null;
let cachedGraphTokenExpiresAt = 0;
let graphTokenRefreshPromise = null;
let cachedLoadPaperworkRootFolder = null;
let cachedLoadPaperworkRootFolderAt = 0;
let cachedOperationsTodayAt = 0;
const cachedBidItemsByList = largeCacheBudget.createCache({ name: 'bidItems', compactOversized: true });
const cachedOrderNotesByOrder = largeCacheBudget.createCache({ name: 'orderNotes', compactOversized: true });
const cachedQuoteComparableItemsByList = largeCacheBudget.createCache({ name: 'quoteComparables', compactOversized: true });
let quoteComparableCacheGeneration = 0;
const cachedQuotePublishResults = new Map();
const inFlightQuotePublishRequests = new Map();
const pendingQuoteAuditContexts = new Map();
const cachedContractLaneBookingResults = new Map();
const inFlightContractLaneBookings = new Map();
const pendingContractLaneBookings = new Map();
const cachedSalesLeadSnoozeResults = new Map();
const inFlightSalesLeadSnoozes = new Map();
let cachedQuoteEngineSchema = null;
let cachedQuoteEngineSchemaAt = 0;
let cachedQuoteEngineOptions = null;
let cachedQuoteEngineOptionsAt = 0;
let cachedContractLaneListId = '';
let cachedContractLaneListIdAt = 0;
let cachedDoeDieselListId = '';
let cachedDoeDieselListIdAt = 0;
let cachedContractLaneSourceDataAt = 0;
const BID_LIST_CACHE_MS = 5 * 60 * 1000;
const BID_ITEM_CACHE_MS = Number(process.env.BID_ITEM_CACHE_MS || 2 * 60 * 1000);
const OPERATIONS_TODAY_CACHE_MS = Number(process.env.OPERATIONS_TODAY_CACHE_MS || 60 * 1000);
const SALES_LEADS_REPORT_CACHE_MS = Number(process.env.SALES_LEADS_REPORT_CACHE_MS || BID_LIST_CACHE_MS);
const SERVICE_LOCATIONS_CACHE_MS = Number(process.env.SERVICE_LOCATIONS_CACHE_MS || 60 * 1000);
const PERMIT_FOLDER_AUDIT_CONCURRENCY = Math.max(
  1,
  Math.min(8, Number(process.env.PERMIT_FOLDER_AUDIT_CONCURRENCY) || 4)
);
const DASHBOARD_BID_SOURCE_CACHE_MS = Math.max(1000, Number(process.env.DASHBOARD_BID_SOURCE_CACHE_MS) || 60 * 1000);
const DASHBOARD_BID_SOURCE_MAX_STALE_MS = Math.max(
  DASHBOARD_BID_SOURCE_CACHE_MS,
  Number(process.env.DASHBOARD_BID_SOURCE_MAX_STALE_MS) || 10 * 60 * 1000
);
const GRAPH_REQUEST_TIMEOUT_MS = Math.max(1000, Number(process.env.GRAPH_REQUEST_TIMEOUT_MS) || 20 * 1000);
const GRAPH_READ_RETRIES = Math.max(0, Number(process.env.GRAPH_READ_RETRIES ?? 2) || 0);
const GRAPH_RETRY_MAX_DELAY_MS = Math.max(250, Number(process.env.GRAPH_RETRY_MAX_DELAY_MS) || 5000);
const inFlightRequests = new Map();
const DASHBOARD_REFRESH_WORKLOAD = 'dashboard-refresh';
const REPORT_WORKLOAD = 'report';
const HEAVY_WORKLOAD_MAX_QUEUE = Math.max(
  1,
  Math.min(100, Number(process.env.HEAVY_WORKLOAD_MAX_QUEUE) || 20)
);
const HEAVY_WORKLOAD_MAX_WAIT_MS = Math.max(
  10 * 1000,
  Math.min(5 * 60 * 1000, Number(process.env.HEAVY_WORKLOAD_MAX_WAIT_MS) || 90 * 1000)
);
const SERVER_MEMORY_LOG_INTERVAL_MS = Math.max(
  15 * 1000,
  Math.min(5 * 60 * 1000, Number(process.env.SERVER_MEMORY_LOG_INTERVAL_MS) || 60 * 1000)
);
const DASHBOARD_REFRESH_PATHS = new Set([
  '/dashboard/bootstrap',
  '/operations/today',
  '/operations/snapshot',
  '/tracking/driver-positions',
  '/tracking/intellitrack',
  '/upload-digest',
  '/available-trucks',
  '/available-trucks/distribution-list',
  '/recruiting/dashboard',
  '/reports/action-alerts'
]);
let activeHeavyWorkload = null;
const queuedHeavyWorkloads = [];

function getAllowedLookupTokens() {
  return [
    process.env.LOOKUP_ACCESS_TOKEN,
    ...(String(process.env.ADDITIONAL_LOOKUP_ACCESS_TOKENS || '')
      .split(',')
      .map((token) => token.trim()))
  ].filter(Boolean);
}

function getLookupTokenFromRequest(req) {
  const directToken = req.headers['x-lookup-token'];
  if (directToken) return String(directToken).trim();

  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function getHeavyWorkloadKind(req) {
  if (req.path === '/operations/photo-lock') return 'history';
  if (String(req.method || '').toUpperCase() === 'POST' &&
      ['/quote-engine/recommendation', '/quote-engine/publish'].includes(req.path)) return 'quote';
  if (String(req.method || '').toUpperCase() !== 'GET') return '';

  if (req.path === '/api/photo-library/models' || req.path === '/api/photo-library/hidden' ||
      (req.path.endsWith('/photos') && req.path.startsWith('/api/photo-library/'))) {
    return 'photo-library';
  }

  if (['/search', '/bid-listing/no-bol', '/documents/loadphotos/by-bol', '/documents/delivery-photos', '/recruiting/snapshot',
    '/driver-roster/history', '/driver-roster/history-batch'].includes(req.path)) return 'history';

  if (DASHBOARD_REFRESH_PATHS.has(req.path)) {
    return DASHBOARD_REFRESH_WORKLOAD;
  }

  return req.path.startsWith('/reports/') ? REPORT_WORKLOAD : '';
}

function grantNextHeavyWorkload() {
  if (activeHeavyWorkload || queuedHeavyWorkloads.length === 0) return;

  const entry = queuedHeavyWorkloads.shift();
  entry.cleanup();
  activeHeavyWorkload = entry;
  entry.resolve({
    waitedMs: Date.now() - entry.queuedAt,
    release: () => {
      if (activeHeavyWorkload !== entry) return;
      activeHeavyWorkload = null;
      grantNextHeavyWorkload();
    }
  });
}

// Render has one shared process budget. Queue large reads and report/quote
// calculations so they cannot overlap each other.
function createHeavyWorkloadError(message, code) {
  const error = new Error(message);
  error.statusCode = 503;
  error.code = code;
  return error;
}

function getServerMemoryDiagnostics() {
  const memory = process.memoryUsage();
  const toMb = (bytes) => Math.round((Number(bytes || 0) / (1024 * 1024)) * 10) / 10;

  return {
    rssMb: toMb(memory.rss),
    heapUsedMb: toMb(memory.heapUsed),
    heapTotalMb: toMb(memory.heapTotal),
    externalMb: toMb(memory.external),
    ...(Number.isFinite(memory.arrayBuffers) ? { arrayBuffersMb: toMb(memory.arrayBuffers) } : {}),
    activeHeavyWorkload: activeHeavyWorkload?.kind || '',
    queuedHeavyWorkloads: queuedHeavyWorkloads.length,
    inFlightRequests: inFlightRequests.size,
    largeCacheBudget: largeCacheBudget.diagnostics(),
    cacheEntries: {
      bidItems: cachedBidItemsByList.size,
      orderNotes: cachedOrderNotesByOrder.size,
      quoteComparables: cachedQuoteComparableItemsByList.size
    }
  };
}

function logServerMemory(event, context = {}) {
  console.info(event, {
    ...context,
    memory: getServerMemoryDiagnostics()
  });
}

function acquireHeavyWorkload(kind, req, res) {
  const queuedAt = Date.now();
  const wasQueued = Boolean(activeHeavyWorkload || queuedHeavyWorkloads.length > 0);

  return new Promise((resolve, reject) => {
    if (queuedHeavyWorkloads.length >= HEAVY_WORKLOAD_MAX_QUEUE) {
      reject(createHeavyWorkloadError(
        'The server is handling another large request. Try again in a moment.',
        'HEAVY_WORKLOAD_QUEUE_FULL'
      ));
      return;
    }

    let settled = false;
    let waitTimer;
    const entry = {
      kind,
      queuedAt,
      resolve,
      cleanup: () => {
        if (waitTimer) clearTimeout(waitTimer);
        req.removeListener('aborted', cancelQueuedRequest);
        res.removeListener('close', cancelQueuedRequest);
      }
    };
    const cancelQueuedRequest = () => {
      if (settled || activeHeavyWorkload === entry) return;
      settled = true;
      const index = queuedHeavyWorkloads.indexOf(entry);
      if (index >= 0) queuedHeavyWorkloads.splice(index, 1);
      entry.cleanup();
      reject(createHeavyWorkloadError(
        'The request ended before server capacity became available.',
        'HEAVY_WORKLOAD_REQUEST_ENDED'
      ));
    };

    req.once('aborted', cancelQueuedRequest);
    res.once('close', cancelQueuedRequest);
    waitTimer = setTimeout(() => {
      if (settled || activeHeavyWorkload === entry) return;
      settled = true;
      const index = queuedHeavyWorkloads.indexOf(entry);
      if (index >= 0) queuedHeavyWorkloads.splice(index, 1);
      entry.cleanup();
      reject(createHeavyWorkloadError(
        'The server is handling another large request. Try again in a moment.',
        'HEAVY_WORKLOAD_WAIT_TIMEOUT'
      ));
    }, HEAVY_WORKLOAD_MAX_WAIT_MS);
    if (typeof waitTimer.unref === 'function') waitTimer.unref();

    queuedHeavyWorkloads.push(entry);
    grantNextHeavyWorkload();
  }).then((slot) => ({ ...slot, wasQueued }));
}

function requireLookupAccess(req, res, next) {
  const allowedTokens = getAllowedLookupTokens();
  const token = getLookupTokenFromRequest(req);

  if (allowedTokens.length === 0) {
    return res.status(500).json({
      success: false,
      error: 'Lookup access token is not configured on the server.'
    });
  }

  if (!token || !allowedTokens.includes(token)) {
    return res.status(401).json({
      success: false,
      error: 'Invalid or missing lookup access token.'
    });
  }

  next();
}

function getPhotoCuratorTokenFromRequest(req) {
  return String(req.headers['x-photo-curator-token'] || '').trim();
}

function photoCuratorTokensMatch(expected, supplied) {
  const expectedBuffer = Buffer.from(String(expected || ''), 'utf8');
  const suppliedBuffer = Buffer.from(String(supplied || ''), 'utf8');
  return expectedBuffer.length > 0 && expectedBuffer.length === suppliedBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, suppliedBuffer);
}

function hasPhotoCuratorAccess(req) {
  const expectedToken = String(process.env.PHOTO_LIBRARY_CURATOR_TOKEN || '').trim();
  return photoCuratorTokensMatch(expectedToken, getPhotoCuratorTokenFromRequest(req));
}

function requirePhotoCurator(req, res, next) {
  const expectedToken = String(process.env.PHOTO_LIBRARY_CURATOR_TOKEN || '').trim();
  if (!expectedToken) {
    return res.status(503).json({
      success: false,
      code: 'PHOTO_CURATOR_NOT_CONFIGURED',
      error: 'Photo Library curator access is not configured on the server.'
    });
  }
  if (!hasPhotoCuratorAccess(req)) {
    return res.status(403).json({
      success: false,
      code: 'PHOTO_CURATOR_FORBIDDEN',
      error: 'Curator authorization is required for photo visibility changes.'
    });
  }
  next();
}

function withHeavyWorkload(handler) {
  return async (req, res, next) => {
    const workloadKind = getHeavyWorkloadKind(req);
    if (!workloadKind) {
      return handler(req, res, next);
    }

    let slot;
    try {
      slot = await acquireHeavyWorkload(workloadKind, req, res);
    } catch (error) {
      if (error?.code === 'HEAVY_WORKLOAD_REQUEST_ENDED' || req.aborted || res.destroyed) return;
      return res.status(error?.statusCode || 503).json({
        success: false,
        error: error?.message || 'The server is busy. Try again in a moment.'
      });
    }
    const { release, waitedMs, wasQueued } = slot;
    if (req.aborted || res.destroyed) {
      release();
      return;
    }

    const workloadStartedAt = Date.now();
    const releaseSlot = () => {
      logServerMemory('Heavy workload finished', {
        kind: workloadKind,
        path: req.path,
        durationMs: Date.now() - workloadStartedAt,
        statusCode: res.statusCode
      });
      release();
    };

    logServerMemory('Heavy workload started', {
      kind: workloadKind,
      path: req.path,
      waitedMs
    });
    res.setHeader('X-Kole-Workload', workloadKind);
    if (wasQueued) res.setHeader('X-Kole-Workload-Queued', '1');
    if (waitedMs > 0) res.setHeader('X-Kole-Workload-Wait-Ms', String(waitedMs));
    return runWithWorkloadSlot(handler, req, res, releaseSlot);
  };
}

async function getGraphToken(forceRefresh = false) {
  const now = Date.now();

  if (!forceRefresh && cachedGraphToken && cachedGraphTokenExpiresAt > now) {
    return cachedGraphToken;
  }

  if (graphTokenRefreshPromise) return graphTokenRefreshPromise;

  graphTokenRefreshPromise = (async () => {
    if (!process.env.TENANT_ID || !process.env.CLIENT_ID || !process.env.CLIENT_SECRET) {
      throw new Error('Graph client credentials are not configured on the server.');
    }

    const body = new URLSearchParams({
      client_id: process.env.CLIENT_ID,
      client_secret: process.env.CLIENT_SECRET,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials'
    });

    const response = await fetchWithTimeoutAndRetry(
      `https://login.microsoftonline.com/${process.env.TENANT_ID}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body
      },
      { maxRetries: GRAPH_READ_RETRIES }
    );
    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      cachedGraphToken = null;
      cachedGraphTokenExpiresAt = 0;
      throw new Error(data.error_description || data.error || 'Unable to acquire Graph token.');
    }

    const expiresInMs = Math.max(Number(data.expires_in || 3599) * 1000, 60 * 1000);
    cachedGraphToken = data.access_token;
    cachedGraphTokenExpiresAt = Date.now() + Math.max(expiresInMs - 60 * 1000, 30 * 1000);
    return cachedGraphToken;
  })();

  try {
    return await graphTokenRefreshPromise;
  } finally {
    graphTokenRefreshPromise = null;
  }
}

function coalesceRequest(key, work) {
  if (inFlightRequests.has(key)) return inFlightRequests.get(key);

  const promise = Promise.resolve()
    .then(work)
    .finally(() => {
      if (inFlightRequests.get(key) === promise) inFlightRequests.delete(key);
    });
  inFlightRequests.set(key, promise);
  return promise;
}

function isRetryableGraphStatus(status) {
  return [408, 429, 500, 502, 503, 504].includes(Number(status));
}

function getRetryDelayMs(response, attempt) {
  const retryAfter = response?.headers?.get?.('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) {
      return Math.min(Math.max(seconds * 1000, 0), GRAPH_RETRY_MAX_DELAY_MS);
    }

    const retryDate = new Date(retryAfter).getTime();
    if (Number.isFinite(retryDate)) {
      return Math.min(Math.max(retryDate - Date.now(), 0), GRAPH_RETRY_MAX_DELAY_MS);
    }
  }

  return Math.min(400 * (2 ** attempt) + Math.floor(Math.random() * 200), GRAPH_RETRY_MAX_DELAY_MS);
}

function waitForRetry(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function fetchWithTimeoutAndRetry(url, options = {}, retryOptions = {}) {
  const maxRetries = Math.max(0, Number(retryOptions.maxRetries || 0));
  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), GRAPH_REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      transferMonitor.recordUpstream(response, String(url).startsWith('https://graph.microsoft.com/') ? 'graph' : 'other');
      if (!isRetryableGraphStatus(response.status) || attempt >= maxRetries) return response;

      await response.arrayBuffer().catch(() => null);
      await waitForRetry(getRetryDelayMs(response, attempt));
    } catch (error) {
      lastError = error;
      if (attempt >= maxRetries) {
        if (error?.name === 'AbortError') {
          throw new Error(`Microsoft Graph did not respond within ${Math.round(GRAPH_REQUEST_TIMEOUT_MS / 1000)} seconds.`);
        }
        throw error;
      }
      await waitForRetry(getRetryDelayMs(null, attempt));
    } finally {
      clearTimeout(timeout);
    }
  }

  throw lastError || new Error('Microsoft Graph request failed.');
}

async function graphGet(token, url, extraHeaders = {}, responseType = 'json') {
  const requestKey = `graph-get:${responseType}:${url}:${JSON.stringify(extraHeaders)}`;
  return coalesceRequest(requestKey, async () => {
    const response = await fetchWithTimeoutAndRetry(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        ...extraHeaders
      }
    }, { maxRetries: GRAPH_READ_RETRIES });

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const error = new Error(JSON.stringify(data));
      error.graphStatus = response.status;
      throw error;
    }

    return responseType === 'text' ? response.text() : response.json().catch(() => ({}));
  });
}

async function graphPatch(token, url, body, extraHeaders = {}) {
  const response = await fetchWithTimeoutAndRetry(url, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...extraHeaders
    },
    body: JSON.stringify(body)
  }, { maxRetries: Math.min(GRAPH_READ_RETRIES, 1) });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const error = new Error(JSON.stringify(data));
    error.graphStatus = response.status;
    throw error;
  }

  return data;
}


async function graphPost(token, url, body) {
  const response = await fetchWithTimeoutAndRetry(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  }, { maxRetries: 0 });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(JSON.stringify(data));
  }

  return data;
}

async function graphPutBinary(token, url, body, contentType, extraHeaders = {}) {
  const response = await fetchWithTimeoutAndRetry(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': contentType,
      ...extraHeaders
    },
    body
  }, { maxRetries: 0 });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const error = new Error('Microsoft Graph could not store the uploaded file.');
    error.statusCode = 502;
    error.graphStatus = response.status;
    throw error;
  }

  return data;
}

async function graphPutFileStream(token, url, filePath, fileSize, contentType, extraHeaders = {}) {
  const body = fs.createReadStream(filePath);

  try {
    const response = await fetchWithTimeoutAndRetry(url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': contentType,
        ...(Number.isFinite(Number(fileSize)) && Number(fileSize) >= 0
          ? { 'Content-Length': String(Number(fileSize)) }
          : {}),
        ...extraHeaders
      },
      body,
      duplex: 'half'
    }, { maxRetries: 0 });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const error = new Error('Microsoft Graph could not store the uploaded file.');
      error.statusCode = 502;
      error.graphStatus = response.status;
      throw error;
    }

    return data;
  } finally {
    if (!body.destroyed) body.destroy();
  }
}

function getCacheRecord(cache, key, ttlMs) {
  const cached = cache.get(key);
  if (!cached) return null;

  if (Date.now() - cached.cachedAt > ttlMs) {
    cache.delete(key);
    return null;
  }

  return cached.value;
}

function setCacheRecord(cache, key, value, maxEntries = 40) {
  if (cache.has(key)) cache.delete(key);

  cache.set(key, {
    cachedAt: Date.now(),
    value
  });

  while (cache.size > maxEntries) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }

  return value;
}

function sweepExpiredCache(cache, ttlMs) {
  // Inspect timestamps without inflating every compacted source on each sweep.
  if (typeof cache.sweepExpired === 'function') return cache.sweepExpired(ttlMs);
  const now = Date.now();

  for (const [key, cached] of cache.entries()) {
    if (!cached || now - cached.cachedAt > ttlMs) {
      cache.delete(key);
    }
  }
}

// Render's free instance has a tight shared memory budget. Most cache expiry is
// demand-driven, so stale entries can otherwise remain resident if their exact
// key is never requested again. Sweep the larger caches periodically.
const cacheSweepTimer = setInterval(() => {
  largeCacheBudget.sweep();
  sweepExpiredCache(cachedBidItemsByList, BID_ITEM_CACHE_MS);
  sweepExpiredCache(cachedQuoteComparableItemsByList, QUOTE_ENGINE_COMPARABLE_CACHE_MS);
  sweepExpiredCache(cachedOrderNotesByOrder, getOrderNotesCacheMs());
}, 60 * 1000);

if (typeof cacheSweepTimer.unref === 'function') cacheSweepTimer.unref();

const memoryLogTimer = setInterval(() => {
  logServerMemory('Server memory sample');
}, SERVER_MEMORY_LOG_INTERVAL_MS);

if (typeof memoryLogTimer.unref === 'function') memoryLogTimer.unref();

async function getAllChildrenFromFolder(token, driveId, folderId) {
  let url = `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${folderId}/children?$select=id,name,webUrl,size,file,folder,lastModifiedDateTime&$top=999`;
  const allItems = [];

  while (url) {
    const data = await graphGet(token, url);
    allItems.push(...(data.value || []));
    url = data['@odata.nextLink'] || null;
  }

  return allItems;
}

async function getAllChildrenFromDriveRoot(token, driveId) {
  let url = `https://graph.microsoft.com/v1.0/drives/${encodeURIComponent(driveId)}/root/children?$select=id,name,webUrl,size,file,folder,lastModifiedDateTime&$top=999`;
  const allItems = [];

  while (url) {
    const data = await graphGet(token, url);
    allItems.push(...(data.value || []));
    url = data['@odata.nextLink'] || null;
  }

  return allItems;
}

function normalizeText(value) {
  return String(value || '').trim().toLowerCase();
}

function normalizeSearchValue(value) {
  return normalizeText(value)
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function compactSearchValue(value) {
  return normalizeSearchValue(value).replace(/\s+/g, '');
}

function parseBoolean(value) {
  const normalized = normalizeText(value);

  return (
    value === true ||
    normalized === 'true' ||
    normalized === 'yes' ||
    normalized === '1'
  );
}

function getNameParts(value) {
  const normalized = normalizeSearchValue(value);
  if (!normalized) return [];

  return normalized
    .split(' ')
    .map((part) => part.trim())
    .filter(Boolean);
}

function getLikelyLastName(value) {
  const parts = getNameParts(value);
  if (parts.length === 0) return '';
  return parts[parts.length - 1];
}

function isExactBolSearch(value) {
  return /^[a-z]\d{6}$/i.test(String(value || '').trim());
}

function isLikelyTruckSearch(value) {
  return /^[a-z0-9-]{1,10}$/i.test(String(value || '').trim());
}

function getSourceSortValue(item) {
  if (!item.SourceYear || item.SourceYear === 'Current') return 9999;

  const year = Number(item.SourceYear);
  return Number.isNaN(year) ? 0 : year;
}

function getBolSortValue(item) {
  const bol = String(item.BOL || '').trim().toUpperCase();
  const match = bol.match(/[A-Z](\d{6})/);
  if (!match) return 0;
  return Number(match[1]) || 0;
}

function getPickupSortValue(item) {
  if (!item.PickupDate) return 0;

  const date = new Date(item.PickupDate);
  const time = date.getTime();

  return Number.isNaN(time) ? 0 : time;
}

function compareRecordsDefault(a, b) {
  const sourceDiff = getSourceSortValue(b) - getSourceSortValue(a);
  if (sourceDiff !== 0) return sourceDiff;

  const bolDiff = getBolSortValue(b) - getBolSortValue(a);
  if (bolDiff !== 0) return bolDiff;

  const pickupDiff = getPickupSortValue(b) - getPickupSortValue(a);
  if (pickupDiff !== 0) return pickupDiff;

  return String(a.Customer || '').localeCompare(String(b.Customer || ''));
}

function getSearchScore(item, rawQuery) {
  const query = normalizeSearchValue(rawQuery);
  const queryCompact = compactSearchValue(rawQuery);

  if (!query) return 0;

  const bol = normalizeSearchValue(item.BOL);
  const bidId = normalizeSearchValue(item.BidID);
  const customer = normalizeSearchValue(item.Customer);
  const truck = normalizeSearchValue(item.Truck);
  const operator = normalizeSearchValue(item.Driver);
  const tmsName = normalizeSearchValue(item.TMSName);

  const operatorCompact = compactSearchValue(item.Driver);
  const tmsCompact = compactSearchValue(item.TMSName);

  const operatorLast = getLikelyLastName(item.Driver);
  const tmsLast = getLikelyLastName(item.TMSName);

  let score = 0;

  if (bol && bol === query) score += 1000;
  else if (bol && bol.startsWith(query)) score += 850;
  else if (bol && bol.includes(query)) score += 700;

  if (bidId && bidId === query) score += 750;
  else if (bidId && bidId.startsWith(query)) score += 600;
  else if (bidId && bidId.includes(query)) score += 450;

  if (truck && truck === query) score += 700;
  else if (truck && truck.startsWith(query)) score += 550;
  else if (truck && truck.includes(query) && isLikelyTruckSearch(rawQuery)) score += 350;

  if (customer && customer === query) score += 650;
  else if (customer && customer.startsWith(query)) score += 500;
  else if (customer && customer.includes(query)) score += 325;

  if (operator && operator === query) score += 625;
  else if (operatorLast && operatorLast === query) score += 575;
  else if (operator && operator.startsWith(query)) score += 450;
  else if (operator && operator.includes(query)) score += 300;
  else if (operatorCompact && queryCompact && operatorCompact.includes(queryCompact)) score += 275;

  if (tmsName && tmsName === query) score += 625;
  else if (tmsLast && tmsLast === query) score += 575;
  else if (tmsName && tmsName.startsWith(query)) score += 450;
  else if (tmsName && tmsName.includes(query)) score += 300;
  else if (tmsCompact && queryCompact && tmsCompact.includes(queryCompact)) score += 275;

  if (isExactBolSearch(rawQuery) && bol !== query) {
    score = Math.min(score, 250);
  }

  return score;
}

function searchAndRankRecords(records, rawQuery) {
  return records
    .map((item) => ({
      ...item,
      SearchScore: getSearchScore(item, rawQuery)
    }))
    .filter((item) => item.SearchScore > 0)
    .sort((a, b) => {
      const scoreDiff = b.SearchScore - a.SearchScore;
      if (scoreDiff !== 0) return scoreDiff;

      return compareRecordsDefault(a, b);
    })
    .map(({ SearchScore, ...item }) => item);
}

function findBestBolMatch(items, bol, bidId) {
  const cleanBol = normalizeText(bol);
  const cleanBidId = normalizeText(bidId);

  if (!cleanBol) return null;

  const files = items.filter((item) => item.file);

  if (cleanBidId) {
    const exactMatch = files.find((item) => {
      const name = normalizeText(item.name);
      return name.includes(cleanBol) && name.includes(cleanBidId);
    });

    if (exactMatch) return exactMatch;
  }

  return files.find((item) => normalizeText(item.name).includes(cleanBol)) || null;
}

function findBestFinalSettleMatch(items, bol) {
  const cleanBol = normalizeText(bol);

  if (!cleanBol) return null;

  const files = items.filter((item) => item.file);

  const exactMatch = files.find((item) => {
    const name = normalizeText(item.name);
    return name.includes('finalsettle') && name.includes(cleanBol);
  });

  if (exactMatch) return exactMatch;

  return files.find((item) => normalizeText(item.name).includes(cleanBol)) || null;
}

function findBestDispatchSheetMatch(items, bol) {
  const cleanBol = normalizeText(bol);

  if (!cleanBol) return null;

  const files = items.filter((item) => item.file);

  const exactMatch = files.find((item) => {
    const name = normalizeText(item.name);
    return name.includes('dispatchsheet') && name.includes(cleanBol);
  });

  if (exactMatch) return exactMatch;

  return files.find((item) => normalizeText(item.name).includes(cleanBol)) || null;
}

function findFolderByExactName(items, folderName) {
  const target = normalizeSearchValue(folderName);

  if (!target) return null;

  return (
    items.find((item) => item.folder && normalizeSearchValue(item.name) === target) ||
    null
  );
}

function findFolderByBolPrefix(items, bol) {
  const cleanBol = normalizeText(bol);

  if (!cleanBol) return null;

  return (
    items.find((item) => {
      const name = normalizeText(item.name);
      return item.folder && name.startsWith(cleanBol);
    }) || null
  );
}

function findUploadTypeFolder(items, uploadType) {
  const target = normalizeText(uploadType);

  if (!target) return null;

  const folderItems = items.filter((item) => item.folder);

  return (
    folderItems.find((item) => normalizeText(item.name) === target) ||
    folderItems.find((item) => normalizeText(item.name).startsWith(target)) ||
    folderItems.find((item) => normalizeText(item.name).includes(target)) ||
    null
  );
}

function getDriverHintFromCompositeKey(compositeKey, bol) {
  const rawKey = String(compositeKey || '').trim();
  const rawBol = String(bol || '').trim();

  if (!rawKey || !rawBol) return '';

  const keyLower = rawKey.toLowerCase();
  const bolLower = rawBol.toLowerCase();
  const bolIndex = keyLower.indexOf(bolLower);

  if (bolIndex <= 0) return '';

  return rawKey.slice(0, bolIndex).trim();
}

function uniqueNonEmpty(values) {
  const seen = new Set();
  const output = [];

  values.forEach((value) => {
    const clean = String(value || '').trim();
    const key = normalizeSearchValue(clean);

    if (!key || seen.has(key)) return;

    seen.add(key);
    output.push(clean);
  });

  return output;
}

async function findLoadPhotoFolderForBol(token, bol, options = {}) {
  const loadPicturesFolderId = getLoadPicturesFolderId();

  const rootItems = await getAllChildrenFromFolder(
    token,
    process.env.DISPATCH_ONEDRIVE_ID,
    loadPicturesFolderId
  );

  const inactiveFolder = findFolderByExactName(rootItems, 'Inactive');
  const candidateDrivers = uniqueNonEmpty(options.candidateDrivers || []);
  const preferInactive = parseBoolean(options.operatorInactive);
  const activeDriverFolders = rootItems.filter((item) => item.folder && normalizeSearchValue(item.name) !== 'inactive');

  const scopeDefs = [];
  const matchLoadFolder = options.matchLoadFolder || findFolderByBolPrefix;

  if (preferInactive && inactiveFolder) {
    scopeDefs.push({ name: 'Inactive', parentFolder: inactiveFolder, folders: null, operatorInactive: true });
  }

  scopeDefs.push({ name: 'Active', parentFolder: null, folders: activeDriverFolders, operatorInactive: false });

  if (!preferInactive && inactiveFolder) {
    scopeDefs.push({ name: 'Inactive', parentFolder: inactiveFolder, folders: null, operatorInactive: true });
  }

  for (const scope of scopeDefs) {
    const folders = scope.folders || await getAllChildrenFromFolder(
      token,
      process.env.DISPATCH_ONEDRIVE_ID,
      scope.parentFolder.id
    );

    for (const driver of candidateDrivers) {
      const driverFolder = findFolderByExactName(folders, driver);
      if (!driverFolder) continue;

      const loadFolders = await getAllChildrenFromFolder(
        token,
        process.env.DISPATCH_ONEDRIVE_ID,
        driverFolder.id
      );

      const loadFolder = matchLoadFolder(loadFolders, bol);

      if (loadFolder) {
        return {
          loadFolder,
          driverFolder,
          driver: driverFolder.name,
          operatorInactive: scope.operatorInactive,
          matchStrategy: 'driver-folder-match'
        };
      }
    }
  }

  if (options.driverFoldersOnly) return null;

  // Last resort: the Upload Digest row only absolutely needs the BOL. If the driver
  // name from the order/digest does not match the OneDrive folder name exactly,
  // scan active and inactive driver folders for the BOL-prefixed load folder.
  for (const scope of scopeDefs) {
    const folders = scope.folders || await getAllChildrenFromFolder(
      token,
      process.env.DISPATCH_ONEDRIVE_ID,
      scope.parentFolder.id
    );

    for (const driverFolder of folders.filter((item) => item.folder)) {
      const loadFolders = await getAllChildrenFromFolder(
        token,
        process.env.DISPATCH_ONEDRIVE_ID,
        driverFolder.id
      );

      const loadFolder = matchLoadFolder(loadFolders, bol);

      if (loadFolder) {
        return {
          loadFolder,
          driverFolder,
          driver: driverFolder.name,
          operatorInactive: scope.operatorInactive,
          matchStrategy: 'bol-scan-match'
        };
      }
    }
  }

  return null;
}

function createLoadPaperworkError(message, statusCode, code) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function getLoadPaperworkErrorResponse(error) {
  if (error instanceof multer.MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') {
      return {
        status: 413,
        message: `Each file must be ${Math.round(MOBILE_UPLOAD_MAX_FILE_SIZE / (1024 * 1024))} MB or smaller.`
      };
    }

    if (error.code === 'LIMIT_FILE_COUNT' || error.code === 'LIMIT_UNEXPECTED_FILE') {
      return {
        status: 400,
        message: `Upload no more than ${MOBILE_UPLOAD_MAX_FILES} files at once.`
      };
    }

    return { status: 400, message: 'The upload form is invalid.' };
  }

  if (Number(error?.statusCode) >= 400 && Number(error?.statusCode) < 500) {
    return { status: Number(error.statusCode), message: error.message };
  }

  return {
    status: Number(error?.statusCode) === 503 ? 503 : 502,
    message: 'Load Paperwork storage is temporarily unavailable.'
  };
}

async function getLoadPaperworkRootFolder(token) {
  const driveId = String(process.env.DISPATCH_ONEDRIVE_ID || '').trim();
  const configuredFolderId = String(process.env.LOAD_PAPERWORK_FOLDER_ID || '').trim();

  if (!driveId) {
    throw createLoadPaperworkError(
      'Load Paperwork storage is not configured on the server.',
      503,
      'LOAD_PAPERWORK_STORAGE_NOT_CONFIGURED'
    );
  }

  if (configuredFolderId) {
    return { id: configuredFolderId, name: DEFAULT_LOAD_PAPERWORK_FOLDER_NAME };
  }

  const now = Date.now();
  if (
    cachedLoadPaperworkRootFolder?.driveId === driveId &&
    now - cachedLoadPaperworkRootFolderAt < LOAD_PAPERWORK_ROOT_CACHE_MS
  ) {
    return cachedLoadPaperworkRootFolder;
  }

  const rootItems = await getAllChildrenFromDriveRoot(token, driveId);
  const folder = findFolderByExactName(rootItems, DEFAULT_LOAD_PAPERWORK_FOLDER_NAME);

  if (!folder) {
    throw createLoadPaperworkError(
      'The Load Paperwork folder was not found in the Dispatch OneDrive.',
      404,
      'LOAD_PAPERWORK_ROOT_NOT_FOUND'
    );
  }

  cachedLoadPaperworkRootFolder = { ...folder, driveId };
  cachedLoadPaperworkRootFolderAt = now;
  return cachedLoadPaperworkRootFolder;
}

async function getLoadPaperworkOrder(token, orderIdValue, sourceListIdValue, photoStop = '') {
  const orderId = String(orderIdValue || '').trim();
  const sourceListId = String(sourceListIdValue || '').trim();

  if (!/^\d{1,12}$/.test(orderId) || !sourceListId) {
    throw createLoadPaperworkError(
      'A valid order reference is required.',
      400,
      'LOAD_PAPERWORK_INVALID_ORDER_REFERENCE'
    );
  }

  const lists = await getSearchableBidLists(token);
  const sourceList = lists.find((list) => normalizeText(list.listId) === normalizeText(sourceListId));

  if (!sourceList) {
    throw createLoadPaperworkError(
      'That order source is not available to Kole Connect.',
      404,
      'LOAD_PAPERWORK_ORDER_SOURCE_NOT_FOUND'
    );
  }

  const stopField = photoStop === 'pickup' ? 'Pickup_x0020_Offer_x0020_Date' : 'Expected_x0020_Delivery_x0020_Da';
  const fields = [
    ...(photoStop ? ['Status', 'Processed', 'FinalSettleSent', stopField] : []),
    'BOLNumber_x0028_Won_x0029_',
    'BidID',
    'Operator_x002f_Team',
    'TMSName',
    'Route',
    'Shipment_x0020_Origin',
    'Shipment_x0020_Destination'
  ].join(',');
  const item = await graphGet(
    token,
    `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${encodeURIComponent(sourceList.listId)}` +
      `/items/${encodeURIComponent(orderId)}?$select=id&$expand=fields($select=${fields})`
  );
  const itemFields = item.fields || {};
  if (photoStop && (sourceList.label !== 'Bid Listing' || isOrderEditSettled(itemFields) ||
      normalizeText(itemFields.Status) !== 'won' ||
      normalizeEasternDateOnly(itemFields[stopField]) !== formatEasternDate())) return null;

  return {
    id: String(item.id || orderId),
    SourceListId: sourceList.listId,
    SourceList: sourceList.label,
    BOL: String(itemFields.BOLNumber_x0028_Won_x0029_ || '').trim(),
    BidID: String(itemFields.BidID || '').trim(),
    Driver: String(getChoiceValue(itemFields.Operator_x002f_Team) || '').trim(),
    TMSName: String(itemFields.TMSName || '').trim(),
    Route: String(itemFields.Route || '').trim(),
    Origin: String(itemFields.Shipment_x0020_Origin || '').trim(),
    Destination: String(itemFields.Shipment_x0020_Destination || '').trim()
  };
}

async function resolveLoadPaperworkContext(token, orderId, sourceListId) {
  const driveId = String(process.env.DISPATCH_ONEDRIVE_ID || '').trim();
  const order = await getLoadPaperworkOrder(token, orderId, sourceListId);

  if (!order.BOL) {
    throw createLoadPaperworkError(
      'This order does not have a BOL number yet.',
      409,
      'LOAD_PAPERWORK_BOL_NOT_AVAILABLE'
    );
  }

  if (!order.TMSName) {
    throw createLoadPaperworkError(
      'This order does not have a TMS Name for its Load Paperwork folder.',
      409,
      'LOAD_PAPERWORK_TMS_NAME_NOT_AVAILABLE'
    );
  }

  const rootFolder = await getLoadPaperworkRootFolder(token);
  const tmsFolders = await getAllChildrenFromFolder(token, driveId, rootFolder.id);
  const tmsFolder = findLoadPaperworkTmsFolder(tmsFolders, order.TMSName);

  if (!tmsFolder) {
    throw createLoadPaperworkError(
      'The TMS Load Paperwork folder has not been created for this order.',
      404,
      'LOAD_PAPERWORK_TMS_FOLDER_NOT_FOUND'
    );
  }

  const loadFolders = await getAllChildrenFromFolder(token, driveId, tmsFolder.id);
  const loadMatch = findLoadPaperworkLoadFolder(loadFolders, order);

  if (!loadMatch.folder) {
    throw createLoadPaperworkError(
      loadMatch.ambiguous
        ? 'More than one Load Paperwork folder matches this order. Check the OneDrive folder names before uploading.'
        : 'The Load Paperwork folder has not been created for this order yet.',
      loadMatch.ambiguous ? 409 : 404,
      loadMatch.ambiguous ? 'LOAD_PAPERWORK_FOLDER_AMBIGUOUS' : 'LOAD_PAPERWORK_FOLDER_NOT_FOUND'
    );
  }

  const items = await getAllChildrenFromFolder(token, driveId, loadMatch.folder.id);

  return {
    driveId,
    order,
    rootFolder,
    tmsFolder,
    loadFolder: loadMatch.folder,
    matchStrategy: loadMatch.matchStrategy,
    items
  };
}

async function getMobilePaperworkContentResponse(token, paperworkContext, document) {
  const response = await fetchWithTimeoutAndRetry(
    `https://graph.microsoft.com/v1.0/drives/${encodeURIComponent(paperworkContext.driveId)}` +
      `/items/${encodeURIComponent(paperworkContext.loadFolder.id)}` +
      `:/${encodeURIComponent(document.name)}:/content`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/pdf'
      }
    },
    { maxRetries: GRAPH_READ_RETRIES }
  );

  if (!response.ok || !response.body) {
    await response.arrayBuffer().catch(() => null);

    if (response.status === 404) {
      throw createLoadPaperworkError(
        'That paperwork is not available for this load.',
        404,
        'MOBILE_PAPERWORK_DOCUMENT_NOT_AVAILABLE'
      );
    }

    throw createLoadPaperworkError(
      'Microsoft Graph could not read this paperwork.',
      502,
      'MOBILE_PAPERWORK_CONTENT_UNAVAILABLE'
    );
  }

  return response;
}

function getMobilePaperworkContentDisposition(name) {
  const normalizedName = String(name || 'paperwork.pdf')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim();
  const asciiName = normalizedName
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_') || 'paperwork.pdf';
  const encodedName = encodeURIComponent(normalizedName || 'paperwork.pdf')
    .replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);

  return `inline; filename="${asciiName}"; filename*=UTF-8''${encodedName}`;
}

function buildLoadPaperworkResponse(context) {
  return {
    success: true,
    order: {
      id: context.order.id,
      sourceListId: context.order.SourceListId,
      BOL: context.order.BOL,
      BidID: context.order.BidID
    },
    folder: {
      id: String(context.loadFolder.id || ''),
      name: String(context.loadFolder.name || ''),
      webUrl: String(context.loadFolder.webUrl || ''),
      tmsFolderName: String(context.tmsFolder.name || '')
    },
    files: cleanLoadPaperworkFiles(context.items),
    matchStrategy: context.matchStrategy
  };
}

function getArchiveYear(displayName) {
  const match = String(displayName || '').match(/^Bid Listing Archive (\d{4})$/);
  if (!match) return null;

  const year = Number(match[1]);

  if (year < ARCHIVE_YEAR_MIN) return null;

  return year;
}

function getMaximumReportYear() {
  return Math.max(ARCHIVE_YEAR_MIN, Number(getEasternParts().year || ARCHIVE_YEAR_MIN) + 1);
}

function getBidReportSourceListsFromLists(lists = [], requestedYears = []) {
  const years = new Set(
    (Array.isArray(requestedYears) ? requestedYears : [requestedYears])
      .map(Number)
      .filter(Number.isInteger)
  );
  const currentList = lists.find((list) => list.label === 'Bid Listing') || null;
  const archives = lists
    .filter((list) => list.label !== 'Bid Listing' && years.has(Number(list.year)))
    .sort((a, b) => Number(a.year || 0) - Number(b.year || 0));

  return [currentList, ...archives].filter(Boolean);
}

async function getBidReportSourceLists(token, requestedYears = []) {
  const lists = await getSearchableBidLists(token);
  return getBidReportSourceListsFromLists(lists, requestedYears);
}

function getBidReportItemSourceList(item, fallbackSourceList = null) {
  return item?.KoleSourceList || item?.sourceList || fallbackSourceList || null;
}

function tagBidReportItem(item, sourceList) {
  return {
    ...item,
    KoleSourceList: sourceList
  };
}

function getBidReportDedupeKey(item) {
  const record = item?.record || item || {};
  const fields = record.fields || record;
  const bidId = normalizeText(fields.BidID);
  const bol = normalizeText(
    fields.BOLNumber_x0028_Won_x0029_ ?? fields.BOL
  );
  const sourceList = getBidReportItemSourceList(item, getBidReportItemSourceList(record));
  const sourceListId = String(sourceList?.listId || fields.SourceListId || '').trim();
  const itemId = String(record.id || fields.id || '').trim();

  if (bidId) return `bid:${bidId}`;
  if (bol) return `bol:${bol}`;
  return sourceListId && itemId ? `item:${sourceListId}:${itemId}` : '';
}

function isLiveBidReportItem(item) {
  const record = item?.record || item || {};
  const sourceList = getBidReportItemSourceList(item, getBidReportItemSourceList(record));
  return sourceList?.label === 'Bid Listing';
}

function dedupeBidReportItems(items = []) {
  const recordsByKey = new Map();
  const unkeyed = [];
  let duplicateRecordsRemoved = 0;

  items.forEach((item) => {
    const key = getBidReportDedupeKey(item);
    if (!key) {
      unkeyed.push(item);
      return;
    }

    const existing = recordsByKey.get(key);
    if (!existing) {
      recordsByKey.set(key, item);
      return;
    }

    duplicateRecordsRemoved += 1;
    if (isLiveBidReportItem(item) && !isLiveBidReportItem(existing)) {
      recordsByKey.set(key, item);
    }
  });

  return {
    items: [...recordsByKey.values(), ...unkeyed],
    duplicateRecordsRemoved
  };
}

function buildBidReportSourceSummary(sourceLists = [], requestedYear = '') {
  return {
    label: sourceLists.map((list) => list.label).join(', ') || 'Bid Listing',
    year: requestedYear,
    listId: sourceLists.length === 1 ? sourceLists[0].listId : '',
    sources: sourceLists.map((list) => ({
      label: list.label,
      year: list.year,
      listId: list.listId
    }))
  };
}

async function getBidReportItemsFromSources(token, sourceLists, fieldSelect) {
  const settled = await mapSequentialSettled(sourceLists, async (sourceList) => {
    const selectedFields = typeof fieldSelect === 'function' ? fieldSelect(sourceList) : fieldSelect;
    const bundle = await getAllListItemsWithFieldsResilient(token, sourceList.listId, selectedFields);
    return {
      sourceList,
      items: (bundle.items || []).map((item) => tagBidReportItem(item, sourceList)),
      usedFallback: bundle.usedFallback,
      warning: bundle.warning
    };
  });
  const fulfilledBundles = settled
    .filter((result) => result.status === 'fulfilled')
    .map((result) => result.value);
  const failedLists = settled
    .map((result, index) => ({ result, list: sourceLists[index] }))
    .filter((entry) => entry.result.status === 'rejected')
    .map((entry) => ({
      SourceList: entry.list.label,
      error: entry.result.reason?.message || 'Unknown Bid Listing source failure'
    }));

  if (fulfilledBundles.length === 0) {
    const error = new Error(failedLists[0]?.error || 'Unable to load any Bid Listing report source.');
    error.statusCode = 500;
    throw error;
  }

  const sourceWarnings = fulfilledBundles
    .filter((bundle) => bundle.usedFallback)
    .map((bundle) => ({
      SourceList: bundle.sourceList.label,
      warning: 'Selected field fetch failed for this source, so the server retried with full fields.',
      detail: bundle.warning
    }));
  const scannedRecords = fulfilledBundles.reduce((sum, bundle) => sum + bundle.items.length, 0);
  const deduped = dedupeBidReportItems(fulfilledBundles.flatMap((bundle) => bundle.items));

  return {
    items: deduped.items,
    duplicateRecordsRemoved: deduped.duplicateRecordsRemoved,
    scannedRecords,
    sourceWarnings,
    failedLists
  };
}

async function getSearchableBidLists(token, forceRefresh = false) {
  const now = Date.now();

  if (!forceRefresh && cachedBidLists && now - cachedBidListsAt < BID_LIST_CACHE_MS) {
    return cachedBidLists;
  }

  const data = await graphGet(
    token,
    `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists?$select=id,displayName,list`
  );

  const lists = (data.value || [])
    .filter((list) => list?.list?.hidden !== true)
    .map((list) => {
      const displayName = list.displayName || '';
      const archiveYear = getArchiveYear(displayName);

      if (displayName === 'Bid Listing') {
        return {
          listId: list.id,
          label: 'Bid Listing',
          year: 'Current',
          sortOrder: 0
        };
      }

      if (archiveYear) {
        return {
          listId: list.id,
          label: displayName,
          year: String(archiveYear),
          sortOrder: 9999 - archiveYear
        };
      }

      return null;
    })
    .filter(Boolean)
    .sort((a, b) => a.sortOrder - b.sortOrder);

  cachedBidLists = lists;
  cachedBidListsAt = now;

  return lists;
}

function cleanBidItem(item, sourceList) {
  const fields = item.fields || {};

  return {
    id: item.id || '',
    CreatedAt: item.createdDateTime || '',
    LastModifiedDateTime: item.lastModifiedDateTime || '',
    SourceListId: sourceList.listId,
    SourceList: sourceList.label,
    SourceYear: sourceList.year,

    BOL: fields.BOLNumber_x0028_Won_x0029_ || '',
    BidID: fields.BidID || '',
    Customer: fields.Company || '',
    CustomerCode: fields.CustomerCode || '',
    Origin: fields.Shipment_x0020_Origin || '',
    Destination: fields.Shipment_x0020_Destination || '',
    Status: fields.Status || '',
    Truck: fields.Truck_x0020_Number || '',
    Driver: fields.Operator_x002f_Team || '',
    TMSName: fields.TMSName || '',
    OperatorInactive: fields.OperatorInactive ?? false,
    PickupDate: fields.Pickup_x0020_Offer_x0020_Date || '',
    DeliveryDate: fields.Expected_x0020_Delivery_x0020_Da || '',
    PermitsEscortFees: fields.Permits_x002f_Escort_x0020_Fees_ || '',
    Processed: fields.Processed ?? false,
    IsProcessed: parseBoolean(fields.Processed),
    IsSettled: parseBoolean(fields.Processed)
  };
}

function buildNoBolBidListingResponse(records, sourceList) {
  const rows = records
    .filter((record) => !String(record.BOL || '').trim())
    .map((record) => ({
      id: record.id,
      SourceListId: record.SourceListId,
      BidID: record.BidID,
      Customer: record.Customer,
      Driver: record.Driver,
      Status: record.Status,
      PickupDate: record.PickupDate,
      DeliveryDate: record.DeliveryDate,
      Origin: record.Origin,
      Destination: record.Destination,
      CreatedAt: record.CreatedAt,
      LastModifiedDateTime: record.LastModifiedDateTime
    }))
    .sort((a, b) => {
      const createdDiff = (Date.parse(b.CreatedAt) || 0) - (Date.parse(a.CreatedAt) || 0);
      if (createdDiff !== 0) return createdDiff;

      const numericIdDiff = Number(b.id || 0) - Number(a.id || 0);
      if (Number.isFinite(numericIdDiff) && numericIdDiff !== 0) return numericIdDiff;

      return String(b.id || '').localeCompare(String(a.id || ''), undefined, { numeric: true });
    });

  return {
    success: true,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    dataSource: sourceList.label,
    count: rows.length,
    rows
  };
}

function getBidSearchFieldSelect() {
  return [
    'BOLNumber_x0028_Won_x0029_',
    'BidID',
    'Company',
    'CustomerCode',
    'Shipment_x0020_Origin',
    'Shipment_x0020_Destination',
    'Status',
    'Truck_x0020_Number',
    'Operator_x002f_Team',
    'TMSName',
    'OperatorInactive',
    'Pickup_x0020_Offer_x0020_Date',
    'Expected_x0020_Delivery_x0020_Da',
    'Permits_x002f_Escort_x0020_Fees_',
    'Processed'
  ].join(',');
}

function getBidItemsCacheKey(sourceList) {
  return `${sourceList?.listId || ''}|${sourceList?.year || ''}|${sourceList?.label || ''}`;
}

async function getAllBidItemsFromList(token, sourceList, options = {}) {
  const { forceRefresh = false } = options;
  const cacheKey = getBidItemsCacheKey(sourceList);

  if (!forceRefresh) {
    const cached = getCacheRecord(cachedBidItemsByList, cacheKey, BID_ITEM_CACHE_MS);
    if (cached) return cached;
  }

  const revision = cachedBidItemsByList.revision;
  return coalesceRequest(`bid-items:${revision}:${cacheKey}:${forceRefresh}`, async () => {
    const bundle = await getAllListItemsWithFieldsResilient(token, sourceList.listId, getBidSearchFieldSelect(), {
      mapItem: (item) => cleanBidItem(item, sourceList)
    });
    const records = bundle.items;
    if (revision === cachedBidItemsByList.revision) setCacheRecord(cachedBidItemsByList, cacheKey, records, 24);
    return records;
  });
}

function buildRecordResponse(data, sourceList) {
  const f = data.fields || {};

  return {
    success: true,
    id: data.id || '',
    SourceListId: sourceList?.listId || '',
    SourceList: sourceList?.label || '',
    SourceYear: sourceList?.year || '',

    BOL: f.BOLNumber_x0028_Won_x0029_ || '',
    BidID: f.BidID || '',
    Customer: f.Company || '',
    Requestor: f.Requestor || '',
    Origin: f.Shipment_x0020_Origin || '',
    Destination: f.Shipment_x0020_Destination || '',
    Driver: f.Operator_x002f_Team || '',
    Truck: f.Truck_x0020_Number || '',
    Status: getFlexibleFieldValue(f.Status) || '',
    Freight: f.Freight_x0020_Description || '',
    Length: f.Length || '',
    Width: f.Width || '',
    Height: f.Height || '',
    LoadedMiles: f.Loaded_x0020_Miles || '',
    EmptyMiles: f.Empty_x0020__x0028_Deadhead_x002 || '',
    QuotedTotal: f.Quoted_x0020_Total || '',
    RatePerMile: f._x0024__x0020_Per_x0020_Mile || '',
    PickupDate: f.Pickup_x0020_Offer_x0020_Date || '',
    DeliveryDate: f.Expected_x0020_Delivery_x0020_Da || '',
    PickupTime: f.Pickup1PickupTime || '',
    PickupAMPM: f.Pickup1AMorPM || '',
    DeliveryTime: f.Delivery1Time || '',
    DeliveryAMPM: f.Delivery1AMorPM || '',
    AircraftRelated: f.Aircraft_x0020_Related_x003f_ ?? '',
    TeamRequired: f.Team_x0020_Required ?? '',
    Route: f.Route || '',
    OperatorInactive: f.OperatorInactive ?? false,

    Pickup1Name: f.Pickup1Name || '',
    Pickup1Address1: f.Pickup1Address1 || '',
    Pickup1City: f.Pickup1City || '',
    Pickup1State: f.Pickup2State || '',
    Pickup1Zip: f.Pickup2Zip || '',
    Pickup1ContactName: f.Pickup1ContactName || '',
    Pickup1ContactNumber: f.Pickup1ContactNumber || '',
    Pickup1TimeSnapshot: f.Pickup1TimeSnapshot || '',

    Delivery1Name: f.Delivery1Name || '',
    Delivery1Address1: f.Deliver1Address1 || '',
    Delivery1City: f.Delivery1City || '',
    Delivery1State: f.Delivery1State || '',
    Delivery1Zip: f.Delivery1Zip || '',
    Delivery1ContactName: f.Delivery1ContactName || '',
    Delivery1ContactNumber: f.Delivery1ContactNumber || '',
    Delivery1TimeSnapshot: f.Delivery1TimeSnapshot || '',

    Item1QTY: f.Item1QTY || '',
    Item1Description: f.Item1Description || '',
    Item1Serial: f.Item1Serial || '',
    Item1Dimensions: f.Item1Dimensions || '',
    EstimatedWeight: f.EstimatedWeight || '',
    TotalPieces: f.TotalPieces || '',
    ShipperNumber: f.ShipperNumber || '',
    Contract: f.Contract || '',

    PermitsEscortFees: f.Permits_x002f_Escort_x0020_Fees_ || '',
    EstimatedDriverPay: f.EstimatedDriverPay || '',
    NetPayabletoDriver: f.NetPayabletoDriver || '',
    NoOfTarpsNeeded: f.No_x002e_ofTarpsNeeded || '',
    TarpingBilled: f.TarpingBilled || '',
    FuelSurchargeBilled: f.FuelSurchargeBilled || '',
    LinehaulBilled: f.LinehaulBilled || '',
    TarpingDriverPay: f.TarpingDriverPay || '',
    FuelSurchargeDriverPay: f.FuelSurchargeDriverPay || '',
    LinehaulDriverPay: f.LinehaulDriverPay || '',
    AdditionalCharges: f.AdditionalCharges || '',
    AdditionalDriverPay: f.AdditionalDriverPay || '',
    Processed: f.Processed ?? '',
    FinalSettleSent: f.FinalSettleSent ?? '',
    PpwrkSubmitted: f.PpwrkSubmitted || '',
    PpwrkSubmittedTime: f.PpwrkSubmittedTime || '',
    CustomerCode: f.CustomerCode || '',
    TMSName: f.TMSName || '',
    WrittentoExcel: f.WrittentoExcel ?? '',
    ExcelWriteStatus: f.ExcelWriteStatus || '',
    LastModifiedDateTime: data.lastModifiedDateTime || '',
    ETag: data.eTag || data['@odata.etag'] || ''
  };
}

const ORDER_EDIT_STATUS_VALUES = new Map([
  ['-', '-'],
  ['QUOTE', 'Quote'],
  ['WON', 'Won'],
  ['LOST', 'Lost'],
  ['CAN', 'CAN'],
  ['TONU', 'TONU']
]);

const ORDER_EDIT_TERMINAL_STATUSES = new Set(['CAN', 'TONU']);

const ORDER_EDIT_FIELD_DEFINITIONS = {
  Status: { field: 'Status', label: 'Status', type: 'status' },
  Requestor: { field: 'Requestor', label: 'Requestor', type: 'text' },
  Freight: { field: 'Freight_x0020_Description', label: 'Freight', type: 'text' },
  Origin: { field: 'Shipment_x0020_Origin', label: 'Origin', type: 'text' },
  Destination: { field: 'Shipment_x0020_Destination', label: 'Destination', type: 'text' },
  PickupDate: { field: 'Pickup_x0020_Offer_x0020_Date', label: 'Pickup date', type: 'date' },
  PickupTime: { field: 'Pickup1PickupTime', label: 'Pickup time', type: 'text' },
  PickupAMPM: { field: 'Pickup1AMorPM', label: 'Pickup AM/PM', type: 'ampm' },
  DeliveryDate: { field: 'Expected_x0020_Delivery_x0020_Da', label: 'Delivery date', type: 'date' },
  DeliveryTime: { field: 'Delivery1Time', label: 'Delivery time', type: 'text' },
  DeliveryAMPM: { field: 'Delivery1AMorPM', label: 'Delivery AM/PM', type: 'ampm' },
  Length: { field: 'Length', label: 'Length', type: 'number' },
  Width: { field: 'Width', label: 'Width', type: 'number' },
  Height: { field: 'Height', label: 'Height', type: 'number' },
  TeamRequired: { field: 'Team_x0020_Required', label: 'Team required', type: 'yesNo' },
  AircraftRelated: { field: 'Aircraft_x0020_Related_x003f_', label: 'Aircraft related', type: 'yesNo' },
  Pickup1Name: { field: 'Pickup1Name', label: 'Pickup location', type: 'text' },
  Pickup1Address1: { field: 'Pickup1Address1', label: 'Pickup address', type: 'text' },
  Pickup1City: { field: 'Pickup1City', label: 'Pickup city', type: 'text' },
  Pickup1State: { field: 'Pickup2State', label: 'Pickup state', type: 'text' },
  Pickup1Zip: { field: 'Pickup2Zip', label: 'Pickup ZIP', type: 'text' },
  Pickup1ContactName: { field: 'Pickup1ContactName', label: 'Pickup contact', type: 'text' },
  Pickup1ContactNumber: { field: 'Pickup1ContactNumber', label: 'Pickup contact number', type: 'text' },
  Delivery1Name: { field: 'Delivery1Name', label: 'Delivery location', type: 'text' },
  Delivery1Address1: { field: 'Deliver1Address1', label: 'Delivery address', type: 'text' },
  Delivery1City: { field: 'Delivery1City', label: 'Delivery city', type: 'text' },
  Delivery1State: { field: 'Delivery1State', label: 'Delivery state', type: 'text' },
  Delivery1Zip: { field: 'Delivery1Zip', label: 'Delivery ZIP', type: 'text' },
  Delivery1ContactName: { field: 'Delivery1ContactName', label: 'Delivery contact', type: 'text' },
  Delivery1ContactNumber: { field: 'Delivery1ContactNumber', label: 'Delivery contact number', type: 'text' },
  Item1QTY: { field: 'Item1QTY', label: 'Freight quantity', type: 'number' },
  Item1Description: { field: 'Item1Description', label: 'Freight item description', type: 'text' },
  Item1Serial: { field: 'Item1Serial', label: 'Serial number', type: 'text' },
  Item1Dimensions: { field: 'Item1Dimensions', label: 'Item dimensions', type: 'text' },
  EstimatedWeight: { field: 'EstimatedWeight', label: 'Estimated weight', type: 'number' },
  TotalPieces: { field: 'TotalPieces', label: 'Total pieces', type: 'number' },
  ShipperNumber: { field: 'ShipperNumber', label: 'Shipper number', type: 'text' },
  Contract: { field: 'Contract', label: 'Contract', type: 'text' }
};

function normalizeOrderEditStatus(value) {
  return String(getFlexibleFieldValue(value) || value || '').trim().toUpperCase();
}

function isOrderEditSettled(fields = {}) {
  return parseBoolean(fields.Processed) || parseBoolean(fields.FinalSettleSent);
}

function getOrderEditDateOnly(value) {
  const raw = String(value || '').trim();
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : '';
}

function normalizeOrderEditValue(definition, value, currentValue) {
  if (definition.type === 'status') {
    const normalized = normalizeOrderEditStatus(value);
    if (!ORDER_EDIT_STATUS_VALUES.has(normalized)) {
      const error = new Error('That status is not available for Kole Connect order editing.');
      error.statusCode = 400;
      throw error;
    }
    return ORDER_EDIT_STATUS_VALUES.get(normalized);
  }

  if (definition.type === 'date') {
    const cleanDate = getOrderEditDateOnly(value);
    if (!String(value || '').trim()) return null;
    if (!cleanDate) {
      const error = new Error(`${definition.label} must be a valid date.`);
      error.statusCode = 400;
      throw error;
    }

    const currentDateText = String(currentValue || '').trim();
    const currentTimeSuffix = currentDateText.match(/^\d{4}-\d{2}-\d{2}(T.+)$/)?.[1] || 'T12:00:00Z';
    return `${cleanDate}${currentTimeSuffix}`;
  }

  if (definition.type === 'number') {
    const isBlank = value === null || value === undefined || String(value).trim() === '';
    if (isBlank) return typeof currentValue === 'string' ? '' : null;

    const cleanNumberText = String(value).replace(/,/g, '').trim();
    const number = Number(cleanNumberText);
    if (!Number.isFinite(number) || number < 0) {
      const error = new Error(`${definition.label} must be zero or greater.`);
      error.statusCode = 400;
      throw error;
    }

    return typeof currentValue === 'string' ? cleanNumberText : number;
  }

  if (definition.type === 'ampm') {
    const cleanValue = String(value || '').trim().toUpperCase();
    if (!['', 'AM', 'PM'].includes(cleanValue)) {
      const error = new Error(`${definition.label} must be AM or PM.`);
      error.statusCode = 400;
      throw error;
    }
    return cleanValue;
  }

  if (definition.type === 'yesNo') {
    const cleanValue = String(value ?? '').trim();
    const normalized = cleanValue.toLowerCase();

    if (typeof currentValue === 'boolean') {
      if (['yes', 'true', '1'].includes(normalized)) return true;
      if (['no', 'false', '0', ''].includes(normalized)) return false;

      const error = new Error(`${definition.label} must be Yes or No.`);
      error.statusCode = 400;
      throw error;
    }

    return cleanValue;
  }

  const cleanValue = String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (cleanValue.length > 20000) {
    const error = new Error(`${definition.label} is too long.`);
    error.statusCode = 400;
    throw error;
  }
  return cleanValue;
}

function orderEditValuesMatch(definition, a, b) {
  if (definition.type === 'date') return getOrderEditDateOnly(a) === getOrderEditDateOnly(b);
  if (definition.type === 'number') {
    const aBlank = a === null || a === undefined || a === '';
    const bBlank = b === null || b === undefined || b === '';
    if (aBlank && bBlank) return true;
    return Number(a) === Number(b);
  }
  if (definition.type === 'yesNo' && (typeof a === 'boolean' || typeof b === 'boolean')) {
    return parseBoolean(a) === parseBoolean(b);
  }
  return String(getFlexibleFieldValue(a) ?? a ?? '').trim() === String(getFlexibleFieldValue(b) ?? b ?? '').trim();
}

function formatOrderEditAuditValue(value) {
  if (value === null || value === undefined || value === '') return '(blank)';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  const dateOnly = getOrderEditDateOnly(value);
  if (dateOnly && String(value).includes('T')) return dateOnly;
  return String(getFlexibleFieldValue(value) ?? value).trim() || '(blank)';
}

function clearOrderEditCaches() {
  cachedBidItemsByList.clear();
  cachedLargeReports.delete('cachedOperationsToday');
  cachedOperationsTodayAt = 0;
  cachedLargeReports.delete('cachedDashboardBidSource');
}

function formatEasternDate(date = new Date()) {
  return getCachedDateFormatter('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

function formatEasternTimestamp(date = new Date()) {
  return getCachedDateFormatter('en-US', {
    timeZone: 'America/New_York',
    month: '2-digit',
    day: '2-digit',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  }).format(date);
}

function formatEasternTimestampText(date = new Date()) {
  const parts = getCachedDateFormatter('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(date);

  const byType = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${byType.year}-${byType.month}-${byType.day} ${byType.hour}:${byType.minute}:${byType.second}`;
}

function formatEasternListTimestampText(date = new Date()) {
  const parts = getCachedDateFormatter('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);

  const byType = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${byType.month}/${byType.day}/${byType.year} ${byType.hour}:${byType.minute}:${byType.second}`;
}

function isValidDateInput(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '').trim());
}

function addDaysToDateInput(dateValue, days) {
  const [year, month, day] = String(dateValue || formatEasternDate())
    .split('-')
    .map(Number);

  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + Number(days || 0));

  return [
    date.getUTCFullYear(),
    String(date.getUTCMonth() + 1).padStart(2, '0'),
    String(date.getUTCDate()).padStart(2, '0')
  ].join('-');
}

function getOperationsTargetDate(value) {
  const candidate = String(value || '').trim();
  return isValidDateInput(candidate) ? candidate : formatEasternDate();
}

function buildOperationsRecord(item, sourceList) {
  const fields = item.fields || {};

  return {
    id: item.id || '',
    SourceListId: sourceList.listId,
    SourceYear: sourceList.year,

    BOL: fields.BOLNumber_x0028_Won_x0029_ || '',
    BidID: fields.BidID || '',
    Customer: fields.Company || '',
    CustomerCode: fields.CustomerCode || '',
    Origin: fields.Shipment_x0020_Origin || '',
    Destination: fields.Shipment_x0020_Destination || '',
    Driver: fields.Operator_x002f_Team || '',
    Truck: fields.Truck_x0020_Number || '',

    PickupDate: fields.Pickup_x0020_Offer_x0020_Date || '',
    DeliveryDate: fields.Expected_x0020_Delivery_x0020_Da || '',

    PickupTime: fields.Pickup1PickupTime ?? '',
    PickupAMPM: fields.Pickup1AMorPM ?? '',
    DeliveryTime: fields.Delivery1Time ?? '',
    DeliveryAMPM: fields.Delivery1AMorPM ?? '',

    Status: fields.Status || '',
    Processed: fields.Processed ?? false,
    IsProcessed: parseBoolean(fields.Processed),
    IsSettled: parseBoolean(fields.Processed)
  };
}

function normalizeBolKey(value) {
  return String(value || '').trim().toUpperCase();
}


function normalizeEasternDateOnly(value) {
  if (!value) return '';

  const raw = String(value).trim();
  const dateOnlyMatch = raw.match(/^(\d{4}-\d{2}-\d{2})/);

  if (dateOnlyMatch && !raw.includes('T')) {
    return dateOnlyMatch[1];
  }

  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return '';

  return getCachedDateFormatter('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(parsed);
}

const QUOTE_ENGINE_CHOICE_COLUMNS = Object.freeze([
  {
    key: 'company',
    columnName: 'Company',
    label: 'Company'
  },
  {
    key: 'truck',
    columnName: 'Truck_x0020_Number',
    label: 'Truck Number'
  },
  {
    key: 'operator',
    columnName: 'Operator_x002f_Team',
    label: 'Operator / Team'
  }
]);

const QUOTE_ENGINE_REQUIRED_WRITABLE_COLUMNS = Object.freeze([
  'BidID',
  'Requestor',
  'Date_x0020_Solicited',
  'Ready_x0020_Date',
  'Pickup_x0020_Offer_x0020_Date',
  'Expected_x0020_Delivery_x0020_Da',
  'EnableTracking',
  'Freight_x0020_Description',
  'Length',
  'Width',
  'Height',
  'Operator_x0020_Starting_x0020_Lo',
  'Shipment_x0020_Origin',
  'Shipment_x0020_Destination',
  'Empty_x0020__x0028_Deadhead_x002',
  'Loaded_x0020_Miles',
  'Team_x0020_Required',
  'Permits_x002f_Escort_x0020_Fees_',
  'Quoted_x0020_Total',
  'Aircraft_x0020_Related_x003f_',
  'Status'
]);

function getQuoteEnginePolicyRate(emptyMiles) {
  return emptyMiles > QUOTE_ENGINE_HIGH_DEADHEAD_THRESHOLD_MILES
    ? QUOTE_ENGINE_HIGH_DEADHEAD_ALL_MILE_RATE
    : QUOTE_ENGINE_STANDARD_ALL_MILE_RATE;
}

function getQuoteEngineMinimumCharge() {
  const configured = Number(process.env.QUOTE_ENGINE_MINIMUM_CHARGE);
  return Number.isFinite(configured) && configured > 0 ? configured : 0;
}

function getQuoteEngineHighConfidenceMatchCount() {
  const configured = Number(process.env.QUOTE_ENGINE_HIGH_CONFIDENCE_MATCH_COUNT);
  return Number.isInteger(configured) && configured > 0 ? configured : 0;
}

function createQuoteEngineError(message, statusCode = 400, code = '') {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (code) error.code = code;
  return error;
}

async function getQuoteEngineCurrentList(token) {
  const lists = await getSearchableBidLists(token);
  const currentList = lists.find((list) => list.label === 'Bid Listing');

  if (!currentList) {
    throw createQuoteEngineError('Bid Listing was not found.', 404, 'QUOTE_LIST_NOT_FOUND');
  }

  return currentList;
}

async function getAllQuoteEngineColumns(token, listId, siteId = process.env.SITE_ID) {
  let url = `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${listId}/columns?$select=id,name,displayName,required,hidden,readOnly,lookup,text,number,currency,dateTime,boolean,choice&$top=999`;
  const columns = [];

  while (url) {
    let data;

    try {
      data = await graphGet(token, url);
    } catch (error) {
      if (columns.length > 0) throw error;
      data = await graphGet(
        token,
        `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${listId}/columns?$top=999`
      );
    }

    columns.push(...(data.value || []));
    url = data['@odata.nextLink'] || null;
  }

  return columns;
}

async function getQuoteEngineSchema(token, currentList, forceRefresh = false) {
  const now = Date.now();

  if (
    !forceRefresh &&
    cachedQuoteEngineSchema &&
    cachedQuoteEngineSchema.listId === currentList.listId &&
    now - cachedQuoteEngineSchemaAt < QUOTE_ENGINE_SCHEMA_CACHE_MS
  ) {
    return cachedQuoteEngineSchema;
  }

  const columns = await getAllQuoteEngineColumns(token, currentList.listId);
  const columnsByName = new Map(
    columns
      .filter((column) => column?.name)
      .map((column) => [column.name, column])
  );

  const missingColumns = QUOTE_ENGINE_REQUIRED_WRITABLE_COLUMNS.filter((name) => {
    const column = columnsByName.get(name);
    return !column || column.readOnly === true;
  });

  if (missingColumns.length > 0) {
    throw createQuoteEngineError(
      'Quote publishing is unavailable because required Bid Listing fields are missing or read-only. Ask an administrator to review the Quote Engine mapping.',
      503,
      'QUOTE_SCHEMA_MISMATCH'
    );
  }

  const quoteChoices = {};

  QUOTE_ENGINE_CHOICE_COLUMNS.forEach((definition) => {
    const column = columnsByName.get(definition.columnName);
    const choices = Array.isArray(column?.choice?.choices)
      ? column.choice.choices.map((value) => String(value || '').trim()).filter(Boolean)
      : [];

    if (
      !column ||
      column.readOnly === true ||
      choices.length === 0
    ) {
      throw createQuoteEngineError(
        `${definition.label} choice metadata does not match the Bid Listing configuration.`,
        503,
        'QUOTE_CHOICE_SCHEMA_MISMATCH'
      );
    }

    quoteChoices[definition.key] = {
      ...definition,
      choices,
      writeField: column.name
    };
  });

  cachedQuoteEngineSchema = {
    listId: currentList.listId,
    listLabel: currentList.label,
    columnsByName,
    quoteChoices
  };
  cachedQuoteEngineSchemaAt = now;

  return cachedQuoteEngineSchema;
}

function normalizeQuoteChoiceValue(value) {
  const trimmed = String(value || '').trim();
  return trimmed === '-' ? '-' : normalizeSearchValue(trimmed);
}

function getUnambiguousQuoteChoiceOptions(items = []) {
  const grouped = new Map();

  items.forEach((value) => {
    const normalized = normalizeQuoteChoiceValue(value);
    if (!normalized) return;
    if (!grouped.has(normalized)) grouped.set(normalized, []);
    grouped.get(normalized).push(value);
  });

  return [...grouped.values()]
    .filter((matches) => matches.length === 1)
    .map((matches) => matches[0])
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
}

function resolveQuoteChoiceValue(choiceDefinition, requestedValue) {
  const normalized = normalizeQuoteChoiceValue(requestedValue);
  if (!normalized) {
    throw createQuoteEngineError(`${choiceDefinition.label} is required.`, 400, 'QUOTE_CHOICE_REQUIRED');
  }

  const matches = choiceDefinition.choices.filter((value) => normalizeQuoteChoiceValue(value) === normalized);

  if (matches.length === 0) {
    throw createQuoteEngineError(
      `${choiceDefinition.label} "${String(requestedValue || '').trim()}" is not an approved Bid Listing choice.`,
      400,
      'QUOTE_CHOICE_NOT_FOUND'
    );
  }

  if (matches.length > 1) {
    throw createQuoteEngineError(
      `${choiceDefinition.label} "${String(requestedValue || '').trim()}" matches more than one configured choice. Resolve the duplicate before publishing.`,
      409,
      'QUOTE_CHOICE_AMBIGUOUS'
    );
  }

  return matches[0];
}

async function getQuoteEngineOptionsPayload(token, forceRefresh = false) {
  const now = Date.now();

  if (!forceRefresh && cachedQuoteEngineOptions && now - cachedQuoteEngineOptionsAt < QUOTE_ENGINE_OPTIONS_CACHE_MS) {
    return cachedQuoteEngineOptions;
  }

  const currentList = await getQuoteEngineCurrentList(token);
  const schema = await getQuoteEngineSchema(token, currentList, forceRefresh);
  const companyOptions = getUnambiguousQuoteChoiceOptions(schema.quoteChoices.company.choices);
  const truckOptions = getUnambiguousQuoteChoiceOptions(schema.quoteChoices.truck.choices);
  const operatorOptions = getUnambiguousQuoteChoiceOptions(schema.quoteChoices.operator.choices);

  if (!truckOptions.some((value) => value === '-')) {
    throw createQuoteEngineError('The approved unassigned Truck Number choice (-) was not found.', 503, 'QUOTE_UNASSIGNED_TRUCK_MISSING');
  }

  if (!operatorOptions.some((value) => value === '-')) {
    throw createQuoteEngineError('The approved unassigned Operator / Team choice (-) was not found.', 503, 'QUOTE_UNASSIGNED_OPERATOR_MISSING');
  }

  cachedQuoteEngineOptions = {
    success: true,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    companies: companyOptions,
    trucks: truckOptions,
    operators: operatorOptions,
    defaults: {
      dateSolicited: formatEasternDate(),
      truck: '-',
      operator: '-',
      standardAllMileRate: QUOTE_ENGINE_STANDARD_ALL_MILE_RATE,
      highDeadheadAllMileRate: QUOTE_ENGINE_HIGH_DEADHEAD_ALL_MILE_RATE,
      highDeadheadThresholdMiles: QUOTE_ENGINE_HIGH_DEADHEAD_THRESHOLD_MILES,
      minimumCharge: getQuoteEngineMinimumCharge(),
      unknownDate: QUOTE_ENGINE_UNKNOWN_DATE
    }
  };
  cachedQuoteEngineOptionsAt = now;

  return cachedQuoteEngineOptions;
}

function getQuoteEngineText(input, key, label, maxLength = 500, required = true) {
  const value = String(input?.[key] ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();

  if (required && !value) {
    throw createQuoteEngineError(`${label} is required.`, 400, 'QUOTE_REQUIRED_FIELD');
  }

  if (value.length > maxLength) {
    throw createQuoteEngineError(`${label} is too long.`, 400, 'QUOTE_FIELD_TOO_LONG');
  }

  return value;
}

function getQuoteEngineNumber(input, key, label, options = {}) {
  const raw = input?.[key];
  const clean = String(raw ?? '').replace(/,/g, '').trim();

  if (!clean) {
    if (options.required !== false) {
      throw createQuoteEngineError(`${label} is required.`, 400, 'QUOTE_REQUIRED_FIELD');
    }
    return Number(options.defaultValue || 0);
  }

  const value = Number(clean);
  const minimum = options.minimum ?? 0;

  if (!Number.isFinite(value) || value < minimum) {
    throw createQuoteEngineError(
      `${label} must be ${minimum === 0 ? 'zero or greater' : `greater than or equal to ${minimum}`}.`,
      400,
      'QUOTE_INVALID_NUMBER'
    );
  }

  if (Number.isFinite(options.maximum) && value > options.maximum) {
    throw createQuoteEngineError(`${label} is above the supported maximum.`, 400, 'QUOTE_INVALID_NUMBER');
  }

  return value;
}

function getQuoteEngineBoolean(value, label, required = true) {
  if (value === true || value === false) return value;

  const normalized = normalizeText(value);
  if (['true', 'yes', '1'].includes(normalized)) return true;
  if (['false', 'no', '0'].includes(normalized)) return false;

  if (!required && !normalized) return null;
  throw createQuoteEngineError(`${label} must be answered Yes or No.`, 400, 'QUOTE_INVALID_BOOLEAN');
}

function getQuoteEngineDate(input, key, label, allowUnknown = false) {
  const unknown = getQuoteEngineBoolean(input?.[`${key}Unknown`], `${label} unknown selection`, false) === true;
  const value = String(input?.[key] || '').trim();

  if (unknown) {
    if (!allowUnknown) {
      throw createQuoteEngineError(`${label} cannot use the unknown-date placeholder.`, 400, 'QUOTE_DATE_REQUIRED');
    }
    return { value: QUOTE_ENGINE_UNKNOWN_DATE, unknown: true };
  }

  if (!isValidDateInput(value)) {
    throw createQuoteEngineError(
      `${label} must be a valid date${allowUnknown ? ' or be explicitly marked unknown' : ''}.`,
      400,
      'QUOTE_INVALID_DATE'
    );
  }

  return { value, unknown: false };
}

function normalizeQuoteEngineDraft(input = {}) {
  const dateSolicited = getQuoteEngineDate(input, 'dateSolicited', 'Date Solicited');
  const readyDate = getQuoteEngineDate(input, 'readyDate', 'Ready Date', true);
  const pickupDate = getQuoteEngineDate(input, 'pickupDate', 'Pickup Offer Date', true);
  const deliveryDate = getQuoteEngineDate(input, 'deliveryDate', 'Expected Delivery Date', true);
  const deadheadConfidence = normalizeText(input.deadheadConfidence || 'estimated');
  const adjustmentMode = normalizeText(input.adjustmentMode || 'none');

  if (!['confirmed', 'estimated', 'uncertain'].includes(deadheadConfidence)) {
    throw createQuoteEngineError('Deadhead confidence must be Confirmed, Estimated, or Uncertain.', 400, 'QUOTE_INVALID_CONFIDENCE');
  }

  if (!['none', 'percent', 'flat'].includes(adjustmentMode)) {
    throw createQuoteEngineError('Quote adjustment mode is invalid.', 400, 'QUOTE_INVALID_ADJUSTMENT');
  }

  if (!pickupDate.unknown && !deliveryDate.unknown && deliveryDate.value < pickupDate.value) {
    throw createQuoteEngineError('Expected Delivery Date cannot be earlier than Pickup Offer Date.', 400, 'QUOTE_DATE_ORDER');
  }

  const adjustmentPercent = adjustmentMode === 'percent'
    ? getQuoteEngineNumber(
        { value: input.adjustmentPercent },
        'value',
        'Percentage adjustment',
        { minimum: -95, maximum: 500 }
      )
    : 0;
  const flatRate = adjustmentMode === 'flat'
    ? getQuoteEngineNumber({ value: input.flatRate }, 'value', 'Flat-rate override', { minimum: 0.01 })
    : 0;
  const overrideReason = adjustmentMode === 'none'
    ? ''
    : getQuoteEngineText(input, 'overrideReason', 'Override reason', 1000, true);

  return {
    company: getQuoteEngineText(input, 'company', 'Company', 300),
    requestor: getQuoteEngineText(input, 'requestor', 'Requestor', 300),
    dateSolicited: dateSolicited.value,
    readyDate: readyDate.value,
    readyDateUnknown: readyDate.unknown,
    pickupDate: pickupDate.value,
    pickupDateUnknown: pickupDate.unknown,
    deliveryDate: deliveryDate.value,
    deliveryDateUnknown: deliveryDate.unknown,
    freight: getQuoteEngineText(input, 'freight', 'Freight Description', 1000),
    length: getQuoteEngineNumber(input, 'length', 'Length', { minimum: 0.01 }),
    width: getQuoteEngineNumber(input, 'width', 'Width', { minimum: 0.01 }),
    height: getQuoteEngineNumber(input, 'height', 'Height', { minimum: 0.01 }),
    operatorStartingLocation: getQuoteEngineText(input, 'operatorStartingLocation', 'Operator Starting Location', 500),
    origin: getQuoteEngineText(input, 'origin', 'Shipment Origin', 500),
    destination: getQuoteEngineText(input, 'destination', 'Shipment Destination', 500),
    emptyMiles: getQuoteEngineNumber(input, 'emptyMiles', 'Empty (Deadhead) Miles', { minimum: 0 }),
    loadedMiles: getQuoteEngineNumber(input, 'loadedMiles', 'Loaded Miles', { minimum: 0.01 }),
    deadheadConfidence,
    teamRequired: getQuoteEngineBoolean(input.teamRequired, 'Team Required', false),
    extraordinaryCosts: getQuoteEngineNumber(input, 'extraordinaryCosts', 'Permit / Escort / Holding Charges', { required: false, minimum: 0 }),
    extraordinaryCostsConfirmed: getQuoteEngineBoolean(input.extraordinaryCostsConfirmed, 'Extraordinary cost confirmation', false) === true,
    truck: getQuoteEngineText(input, 'truck', 'Truck Number', 100, false) || '-',
    operator: getQuoteEngineText(input, 'operator', 'Operator / Team', 300, false) || '-',
    aircraftRelated: getQuoteEngineBoolean(input.aircraftRelated, 'Aircraft Related'),
    enableTracking: getQuoteEngineBoolean(input.enableTracking, 'Enable Tracking', false) === true,
    localShipment: getQuoteEngineBoolean(input.localShipment, 'Local shipment', false) === true,
    adjustmentMode,
    adjustmentPercent,
    flatRate,
    overrideReason,
    floorOverrideConfirmed: getQuoteEngineBoolean(input.floorOverrideConfirmed, 'Floor override confirmation', false) === true,
    duplicateAcknowledged: getQuoteEngineBoolean(input.duplicateAcknowledged, 'Duplicate acknowledgement', false) === true,
    confirmPublish: getQuoteEngineBoolean(input.confirmPublish, 'Publish confirmation', false) === true,
    requestId: getQuoteEngineText(input, 'requestId', 'Publish request ID', 100, false)
  };
}

function getQuoteComparableFieldSelect() {
  return [
    'BidID',
    'Company',
    'Requestor',
    'Date_x0020_Solicited',
    'Ready_x0020_Date',
    'Pickup_x0020_Offer_x0020_Date',
    'Expected_x0020_Delivery_x0020_Da',
    'Freight_x0020_Description',
    'Length',
    'Width',
    'Height',
    'Operator_x0020_Starting_x0020_Lo',
    'Shipment_x0020_Origin',
    'Shipment_x0020_Destination',
    'Empty_x0020__x0028_Deadhead_x002',
    'Empty_x0020__x0028_Deadhead_x0029__x0020_Miles',
    'Loaded_x0020_Miles',
    'Team_x0020_Required',
    'Permits_x002f_Escort_x0020_Fees_',
    'Quoted_x0020_Total',
    'Aircraft_x0020_Related_x003f_',
    'Status'
  ].join(',');
}

function cleanQuoteComparableItem(item, sourceList) {
  const fields = item.fields || {};
  const emptyMiles = getNumberValue(
    fields.Empty_x0020__x0028_Deadhead_x0029__x0020_Miles ??
    fields.Empty_x0020__x0028_Deadhead_x002
  );
  const loadedMiles = getNumberValue(fields.Loaded_x0020_Miles);
  const allMiles = emptyMiles + loadedMiles;
  const quotedTotal = getNumberValue(fields.Quoted_x0020_Total);
  const extraordinaryCosts = getNumberValue(fields.Permits_x002f_Escort_x0020_Fees_);
  const transportationAmount = Math.max(0, quotedTotal - extraordinaryCosts);

  return {
    id: String(item.id || ''),
    SourceListId: sourceList.listId,
    SourceList: sourceList.label,
    SourceYear: sourceList.year,
    CreatedAt: item.createdDateTime || '',
    BidID: String(fields.BidID || '').trim(),
    Company: String(getFlexibleFieldValue(fields.Company) || fields.Company || '').trim(),
    Requestor: String(fields.Requestor || '').trim(),
    DateSolicited: normalizeEasternDateOnly(fields.Date_x0020_Solicited) || getDateFromBidId(fields.BidID) || normalizeEasternDateOnly(item.createdDateTime),
    ReadyDate: normalizeEasternDateOnly(fields.Ready_x0020_Date),
    PickupDate: normalizeEasternDateOnly(fields.Pickup_x0020_Offer_x0020_Date),
    DeliveryDate: normalizeEasternDateOnly(fields.Expected_x0020_Delivery_x0020_Da),
    Freight: String(fields.Freight_x0020_Description || '').trim(),
    Length: getNumberValue(fields.Length),
    Width: getNumberValue(fields.Width),
    Height: getNumberValue(fields.Height),
    OperatorStartingLocation: String(fields.Operator_x0020_Starting_x0020_Lo || '').trim(),
    Origin: String(getFlexibleFieldValue(fields.Shipment_x0020_Origin) || fields.Shipment_x0020_Origin || '').trim(),
    Destination: String(getFlexibleFieldValue(fields.Shipment_x0020_Destination) || fields.Shipment_x0020_Destination || '').trim(),
    EmptyMiles: emptyMiles,
    LoadedMiles: loadedMiles,
    AllMiles: allMiles,
    TeamRequired: fields.Team_x0020_Required,
    AircraftRelated: fields.Aircraft_x0020_Related_x003f_,
    ExtraordinaryCosts: extraordinaryCosts,
    QuotedTotal: quotedTotal,
    TransportationRate: allMiles > 0 ? transportationAmount / allMiles : 0,
    Status: String(getFlexibleFieldValue(fields.Status) || fields.Status || '').trim()
  };
}

async function getQuoteComparableItemsFromList(token, sourceList, forceRefresh = false) {
  const cacheKey = `${sourceList.listId}|${sourceList.year}`;

  if (!forceRefresh) {
    const cached = getCacheRecord(cachedQuoteComparableItemsByList, cacheKey, QUOTE_ENGINE_COMPARABLE_CACHE_MS);
    if (cached) return cached;
  }

  const generation = quoteComparableCacheGeneration;
  const bundle = await getAllListItemsWithFieldsResilient(token, sourceList.listId, getQuoteComparableFieldSelect(), {
    mapItem: (item) => cleanQuoteComparableItem(item, sourceList)
  });
  const result = {
    records: bundle.items,
    warning: bundle.usedFallback ? `Selected-field retrieval fell back to the full ${sourceList.label} record shape.` : ''
  };
  // A read started before a write must not repopulate the invalidated cache.
  if (generation === quoteComparableCacheGeneration) {
    setCacheRecord(cachedQuoteComparableItemsByList, cacheKey, result, 12);
  }
  return result;
}

async function getAllQuoteComparableRecords(token, options = {}) {
  const forceRefresh = options.forceRefresh === true;
  const generation = quoteComparableCacheGeneration;
  return coalesceRequest(`quote-history:${generation}:${forceRefresh}`, async () => {
    const lists = await getSearchableBidLists(token, forceRefresh);
    const records = [];
    const warnings = [];
    let currentListAvailable = false;

    // Serial list reads bound raw response memory even on a cold cache.
    for (const sourceList of lists) {
      try {
        const result = await getQuoteComparableItemsFromList(token, sourceList, forceRefresh);
        for (const record of result.records) records.push(record);
        if (sourceList.label === 'Bid Listing') currentListAvailable = true;
        if (result.warning) warnings.push(result.warning);
      } catch {
        warnings.push(`${sourceList.label} could not be included in quote history.`);
      }
    }

    return { records, warnings, currentListAvailable };
  });
}

function getQuoteComparableStatusType(status) {
  const normalized = normalizeSearchValue(status);

  if (normalized === 'won') return 'won';
  if (normalized === 'lost') return 'lost';
  if (normalized === 'local') return 'local';
  if (['tonu', 'can', 'cancelled', 'canceled', 'bid withdrawn', 'withdrawn'].includes(normalized)) return 'excluded';
  return 'unresolved';
}

function getQuoteLocationState(value) {
  const matches = String(value || '').toUpperCase().match(/\b[A-Z]{2}\b/g);
  return matches?.length ? matches[matches.length - 1] : '';
}

function getQuoteFreightSimilarity(a, b) {
  const aTokens = new Set(normalizeSearchValue(a).split(' ').filter((token) => token.length > 2));
  const bTokens = new Set(normalizeSearchValue(b).split(' ').filter((token) => token.length > 2));
  if (aTokens.size === 0 || bTokens.size === 0) return 0;

  const shared = [...aTokens].filter((token) => bTokens.has(token)).length;
  return shared / Math.max(aTokens.size, bTokens.size);
}

function getQuoteDimensionDifference(record, draft) {
  const pairs = [
    [record.Length, draft.length],
    [record.Width, draft.width],
    [record.Height, draft.height]
  ];
  const differences = pairs
    .filter(([historical, requested]) => historical > 0 && requested > 0)
    .map(([historical, requested]) => Math.abs(historical - requested) / Math.max(historical, requested));

  if (differences.length === 0) return 1;
  return differences.reduce((sum, value) => sum + value, 0) / differences.length;
}

function buildQuoteComparableMatch(record, draft) {
  const sameCustomer = normalizeSearchValue(record.Company) === normalizeSearchValue(draft.company);
  const sameOrigin = normalizeSearchValue(record.Origin) === normalizeSearchValue(draft.origin);
  const sameDestination = normalizeSearchValue(record.Destination) === normalizeSearchValue(draft.destination);
  const exactLane = sameOrigin && sameDestination;
  const reverseLane = (
    normalizeSearchValue(record.Origin) === normalizeSearchValue(draft.destination) &&
    normalizeSearchValue(record.Destination) === normalizeSearchValue(draft.origin)
  );
  const originState = getQuoteLocationState(record.Origin);
  const destinationState = getQuoteLocationState(record.Destination);
  const draftOriginState = getQuoteLocationState(draft.origin);
  const draftDestinationState = getQuoteLocationState(draft.destination);
  const sameStatePair = Boolean(
    originState &&
    destinationState &&
    originState === draftOriginState &&
    destinationState === draftDestinationState
  );
  const sameOneWayMarket = sameOrigin || sameDestination || (
    originState && destinationState && (originState === draftOriginState || destinationState === draftDestinationState)
  );

  let tier = 6;
  let relevance = 'Broad historical fallback';

  if (sameCustomer && exactLane) {
    tier = 1;
    relevance = 'Same customer and same lane';
  } else if (sameCustomer && sameStatePair) {
    tier = 2;
    relevance = 'Same customer and directional state pair';
  } else if (exactLane) {
    tier = 3;
    relevance = 'Same origin and destination markets';
  } else if (sameStatePair) {
    tier = 4;
    relevance = 'Same directional state pair';
  } else if (reverseLane) {
    tier = 5;
    relevance = 'Reverse-direction secondary comparable';
  } else if (sameCustomer || sameOneWayMarket) {
    tier = 5;
    relevance = sameCustomer ? 'Same customer on a different lane' : 'One matching lane market';
  }

  const allMiles = draft.emptyMiles + draft.loadedMiles;
  const mileageDifference = record.AllMiles > 0
    ? Math.abs(record.AllMiles - allMiles) / Math.max(record.AllMiles, allMiles)
    : 1;
  const freightSimilarity = getQuoteFreightSimilarity(record.Freight, draft.freight);
  const dimensionDifference = getQuoteDimensionDifference(record, draft);
  const statusType = getQuoteComparableStatusType(record.Status);
  const dateValue = record.DateSolicited || record.PickupDate || normalizeEasternDateOnly(record.CreatedAt);

  return {
    record,
    tier,
    relevance,
    sameCustomer,
    exactLane,
    reverseLane,
    sameStatePair,
    mileageDifference,
    freightSimilarity,
    dimensionDifference,
    statusType,
    dateValue
  };
}

function compareQuoteComparableMatches(a, b) {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.mileageDifference !== b.mileageDifference) return a.mileageDifference - b.mileageDifference;
  if (a.freightSimilarity !== b.freightSimilarity) return b.freightSimilarity - a.freightSimilarity;
  if (a.dimensionDifference !== b.dimensionDifference) return a.dimensionDifference - b.dimensionDifference;

  const dateDiff = (Date.parse(b.dateValue || '') || 0) - (Date.parse(a.dateValue || '') || 0);
  if (dateDiff !== 0) return dateDiff;

  const statusRank = { won: 0, lost: 1, unresolved: 2, local: 3, excluded: 4 };
  return (statusRank[a.statusType] ?? 5) - (statusRank[b.statusType] ?? 5);
}

function getQuoteComparableDisplay(match) {
  const record = match.record;

  return {
    id: record.id,
    SourceListId: record.SourceListId,
    SourceList: record.SourceList,
    BidID: record.BidID,
    Company: record.Company,
    DateSolicited: record.DateSolicited,
    PickupDate: record.PickupDate,
    Origin: record.Origin,
    Destination: record.Destination,
    Freight: record.Freight,
    EmptyMiles: record.EmptyMiles,
    LoadedMiles: record.LoadedMiles,
    AllMiles: record.AllMiles,
    QuotedTotal: record.QuotedTotal,
    ExtraordinaryCosts: record.ExtraordinaryCosts,
    TransportationRate: record.TransportationRate,
    Status: record.Status,
    statusTreatment: match.statusType,
    relevance: match.relevance,
    reverseDirection: match.reverseLane
  };
}

function getMedianQuoteRate(values = []) {
  const sorted = values.filter((value) => Number.isFinite(value) && value > 0).sort((a, b) => a - b);
  if (sorted.length === 0) return 0;

  const midpoint = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[midpoint - 1] + sorted[midpoint]) / 2
    : sorted[midpoint];
}

function findQuoteDuplicates(records, draft) {
  const normalized = {
    company: normalizeSearchValue(draft.company),
    requestor: normalizeSearchValue(draft.requestor),
    freight: normalizeSearchValue(draft.freight),
    origin: normalizeSearchValue(draft.origin),
    destination: normalizeSearchValue(draft.destination)
  };

  return records
    .map((record) => {
      const sameCompany = normalizeSearchValue(record.Company) === normalized.company;
      const sameRequestor = normalizeSearchValue(record.Requestor) === normalized.requestor;
      const sameFreight = normalizeSearchValue(record.Freight) === normalized.freight;
      const sameLane = (
        normalizeSearchValue(record.Origin) === normalized.origin &&
        normalizeSearchValue(record.Destination) === normalized.destination
      );
      const samePickup = normalizeEasternDateOnly(record.PickupDate) === draft.pickupDate;
      const sameDelivery = normalizeEasternDateOnly(record.DeliveryDate) === draft.deliveryDate;
      const sameDimensions = (
        Number(record.Length) === Number(draft.length) &&
        Number(record.Width) === Number(draft.width) &&
        Number(record.Height) === Number(draft.height)
      );
      const exact = sameCompany && sameRequestor && sameFreight && sameLane && samePickup && sameDelivery && sameDimensions;
      const possible = sameCompany && sameLane && samePickup && (sameFreight || sameDelivery);

      if (!exact && !possible) return null;

      return {
        severity: exact ? 'exact' : 'possible',
        id: record.id,
        SourceListId: record.SourceListId,
        BidID: record.BidID,
        Company: record.Company,
        Requestor: record.Requestor,
        Freight: record.Freight,
        Origin: record.Origin,
        Destination: record.Destination,
        PickupDate: record.PickupDate,
        DeliveryDate: record.DeliveryDate,
        QuotedTotal: record.QuotedTotal,
        Status: record.Status,
        DateSolicited: record.DateSolicited
      };
    })
    .filter(Boolean)
    .sort((a, b) => {
      if (a.severity !== b.severity) return a.severity === 'exact' ? -1 : 1;
      return (Date.parse(b.DateSolicited || '') || 0) - (Date.parse(a.DateSolicited || '') || 0);
    })
    .slice(0, 6);
}

function roundQuoteToNearestFifty(value) {
  return Math.round(Number(value || 0) / 50) * 50;
}

function getQuoteDateDifferenceDays(start, end) {
  if (!isValidDateInput(start) || !isValidDateInput(end)) return null;
  const startTime = Date.parse(`${start}T12:00:00Z`);
  const endTime = Date.parse(`${end}T12:00:00Z`);
  return Math.round((endTime - startTime) / (24 * 60 * 60 * 1000));
}

function getQuoteConfidence(matches, draft, warnings) {
  const currentYear = Number(formatEasternDate().slice(0, 4));
  const highConfidenceMatchCount = getQuoteEngineHighConfidenceMatchCount();
  const recentExactMatches = matches.filter((match) => (
    match.tier === 1 &&
    Number(String(match.dateValue || '').slice(0, 4)) === currentYear
  ));
  const relevantMatches = matches.filter((match) => (
    match.tier <= 4 &&
    Number(String(match.dateValue || '').slice(0, 4)) >= currentYear - 1
  ));

  let level = 'Low';
  const reasons = [];

  if (highConfidenceMatchCount > 0 && recentExactMatches.length >= highConfidenceMatchCount) {
    level = 'High';
    reasons.push(`${recentExactMatches.length} current-year same-customer, same-lane comparables were found.`);
  } else if (relevantMatches.length > 0) {
    level = 'Medium';
    reasons.push(`${relevantMatches.length} recent customer, lane, or directional-state comparables were found.`);
    if (highConfidenceMatchCount <= 0) {
      reasons.push('High-confidence comparable thresholds remain unconfigured pending policy approval.');
    }
  } else if (matches.length > 0) {
    reasons.push('Historical evidence is limited or broadly matched.');
  } else {
    reasons.push('No usable pricing comparables were found.');
  }

  if (draft.deadheadConfidence === 'uncertain') {
    level = 'Low';
    reasons.push('Deadhead mileage is marked uncertain.');
  } else if (draft.deadheadConfidence === 'estimated' && level === 'High') {
    level = 'Medium';
    reasons.push('Deadhead mileage is estimated rather than confirmed.');
  }

  if (draft.localShipment && getQuoteEngineMinimumCharge() <= 0) {
    level = 'Low';
    reasons.push('The local/minimum charge policy is not configured.');
  }

  if (draft.readyDateUnknown || draft.pickupDateUnknown || draft.deliveryDateUnknown) {
    if (level === 'High') level = 'Medium';
    reasons.push('One or more operating dates are explicitly unknown.');
  }

  if (warnings.length > 2 && level === 'High') level = 'Medium';

  return { level, reasons };
}

function calculateQuoteEngineRecommendation(draft, historicalRecords, sourceWarnings = []) {
  const allMiles = draft.emptyMiles + draft.loadedMiles;
  const policyRate = getQuoteEnginePolicyRate(draft.emptyMiles);
  const minimumCharge = getQuoteEngineMinimumCharge();
  const mileageCharge = allMiles * policyRate;
  const minimumApplied = draft.localShipment && minimumCharge > mileageCharge;
  const baseTransportationCharge = minimumApplied ? minimumCharge : mileageCharge;
  const standardUnroundedTotal = baseTransportationCharge + draft.extraordinaryCosts;
  const suggestedQuote = roundQuoteToNearestFifty(standardUnroundedTotal);
  let adjustedTransportationCharge = baseTransportationCharge;
  let finalQuote = suggestedQuote;
  let roundingApplied = true;

  if (draft.adjustmentMode === 'percent') {
    adjustedTransportationCharge = baseTransportationCharge * (1 + (draft.adjustmentPercent / 100));
    finalQuote = roundQuoteToNearestFifty(adjustedTransportationCharge + draft.extraordinaryCosts);
  } else if (draft.adjustmentMode === 'flat') {
    finalQuote = draft.flatRate;
    adjustedTransportationCharge = Math.max(0, finalQuote - draft.extraordinaryCosts);
    roundingApplied = false;
  }

  const eligibleMatches = historicalRecords
    .map((record) => buildQuoteComparableMatch(record, draft))
    .filter((match) => (
      match.record.AllMiles > 0 &&
      match.record.QuotedTotal > 0 &&
      match.statusType !== 'excluded' &&
      match.statusType !== 'local'
    ))
    .sort(compareQuoteComparableMatches);
  const topMatches = eligibleMatches.slice(0, 8);
  const historicalMedianRate = getMedianQuoteRate(
    topMatches
      .filter((match) => match.tier <= 4)
      .map((match) => match.record.TransportationRate)
  );
  const currentRecords = historicalRecords.filter((record) => record.SourceList === 'Bid Listing');
  const duplicates = findQuoteDuplicates(currentRecords, draft);
  const warnings = [...sourceWarnings];
  const assumptions = [];

  if (draft.deadheadConfidence !== 'confirmed') {
    assumptions.push(`Deadhead mileage is ${draft.deadheadConfidence}.`);
  }

  if (draft.localShipment && minimumCharge <= 0) {
    warnings.push('Local shipment selected, but no approved local/minimum charge is configured. Use a reviewed flat-rate override before publishing.');
  }

  if (draft.teamRequired === true) {
    assumptions.push('Team service is required, but no automatic team percentage has been applied.');
  }

  if (draft.extraordinaryCosts > 0 && !draft.extraordinaryCostsConfirmed) {
    warnings.push('Permit, escort, or holding charges are marked as an estimate and require review.');
  }

  const quoteToPickupDays = draft.pickupDateUnknown
    ? null
    : getQuoteDateDifferenceDays(draft.dateSolicited, draft.pickupDate);

  if (quoteToPickupDays !== null && quoteToPickupDays <= 1) {
    warnings.push('Pickup is within one day of solicitation. Review equipment positioning, permit lead time, and schedule feasibility.');
  }

  if (duplicates.length > 0) {
    warnings.push(`${duplicates.length} possible duplicate Bid Listing entr${duplicates.length === 1 ? 'y was' : 'ies were'} found.`);
  }

  if (historicalMedianRate > policyRate) {
    assumptions.push(`Relevant historical transportation rates have a median of $${historicalMedianRate.toFixed(2)} per all mile; unapproved historical weighting has not been applied automatically.`);
  }

  const confidence = getQuoteConfidence(eligibleMatches, draft, warnings);
  const rationale = [
    `${draft.loadedMiles.toFixed(1)} loaded miles + ${draft.emptyMiles.toFixed(1)} empty miles = ${allMiles.toFixed(1)} all miles.`,
    draft.emptyMiles > QUOTE_ENGINE_HIGH_DEADHEAD_THRESHOLD_MILES
      ? `${draft.emptyMiles.toFixed(1)} deadhead miles exceed ${QUOTE_ENGINE_HIGH_DEADHEAD_THRESHOLD_MILES}, so the policy rate is $${policyRate.toFixed(2)} per all mile.`
      : `${draft.emptyMiles.toFixed(1)} deadhead miles are at or below ${QUOTE_ENGINE_HIGH_DEADHEAD_THRESHOLD_MILES}, so the policy rate is $${policyRate.toFixed(2)} per all mile.`,
    `${allMiles.toFixed(1)} all miles × $${policyRate.toFixed(2)} = $${mileageCharge.toFixed(2)} mileage-based transportation charge.`,
    minimumApplied
      ? `The configured $${minimumCharge.toFixed(2)} local/minimum charge replaced the lower mileage charge.`
      : 'No local/minimum charge changed the transportation amount.',
    draft.extraordinaryCosts > 0
      ? `$${draft.extraordinaryCosts.toFixed(2)} in permit, escort, or holding charges was added separately.`
      : 'No extraordinary external costs were added.',
    draft.adjustmentMode === 'percent'
      ? `${draft.adjustmentPercent.toFixed(1)}% was applied to the transportation subtotal before external costs.`
      : draft.adjustmentMode === 'flat'
        ? `The user supplied a $${draft.flatRate.toFixed(2)} final flat-rate override.`
        : 'No manual price adjustment was applied.',
    roundingApplied
      ? `The customer-facing total was rounded to the nearest $50, from $${(adjustedTransportationCharge + draft.extraordinaryCosts).toFixed(2)} to $${finalQuote.toFixed(2)}.`
      : 'The user-entered flat-rate override was retained without automatic rounding.'
  ];

  return {
    success: true,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    policy: {
      standardAllMileRate: QUOTE_ENGINE_STANDARD_ALL_MILE_RATE,
      highDeadheadAllMileRate: QUOTE_ENGINE_HIGH_DEADHEAD_ALL_MILE_RATE,
      highDeadheadThresholdMiles: QUOTE_ENGINE_HIGH_DEADHEAD_THRESHOLD_MILES,
      appliedAllMileRate: policyRate,
      minimumCharge,
      historicalWeightingApplied: false
    },
    calculation: {
      loadedMiles: draft.loadedMiles,
      emptyMiles: draft.emptyMiles,
      allMiles,
      policyRate,
      benchmarkRate: policyRate,
      mileageCharge,
      minimumApplied,
      baseTransportationCharge,
      adjustedTransportationCharge,
      extraordinaryCosts: draft.extraordinaryCosts,
      standardUnroundedTotal,
      suggestedQuote,
      finalQuote,
      customerAllMileRate: allMiles > 0 ? finalQuote / allMiles : 0,
      transportationAllMileRate: allMiles > 0 ? Math.max(0, finalQuote - draft.extraordinaryCosts) / allMiles : 0,
      roundingApplied,
      floorOverrideRequired: false,
      localFlatOverrideRequired: draft.localShipment && minimumCharge <= 0
    },
    history: {
      recordsScanned: historicalRecords.length,
      usableComparableCount: eligibleMatches.length,
      displayedComparableCount: topMatches.length,
      relevantMedianTransportationRate: historicalMedianRate,
      dateStart: topMatches.map((match) => match.dateValue).filter(Boolean).sort()[0] || '',
      dateEnd: topMatches.map((match) => match.dateValue).filter(Boolean).sort().slice(-1)[0] || '',
      comparables: topMatches.map(getQuoteComparableDisplay)
    },
    confidence,
    rationale,
    assumptions,
    warnings,
    duplicates
  };
}

function getQuoteEngineGraphDate(dateValue) {
  if (dateValue === QUOTE_ENGINE_UNKNOWN_DATE) return `${QUOTE_ENGINE_UNKNOWN_DATE}T08:00:00Z`;
  return `${dateValue}T12:00:00Z`;
}

function getQuoteEngineYesNoWriteValue(schema, columnName, value) {
  const column = schema.columnsByName.get(columnName);
  if (column?.boolean) return Boolean(value);
  return value ? 'Yes' : 'No';
}

function getQuoteEngineLocalStatusValue(schema) {
  const choices = schema.columnsByName.get('Status')?.choice?.choices;
  if (!Array.isArray(choices) || choices.length === 0) return 'Local';

  const localChoice = choices.find((value) => normalizeSearchValue(value) === 'local');
  if (!localChoice) {
    throw createQuoteEngineError(
      'Local quote publishing is unavailable because the Bid Listing Status field has no approved Local choice.',
      503,
      'QUOTE_LOCAL_STATUS_UNAVAILABLE'
    );
  }

  return localChoice;
}

function buildQuoteEngineCreateFields(draft, calculation, schema, resolvedChoices) {
  const fields = {
    Requestor: draft.requestor,
    Date_x0020_Solicited: getQuoteEngineGraphDate(draft.dateSolicited),
    Ready_x0020_Date: getQuoteEngineGraphDate(draft.readyDate),
    Pickup_x0020_Offer_x0020_Date: getQuoteEngineGraphDate(draft.pickupDate),
    Expected_x0020_Delivery_x0020_Da: getQuoteEngineGraphDate(draft.deliveryDate),
    EnableTracking: getQuoteEngineYesNoWriteValue(schema, 'EnableTracking', draft.enableTracking),
    Freight_x0020_Description: draft.freight,
    Length: draft.length,
    Width: draft.width,
    Height: draft.height,
    Operator_x0020_Starting_x0020_Lo: draft.operatorStartingLocation,
    Shipment_x0020_Origin: draft.origin,
    Shipment_x0020_Destination: draft.destination,
    Empty_x0020__x0028_Deadhead_x002: draft.emptyMiles,
    Loaded_x0020_Miles: draft.loadedMiles,
    Permits_x002f_Escort_x0020_Fees_: draft.extraordinaryCosts,
    Quoted_x0020_Total: calculation.finalQuote,
    Aircraft_x0020_Related_x003f_: getQuoteEngineYesNoWriteValue(schema, 'Aircraft_x0020_Related_x003f_', draft.aircraftRelated),
    [schema.quoteChoices.company.writeField]: resolvedChoices.company,
    [schema.quoteChoices.truck.writeField]: resolvedChoices.truck,
    [schema.quoteChoices.operator.writeField]: resolvedChoices.operator
  };

  if (draft.teamRequired !== null) {
    fields.Team_x0020_Required = getQuoteEngineYesNoWriteValue(schema, 'Team_x0020_Required', draft.teamRequired);
  }

  if (draft.localShipment) {
    fields.Status = getQuoteEngineLocalStatusValue(schema);
  }

  return fields;
}

function validateQuoteEngineCreateFields(fields, schema) {
  const hasField = (name) => Object.prototype.hasOwnProperty.call(fields, name);
  const isMissing = (value) => value === null || value === undefined || String(value).trim() === '';

  schema.columnsByName.forEach((column, name) => {
    if (column.required !== true || column.hidden === true || column.readOnly === true) return;
    if (!hasField(name) || isMissing(fields[name])) {
      throw createQuoteEngineError(
        `${column.displayName || 'A required Bid Listing field'} is required before publishing.`,
        400,
        'QUOTE_REQUIRED_FIELD'
      );
    }
  });

  Object.entries(fields).forEach(([name, value]) => {
    const column = schema.columnsByName.get(name);
    if (!column || column.readOnly === true) {
      throw createQuoteEngineError(
        'Quote publishing is unavailable because the Bid Listing mapping changed. Retry the setup check.',
        503,
        'QUOTE_SCHEMA_MISMATCH'
      );
    }

    if (column.choice && !column.choice.allowTextEntry) {
      const choices = Array.isArray(column.choice.choices) ? column.choice.choices : [];
      if (!choices.some((choice) => String(choice) === String(value))) {
        throw createQuoteEngineError(
          `${column.displayName || 'A Bid Listing selection'} is not an approved choice.`,
          400,
          'QUOTE_CHOICE_NOT_FOUND'
        );
      }
    }

    if ((column.number || column.currency) && !Number.isFinite(Number(value))) {
      throw createQuoteEngineError(
        `${column.displayName || 'A Bid Listing number'} must be a valid number.`,
        400,
        'QUOTE_INVALID_NUMBER'
      );
    }

    if (column.boolean && typeof value !== 'boolean') {
      throw createQuoteEngineError(
        `${column.displayName || 'A Bid Listing Yes/No field'} must be answered Yes or No.`,
        400,
        'QUOTE_INVALID_BOOLEAN'
      );
    }

    if (column.dateTime && Number.isNaN(Date.parse(String(value)))) {
      throw createQuoteEngineError(
        `${column.displayName || 'A Bid Listing date'} must be a valid date.`,
        400,
        'QUOTE_INVALID_DATE'
      );
    }
  });
}

function getQuoteEngineCreateFailure(error) {
  let graphCode = '';

  try {
    const payload = JSON.parse(String(error?.message || ''));
    graphCode = normalizeText(payload?.error?.code);
  } catch {
    graphCode = '';
  }

  if (graphCode === 'accessdenied' || graphCode === 'forbidden') {
    return createQuoteEngineError(
      'Bid Listing rejected quote creation because the server does not have write access.',
      403,
      'QUOTE_CREATE_FORBIDDEN'
    );
  }

  if (graphCode === 'invalidrequest' || graphCode === 'badrequest') {
    return createQuoteEngineError(
      'Bid Listing rejected one or more quote fields. No record was confirmed; review the current field configuration before retrying.',
      502,
      'QUOTE_CREATE_REJECTED'
    );
  }

  return createQuoteEngineError(
    'Bid Listing did not confirm whether the record was created. Check the list before attempting to publish this quote again.',
    502,
    'QUOTE_CREATE_UNCONFIRMED'
  );
}

async function pollQuoteEngineBidId(token, currentList, itemId) {
  const readUrl = `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${currentList.listId}/items/${encodeURIComponent(itemId)}?$select=id,createdDateTime,lastModifiedDateTime,eTag&$expand=fields`;
  const deadline = Date.now() + QUOTE_ENGINE_BID_ID_POLL_TIMEOUT_MS;
  let lastItem = null;

  while (Date.now() <= deadline) {
    lastItem = await graphGet(token, readUrl);
    if (String(lastItem?.fields?.BidID || '').trim()) {
      return { assigned: true, item: lastItem };
    }

    if (Date.now() + QUOTE_ENGINE_BID_ID_POLL_INTERVAL_MS > deadline) break;
    await waitForRetry(QUOTE_ENGINE_BID_ID_POLL_INTERVAL_MS);
  }

  return { assigned: false, item: lastItem };
}

function clearQuoteEngineMutationCaches() {
  clearOrderEditCaches();
  clearSalesLeadsReportCache();
  cachedQuoteComparableItemsByList.clear();
  quoteComparableCacheGeneration += 1;
}

async function createQuoteEngineAuditNote(token, draft, recommendation, record) {
  if (!record?.BidID) return { note: null, warning: '' };

  try {
    const note = await createOrderNote(token, {
      bidId: record.BidID,
      bol: '',
      noteType: 'Operations',
      noteBody: [
        'Intelligent Quote Engine review:',
        `- Suggested quote: $${recommendation.calculation.suggestedQuote.toFixed(2)}`,
        `- Published quote: $${recommendation.calculation.finalQuote.toFixed(2)}`,
        `- All miles: ${recommendation.calculation.allMiles.toFixed(1)}`,
        `- Transportation all-mile rate: $${recommendation.calculation.transportationAllMileRate.toFixed(2)}`,
        `- Policy all-mile rate: $${recommendation.calculation.policyRate.toFixed(2)}`,
        `- Extraordinary costs: $${recommendation.calculation.extraordinaryCosts.toFixed(2)}`,
        `- Adjustment: ${draft.adjustmentMode === 'none' ? 'None' : draft.adjustmentMode}`,
        ...(draft.adjustmentMode === 'percent' ? [`- Percentage adjustment: ${draft.adjustmentPercent.toFixed(1)}%`] : []),
        ...(draft.overrideReason ? [`- Override reason: ${draft.overrideReason}`] : []),
        `- Confidence: ${recommendation.confidence.level}`,
        `- Comparables shown: ${recommendation.history.displayedComparableCount}`
      ].join('\n'),
      customerName: draft.company,
      truckNumber: draft.truck,
      operatorTeam: draft.operator,
      createdBy: 'Kole Connect Intelligent Quote Engine'
    });

    return { note, warning: '' };
  } catch (error) {
    return {
      note: null,
      warning: 'The bid was created, but the quote review note could not be recorded.'
    };
  }
}

async function completePendingQuoteAudit(token, itemId, record) {
  const context = getCacheRecord(
    pendingQuoteAuditContexts,
    String(itemId || ''),
    QUOTE_ENGINE_PUBLISH_CACHE_MS
  );

  if (!context) {
    return { auditNote: null, noteWarning: '', requestCacheKey: '', recommendation: null };
  }

  pendingQuoteAuditContexts.delete(String(itemId || ''));
  const audit = await createQuoteEngineAuditNote(token, context.draft, context.recommendation, record);

  return {
    auditNote: audit.note,
    noteWarning: audit.warning,
    requestCacheKey: context.requestCacheKey,
    recommendation: context.recommendation
  };
}

function getQuotePublishRequestCacheKey(requestId) {
  return normalizeText(requestId).replace(/[^a-z0-9-]/g, '');
}

async function publishQuoteEngineBid(token, draft, recommendation, currentList, schema) {
  if (!draft.confirmPublish) {
    throw createQuoteEngineError('Explicit publish confirmation is required.', 400, 'QUOTE_CONFIRMATION_REQUIRED');
  }

  if (!/^[A-Za-z0-9-]{8,100}$/.test(draft.requestId)) {
    throw createQuoteEngineError('A valid publish request ID is required.', 400, 'QUOTE_REQUEST_ID_REQUIRED');
  }

  const requestCacheKey = getQuotePublishRequestCacheKey(draft.requestId);
  const cachedResult = getCacheRecord(cachedQuotePublishResults, requestCacheKey, QUOTE_ENGINE_PUBLISH_CACHE_MS);
  if (cachedResult) return { ...cachedResult, idempotentReplay: true };

  if (recommendation.calculation.localFlatOverrideRequired && draft.adjustmentMode !== 'flat') {
    throw createQuoteEngineError(
      'A reviewed flat-rate override is required because the local/minimum charge policy is not configured.',
      409,
      'QUOTE_LOCAL_RATE_REQUIRED'
    );
  }

  if (recommendation.duplicates.length > 0 && !draft.duplicateAcknowledged) {
    const error = createQuoteEngineError(
      'Review and acknowledge the possible duplicate bids before publishing.',
      409,
      'QUOTE_DUPLICATE_REVIEW_REQUIRED'
    );
    error.duplicates = recommendation.duplicates;
    throw error;
  }

  const resolvedChoices = {
    company: resolveQuoteChoiceValue(schema.quoteChoices.company, draft.company),
    truck: resolveQuoteChoiceValue(schema.quoteChoices.truck, draft.truck),
    operator: resolveQuoteChoiceValue(schema.quoteChoices.operator, draft.operator)
  };
  const fields = buildQuoteEngineCreateFields(draft, recommendation.calculation, schema, resolvedChoices);
  validateQuoteEngineCreateFields(fields, schema);
  let createdItem;

  try {
    createdItem = await graphPost(
      token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${currentList.listId}/items`,
      { fields }
    );
  } catch (error) {
    throw getQuoteEngineCreateFailure(error);
  }
  const itemId = String(createdItem?.id || '').trim();

  if (!itemId) {
    throw createQuoteEngineError(
      'Bid Listing accepted the create request but did not return an item ID. Do not resubmit until the list is checked.',
      502,
      'QUOTE_CREATE_UNCONFIRMED'
    );
  }

  clearQuoteEngineMutationCaches();

  const pendingResult = {
    success: true,
    created: true,
    pendingBidId: true,
    code: 'QUOTE_BID_ID_PENDING',
    itemId,
    BidID: '',
    message: 'The Bid Listing record was created. Power Automate is still assigning its Bid ID; do not publish it again.',
    recommendation
  };
  setCacheRecord(cachedQuotePublishResults, requestCacheKey, pendingResult, 40);
  setCacheRecord(pendingQuoteAuditContexts, itemId, { draft, recommendation, requestCacheKey }, 40);

  let pollResult;
  try {
    pollResult = await pollQuoteEngineBidId(token, currentList, itemId);
  } catch (error) {
    return pendingResult;
  }

  if (!pollResult.assigned) return pendingResult;

  const record = buildRecordResponse(pollResult.item, currentList);
  const audit = await completePendingQuoteAudit(token, itemId, record);
  const finalResult = {
    success: true,
    created: true,
    pendingBidId: false,
    itemId,
    BidID: record.BidID,
    message: `Created Bid Listing record ${record.BidID}.`,
    record,
    recommendation,
    auditNote: audit.auditNote,
    noteWarning: audit.noteWarning
  };

  setCacheRecord(cachedQuotePublishResults, requestCacheKey, finalResult, 40);
  return finalResult;
}

const CONTRACT_LANE_SOURCE_FIELD_SELECT = [
  'Title',
  'ContractLaneID',
  'RTXItemID',
  'ContractProgram',
  'AllocationType',
  'OriginCity',
  'OriginState',
  'OriginZip',
  'DestinationCity',
  'DestinationState',
  'DestinationZip',
  'EquipmentType',
  'ContractMiles',
  'BasePrice',
  'AllocatedVolume',
  'BusinessRequirements',
  'FSCProgram',
  'EffectiveDate',
  'ExpirationDate',
  'Active',
  'RateVersion'
].join(',');

const CONTRACT_LANE_DOE_FIELD_SELECT = [
  'PostingDate',
  'AverageWeeklyPrice',
  'PWUFSC',
  'PWUFSCEffectiveDate'
].join(',');

const CONTRACT_LANE_REQUIRED_BID_COLUMNS = Object.freeze([
  'ContractOrder',
  'ContractLaneID',
  'ContractProgram',
  'ContractBaseRate',
  'ContractMiles',
  'ContractFSCRate',
  'ContractFSCAmount',
  'ContractTeamACC',
  'ContractRateVersion'
]);

function getContractLaneError(message, statusCode = 400, code = '') {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (code) error.code = code;
  return error;
}

function parseContractNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(String(value).replace(/[$,]/g, '').trim());
  return Number.isFinite(number) ? number : null;
}

function roundContractCurrency(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function formatContractLaneLocation(city, state, zip) {
  const cityState = [String(city || '').trim(), String(state || '').trim()].filter(Boolean).join(', ');
  return [cityState, String(zip || '').trim()].filter(Boolean).join(' ');
}

function cleanContractLaneItem(item) {
  const fields = item?.fields || {};
  const contractMiles = parseContractNumber(fields.ContractMiles);
  const basePrice = parseContractNumber(fields.BasePrice);

  return {
    id: String(item?.id || '').trim(),
    laneName: String(fields.Title || '').trim(),
    contractLaneId: String(fields.ContractLaneID || '').trim(),
    rtxItemId: fields.RTXItemID === null || fields.RTXItemID === undefined ? '' : String(fields.RTXItemID).trim(),
    contractProgram: String(fields.ContractProgram || '').trim(),
    allocationType: String(getFlexibleFieldValue(fields.AllocationType) || fields.AllocationType || '').trim(),
    originCity: String(fields.OriginCity || '').trim(),
    originState: String(fields.OriginState || '').trim(),
    originZip: String(fields.OriginZip || '').trim(),
    destinationCity: String(fields.DestinationCity || '').trim(),
    destinationState: String(fields.DestinationState || '').trim(),
    destinationZip: String(fields.DestinationZip || '').trim(),
    origin: formatContractLaneLocation(fields.OriginCity, fields.OriginState, fields.OriginZip),
    destination: formatContractLaneLocation(fields.DestinationCity, fields.DestinationState, fields.DestinationZip),
    equipmentType: String(fields.EquipmentType || '').trim(),
    contractMiles,
    basePrice,
    allocatedVolume: parseContractNumber(fields.AllocatedVolume),
    businessRequirements: String(fields.BusinessRequirements || '').trim(),
    fscProgram: String(getFlexibleFieldValue(fields.FSCProgram) || fields.FSCProgram || '').trim(),
    effectiveDate: normalizeSharePointBusinessDate(fields.EffectiveDate),
    expirationDate: normalizeSharePointBusinessDate(fields.ExpirationDate),
    active: parseBoolean(fields.Active),
    rateVersion: String(fields.RateVersion || '').trim(),
    valid: Boolean(
      item?.id &&
      String(fields.ContractLaneID || '').trim() &&
      Number.isFinite(contractMiles) &&
      contractMiles > 0 &&
      Number.isFinite(basePrice) &&
      basePrice >= 0
    )
  };
}

function cleanContractDoeItem(item) {
  const fields = item?.fields || {};
  const effectiveDate = normalizeSharePointBusinessDate(fields.PWUFSCEffectiveDate);
  const rate = parseContractNumber(fields.PWUFSC);

  return {
    id: String(item?.id || '').trim(),
    postingDate: normalizeSharePointBusinessDate(fields.PostingDate),
    effectiveDate,
    rate,
    valid: Boolean(effectiveDate && Number.isFinite(rate) && rate >= 0)
  };
}

async function getContractLaneListId(token, forceRefresh = false) {
  const configured = String(process.env.CONTRACT_LANES_LIST_ID || '').trim();
  if (configured) return configured;

  const now = Date.now();
  if (
    !forceRefresh &&
    cachedContractLaneListIdAt &&
    now - cachedContractLaneListIdAt < CONTRACT_LANES_CACHE_MS
  ) {
    return cachedContractLaneListId;
  }

  cachedContractLaneListId = await getListIdByDisplayName(token, DEFAULT_CONTRACT_LANES_LIST_NAME);
  cachedContractLaneListIdAt = now;
  return cachedContractLaneListId;
}

async function getDoeDieselListId(token, forceRefresh = false) {
  const configured = String(process.env.DOE_DIESEL_LIST_ID || '').trim();
  if (configured) return configured;

  const now = Date.now();
  if (
    !forceRefresh &&
    cachedDoeDieselListIdAt &&
    now - cachedDoeDieselListIdAt < CONTRACT_LANES_CACHE_MS
  ) {
    return cachedDoeDieselListId;
  }

  cachedDoeDieselListId = await getListIdByDisplayName(token, DEFAULT_DOE_DIESEL_LIST_NAME);
  cachedDoeDieselListIdAt = now;
  return cachedDoeDieselListId;
}

async function getContractLaneSourceData(token, options = {}) {
  const forceRefresh = options.forceRefresh === true;
  const now = Date.now();

  if (
    !forceRefresh &&
    cachedLargeReports.get('cachedContractLaneSourceData') &&
    now - cachedContractLaneSourceDataAt < CONTRACT_LANES_CACHE_MS
  ) {
    return cachedLargeReports.get('cachedContractLaneSourceData');
  }

  const [contractLaneListId, doeListId] = await Promise.all([
    getContractLaneListId(token, forceRefresh),
    getDoeDieselListId(token, forceRefresh)
  ]);

  if (!contractLaneListId) {
    throw getContractLaneError('The Contract Lanes SharePoint list was not found.', 503, 'CONTRACT_LANES_LIST_NOT_FOUND');
  }

  if (!doeListId) {
    throw getContractLaneError('The DOE fuel-price SharePoint list was not found.', 503, 'CONTRACT_DOE_LIST_NOT_FOUND');
  }

  const [laneBundle, doeBundle] = await Promise.all([
    getAllListItemsWithFieldsResilient(token, contractLaneListId, CONTRACT_LANE_SOURCE_FIELD_SELECT),
    getAllListItemsWithFieldsResilient(token, doeListId, CONTRACT_LANE_DOE_FIELD_SELECT)
  ]);
  const allLanes = (laneBundle.items || []).map(cleanContractLaneItem);
  const lanes = allLanes
    .filter((lane) => lane.active && lane.valid)
    .map(({ valid, ...lane }) => lane)
    .sort((a, b) => {
      const allocationDiff = String(a.allocationType).localeCompare(String(b.allocationType));
      if (allocationDiff !== 0) return allocationDiff;
      return String(a.laneName || a.contractLaneId).localeCompare(String(b.laneName || b.contractLaneId), undefined, {
        sensitivity: 'base',
        numeric: true
      });
    });
  const doeRecords = (doeBundle.items || [])
    .map(cleanContractDoeItem)
    .filter((record) => record.valid)
    .map(({ valid, ...record }) => record)
    .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate) || Number(a.id || 0) - Number(b.id || 0));
  const warnings = [];
  const invalidActiveLaneCount = allLanes.filter((lane) => lane.active && !lane.valid).length;

  if (invalidActiveLaneCount > 0) {
    warnings.push(`${invalidActiveLaneCount} active contract lane record${invalidActiveLaneCount === 1 ? ' was' : 's were'} excluded because required pricing fields were incomplete.`);
  }
  if (laneBundle.usedFallback) warnings.push('Contract Lane fields were loaded with the resilient full-field fallback.');
  if (doeBundle.usedFallback) warnings.push('DOE fuel fields were loaded with the resilient full-field fallback.');
  if (doeRecords.length === 0) warnings.push('No valid PW fuel-surcharge records are currently available.');

  const sourceData = {
    contractLaneListId,
    doeListId,
    lanes,
    doeRecords,
    warnings
  };
  cachedLargeReports.set('cachedContractLaneSourceData', sourceData);
  cachedContractLaneSourceDataAt = now;
  return sourceData;
}

function resolveContractLanePricing(lane, doeRecords, requestedPickupDate, options = {}) {
  if (!isValidDateInput(requestedPickupDate)) {
    throw getContractLaneError('Requested Pickup Date must be a valid date.', 400, 'CONTRACT_INVALID_PICKUP_DATE');
  }

  if (options.validateLaneWindow !== false) {
    if (lane.effectiveDate && requestedPickupDate < lane.effectiveDate) {
      throw getContractLaneError('Requested Pickup Date is before this contract lane becomes effective.', 409, 'CONTRACT_LANE_NOT_EFFECTIVE');
    }
    if (lane.expirationDate && requestedPickupDate > lane.expirationDate) {
      throw getContractLaneError('Requested Pickup Date is after this contract lane expires.', 409, 'CONTRACT_LANE_EXPIRED');
    }
  }

  const applicableRecords = doeRecords.filter((record) => record.effectiveDate <= requestedPickupDate);
  const applicable = applicableRecords[applicableRecords.length - 1];
  const latestAvailable = doeRecords[doeRecords.length - 1];

  if (!applicable || !latestAvailable) {
    throw getContractLaneError(
      'No PW fuel-surcharge record is effective for the requested pickup date.',
      409,
      'CONTRACT_FSC_NOT_AVAILABLE'
    );
  }

  const teamRequired = options.teamRequired === true;
  const fscAmount = roundContractCurrency(lane.contractMiles * applicable.rate);
  const teamAccessorial = roundContractCurrency(
    teamRequired ? lane.contractMiles * CONTRACT_LANE_TEAM_SERVICE_RATE : 0
  );
  const quotedTotal = roundContractCurrency(lane.basePrice + fscAmount + teamAccessorial);
  const provisional = requestedPickupDate > latestAvailable.effectiveDate;

  return {
    requestedPickupDate,
    fscRate: applicable.rate,
    fscEffectiveDate: applicable.effectiveDate,
    latestAvailableEffectiveDate: latestAvailable.effectiveDate,
    fscAmount,
    teamRequired,
    teamServiceRate: CONTRACT_LANE_TEAM_SERVICE_RATE,
    teamAccessorial,
    quotedTotal,
    provisional,
    pricingStatus: provisional ? 'estimate' : 'final',
    provisionalMessage: provisional
      ? `The latest available PW fuel rate is effective ${latestAvailable.effectiveDate}. This pickup date is later, so the displayed total will be booked as an estimate and should be finalized during billing.`
      : ''
  };
}

function assertContractLaneBidSchema(schema) {
  const unavailable = CONTRACT_LANE_REQUIRED_BID_COLUMNS.filter((name) => {
    const column = schema.columnsByName.get(name);
    return !column || column.readOnly === true;
  });

  if (unavailable.length > 0) {
    throw getContractLaneError(
      'Contract Lane booking is unavailable because the Bid Listing contract mapping is incomplete or read-only.',
      503,
      'CONTRACT_BID_SCHEMA_MISMATCH'
    );
  }

  if (!schema.columnsByName.get('ContractOrder')?.boolean) {
    throw getContractLaneError(
      'Contract Lane booking is unavailable because the Contract Order field is not configured as Yes/No.',
      503,
      'CONTRACT_BID_SCHEMA_MISMATCH'
    );
  }

  const teamAccessorialColumn = schema.columnsByName.get('ContractTeamACC');
  if (!teamAccessorialColumn?.currency && !teamAccessorialColumn?.number) {
    throw getContractLaneError(
      'Contract Lane booking is unavailable because ContractTeamACC is not configured as a numeric Bid Listing field.',
      503,
      'CONTRACT_BID_SCHEMA_MISMATCH'
    );
  }
}

function resolveContractBidChoice(schema, columnName, label, requestedValue) {
  const column = schema.columnsByName.get(columnName);
  const choices = Array.isArray(column?.choice?.choices) ? column.choice.choices : [];

  if (!column || column.readOnly === true || choices.length === 0) {
    throw getContractLaneError(`${label} choice metadata is unavailable in Bid Listing.`, 503, 'CONTRACT_CHOICE_SCHEMA_MISMATCH');
  }

  return resolveQuoteChoiceValue({ label, choices }, requestedValue);
}

async function getContractLaneDriverOptions(token) {
  if (!process.env.DRIVER_ROSTER_LIST_ID) {
    return {
      options: [],
      warning: 'Driver Roster is not configured, so Contract Lane booking is unavailable.'
    };
  }

  const rosterOptions = await getAvailableTruckRosterOptions(token);

  return {
    options: rosterOptions.map((option) => ({
      key: option.key,
      driverName: option.driverName,
      unitNo: option.unitNo,
      equipmentType: option.equipmentType || ''
    })),
    warning: ''
  };
}

async function getContractLanesPayload(token, options = {}) {
  const forceRefresh = options.forceRefresh === true;
  const [source, currentList] = await Promise.all([
    getContractLaneSourceData(token, { forceRefresh }),
    getQuoteEngineCurrentList(token)
  ]);
  const schema = await getQuoteEngineSchema(token, currentList, forceRefresh);
  assertContractLaneBidSchema(schema);

  let drivers = [];
  let driverWarning = '';
  try {
    const driverBundle = await getContractLaneDriverOptions(token);
    drivers = driverBundle.options;
    driverWarning = driverBundle.warning;
  } catch {
    driverWarning = 'Active Driver Roster options could not be loaded. Refresh before booking an order.';
  }

  const today = formatEasternDate();
  const lanes = source.lanes.map((lane) => {
    try {
      return {
        ...lane,
        currentPricing: resolveContractLanePricing(lane, source.doeRecords, today, {
          validateLaneWindow: false,
          teamRequired: false
        })
      };
    } catch {
      return { ...lane, currentPricing: null };
    }
  });

  return {
    success: true,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    asOfDate: today,
    lanes,
    drivers,
    warnings: [...source.warnings, ...(driverWarning ? [driverWarning] : [])],
    source: {
      contractLanes: DEFAULT_CONTRACT_LANES_LIST_NAME,
      fuel: DEFAULT_DOE_DIESEL_LIST_NAME,
      orders: currentList.label
    },
    provisionalFscCanBeBooked: true
  };
}

function normalizeContractLaneBooking(input = {}) {
  const laneItemId = String(input.laneItemId || '').trim();
  if (!/^\d+$/.test(laneItemId)) {
    throw getContractLaneError('Choose a valid active Contract Lane.', 400, 'CONTRACT_LANE_REQUIRED');
  }

  const requestedPickupDate = getQuoteEngineDate(input, 'requestedPickupDate', 'Requested Pickup Date').value;
  const expectedDeliveryDate = getQuoteEngineDate(input, 'expectedDeliveryDate', 'Expected Delivery Date').value;
  if (expectedDeliveryDate < requestedPickupDate) {
    throw getContractLaneError('Expected Delivery Date cannot be earlier than Requested Pickup Date.', 400, 'CONTRACT_DATE_ORDER');
  }

  return {
    laneItemId,
    rosterDriverKey: getQuoteEngineText(input, 'rosterDriverKey', 'Driver Name', 200),
    emptyMiles: getQuoteEngineNumber(input, 'emptyMiles', 'Empty Miles', { minimum: 0, maximum: 10000 }),
    startingLocation: getQuoteEngineText(input, 'startingLocation', 'Starting Location', 500),
    freightDescription: getQuoteEngineText(input, 'freightDescription', 'Freight Description', 1000),
    length: getQuoteEngineNumber(input, 'length', 'Length', { required: false, minimum: 0.01 }),
    width: getQuoteEngineNumber(input, 'width', 'Width', { required: false, minimum: 0.01 }),
    height: getQuoteEngineNumber(input, 'height', 'Height', { required: false, minimum: 0.01 }),
    requestedPickupDate,
    expectedDeliveryDate,
    teamRequired: getQuoteEngineBoolean(input.teamRequired, 'Team Required'),
    duplicateAcknowledged: getQuoteEngineBoolean(input.duplicateAcknowledged, 'Duplicate acknowledgement', false) === true,
    confirmBook: getQuoteEngineBoolean(input.confirmBook, 'Booking confirmation', false) === true,
    requestId: getQuoteEngineText(input, 'requestId', 'Booking request ID', 100, false)
  };
}

async function resolveContractLaneBookingDriver(token, schema, rosterDriverKey) {
  if (!process.env.DRIVER_ROSTER_LIST_ID) {
    throw getContractLaneError('Driver Roster is not configured on the server.', 503, 'CONTRACT_DRIVER_ROSTER_UNAVAILABLE');
  }

  const rosterOptions = await getAvailableTruckRosterOptions(token);
  const roster = rosterOptions.find((option) => option.key === rosterDriverKey);
  if (!roster) {
    throw getContractLaneError(
      'The selected driver is no longer active in Driver Roster. Refresh and choose again.',
      409,
      'CONTRACT_DRIVER_STALE'
    );
  }

  const resolveRosterChoice = (definition, value, fieldLabel, codePrefix) => {
    const requestedValue = String(value || '').trim();
    const choices = Array.isArray(definition?.choices)
      ? definition.choices.map((choice) => String(choice || '').trim()).filter(Boolean)
      : [];
    const exactMatch = choices.find((choice) => choice === requestedValue);
    if (exactMatch) return exactMatch;

    const normalized = normalizeQuoteChoiceValue(requestedValue);
    const normalizedMatches = [...new Set(
      choices.filter((choice) => normalizeQuoteChoiceValue(choice) === normalized)
    )];

    if (normalizedMatches.length === 1) return normalizedMatches[0];
    if (normalizedMatches.length === 0) {
      throw getContractLaneError(
        `${fieldLabel} "${requestedValue || '(blank)'}" from Driver Roster is not an approved Bid Listing choice. Add that exact value to Bid Listing or correct the Driver Roster entry, then retry.`,
        409,
        `${codePrefix}_CHOICE_NOT_FOUND`
      );
    }

    throw getContractLaneError(
      `${fieldLabel} "${requestedValue}" from Driver Roster matches multiple Bid Listing choices. Remove or rename the duplicate choices, then retry.`,
      409,
      `${codePrefix}_CHOICE_AMBIGUOUS`
    );
  };

  const operator = resolveRosterChoice(
    schema.quoteChoices.operator,
    roster.driverName,
    'Driver Name / Operator Team',
    'CONTRACT_DRIVER'
  );
  const truck = resolveRosterChoice(
    schema.quoteChoices.truck,
    roster.unitNo,
    'Truck Number',
    'CONTRACT_TRUCK'
  );

  return {
    driverName: operator,
    unitNo: truck
  };
}

function getContractLaneDuplicateFieldSelect() {
  return [
    'BidID',
    'ContractLaneID',
    'Pickup_x0020_Offer_x0020_Date',
    'Operator_x002f_Team',
    'Truck_x0020_Number',
    'Status',
    'Quoted_x0020_Total'
  ].join(',');
}

async function findContractLaneBookingDuplicates(token, currentList, lane, requestedPickupDate) {
  let bundle;
  try {
    bundle = await getAllListItemsWithFieldsResilient(
      token,
      currentList.listId,
      getContractLaneDuplicateFieldSelect()
    );
  } catch {
    throw getContractLaneError(
      'Contract booking is paused because the current Bid Listing could not be checked for duplicates.',
      503,
      'CONTRACT_DUPLICATE_CHECK_UNAVAILABLE'
    );
  }

  return (bundle.items || [])
    .filter((item) => {
      const fields = item?.fields || {};
      const status = normalizeText(getFlexibleFieldValue(fields.Status) || fields.Status);
      return (
        normalizeSearchValue(fields.ContractLaneID) === normalizeSearchValue(lane.contractLaneId) &&
        normalizeSharePointBusinessDate(fields.Pickup_x0020_Offer_x0020_Date) === requestedPickupDate &&
        !['lost', 'can', 'tonu', 'bid withdrawn'].includes(status)
      );
    })
    .map((item) => ({
      id: String(item.id || ''),
      bidId: String(item.fields?.BidID || '').trim(),
      driverName: String(getFlexibleFieldValue(item.fields?.Operator_x002f_Team) || item.fields?.Operator_x002f_Team || '').trim(),
      truck: String(getFlexibleFieldValue(item.fields?.Truck_x0020_Number) || item.fields?.Truck_x0020_Number || '').trim(),
      status: String(getFlexibleFieldValue(item.fields?.Status) || item.fields?.Status || '').trim(),
      quotedTotal: parseContractNumber(item.fields?.Quoted_x0020_Total) || 0,
      pickupDate: requestedPickupDate
    }));
}

function setContractLaneOptionalField(fields, schema, name, value) {
  const column = schema.columnsByName.get(name);
  if (!column || column.readOnly === true || value === undefined || value === null || value === '') return;
  fields[name] = value;
}

function buildContractLaneCreateFields(booking, lane, pricing, driver, schema) {
  const fields = {
    Requestor: `RTX ${lane.contractProgram || 'Contract'}`.slice(0, 300),
    Date_x0020_Solicited: getQuoteEngineGraphDate(formatEasternDate()),
    Ready_x0020_Date: getQuoteEngineGraphDate(booking.requestedPickupDate),
    Pickup_x0020_Offer_x0020_Date: getQuoteEngineGraphDate(booking.requestedPickupDate),
    Expected_x0020_Delivery_x0020_Da: getQuoteEngineGraphDate(booking.expectedDeliveryDate),
    EnableTracking: getQuoteEngineYesNoWriteValue(schema, 'EnableTracking', false),
    Freight_x0020_Description: booking.freightDescription,
    Length: booking.length,
    Width: booking.width,
    Height: booking.height,
    Operator_x0020_Starting_x0020_Lo: booking.startingLocation,
    Shipment_x0020_Origin: formatContractLaneLocation(lane.originCity, lane.originState),
    Shipment_x0020_Destination: formatContractLaneLocation(lane.destinationCity, lane.destinationState),
    Empty_x0020__x0028_Deadhead_x002: booking.emptyMiles,
    Loaded_x0020_Miles: lane.contractMiles,
    Team_x0020_Required: getQuoteEngineYesNoWriteValue(
      schema,
      'Team_x0020_Required',
      booking.teamRequired
    ),
    Permits_x002f_Escort_x0020_Fees_: 0,
    Quoted_x0020_Total: pricing.quotedTotal,
    Aircraft_x0020_Related_x003f_: getQuoteEngineYesNoWriteValue(schema, 'Aircraft_x0020_Related_x003f_', true),
    Company: resolveQuoteChoiceValue(schema.quoteChoices.company, 'Pratt & Whitney'),
    Truck_x0020_Number: driver.unitNo,
    Operator_x002f_Team: driver.driverName,
    Status: resolveContractBidChoice(schema, 'Status', 'Status', 'Won'),
    ContractOrder: true,
    ContractLaneID: lane.contractLaneId,
    ContractProgram: lane.contractProgram,
    ContractBaseRate: lane.basePrice,
    ContractMiles: lane.contractMiles,
    ContractFSCRate: pricing.fscRate,
    ContractFSCAmount: pricing.fscAmount,
    ContractTeamACC: pricing.teamAccessorial,
    ContractRateVersion: lane.rateVersion
  };

  const contractReference = lane.rtxItemId ? `RTX Item ${lane.rtxItemId}` : lane.contractLaneId;
  setContractLaneOptionalField(
    fields,
    schema,
    'Contract',
    pricing.provisional
      ? `${contractReference} | FSC estimate effective ${pricing.fscEffectiveDate}`
      : contractReference
  );
  setContractLaneOptionalField(fields, schema, 'ContractCustomer', 'Pratt & Whitney / RTX');
  setContractLaneOptionalField(fields, schema, 'Pickup1City', lane.originCity);
  setContractLaneOptionalField(fields, schema, 'Pickup2State', lane.originState);
  setContractLaneOptionalField(fields, schema, 'Pickup2Zip', lane.originZip);
  setContractLaneOptionalField(fields, schema, 'Delivery1City', lane.destinationCity);
  setContractLaneOptionalField(fields, schema, 'Delivery1State', lane.destinationState);
  setContractLaneOptionalField(fields, schema, 'Delivery1Zip', lane.destinationZip);

  return fields;
}

function getContractLaneRequestCacheKey(requestId) {
  const normalized = normalizeText(requestId).replace(/[^a-z0-9-]/g, '');
  return normalized ? `contract-${normalized}` : '';
}

async function publishContractLaneBooking(token, booking, currentList, schema) {
  if (!booking.confirmBook) {
    throw getContractLaneError('Explicit booking confirmation is required.', 400, 'CONTRACT_CONFIRMATION_REQUIRED');
  }
  if (!/^[A-Za-z0-9-]{8,100}$/.test(booking.requestId)) {
    throw getContractLaneError('A valid booking request ID is required.', 400, 'CONTRACT_REQUEST_ID_REQUIRED');
  }

  const requestCacheKey = getContractLaneRequestCacheKey(booking.requestId);
  const cachedResult = getCacheRecord(cachedContractLaneBookingResults, requestCacheKey, QUOTE_ENGINE_PUBLISH_CACHE_MS);
  if (cachedResult) return { ...cachedResult, idempotentReplay: true };

  const source = await getContractLaneSourceData(token, { forceRefresh: true });
  const lane = source.lanes.find((candidate) => candidate.id === booking.laneItemId);
  if (!lane) {
    throw getContractLaneError(
      'The selected Contract Lane is no longer active. Refresh before booking.',
      409,
      'CONTRACT_LANE_STALE'
    );
  }

  const pricing = resolveContractLanePricing(lane, source.doeRecords, booking.requestedPickupDate, {
    teamRequired: booking.teamRequired
  });

  const [driver, duplicates] = await Promise.all([
    resolveContractLaneBookingDriver(token, schema, booking.rosterDriverKey),
    findContractLaneBookingDuplicates(token, currentList, lane, booking.requestedPickupDate)
  ]);

  if (duplicates.length > 0 && !booking.duplicateAcknowledged) {
    const error = getContractLaneError(
      'Review and acknowledge the existing Contract Lane booking before creating another Won order.',
      409,
      'CONTRACT_DUPLICATE_REVIEW_REQUIRED'
    );
    error.duplicates = duplicates;
    throw error;
  }

  const fields = buildContractLaneCreateFields(booking, lane, pricing, driver, schema);
  validateQuoteEngineCreateFields(fields, schema);
  let createdItem;

  try {
    createdItem = await graphPost(
      token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${currentList.listId}/items`,
      { fields }
    );
  } catch (error) {
    throw getQuoteEngineCreateFailure(error);
  }

  const itemId = String(createdItem?.id || '').trim();
  if (!itemId) {
    throw getContractLaneError(
      'Bid Listing accepted the create request but did not return an item ID. Do not resubmit until the list is checked.',
      502,
      'CONTRACT_CREATE_UNCONFIRMED'
    );
  }

  clearQuoteEngineMutationCaches();

  const pendingResult = {
    success: true,
    created: true,
    pendingBidId: true,
    code: 'CONTRACT_BID_ID_PENDING',
    itemId,
    BidID: '',
    message: 'The Won order was created. Power Automate is still assigning its Bid ID; do not book it again.',
    lane: {
      id: lane.id,
      laneName: lane.laneName,
      contractLaneId: lane.contractLaneId
    },
    pricing
  };
  setCacheRecord(cachedContractLaneBookingResults, requestCacheKey, pendingResult, 40);
  setCacheRecord(pendingContractLaneBookings, itemId, { requestCacheKey }, 40);

  let pollResult;
  try {
    pollResult = await pollQuoteEngineBidId(token, currentList, itemId);
  } catch {
    return pendingResult;
  }

  if (!pollResult.assigned) return pendingResult;

  const record = buildRecordResponse(pollResult.item, currentList);
  const finalResult = {
    ...pendingResult,
    pendingBidId: false,
    code: 'CONTRACT_ORDER_CREATED',
    BidID: record.BidID,
    message: `Created Won Bid Listing order ${record.BidID}.`,
    record
  };
  setCacheRecord(cachedContractLaneBookingResults, requestCacheKey, finalResult, 40);
  pendingContractLaneBookings.delete(itemId);
  return finalResult;
}

function formatUploadDigestTimestamp(value) {
  if (!value) return '';

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return String(value || '');

  return getCachedDateFormatter('en-US', {
    timeZone: 'America/New_York',
    month: '2-digit',
    day: '2-digit',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  }).format(parsed);
}

function getUploadDigestDriverName(fields, compositeKey, bol) {
  const directValue =
    fields.DriverName ||
    fields.driverName ||
    fields.Driver_x0020_Name ||
    fields.OperatorName ||
    fields.Operator_x0020_Name ||
    fields.Title ||
    '';

  if (directValue) return directValue;

  const normalizedDriverKey = (key) =>
    String(key || '')
      .replace(/_x0020_/gi, '')
      .replace(/[^a-z0-9]/gi, '')
      .toLowerCase();

  const matchedKey = Object.keys(fields || {}).find((key) => {
    const normalized = normalizedDriverKey(key);
    return normalized === 'drivername' || normalized === 'driver' || normalized.includes('drivername');
  });

  if (matchedKey && fields[matchedKey]) return fields[matchedKey];

  return getDriverHintFromCompositeKey(compositeKey, bol);
}

function buildUploadDigestRecord(item) {
  const f = item.fields || {};
  const bol = f.BOLNumber || '';
  const compositeKey = f.CompositeKey || '';

  return {
    id: item.id || '',
    BOLNumber: bol,
    UploadType: f.UploadType || '',
    UploadDate: f.UploadDate || '',
    UploadDateDisplay: formatUploadDigestTimestamp(f.UploadDate),
    CompositeKey: compositeKey,
    DriverName: getUploadDigestDriverName(f, compositeKey, bol)
  };
}


function getSalesLeadsListId() {
  return process.env.SALES_LEADS_LIST_ID || DEFAULT_SALES_LEADS_LIST_ID;
}

function normalizeGraphName(value) {
  return String(value || '')
    .replace(/_x0020_/gi, ' ')
    .replace(/[^a-z0-9]+/gi, '')
    .toLowerCase();
}

async function getListIdByDisplayName(token, displayName) {
  const target = normalizeGraphName(displayName);
  if (!target) return '';

  const data = await graphGet(
    token,
    `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists?$select=id,displayName,list`
  );

  const lists = (data.value || []).filter((list) => list?.list?.hidden !== true);

  const exactMatch = lists.find((list) => normalizeGraphName(list.displayName) === target);
  if (exactMatch?.id) return exactMatch.id;

  const fuzzyMatch = lists.find((list) => {
    const normalized = normalizeGraphName(list.displayName);
    return normalized.includes('salesleadsnoteslog') || (
      normalized.includes('sales') &&
      normalized.includes('lead') &&
      normalized.includes('note')
    );
  });

  return fuzzyMatch?.id || '';
}

async function getSalesLeadsNotesListId(token) {
  const configured = String(process.env.SALES_LEADS_NOTES_LIST_ID || '').trim();
  if (configured) return configured;

  const now = Date.now();
  if (cachedSalesLeadsNotesListIdAt && now - cachedSalesLeadsNotesListIdAt < BID_LIST_CACHE_MS) {
    return cachedSalesLeadsNotesListId;
  }

  const discovered = await getListIdByDisplayName(token, DEFAULT_SALES_LEADS_NOTES_LIST_NAME);
  cachedSalesLeadsNotesListId = discovered || '';
  cachedSalesLeadsNotesListIdAt = now;

  return cachedSalesLeadsNotesListId;
}

function getSalesLeadFieldSelect() {
  return [
    'CompanyName',
    'CustomerCode',
    'Status',
    'FirstSeen',
    'ConversionDate',
    'QuoteCount',
    'FirstQuoteDate',
    'LastQuoteDate',
    'TouchCount',
    'NextTouchDate',
    'AutoCreated',
    'CreatedDate',
    'AviationRelated',
    'ConvertedCold',
    'NormalizedName',
    'QuotesWon',
    'FollowUpPending',
    'FollowUpHandling',
    'SuppressionReason',
    'SuppressionDate',
    'FollowUpInitialized',
    ...SALES_LEAD_YEARS.map((year) => `Quotes${year}`),
    ...SALES_LEAD_YEARS.map((year) => `Wins${year}`),
    ...SALES_LEAD_YEARS.map((year) => `FirstQuote${year}`),
    ...SALES_LEAD_YEARS.map((year) => `LastQuote${year}`)
  ].join(',');
}

function normalizeCustomerName(value) {
  return normalizeSearchValue(value);
}

function isPlaceholderFutureDate(value) {
  const normalized = normalizeEasternDateOnly(value);
  return normalized >= '2099-01-01';
}

function isSalesFollowUpDue(record, targetDate = formatEasternDate()) {
  if (record.FollowUpPending !== true) return false;
  if (normalizeText(record.FollowUpHandling) === 'suppressed') return false;

  const nextTouch = normalizeEasternDateOnly(record.NextTouchDate);
  if (!nextTouch || isPlaceholderFutureDate(nextTouch)) return false;

  return nextTouch <= targetDate;
}

function isSalesLeadSuppressedByHandling(record = {}) {
  return normalizeText(record.FollowUpHandling) === 'suppressed';
}

function isSalesLeadStatusSuppressed(record = {}) {
  const status = normalizeText(record.Status);
  return status === 'ignore' || status === 'inactive';
}

function isSalesLeadSuppressionReportRow(record = {}) {
  return isSalesLeadSuppressedByHandling(record) || isSalesLeadStatusSuppressed(record);
}

function isSalesLeadSuppressionCandidate(record = {}) {
  return !isSalesLeadSuppressionReportRow(record);
}

function getCustomerRevenueFieldSelect() {
  return [
    'CustomerCode',
    'Status',
    'Pickup_x0020_Offer_x0020_Date',
    'Quoted_x0020_Total'
  ].join(',');
}

function getRevenueYearFromBidRecord(fields, sourceList) {
  const pickup = getUtcYearMonth(fields.Pickup_x0020_Offer_x0020_Date);
  if (pickup?.year) return pickup.year;

  const sourceYear = Number(sourceList?.year);
  if (!Number.isNaN(sourceYear) && sourceYear > 0) return sourceYear;

  return Number(formatEasternDate().slice(0, 4));
}

function emptyCustomerRevenueSummary() {
  return {
    totalRevenueWon: 0,
    revenueByYear: {},
    wonLoadsByYear: {},
    revenueRecordCount: 0
  };
}

async function buildCustomerRevenueIndex(token) {
  const lists = await getSearchableBidLists(token);
  const index = new Map();

  for (const sourceList of lists) {
    const items = await getAllListItemsWithFields(token, sourceList.listId, getCustomerRevenueFieldSelect());

    items.forEach((item) => {
      const fields = item.fields || {};
      const customerCode = normalizeText(fields.CustomerCode);
      const status = normalizeText(fields.Status);

      if (!customerCode || status !== 'won') return;

      const revenue = getNumberValue(fields.Quoted_x0020_Total);
      const year = getRevenueYearFromBidRecord(fields, sourceList);

      if (!index.has(customerCode)) {
        index.set(customerCode, emptyCustomerRevenueSummary());
      }

      const summary = index.get(customerCode);
      summary.totalRevenueWon += revenue;
      summary.revenueByYear[year] = (summary.revenueByYear[year] || 0) + revenue;
      summary.wonLoadsByYear[year] = (summary.wonLoadsByYear[year] || 0) + 1;
      summary.revenueRecordCount += 1;
    });
  }

  return index;
}

function enrichSalesLeadWithRevenue(record, customerRevenueIndex) {
  const customerCode = normalizeText(record.CustomerCode);
  const revenue = customerCode
    ? customerRevenueIndex.get(customerCode) || emptyCustomerRevenueSummary()
    : emptyCustomerRevenueSummary();

  return {
    ...record,
    RevenueWon: revenue.totalRevenueWon,
    RevenueWonRecordCount: revenue.revenueRecordCount,
    YearDetails: (record.YearDetails || []).map((year) => ({
      ...year,
      revenueWon: revenue.revenueByYear[year.year] || 0,
      revenueWonLoads: revenue.wonLoadsByYear[year.year] || 0
    }))
  };
}

function getFlexibleFieldValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    return value.Value || value.value || value.Label || value.label || value.DisplayName || value.displayName || value.Title || value.title || '';
  }
  return value;
}

function getFlexibleField(fields, candidateNames) {
  for (const name of candidateNames) {
    if (fields[name] !== undefined && fields[name] !== null && fields[name] !== '') {
      return getFlexibleFieldValue(fields[name]);
    }
  }

  const normalizedCandidates = candidateNames.map(normalizeGraphName);
  const matchedKey = Object.keys(fields || {}).find((key) => normalizedCandidates.includes(normalizeGraphName(key)));

  return matchedKey ? getFlexibleFieldValue(fields[matchedKey]) : '';
}

function stripHtml(value) {
  return String(value || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodePossiblyEncodedText(value) {
  const stripped = stripHtml(value);

  if (!stripped || !stripped.includes('%')) return stripped;

  try {
    return decodeURIComponent(stripped).trim();
  } catch (error) {
    return stripped
      .replace(/%20/g, ' ')
      .replace(/%2F/gi, '/')
      .replace(/%3A/gi, ':')
      .replace(/%2D/gi, '-')
      .replace(/%5F/gi, '_')
      .trim();
  }
}

function getOrderNotesListId() {
  return String(process.env.ORDER_NOTES_LIST_ID || '').trim();
}

function getOrderNotesCacheMs() {
  const configured = Number(process.env.ORDER_NOTES_CACHE_MS || ORDER_NOTES_DEFAULT_CACHE_MS);
  return Number.isFinite(configured) && configured >= 0 ? configured : ORDER_NOTES_DEFAULT_CACHE_MS;
}

function getOrderNoteFieldSelect() {
  return [
    'Title',
    'BidID',
    'BOLNumber',
    'CustomerName',
    'CustomerNumber',
    'TruckNumber',
    'OperatorTeam',
    'NoteType',
    'NoteBody',
    'CreatedBy',
    'KernelID',
    'CreatedAtLocal'
  ].join(',');
}

function parseOrderNoteTimestamp(value) {
  const raw = String(value || '').trim();
  if (!raw) return 0;

  const isoLike = raw.replace(' ', 'T');
  const parsed = new Date(isoLike);
  if (!Number.isNaN(parsed.getTime())) return parsed.getTime();

  const usMatch = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (usMatch) {
    const [, month, day, year, hour, minute, second = '0'] = usMatch;
    const fullYear = Number(year) < 100 ? 2000 + Number(year) : Number(year);
    const date = new Date(fullYear, Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
    return Number.isNaN(date.getTime()) ? 0 : date.getTime();
  }

  return 0;
}

function formatOrderNoteDateDisplay(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';

  if (!raw.includes('T')) return raw;

  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;

  return parsed.toLocaleString('en-US', {
    timeZone: 'America/New_York',
    month: 'numeric',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  });
}

function cleanOrderNoteItem(item) {
  const f = item.fields || {};
  const createdAtLocal = getFlexibleField(f, ['CreatedAtLocal', 'Created_x0020_At_x0020_Local']) || '';
  const createdDate = item.createdDateTime || getFlexibleField(f, ['Created', 'CreatedDate']) || '';
  const noteBody = decodePossiblyEncodedText(getFlexibleField(f, [
    'NoteBody',
    'Note_x0020_Body',
    'Body',
    'Note',
    'Notes',
    'Description'
  ]));

  return {
    id: item.id || '',
    Title: getFlexibleField(f, ['Title']) || '',
    BidID: getFlexibleField(f, ['BidID', 'Bid_x0020_ID']) || '',
    BOLNumber: getFlexibleField(f, ['BOLNumber', 'BOL_x0020_Number']) || '',
    CustomerName: getFlexibleField(f, ['CustomerName', 'Customer_x0020_Name']) || '',
    CustomerNumber: getFlexibleField(f, ['CustomerNumber', 'Customer_x0020_Number']) || '',
    TruckNumber: getFlexibleField(f, ['TruckNumber', 'Truck_x0020_Number']) || '',
    OperatorTeam: getFlexibleField(f, ['OperatorTeam', 'Operator_x0020_Team']) || '',
    NoteType: getFlexibleField(f, ['NoteType', 'Note_x0020_Type', 'Type']) || '',
    NoteBody: noteBody,
    CreatedBy: getFlexibleField(f, ['CreatedBy', 'Created_x0020_By', 'Source', 'Author']) || item.createdBy?.user?.displayName || '',
    KernelID: getFlexibleField(f, ['KernelID', 'Kernel_x0020_ID']) || '',
    CreatedAtLocal: createdAtLocal,
    CreatedAtDisplay: formatOrderNoteDateDisplay(createdAtLocal || createdDate),
    CreatedDate: createdDate,
    CreatedDateDisplay: formatOrderNoteDateDisplay(createdDate),
    ModifiedDate: item.lastModifiedDateTime || '',
    webUrl: item.webUrl || '',
    SortTime: parseOrderNoteTimestamp(createdAtLocal || createdDate || item.lastModifiedDateTime)
  };
}

function getOrderNotesCacheKey(bol, bidId) {
  return [normalizeBolKey(bol), normalizeText(bidId)].filter(Boolean).join('|');
}

function clearOrderNotesCacheForOrder(bol, bidId) {
  const cacheKeys = [
    getOrderNotesCacheKey(bol, bidId),
    getOrderNotesCacheKey(bol, ''),
    getOrderNotesCacheKey('', bidId)
  ].filter(Boolean);

  cacheKeys.forEach((key) => cachedOrderNotesByOrder.delete(key));
}

function cleanOrderNoteInput(value) {
  return String(value || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}
function getOrderNoteTitle(bol, noteType) {
  const cleanBol = String(bol || 'Order').trim() || 'Order';
  const cleanType = String(noteType || 'Note').trim() || 'Note';
  return `${cleanBol} - ${cleanType}`.slice(0, 255);
}

function getOrderNoteKernelId(bol, bidId, date = new Date()) {
  const base = String(bol || bidId || 'ORDER').trim().replace(/[^A-Za-z0-9-]+/g, '-').slice(0, 48) || 'ORDER';
  const stamp = formatEasternTimestampText(date).replace(/[^0-9]/g, '');
  return `${base}-KOLECONNECT-${stamp}`;
}

async function createOrderNote(token, input = {}) {
  const listId = getOrderNotesListId();

  if (!listId) {
    const error = new Error('ORDER_NOTES_LIST_ID is not configured on the server.');
    error.statusCode = 500;
    throw error;
  }

  const bidId = cleanOrderNoteInput(input.bidId || input.BidID);
  const bol = cleanOrderNoteInput(input.bol || input.BOL || input.BOLNumber);
  const noteType = cleanOrderNoteInput(input.noteType || input.NoteType || 'Operations') || 'Operations';
  const noteBody = cleanOrderNoteInput(input.noteBody || input.NoteBody || input.body || input.note);
  const customerName = cleanOrderNoteInput(input.customerName || input.CustomerName || input.customer);
  const customerNumber = cleanOrderNoteInput(input.customerNumber || input.CustomerNumber || input.customerCode);
  const truckNumber = cleanOrderNoteInput(input.truckNumber || input.TruckNumber || input.truck);
  const operatorTeam = cleanOrderNoteInput(input.operatorTeam || input.OperatorTeam || input.driver || input.operator);
  const createdBy = cleanOrderNoteInput(input.createdBy || input.CreatedBy || 'Kole Connect') || 'Kole Connect';
  const createdAtLocal = formatEasternListTimestampText();

  if (!bol && !bidId) {
    const error = new Error('Missing BOL number or Bid ID.');
    error.statusCode = 400;
    throw error;
  }

  if (!noteBody) {
    const error = new Error('Enter a note before saving.');
    error.statusCode = 400;
    throw error;
  }

  if (noteBody.length > ORDER_NOTE_MAX_LENGTH) {
    const error = new Error(`Order note is too long. Limit notes to ${ORDER_NOTE_MAX_LENGTH.toLocaleString('en-US')} characters.`);
    error.statusCode = 400;
    throw error;
  }

  const item = await graphPost(
    token,
    `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${listId}/items`,
    {
      fields: {
        Title: getOrderNoteTitle(bol, noteType),
        BidID: bidId,
        BOLNumber: bol,
        CustomerName: customerName,
        CustomerNumber: customerNumber,
        TruckNumber: truckNumber,
        OperatorTeam: operatorTeam,
        NoteType: noteType,
        NoteBody: noteBody,
        CreatedBy: createdBy,
        KernelID: getOrderNoteKernelId(bol, bidId),
        CreatedAtLocal: createdAtLocal
      }
    }
  );

  clearOrderNotesCacheForOrder(bol, bidId);
  cachedLargeReports.delete('cachedOperationsToday');
  cachedOperationsTodayAt = 0;
  return cleanOrderNoteItem(item);
}

function getOrderNotesSummary(notes) {
  const byType = {};

  notes.forEach((note) => {
    const type = String(note.NoteType || 'Uncategorized').trim() || 'Uncategorized';
    byType[type] = (byType[type] || 0) + 1;
  });

  return {
    total: notes.length,
    byType
  };
}


function getActiveOrderNoteTypes() {
  const configured = String(process.env.ORDER_NOTES_ACTIVE_NOTE_TYPES || 'Dispatch,Paperwork,Permits')
    .split(',')
    .map((value) => normalizeText(value))
    .filter(Boolean);

  const types = configured.length > 0 ? configured : ['dispatch', 'paperwork', 'permits'];
  return new Set(types);
}

function getOperationOrderNoteKey(record = {}) {
  const bol = normalizeBolKey(record.BOL || record.BOLNumber);
  const bidId = normalizeText(record.BidID);
  return [bol, bidId].filter(Boolean).join('|');
}

function getOperationOrderNoteCode(noteType) {
  const normalized = normalizeText(noteType);

  if (normalized === 'dispatch') return 'DIS';
  if (normalized === 'paperwork') return 'PWK';
  if (normalized === 'permit' || normalized === 'permits') return 'PER';

  return String(noteType || '')
    .trim()
    .replace(/[^A-Za-z0-9]+/g, '')
    .slice(0, 3)
    .toUpperCase();
}

function sortOperationOrderNoteCodes(codes = []) {
  const order = new Map([
    ['DIS', 1],
    ['PWK', 2],
    ['PER', 3]
  ]);

  return [...new Set(codes.filter(Boolean))].sort((a, b) => {
    const aOrder = order.get(a) || 99;
    const bOrder = order.get(b) || 99;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return String(a).localeCompare(String(b));
  });
}

function addOperationOrderNoteIndicators(record, noteIndicatorsByOrder) {
  const key = getOperationOrderNoteKey(record);
  const indicator = key ? noteIndicatorsByOrder.get(key) : null;
  const codes = sortOperationOrderNoteCodes(indicator?.codes || []);
  const types = sortOperationOrderNoteCodes(indicator?.types || []);

  return {
    ...record,
    orderNoteCodes: codes,
    orderNoteTypes: types,
    hasOperationNotes: codes.length > 0
  };
}

async function getOperationOrderNoteIndicators(token, records = []) {
  const listId = getOrderNotesListId();
  const activeTypes = getActiveOrderNoteTypes();
  const byOrder = new Map();
  const recordKeyByBol = new Map();
  const recordKeyByBidId = new Map();

  records.forEach((record) => {
    const key = getOperationOrderNoteKey(record);
    if (!key) return;

    const bol = normalizeBolKey(record.BOL);
    const bidId = normalizeText(record.BidID);

    if (bol) recordKeyByBol.set(bol, key);
    if (bidId) recordKeyByBidId.set(bidId, key);
  });

  if (!listId || records.length === 0 || (recordKeyByBol.size === 0 && recordKeyByBidId.size === 0)) {
    return {
      byOrder,
      recordsScanned: 0,
      usedFallback: false,
      warning: listId ? '' : 'ORDER_NOTES_LIST_ID is not configured.'
    };
  }

  try {
    const bundle = await getAllListItemsWithFieldsResilient(token, listId, getOrderNoteFieldSelect());

    (bundle.items || [])
      .map(cleanOrderNoteItem)
      .forEach((note) => {
        const noteTypeKey = normalizeText(note.NoteType || '');
        if (!noteTypeKey || !activeTypes.has(noteTypeKey)) return;

        const matchedKeys = new Set();
        const noteBol = normalizeBolKey(note.BOLNumber);
        const noteBidId = normalizeText(note.BidID);

        if (noteBol && recordKeyByBol.has(noteBol)) matchedKeys.add(recordKeyByBol.get(noteBol));
        if (noteBidId && recordKeyByBidId.has(noteBidId)) matchedKeys.add(recordKeyByBidId.get(noteBidId));

        matchedKeys.forEach((key) => {
          if (!byOrder.has(key)) {
            byOrder.set(key, {
              codes: new Set(),
              types: new Set()
            });
          }

          const bucket = byOrder.get(key);
          const code = getOperationOrderNoteCode(note.NoteType);
          if (code) bucket.codes.add(code);
          bucket.types.add(note.NoteType || noteTypeKey);
        });
      });

    const normalizedByOrder = new Map();
    byOrder.forEach((value, key) => {
      normalizedByOrder.set(key, {
        codes: sortOperationOrderNoteCodes([...value.codes]),
        types: [...value.types]
      });
    });

    return {
      byOrder: normalizedByOrder,
      recordsScanned: (bundle.items || []).length,
      usedFallback: bundle.usedFallback,
      warning: bundle.warning || ''
    };
  } catch (error) {
    return {
      byOrder,
      recordsScanned: 0,
      usedFallback: false,
      warning: error.message || 'Order note indicators could not be loaded.'
    };
  }
}

async function getOrderNotesForOrder(token, { bol = '', bidId = '', forceRefresh = false } = {}) {
  const listId = getOrderNotesListId();

  if (!listId) {
    const error = new Error('ORDER_NOTES_LIST_ID is not configured on the server.');
    error.statusCode = 500;
    throw error;
  }

  const cleanBol = normalizeBolKey(bol);
  const cleanBidId = normalizeText(bidId);

  if (!cleanBol && !cleanBidId) {
    const error = new Error('Missing BOL number or Bid ID.');
    error.statusCode = 400;
    throw error;
  }

  const cacheKey = getOrderNotesCacheKey(cleanBol, cleanBidId);
  const cacheMs = getOrderNotesCacheMs();
  const cached = !forceRefresh && cacheMs > 0 ? getCacheRecord(cachedOrderNotesByOrder, cacheKey, cacheMs) : null;

  if (cached) return cached;

  const bundle = await getAllListItemsWithFieldsResilient(token, listId, getOrderNoteFieldSelect());
  const notes = (bundle.items || [])
    .map(cleanOrderNoteItem)
    .filter((note) => {
      const noteBol = normalizeBolKey(note.BOLNumber);
      const noteBidId = normalizeText(note.BidID);

      return Boolean(
        (cleanBol && noteBol === cleanBol) ||
        (cleanBidId && noteBidId === cleanBidId)
      );
    })
    .sort((a, b) => {
      const timeDiff = (b.SortTime || 0) - (a.SortTime || 0);
      if (timeDiff !== 0) return timeDiff;
      return Number(b.id || 0) - Number(a.id || 0);
    })
    .map(({ SortTime, ...note }) => note);

  const response = {
    success: true,
    order: {
      BOL: cleanBol || bol || '',
      BidID: bidId || ''
    },
    notes,
    counts: getOrderNotesSummary(notes),
    sourceListId: listId,
    recordsScanned: (bundle.items || []).length,
    usedFallback: bundle.usedFallback,
    warning: bundle.warning || '',
    generatedAt: `${formatEasternTimestamp()} Eastern`
  };

  setCacheRecord(cachedOrderNotesByOrder, cacheKey, response, 80);
  return response;
}

function getOrderNoteReportDays(value) {
  const days = Number(value || 7);
  if (!Number.isFinite(days)) return 7;
  return Math.min(Math.max(Math.round(days), 1), 31);
}

async function getRecentOrderNotesReport(token, options = {}) {
  const listId = getOrderNotesListId();

  if (!listId) {
    const error = new Error('ORDER_NOTES_LIST_ID is not configured on the server.');
    error.statusCode = 500;
    throw error;
  }

  const days = getOrderNoteReportDays(options.days);
  const now = Date.now();
  const cutoffTime = now - (days * 24 * 60 * 60 * 1000);
  const bundle = await getAllListItemsWithFieldsResilient(token, listId, getOrderNoteFieldSelect());
  const notes = (bundle.items || [])
    .map(cleanOrderNoteItem)
    .filter((note) => {
      const sortTime = Number(note.SortTime || 0);
      return sortTime > 0 && sortTime >= cutoffTime;
    })
    .sort((a, b) => {
      const timeDiff = (b.SortTime || 0) - (a.SortTime || 0);
      if (timeDiff !== 0) return timeDiff;
      return Number(b.id || 0) - Number(a.id || 0);
    })
    .map(({ SortTime, ...note }) => note);

  const today = formatEasternDate();
  const startDate = addDaysToDateInput(today, -days);

  return {
    success: true,
    reportLabel: `Order Notes - Last ${days} Days`,
    days,
    periodLabel: `${formatShortDate(startDate)} through ${formatShortDate(today)}`,
    count: notes.length,
    notes,
    counts: getOrderNotesSummary(notes),
    sourceListId: listId,
    recordsScanned: (bundle.items || []).length,
    usedFallback: bundle.usedFallback,
    warning: bundle.warning || '',
    generatedAt: `${formatEasternTimestamp()} Eastern`
  };
}

function cleanSalesLeadNoteItem(item) {
  const f = item.fields || {};
  const touchDate = getFlexibleField(f, [
    'TouchDate',
    'Touch_x0020_Date',
    'NoteDate',
    'Note_x0020_Date',
    'ActivityDate',
    'Activity_x0020_Date'
  ]) || '';
  const createdDate = getFlexibleField(f, [
    'Created',
    'CreatedDate',
    'Created_x0020_Date'
  ]) || item.createdDateTime || '';
  const noteDate = touchDate || createdDate;

  const noteText = stripHtml(getFlexibleField(f, [
    'Note',
    'Notes',
    'NoteText',
    'Note_x0020_Text',
    'Comments',
    'Comment',
    'Body',
    'Description'
  ]) || f.Title || '');

  const title = stripHtml(getFlexibleField(f, [
    'Subject',
    'Title',
    'Topic'
  ]));

  return {
    id: item.id || '',
    CustomerCode: getFlexibleField(f, ['CustomerCode', 'Customer_x0020_Code', 'Customer']) || '',
    CustomerName: getFlexibleField(f, ['CustomerName', 'Customer_x0020_Name', 'CompanyName', 'Company_x0020_Name']) || '',
    NoteDate: noteDate,
    NoteDateDisplay: formatShortDate(noteDate),
    CreatedDate: createdDate,
    CreatedDateDisplay: formatShortDate(createdDate),
    NoteType: getFlexibleField(f, ['NoteType', 'Note_x0020_Type', 'ActivityType', 'Type']) || '',
    Title: title,
    Note: noteText,
    Author: getFlexibleField(f, ['Author', 'CreatedBy', 'Created_x0020_By', 'EnteredBy', 'Entered_x0020_By']) || item.createdBy?.user?.displayName || '',
    NextTouchDate: getFlexibleField(f, ['NextTouchDate', 'Next_x0020_Touch', 'FollowUpDate', 'Follow_x0020_Up_x0020_Date']) || '',
    webUrl: item.webUrl || ''
  };
}

async function getSalesLeadNotesBundle(token) {
  try {
    const notesListId = await getSalesLeadsNotesListId(token);

    if (!notesListId) {
      return {
        notesIndex: new Map(),
        sourceListId: '',
        status: 'notFound',
        error: `${DEFAULT_SALES_LEADS_NOTES_LIST_NAME} was not found. Set SALES_LEADS_NOTES_LIST_ID or confirm the list display name.`,
        recordsScanned: 0
      };
    }

    const items = await getAllListItemsWithFields(token, notesListId);
    const notes = items
      .map(cleanSalesLeadNoteItem)
      .filter((note) => normalizeText(note.CustomerCode) && (note.Note || note.Title));

    const notesIndex = new Map();

    notes.forEach((note) => {
      const key = normalizeText(note.CustomerCode);
      if (!notesIndex.has(key)) notesIndex.set(key, []);
      notesIndex.get(key).push(note);
    });

    notesIndex.forEach((customerNotes) => {
      customerNotes.sort((a, b) => {
        const aTime = new Date(a.NoteDate || 0).getTime() || 0;
        const bTime = new Date(b.NoteDate || 0).getTime() || 0;
        return bTime - aTime;
      });
    });

    return {
      notesIndex,
      sourceListId: notesListId,
      status: 'available',
      error: '',
      recordsScanned: notes.length
    };
  } catch (error) {
    return {
      notesIndex: new Map(),
      sourceListId: '',
      status: 'error',
      error: error.message || 'Unable to load Sales Leads Notes Log.',
      recordsScanned: 0
    };
  }
}

function enrichSalesLeadWithNotes(record, notesIndex) {
  const customerCode = normalizeText(record.CustomerCode);
  const notes = customerCode ? notesIndex.get(customerCode) || [] : [];

  return {
    ...record,
    SalesNotes: notes,
    SalesNotesCount: notes.length,
    LastSalesNoteDate: notes[0]?.NoteDate || ''
  };
}


function cleanSalesLeadNoteInput(value) {
  return String(value || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

function getSalesLeadNoteTitle(customerName, customerCode, touchDate) {
  const customer = String(customerName || customerCode || 'Sales Note').trim();
  return `${customer} - ${touchDate}`.slice(0, 255);
}

async function createSalesLeadNote(token, input) {
  const notesListId = await getSalesLeadsNotesListId(token);

  if (!notesListId) {
    throw new Error(`${DEFAULT_SALES_LEADS_NOTES_LIST_NAME} was not found. Set SALES_LEADS_NOTES_LIST_ID or confirm the list display name.`);
  }

  const customerCode = String(input.customerCode || '').trim();
  const customerName = String(input.customerName || '').trim();
  const noteText = cleanSalesLeadNoteInput(input.note || input.notes || '');
  const touchDate = formatEasternDate();
  const requestedTitle = String(input.title || '').trim();
  const noteTitle = (requestedTitle || getSalesLeadNoteTitle(customerName, customerCode, touchDate)).slice(0, 255);

  if (!customerCode) {
    const error = new Error('Customer Code is required before adding a sales note.');
    error.statusCode = 400;
    throw error;
  }

  if (!noteText) {
    const error = new Error('Enter a note before saving.');
    error.statusCode = 400;
    throw error;
  }

  if (noteText.length > SALES_LEAD_NOTE_MAX_LENGTH) {
    const error = new Error(`Sales note is too long. Limit notes to ${SALES_LEAD_NOTE_MAX_LENGTH.toLocaleString('en-US')} characters.`);
    error.statusCode = 400;
    throw error;
  }

  const item = await graphPost(
    token,
    `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${notesListId}/items`,
    {
      fields: {
        Title: noteTitle,
        CustomerCode: customerCode,
        CustomerName: customerName,
        TouchDate: touchDate,
        Notes: noteText
      }
    }
  );

  return cleanSalesLeadNoteItem(item);
}

async function getCustomerOrdersByCodeAndYear(token, customerCode, year) {
  const cleanCode = normalizeText(customerCode);
  const targetYear = Number(year);

  if (!cleanCode || Number.isNaN(targetYear)) return [];

  const lists = await getSearchableBidLists(token);
  const matches = [];

  for (const sourceList of lists) {
    const items = await getAllBidItemsFromList(token, sourceList);

    items.forEach((record) => {
      const pickup = getUtcYearMonth(record.PickupDate);

      if (!pickup || pickup.year !== targetYear) return;
      if (normalizeText(record.CustomerCode) !== cleanCode) return;

      matches.push(record);
    });
  }

  return matches.sort(compareRecordsDefault);
}

function cleanSalesLeadItem(item) {
  const f = item.fields || {};
  const quoteCount = Number(f.QuoteCount || 0) || 0;
  const quotesWon = Number(f.QuotesWon || 0) || 0;
  const winRate = quoteCount > 0 ? quotesWon / quoteCount : 0;

  const currentYear = Number(formatEasternDate().slice(0, 4));
  const archiveYears = SALES_LEAD_YEARS.filter((year) => year < currentYear);
  const archiveQuoteTotal = archiveYears.reduce((sum, year) => sum + (Number(f[`Quotes${year}`] || 0) || 0), 0);
  const archiveWinTotal = archiveYears.reduce((sum, year) => sum + (Number(f[`Wins${year}`] || 0) || 0), 0);

  const yearDetails = SALES_LEAD_YEARS.map((year) => {
    const isCurrentYear = year === currentYear;
    const quotes = isCurrentYear
      ? Math.max(0, quoteCount - archiveQuoteTotal)
      : (Number(f[`Quotes${year}`] || 0) || 0);
    const wins = isCurrentYear
      ? Math.max(0, quotesWon - archiveWinTotal)
      : (Number(f[`Wins${year}`] || 0) || 0);

    return {
      year,
      isCurrentYear,
      quotes,
      wins,
      firstQuote: f[`FirstQuote${year}`] || '',
      lastQuote: f[`LastQuote${year}`] || ''
    };
  });

  const record = {
    id: item.id || f.id || '',
    webUrl: item.webUrl || '',
    CompanyName: f.CompanyName || f.Title || '',
    CustomerCode: f.CustomerCode || '',
    Status: f.Status || '',
    FirstSeen: f.FirstSeen || '',
    ConversionDate: f.ConversionDate || '',
    QuoteCount: quoteCount,
    FirstQuoteDate: f.FirstQuoteDate || '',
    LastQuoteDate: f.LastQuoteDate || '',
    TouchCount: Number(f.TouchCount || 0) || 0,
    NextTouchDate: f.NextTouchDate || '',
    AutoCreated: f.AutoCreated === true,
    CreatedDate: f.CreatedDate || '',
    AviationRelated: f.AviationRelated === true,
    ConvertedCold: f.ConvertedCold === true,
    NormalizedName: f.NormalizedName || normalizeCustomerName(f.CompanyName || f.Title || ''),
    QuotesWon: quotesWon,
    WinRate: winRate,
    FollowUpPending: f.FollowUpPending === true,
    FollowUpHandling: getFlexibleFieldValue(f.FollowUpHandling) || '',
    FollowUpInitialized: f.FollowUpInitialized === true,
    SuppressionReason: f.SuppressionReason || '',
    SuppressionDate: f.SuppressionDate || '',
    YearDetails: yearDetails
  };

  record.FollowUpDue = isSalesFollowUpDue(record);
  record.NextTouchDisplay = isPlaceholderFutureDate(record.NextTouchDate) ? '' : record.NextTouchDate;

  return record;
}

function sortSalesLeads(records, sortMode = 'name') {
  const sorted = [...records];

  sorted.sort((a, b) => {
    if (sortMode === 'quotes') {
      const diff = Number(b.QuoteCount || 0) - Number(a.QuoteCount || 0);
      if (diff !== 0) return diff;
    }

    if (sortMode === 'wins') {
      const diff = Number(b.QuotesWon || 0) - Number(a.QuotesWon || 0);
      if (diff !== 0) return diff;
    }

    if (sortMode === 'revenue') {
      const diff = Number(b.RevenueWon || 0) - Number(a.RevenueWon || 0);
      if (diff !== 0) return diff;
    }

    if (sortMode === 'lastQuote') {
      const aTime = new Date(a.LastQuoteDate || 0).getTime() || 0;
      const bTime = new Date(b.LastQuoteDate || 0).getTime() || 0;
      const diff = bTime - aTime;
      if (diff !== 0) return diff;
    }

    if (sortMode === 'followUp') {
      const aDate = normalizeEasternDateOnly(a.NextTouchDate) || '9999-12-31';
      const bDate = normalizeEasternDateOnly(b.NextTouchDate) || '9999-12-31';
      const diff = aDate.localeCompare(bDate);
      if (diff !== 0) return diff;
    }

    return String(a.CompanyName || '').localeCompare(String(b.CompanyName || ''));
  });

  return sorted;
}

function filterSalesLeads(records, view = 'all') {
  const normalized = normalizeText(view);

  if (normalized === 'converted') {
    return records.filter((record) => normalizeText(record.Status) === 'converted');
  }

  if (normalized === 'unconverted') {
    return records.filter((record) => normalizeText(record.Status) === 'unconverted');
  }

  if (normalized === 'followupdue' || normalized === 'follow-up due') {
    return records.filter((record) => record.FollowUpDue === true);
  }

  if (normalized === 'aviation') {
    return records.filter((record) => record.AviationRelated === true);
  }

  if (normalized === 'suppressed') {
    return records.filter(isSalesLeadSuppressionReportRow);
  }

  if (normalized === 'suppressioncandidates' || normalized === 'suppression candidates') {
    return records.filter(isSalesLeadSuppressionCandidate);
  }

  return records;
}

function getSalesLeadSummary(records) {
  return {
    total: records.length,
    converted: records.filter((record) => normalizeText(record.Status) === 'converted').length,
    unconverted: records.filter((record) => normalizeText(record.Status) === 'unconverted').length,
    followUpDue: records.filter((record) => record.FollowUpDue === true).length,
    aviation: records.filter((record) => record.AviationRelated === true).length,
    suppressed: records.filter(isSalesLeadSuppressionReportRow).length,
    suppressionCandidates: records.filter(isSalesLeadSuppressionCandidate).length
  };
}


function addDaysToDateKey(dateKey, days) {
  const [year, month, day] = String(dateKey || formatEasternDate())
    .slice(0, 10)
    .split('-')
    .map(Number);

  if (!year || !month || !day) return formatEasternDate();

  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + Number(days || 0));

  return date.toISOString().slice(0, 10);
}

function getDateKey(value) {
  if (!value) return '';

  const raw = String(value || '').trim();
  const directMatch = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  if (directMatch) return directMatch[1];

  return normalizeEasternDateOnly(raw);
}

function clampSalesActivityDays(value) {
  const number = Number(value);

  if (!Number.isFinite(number)) return 7;

  return Math.min(Math.max(Math.floor(number), 1), 90);
}

function getSalesActivityDateRange(query = {}) {
  const today = formatEasternDate();
  const lookbackDays = clampSalesActivityDays(query.days || query.lookbackDays || 7);
  let endDate = getDateKey(query.endDate) || today;
  let startDate = getDateKey(query.startDate) || addDaysToDateKey(endDate, -(lookbackDays - 1));

  if (startDate > endDate) {
    const swap = startDate;
    startDate = endDate;
    endDate = swap;
  }

  return {
    lookbackDays,
    startDate,
    endDate,
    dueStartDate: today,
    dueEndDate: addDaysToDateKey(today, lookbackDays - 1)
  };
}

function isDateKeyInRange(value, startDate, endDate) {
  const key = getDateKey(value);
  return Boolean(key && key >= startDate && key <= endDate);
}

function isSalesLeadActionable(record) {
  const status = normalizeText(record.Status);

  if (record.FollowUpPending !== true) return false;
  if (normalizeText(record.FollowUpHandling) === 'suppressed') return false;
  if (status === 'ignore' || status === 'inactive') return false;

  return true;
}

function buildSalesActivityLeadRow(record) {
  return {
    id: record.id || '',
    CompanyName: record.CompanyName || '',
    CustomerCode: record.CustomerCode || '',
    Status: record.Status || '',
    NextTouchDate: record.NextTouchDate || '',
    NextTouchDisplay: formatShortDate(record.NextTouchDate),
    QuoteCount: Number(record.QuoteCount || 0) || 0,
    FirstQuoteDate: record.FirstQuoteDate || '',
    FirstQuoteDisplay: formatShortDate(record.FirstQuoteDate),
    LastQuoteDate: record.LastQuoteDate || '',
    LastQuoteDisplay: formatShortDate(record.LastQuoteDate),
    FollowUpHandling: record.FollowUpHandling || '',
    AviationRelated: record.AviationRelated === true
  };
}

function buildSalesActivityNoteRow(note, lead = {}) {
  const activityDate = note.CreatedDate || note.NoteDate || '';
  const touchDate = note.NoteDate || note.CreatedDate || '';

  return {
    id: note.id || '',
    CustomerCode: note.CustomerCode || lead.CustomerCode || '',
    CompanyName: note.CustomerName || lead.CompanyName || '',
    Status: lead.Status || '',
    ActivityDate: activityDate,
    ActivityDateDisplay: formatShortDate(activityDate),
    TouchDate: touchDate,
    TouchDateDisplay: formatShortDate(touchDate),
    Note: note.Note || '',
    Title: note.Title || '',
    Author: note.Author || '',
    NoteType: note.NoteType || '',
    webUrl: note.webUrl || ''
  };
}

function sortByDateThenCompany(records, dateField = 'NextTouchDate', direction = 'asc') {
  return [...records].sort((a, b) => {
    const aDate = getDateKey(a[dateField]) || (direction === 'asc' ? '9999-12-31' : '0000-00-00');
    const bDate = getDateKey(b[dateField]) || (direction === 'asc' ? '9999-12-31' : '0000-00-00');
    const dateDiff = direction === 'asc' ? aDate.localeCompare(bDate) : bDate.localeCompare(aDate);

    if (dateDiff !== 0) return dateDiff;

    return String(a.CompanyName || '').localeCompare(String(b.CompanyName || ''));
  });
}

function getUniqueSalesActivityCustomerCount(...sections) {
  const keys = new Set();

  sections.flat().forEach((record) => {
    const key = normalizeText(record.CustomerCode) || normalizeCustomerName(record.CompanyName);
    if (key) keys.add(key);
  });

  return keys.size;
}

function buildSalesActivitySnapshot(records, notesBundle, range) {
  const today = formatEasternDate();
  const leadsByCode = new Map();

  records.forEach((record) => {
    const key = normalizeText(record.CustomerCode);
    if (key && !leadsByCode.has(key)) leadsByCode.set(key, record);
  });

  const actionableLeads = records.filter(isSalesLeadActionable);

  const dueFollowUps = sortByDateThenCompany(
    actionableLeads
      .filter((record) => isDateKeyInRange(record.NextTouchDate, range.dueStartDate, range.dueEndDate))
      .map(buildSalesActivityLeadRow),
    'NextTouchDate',
    'asc'
  );

  const overdueFollowUps = sortByDateThenCompany(
    actionableLeads
      .filter((record) => {
        const nextTouch = getDateKey(record.NextTouchDate);
        return nextTouch && nextTouch < today;
      })
      .map(buildSalesActivityLeadRow),
    'NextTouchDate',
    'asc'
  );

  const notes = Array.from(notesBundle.notesIndex.values()).flat();

  const notesAdded = sortByDateThenCompany(
    notes
      .filter((note) => isDateKeyInRange(note.CreatedDate || note.NoteDate, range.startDate, range.endDate))
      .map((note) => buildSalesActivityNoteRow(note, leadsByCode.get(normalizeText(note.CustomerCode)))),
    'ActivityDate',
    'desc'
  );

  const completedFollowUps = sortByDateThenCompany(
    notes
      .filter((note) => isDateKeyInRange(note.NoteDate, range.startDate, range.endDate))
      .map((note) => buildSalesActivityNoteRow(note, leadsByCode.get(normalizeText(note.CustomerCode)))),
    'TouchDate',
    'desc'
  );

  return {
    success: true,
    reportType: 'salesActivitySnapshot',
    reportLabel: 'Sales Activity Snapshot',
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    lookbackDays: range.lookbackDays,
    activityStartDate: range.startDate,
    activityEndDate: range.endDate,
    dueStartDate: range.dueStartDate,
    dueEndDate: range.dueEndDate,
    activityPeriodLabel: `${formatShortDate(range.startDate)} to ${formatShortDate(range.endDate)}`,
    duePeriodLabel: `${formatShortDate(range.dueStartDate)} to ${formatShortDate(range.dueEndDate)}`,
    notesStatus: notesBundle.status,
    notesError: notesBundle.error,
    notesSourceListId: notesBundle.sourceListId,
    recordsScanned: records.length,
    notesScanned: notesBundle.recordsScanned,
    summary: {
      overdueFollowUps: overdueFollowUps.length,
      dueFollowUps: dueFollowUps.length,
      notesAdded: notesAdded.length,
      completedFollowUps: completedFollowUps.length,
      touchedCustomers: getUniqueSalesActivityCustomerCount(notesAdded, completedFollowUps)
    },
    sections: {
      overdueFollowUps,
      dueFollowUps,
      notesAdded,
      completedFollowUps
    }
  };
}

async function getAllListItemsWithFields(token, listId, fieldSelect = '', options = {}) {
  const expandFields = fieldSelect
    ? `fields($select=${fieldSelect})`
    : 'fields';

  const itemSelect = options.mapItem ? '&$select=id,createdDateTime,lastModifiedDateTime,eTag,fields' : '';
  let url = `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${encodeURIComponent(listId)}/items?$expand=${expandFields}${itemSelect}&$top=${LIST_READ_PAGE_SIZE}`;
  const allItems = [];

  while (url) {
    const data = await graphGet(token, url);
    // Discard each raw page after projection; callers that need raw fields may
    // omit mapItem. Follow Graph's opaque pagination link without rebuilding it.
    for (const item of data.value || []) {
      if (options.consumeItem) options.consumeItem(item);
      else allItems.push(options.mapItem ? options.mapItem(item) : item);
    }
    url = data['@odata.nextLink'] || null;
  }

  return allItems;
}

async function getAllListItemsWithFieldsResilient(token, listId, fieldSelect = '', options = {}) {
  try {
    return {
      items: await getAllListItemsWithFields(token, listId, fieldSelect, options),
      usedFallback: false,
      warning: ''
    };
  } catch (error) {
    if (!fieldSelect) throw error;

    const fallbackItems = await getAllListItemsWithFields(token, listId, '', options);

    return {
      items: fallbackItems,
      usedFallback: true,
      warning: error.message || 'Selected field fetch failed; retried with full fields.'
    };
  }
}

// Keep whole-list Graph arrays request-scoped. Several dashboard lists grow over
// time, and retaining their raw item/field objects together exceeded the 512 MB
// Render instance limit. Cache only bounded, normalized report data elsewhere.

const UPLOAD_DIGEST_FIELD_SELECT = 'BOLNumber,DriverName,UploadType,UploadDate,CompositeKey';

async function getUploadDigestItems(token) {
  const listId = process.env.UPLOAD_DIGEST_LIST_ID || DEFAULT_UPLOAD_DIGEST_LIST_ID;
  if (!listId) return [];

  return getAllListItemsWithFields(token, listId, UPLOAD_DIGEST_FIELD_SELECT);
}

async function getUploadEvidenceSets(token) {
  const uploadDigestListId =
    process.env.UPLOAD_DIGEST_LIST_ID || DEFAULT_UPLOAD_DIGEST_LIST_ID;

  if (!uploadDigestListId) {
    return {
      pickupEvidenceBols: new Set(),
      deliveryEvidenceBols: new Set(),
      uploadDigestCount: 0
    };
  }

  const pickupEvidenceBols = new Set();
  const deliveryEvidenceBols = new Set();
  let uploadDigestCount = 0;
  await getAllListItemsWithFields(token, uploadDigestListId, 'BOLNumber,UploadType', {
    consumeItem: (item) => {
      uploadDigestCount++;
      const fields = item.fields || {};
      const bol = normalizeBolKey(fields.BOLNumber);
      const uploadType = normalizeText(fields.UploadType);
      if (!bol) return;
      if (uploadType === 'pickup') pickupEvidenceBols.add(bol);
      if (uploadType === 'delivery') deliveryEvidenceBols.add(bol);
    }
  });
  return { pickupEvidenceBols, deliveryEvidenceBols, uploadDigestCount };
}

function addUploadEvidence(record, evidenceSets) {
  const bol = normalizeBolKey(record.BOL);

  return {
    ...record,
    hasPickupEvidence: bol ? evidenceSets.pickupEvidenceBols.has(bol) : false,
    hasDeliveryEvidence: bol ? evidenceSets.deliveryEvidenceBols.has(bol) : false
  };
}

function getEasternParts(date = new Date()) {
  const parts = getCachedDateFormatter('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(date);

  const get = (type) => Number(parts.find((part) => part.type === type)?.value || 0);

  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second')
  };
}

function getDaysInMonth(year, month) {
  const cleanYear = Number(year);
  const cleanMonth = Number(month);

  if (!Number.isFinite(cleanYear) || !Number.isFinite(cleanMonth) || cleanMonth < 1 || cleanMonth > 12) {
    return 30;
  }

  return new Date(cleanYear, cleanMonth, 0).getDate();
}

function getEasternComparable(parts) {
  return Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour || 0),
    Number(parts.minute || 0),
    Number(parts.second || 0)
  );
}

function getDriverSummaryUnlockParts(year, month) {
  let unlockYear = Number(year);
  let unlockMonth = Number(month) + 1;

  if (unlockMonth === 13) {
    unlockMonth = 1;
    unlockYear += 1;
  }

  return {
    year: unlockYear,
    month: unlockMonth,
    day: 5,
    hour: 8,
    minute: 0,
    second: 0
  };
}

function getMonthName(month) {
  return getCachedDateFormatter('en-US', {
    month: 'long',
    timeZone: 'UTC'
  }).format(new Date(Date.UTC(2026, Number(month) - 1, 1)));
}

function getShortMonthName(month) {
  return getCachedDateFormatter('en-US', {
    month: 'short',
    timeZone: 'UTC'
  }).format(new Date(Date.UTC(2026, Number(month) - 1, 1)));
}

function getElapsedMonthCountForReportYear(year) {
  const selectedYear = Number(year);
  const current = getEasternParts();

  if (selectedYear < current.year) return 12;
  if (selectedYear > current.year) return 12;

  return Math.max(1, current.month);
}

function safeAverage(total, divisor) {
  const cleanDivisor = Number(divisor);
  return cleanDivisor > 0 ? Number(total || 0) / cleanDivisor : 0;
}

function getReportMonthLabel(year, month) {
  return `${getMonthName(month)} ${year}`;
}

function formatUnlockLabel(unlockParts) {
  return `${getMonthName(unlockParts.month)} ${unlockParts.day}, ${unlockParts.year} at 8:00 AM Eastern`;
}

function getDriverSummaryLockStatus(year, month, now = new Date()) {
  const unlockParts = getDriverSummaryUnlockParts(year, month);
  const currentEasternParts = getEasternParts(now);

  const isUnlocked =
    getEasternComparable(currentEasternParts) >= getEasternComparable(unlockParts);

  return {
    isUnlocked,
    unlockParts,
    unlockLabel: formatUnlockLabel(unlockParts),
    reportLabel: getReportMonthLabel(year, month)
  };
}

function parseReportInteger(value, name, min, max) {
  const number = Number(value);

  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${name} must be a whole number between ${min} and ${max}.`);
  }

  return number;
}

function getNumberValue(value) {
  if (value === null || value === undefined || value === '') return 0;

  const number = Number(String(value).replace(/[$,]/g, ''));
  return Number.isNaN(number) ? 0 : number;
}

function getUtcYearMonth(value) {
  if (!value) return null;

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1
  };
}

function formatShortDate(value) {
  if (!value) return '';

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value || '');

  return getCachedDateFormatter('en-US', {
    timeZone: 'UTC',
    month: '2-digit',
    day: '2-digit',
    year: 'numeric'
  }).format(date);
}

function formatCurrencyValue(value) {
  return getNumberValue(value).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD'
  });
}

function getDriverSummaryItem(item, sourceList) {
  const f = item.fields || {};

  const truck = getChoiceValue(
    f.Truck_x0020_Number || f['Truck_x0020_Number/Value'] || ''
  );

  const driver = getChoiceValue(
    f.Operator_x002f_Team || f['Operator_x002f_Team/Value'] || ''
  );

  const customer = getChoiceValue(f.Company || f['Company/Value'] || '');

  const quotedTotal = getNumberValue(f.Quoted_x0020_Total);
  const loadedMiles = getNumberValue(f.Loaded_x0020_Miles);
  const emptyMiles = getNumberValue(f.Empty_x0020__x0028_Deadhead_x002);
  const driverPay = getNumberValue(f.NetPayabletoDriver);
  const totalMiles = loadedMiles + emptyMiles;

  return {
    id: item.id || '',
    SourceListId: sourceList.listId,
    SourceYear: sourceList.year,
    BOL: f.BOLNumber_x0028_Won_x0029_ || '',
    BidID: f.BidID || '',
    Customer: customer,
    PickupDate: f.Pickup_x0020_Offer_x0020_Date || '',
    DeliveryDate: f.Expected_x0020_Delivery_x0020_Da || '',
    PickupDateDisplay: formatShortDate(f.Pickup_x0020_Offer_x0020_Date),
    DeliveryDate: f.Expected_x0020_Delivery_x0020_Da || '',
    DeliveryDateDisplay: formatShortDate(f.Expected_x0020_Delivery_x0020_Da),
    Route: f.Route || [f.Shipment_x0020_Origin, f.Shipment_x0020_Destination].filter(Boolean).join(' to '),
    Status: f.Status || '',
    Truck: truck || 'Unassigned Truck',
    Driver: driver || 'Unknown Operator',
    EmptyMiles: emptyMiles,
    LoadedMiles: loadedMiles,
    TotalMiles: totalMiles,
    QuotedTotal: quotedTotal,
    RatePerLoadedMile: loadedMiles > 0 ? quotedTotal / loadedMiles : 0,
    RatePerAllMiles: totalMiles > 0 ? quotedTotal / totalMiles : 0,
    RatePerMile: loadedMiles > 0 ? quotedTotal / loadedMiles : 0,
    DriverPay: driverPay
  };
}

function getDriverSummaryFieldSelect() {
  return [
    'BOLNumber_x0028_Won_x0029_',
    'BidID',
    'Company',
    'Pickup_x0020_Offer_x0020_Date',
    'Pickup1PickupTime',
    'Pickup1AMorPM',
    'Expected_x0020_Delivery_x0020_Da',
    'Shipment_x0020_Origin',
    'Shipment_x0020_Destination',
    'Route',
    'Shipment_x0020_Origin',
    'Shipment_x0020_Destination',
    'Empty_x0020__x0028_Deadhead_x002',
    'Loaded_x0020_Miles',
    'Quoted_x0020_Total',
    '_x0024__x0020_Per_x0020_Mile',
    'OData__x0024__x0020_Per_x0020_Mile',
    'NetPayabletoDriver',
    'Truck_x0020_Number',
    'Operator_x002f_Team',
    'Status'
  ].join(',');
}

function buildDriverSummaryResponse(items, sourceList, year, month) {
  const targetItems = items
    .map((item) => getDriverSummaryItem(item, getBidReportItemSourceList(item, sourceList)))
    .filter((record) => {
      const pickup = getUtcYearMonth(record.PickupDate);
      if (!pickup) return false;

      const status = String(record.Status || '').trim().toLowerCase();

      return (
        pickup.year === year &&
        pickup.month === month &&
        (status === 'won' || status === 'tonu')
      );
    });

  const truckMap = new Map();

  targetItems.forEach((load) => {
    const key = load.Truck || 'Unassigned Truck';

    if (!truckMap.has(key)) {
      truckMap.set(key, {
        truck: key,
        operator: load.Driver || 'Unknown Operator',
        loadCount: 0,
        emptyMiles: 0,
        loadedMiles: 0,
        totalMiles: 0,
        quotedTotal: 0,
        driverPay: 0,
        loads: []
      });
    }

    const group = truckMap.get(key);

    if ((!group.operator || group.operator === 'Unknown Operator') && load.Driver) {
      group.operator = load.Driver;
    }

    group.loadCount += 1;
    group.emptyMiles += load.EmptyMiles;
    group.loadedMiles += load.LoadedMiles;
    group.totalMiles += load.TotalMiles;
    group.quotedTotal += load.QuotedTotal;
    group.driverPay += load.DriverPay;
    group.loads.push(load);
  });

  const drivers = Array.from(truckMap.values())
    .map((group) => ({
      ...group,
      revenuePerLoadedMile: group.loadedMiles > 0 ? group.quotedTotal / group.loadedMiles : 0,
      revenuePerTotalMile: group.totalMiles > 0 ? group.quotedTotal / group.totalMiles : 0,
      loads: group.loads.sort((a, b) => {
        const aTime = new Date(a.PickupDate).getTime() || 0;
        const bTime = new Date(b.PickupDate).getTime() || 0;
        return aTime - bTime;
      })
    }))
    .sort((a, b) => String(a.truck).localeCompare(String(b.truck), undefined, { numeric: true }));

  const totals = drivers.reduce(
    (acc, group) => {
      acc.loadCount += group.loadCount;
      acc.emptyMiles += group.emptyMiles;
      acc.loadedMiles += group.loadedMiles;
      acc.totalMiles += group.totalMiles;
      acc.quotedTotal += group.quotedTotal;
      acc.driverPay += group.driverPay;
      return acc;
    },
    {
      loadCount: 0,
      emptyMiles: 0,
      loadedMiles: 0,
      totalMiles: 0,
      quotedTotal: 0,
      driverPay: 0
    }
  );

  totals.revenuePerLoadedMile = totals.loadedMiles > 0 ? totals.quotedTotal / totals.loadedMiles : 0;
  totals.revenuePerTotalMile = totals.totalMiles > 0 ? totals.quotedTotal / totals.totalMiles : 0;

  return {
    success: true,
    reportType: 'driverSummary',
    reportLabel: getReportMonthLabel(year, month),
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    dataSource: sourceList?.label || 'Bid Listing',
    month,
    year,
    status: 'available',
    anchorDate: 'Pickup Offer Date',
    includedStatuses: ['Won', 'TONU'],
    totals,
    drivers
  };
}


const RECRUITING_SNAPSHOT_LOCAL_LOADED_MILE_MAX = Number(process.env.RECRUITING_SNAPSHOT_LOCAL_LOADED_MILE_MAX || 300);

function getRecruitingSnapshotLocalLoadedMileMax() {
  const configured = Number(RECRUITING_SNAPSHOT_LOCAL_LOADED_MILE_MAX);
  return Number.isFinite(configured) && configured > 0 ? configured : 300;
}

function isRecruitingSnapshotLocalLoad(load) {
  const loadedMiles = Number(load?.LoadedMiles || 0);
  return loadedMiles > 0 && loadedMiles <= getRecruitingSnapshotLocalLoadedMileMax();
}

function createRecruitingSnapshotTotals() {
  return {
    loadCount: 0,
    revenue: 0,
    driverPay: 0,
    loadedMiles: 0,
    emptyMiles: 0,
    totalMiles: 0
  };
}

function addRecruitingSnapshotLoadToTotals(target, load) {
  target.loadCount += 1;
  target.revenue += Number(load?.QuotedTotal || 0);
  target.driverPay += Number(load?.DriverPay || 0);
  target.loadedMiles += Number(load?.LoadedMiles || 0);
  target.emptyMiles += Number(load?.EmptyMiles || 0);
  target.totalMiles += Number(load?.TotalMiles || 0);
  return target;
}

function getRecruitingSnapshotWindow(months = 12) {
  const cleanMonths = Math.min(Math.max(Number(months) || 12, 3), 24);
  const eastern = getEasternParts();
  const endExclusive = new Date(Date.UTC(eastern.year, eastern.month - 1, 1));
  const startDate = new Date(endExclusive);
  startDate.setUTCMonth(startDate.getUTCMonth() - cleanMonths);
  const endInclusive = new Date(endExclusive);
  endInclusive.setUTCDate(endInclusive.getUTCDate() - 1);

  return {
    months: cleanMonths,
    startDate,
    endExclusive,
    startDateKey: startDate.toISOString().slice(0, 10),
    endDateKey: endInclusive.toISOString().slice(0, 10),
    label: `${getShortMonthName(startDate.getUTCMonth() + 1)} ${startDate.getUTCFullYear()} - ${getShortMonthName(endInclusive.getUTCMonth() + 1)} ${endInclusive.getUTCFullYear()}`
  };
}

function getRecruitingSnapshotWindowYears(windowDef) {
  const years = new Set();
  const cursor = new Date(Date.UTC(windowDef.startDate.getUTCFullYear(), windowDef.startDate.getUTCMonth(), 1));

  while (cursor < windowDef.endExclusive) {
    years.add(cursor.getUTCFullYear());
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }

  return years;
}

function getRecruitingSnapshotMonthKey(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

function isDateInRecruitingSnapshotWindow(value, windowDef) {
  if (!value) return false;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return false;
  return date >= windowDef.startDate && date < windowDef.endExclusive;
}

function getRecruitingSnapshotSourceLists(allLists, windowDef) {
  const years = getRecruitingSnapshotWindowYears(windowDef);

  return (allLists || []).filter((list) => {
    if (list.label === 'Bid Listing') return true;
    const year = Number(list.year);
    return years.has(year);
  });
}

function buildRecruitingSnapshotRosterMap(rosterItems = []) {
  const rosterByTruck = new Map();

  rosterItems.forEach((roster) => {
    const key = normalizeTruckKey(roster.truck);
    if (!key) return;

    const existing = rosterByTruck.get(key);
    const rosterActive = normalizeText(roster.status) === 'active';
    const existingActive = normalizeText(existing?.status) === 'active';

    if (!existing || (rosterActive && !existingActive)) {
      rosterByTruck.set(key, roster);
    }
  });

  return rosterByTruck;
}

function getRecruitingSnapshotSegmentKey(roster) {
  const driverFunction = normalizeText(roster?.soloOrTeam);

  if (driverFunction === 'team' || driverFunction === 'absentee - team') return 'team';
  if (driverFunction === 'solo' || driverFunction === 'absentee - solo') return 'solo';

  return 'unknown';
}

const RECRUITING_SNAPSHOT_NET_PAY_EXCLUDED_TRUCKS = new Set(['1161', '1123']);
const RECRUITING_SNAPSHOT_SOLO_SETTLEMENT_MIN_LOADS = Number(process.env.RECRUITING_SNAPSHOT_SOLO_SETTLEMENT_MIN_LOADS || 8);
const RECRUITING_SNAPSHOT_TEAM_SETTLEMENT_MIN_LOADS = Number(process.env.RECRUITING_SNAPSHOT_TEAM_SETTLEMENT_MIN_LOADS || 10);

function getRecruitingSnapshotSettlementMonthMinLoads(segmentKey = '') {
  const key = String(segmentKey || '').trim().toLowerCase();
  if (key === 'team') return RECRUITING_SNAPSHOT_TEAM_SETTLEMENT_MIN_LOADS;
  return RECRUITING_SNAPSHOT_SOLO_SETTLEMENT_MIN_LOADS;
}

function isRecruitingSnapshotSettlementMonth(row = {}) {
  const requiredLoads = getRecruitingSnapshotSettlementMonthMinLoads(row.segmentKey);
  return Number(row.loadCount || 0) >= requiredLoads;
}

function isRecruitingSnapshotCompanyDriverType(value = '') {
  const normalized = normalizeText(value).replace(/[^a-z0-9]+/g, ' ').trim();
  return normalized === 'company' || normalized.includes('company truck');
}

function isRecruitingSnapshotNetPayExcludedTruck(truck = '') {
  const truckKey = normalizeTruckKey(truck);
  return Boolean(truckKey && RECRUITING_SNAPSHOT_NET_PAY_EXCLUDED_TRUCKS.has(truckKey));
}

function isRecruitingSnapshotDriverPayEligibleLoad(load) {
  if (isRecruitingSnapshotNetPayExcludedTruck(load?.Truck)) return false;
  if (isRecruitingSnapshotCompanyDriverType(load?.RosterDriverType)) return false;
  return Number(load?.DriverPay || 0) > 0;
}

function getRecruitingSnapshotAverage(values = []) {
  const cleanValues = values.map(Number).filter((value) => Number.isFinite(value));
  if (cleanValues.length === 0) return 0;
  return cleanValues.reduce((sum, value) => sum + value, 0) / cleanValues.length;
}

function getRecruitingSnapshotPercentile(values = [], percentile = 0.5) {
  const cleanValues = values.map(Number).filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (cleanValues.length === 0) return 0;
  if (cleanValues.length === 1) return cleanValues[0];

  const index = (cleanValues.length - 1) * Math.min(Math.max(percentile, 0), 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);

  if (lower === upper) return cleanValues[lower];

  const weight = index - lower;
  return cleanValues[lower] * (1 - weight) + cleanValues[upper] * weight;
}

function buildRecruitingSnapshotSegment(key, label, loads = [], windowDef) {
  const truckSet = new Set();
  const truckMonthMap = new Map();
  const localTruckMonthMap = new Map();
  const linehaulDeadheadSamples = [];

  const totals = createRecruitingSnapshotTotals();
  const linehaulTotals = createRecruitingSnapshotTotals();
  const localTotals = createRecruitingSnapshotTotals();

  loads.forEach((load) => {
    const truckKey = normalizeTruckKey(load.Truck);
    const monthKey = getRecruitingSnapshotMonthKey(load.PickupDate);
    const truckMonthKey = `${truckKey || load.Truck || 'unknown'}|${monthKey}`;
    const isLocal = isRecruitingSnapshotLocalLoad(load);

    if (truckKey) truckSet.add(truckKey);

    addRecruitingSnapshotLoadToTotals(totals, load);
    addRecruitingSnapshotLoadToTotals(isLocal ? localTotals : linehaulTotals, load);

    if (monthKey) {
      if (!truckMonthMap.has(truckMonthKey)) {
        truckMonthMap.set(truckMonthKey, {
          truck: load.Truck || '',
          monthKey,
          segmentKey: load.SegmentKey || key || '',
          loadCount: 0,
          revenue: 0,
          driverPay: 0,
          driverPayLoadCount: 0,
          driverPaySampleEligible: false,
          loadedMiles: 0,
          emptyMiles: 0,
          totalMiles: 0,
          localLoadCount: 0,
          localRevenue: 0,
          linehaulLoadCount: 0,
          linehaulRevenue: 0
        });
      }

      const truckMonth = truckMonthMap.get(truckMonthKey);
      truckMonth.loadCount += 1;
      truckMonth.revenue += load.QuotedTotal;
      if (isRecruitingSnapshotDriverPayEligibleLoad(load)) {
        truckMonth.driverPay += load.DriverPay;
        truckMonth.driverPayLoadCount += 1;
        truckMonth.driverPaySampleEligible = true;
      }
      truckMonth.loadedMiles += load.LoadedMiles;
      truckMonth.emptyMiles += load.EmptyMiles;
      truckMonth.totalMiles += load.TotalMiles;

      if (isLocal) {
        truckMonth.localLoadCount += 1;
        truckMonth.localRevenue += load.QuotedTotal;

        if (!localTruckMonthMap.has(truckMonthKey)) {
          localTruckMonthMap.set(truckMonthKey, {
            truck: load.Truck || '',
            monthKey,
            loadCount: 0,
            revenue: 0
          });
        }
        const localTruckMonth = localTruckMonthMap.get(truckMonthKey);
        localTruckMonth.loadCount += 1;
        localTruckMonth.revenue += load.QuotedTotal;
      } else {
        truckMonth.linehaulLoadCount += 1;
        truckMonth.linehaulRevenue += load.QuotedTotal;
      }
    }

    if (!isLocal && Number.isFinite(load.EmptyMiles)) {
      linehaulDeadheadSamples.push(load.EmptyMiles);
    }
  });

  const truckMonthRows = Array.from(truckMonthMap.values());
  const settlementTruckMonthRows = truckMonthRows.filter(isRecruitingSnapshotSettlementMonth);
  const localTruckMonthRows = Array.from(localTruckMonthMap.values());
  const monthlyGrossSamples = settlementTruckMonthRows.map((row) => row.revenue).filter((value) => value > 0);
  const monthlyDriverPaySamples = settlementTruckMonthRows
    .filter((row) => row.driverPaySampleEligible && row.driverPay > 0)
    .map((row) => row.driverPay);
  const monthlyLoadSamples = settlementTruckMonthRows.map((row) => row.loadCount).filter((value) => value > 0);
  const monthlyLocalRevenueSamples = localTruckMonthRows.map((row) => row.revenue).filter((value) => value > 0);
  const monthlyLocalLoadSamples = localTruckMonthRows.map((row) => row.loadCount).filter((value) => value > 0);
  const deadheadUnder150Count = linehaulDeadheadSamples.filter((value) => value <= 150).length;
  const deadheadOver300Count = linehaulDeadheadSamples.filter((value) => value >= 300).length;

  const localLoadPercent = totals.loadCount > 0 ? localTotals.loadCount / totals.loadCount : 0;
  const localRevenuePercent = totals.revenue > 0 ? localTotals.revenue / totals.revenue : 0;

  const metrics = {
    trucks: truckSet.size,
    activeTruckMonths: truckMonthRows.length,
    settlementTruckMonths: settlementTruckMonthRows.length,
    excludedPartialTruckMonths: Math.max(truckMonthRows.length - settlementTruckMonthRows.length, 0),
    loadCount: totals.loadCount,
    revenue: totals.revenue,
    driverPay: totals.driverPay,
    loadedMiles: totals.loadedMiles,
    emptyMiles: totals.emptyMiles,
    totalMiles: totals.totalMiles,
    linehaulLoadCount: linehaulTotals.loadCount,
    linehaulRevenue: linehaulTotals.revenue,
    linehaulDriverPay: linehaulTotals.driverPay,
    linehaulLoadedMiles: linehaulTotals.loadedMiles,
    linehaulEmptyMiles: linehaulTotals.emptyMiles,
    linehaulTotalMiles: linehaulTotals.totalMiles,
    localLoadCount: localTotals.loadCount,
    localRevenue: localTotals.revenue,
    localDriverPay: localTotals.driverPay,
    localLoadedMiles: localTotals.loadedMiles,
    localEmptyMiles: localTotals.emptyMiles,
    localTotalMiles: localTotals.totalMiles,
    localLoadPercent,
    localRevenuePercent,
    averageMonthlyGross: getRecruitingSnapshotAverage(monthlyGrossSamples),
    averageMonthlyDriverPay: getRecruitingSnapshotAverage(monthlyDriverPaySamples),
    medianMonthlyGross: getRecruitingSnapshotPercentile(monthlyGrossSamples, 0.5),
    topQuartileMonthlyGross: getRecruitingSnapshotPercentile(monthlyGrossSamples, 0.75),
    averageLoadsPerActiveMonth: getRecruitingSnapshotAverage(monthlyLoadSamples),
    averageMonthlyLocalRevenue: getRecruitingSnapshotAverage(monthlyLocalRevenueSamples),
    averageLocalLoadsPerActiveLocalMonth: getRecruitingSnapshotAverage(monthlyLocalLoadSamples),
    averageLocalRevenuePerLoad: localTotals.loadCount > 0 ? localTotals.revenue / localTotals.loadCount : 0,
    revenuePerLoadedMile: linehaulTotals.loadedMiles > 0 ? linehaulTotals.revenue / linehaulTotals.loadedMiles : 0,
    revenuePerAllMile: linehaulTotals.totalMiles > 0 ? linehaulTotals.revenue / linehaulTotals.totalMiles : 0,
    driverSharePerAllMile: linehaulTotals.totalMiles > 0 ? (linehaulTotals.revenue / linehaulTotals.totalMiles) * 0.8 : 0,
    averageDeadhead: getRecruitingSnapshotAverage(linehaulDeadheadSamples),
    medianDeadhead: getRecruitingSnapshotPercentile(linehaulDeadheadSamples, 0.5),
    p75Deadhead: getRecruitingSnapshotPercentile(linehaulDeadheadSamples, 0.75),
    deadheadUnder150Percent: linehaulDeadheadSamples.length > 0 ? deadheadUnder150Count / linehaulDeadheadSamples.length : 0,
    deadheadOver300Percent: linehaulDeadheadSamples.length > 0 ? deadheadOver300Count / linehaulDeadheadSamples.length : 0
  };

  return {
    key,
    label,
    windowLabel: windowDef.label,
    metrics,
    sample: {
      loads: totals.loadCount,
      linehaulLoads: linehaulTotals.loadCount,
      localLoads: localTotals.loadCount,
      trucks: truckSet.size,
      activeTruckMonths: truckMonthRows.length,
      settlementTruckMonths: settlementTruckMonthRows.length,
      excludedPartialTruckMonths: Math.max(truckMonthRows.length - settlementTruckMonthRows.length, 0),
      localTruckMonths: localTruckMonthRows.length,
      deadheadSamples: linehaulDeadheadSamples.length,
      driverPayTruckMonths: monthlyDriverPaySamples.length,
      soloSettlementMinLoads: RECRUITING_SNAPSHOT_SOLO_SETTLEMENT_MIN_LOADS,
      teamSettlementMinLoads: RECRUITING_SNAPSHOT_TEAM_SETTLEMENT_MIN_LOADS,
      localLoadedMileMax: getRecruitingSnapshotLocalLoadedMileMax()
    }
  };
}

function buildRecruitingSnapshotTalkTrack(segment, benchmarkSegment = segment) {
  const metrics = segment?.metrics || {};
  const sample = segment?.sample || {};
  const benchmarkMetrics = benchmarkSegment?.metrics || metrics;
  const benchmarkSample = benchmarkSegment?.sample || sample;
  const label = String(segment?.label || 'driver').toLowerCase();
  const localMax = sample.localLoadedMileMax || getRecruitingSnapshotLocalLoadedMileMax();

  if (!metrics.loadCount) {
    return `No usable ${label} loads were found in this window. Use the all-driver view before quoting figures.`;
  }

  const settlementRule = `${RECRUITING_SNAPSHOT_SOLO_SETTLEMENT_MIN_LOADS}+ solo loads / ${RECRUITING_SNAPSHOT_TEAM_SETTLEMENT_MIN_LOADS}+ team loads`;
  const grossPart = metrics.averageMonthlyGross > 0
    ? `Representative ${label} settlement months average ${formatCurrencyValue(metrics.averageMonthlyGross)} gross`
    : `No representative ${label} settlement months met the ${settlementRule} benchmark in this window`;
  const payPart = metrics.averageMonthlyDriverPay > 0
    ? `; contractor net pay averages ${formatCurrencyValue(metrics.averageMonthlyDriverPay)} where settlement pay is tracked`
    : '';

  if ((benchmarkMetrics.linehaulLoadCount || 0) <= 0) {
    return `${grossPart}${payPart}. No linehaul loads are available in the all-driver benchmark, so rate and deadhead figures are blank.`;
  }

  const allMileRate = Number(benchmarkMetrics.revenuePerAllMile || 0);
  const driverShareRate = Number(benchmarkMetrics.driverSharePerAllMile || allMileRate * 0.8);
  const totalMileSample = Number(benchmarkMetrics.linehaulTotalMiles || 0);

  return `${grossPart}${payPart}. All-driver linehaul averages ${formatCurrencyValue(allMileRate)}/all mile; estimated 80% driver share is ${formatCurrencyValue(driverShareRate)}/mile. Median linehaul deadhead is ${Math.round(metrics.medianDeadhead || 0).toLocaleString('en-US')} miles. Local/day-work stays in gross but is excluded from rate math.`;
}

function buildRecruitingSnapshotReport(itemsWithSource = [], sourceLists = [], rosterItems = [], rosterWarning = '', windowDef = getRecruitingSnapshotWindow()) {
  const rosterByTruck = buildRecruitingSnapshotRosterMap(rosterItems);
  const loads = itemsWithSource
    .map((entry) => {
      const load = entry.record;
      const status = normalizeText(load.Status);
      if (status !== 'won') return null;
      if (!isDateInRecruitingSnapshotWindow(load.PickupDate, windowDef)) return null;
      if (!load.Truck || normalizeText(load.Truck) === 'unassigned truck') return null;

      const roster = rosterByTruck.get(normalizeTruckKey(load.Truck));
      const segmentKey = getRecruitingSnapshotSegmentKey(roster);

      const isLocal = isRecruitingSnapshotLocalLoad(load);

      return {
        ...load,
        IsRecruitingLocal: isLocal,
        SegmentKey: segmentKey,
        RosterSoloOrTeam: roster?.soloOrTeam || '',
        RosterDriverType: roster?.driverType || '',
        RosterStatus: roster?.status || '',
        RosterTrailerType: roster?.trailerType || ''
      };
    })
    .filter(Boolean);

  const segmentDefinitions = [
    { key: 'solo', label: 'Solo' },
    { key: 'team', label: 'Team' },
    { key: 'all', label: 'All Drivers' }
  ];

  const segmentsWithoutTalkTrack = segmentDefinitions.map((segmentDef) => {
    const segmentLoads = segmentDef.key === 'all'
      ? loads
      : loads.filter((load) => load.SegmentKey === segmentDef.key);
    return buildRecruitingSnapshotSegment(segmentDef.key, segmentDef.label, segmentLoads, windowDef);
  });
  const allDriversBenchmark = segmentsWithoutTalkTrack.find((segment) => segment.key === 'all') || segmentsWithoutTalkTrack[0] || null;
  const segments = segmentsWithoutTalkTrack.map((segment) => ({
    ...segment,
    talkTrack: buildRecruitingSnapshotTalkTrack(segment, allDriversBenchmark)
  }));

  const unknownSegment = buildRecruitingSnapshotSegment(
    'unknown',
    'Unclassified',
    loads.filter((load) => load.SegmentKey === 'unknown'),
    windowDef
  );

  return {
    success: true,
    reportType: 'recruitingSnapshot',
    reportLabel: 'Recruiting Snapshot',
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    dataSource: sourceLists.map((list) => list.label).join(', ') || 'Bid Listing',
    window: {
      months: windowDef.months,
      label: windowDef.label,
      startDate: windowDef.startDateKey,
      endDate: windowDef.endDateKey,
      anchorDate: 'Pickup Offer Date',
      includedStatuses: ['Won'],
      localRule: `Loads <= ${getRecruitingSnapshotLocalLoadedMileMax().toLocaleString('en-US')} loaded miles are local/day-work and excluded from rate/deadhead math.`,
      functionGroupingRule: 'Absentee - Solo is included with Solo; Absentee - Team is included with Team.',
      settlementMonthRule: `Settlement-month averages use truck-months with ${RECRUITING_SNAPSHOT_SOLO_SETTLEMENT_MIN_LOADS}+ solo loads or ${RECRUITING_SNAPSHOT_TEAM_SETTLEMENT_MIN_LOADS}+ team loads.`,
      soloSettlementMinLoads: RECRUITING_SNAPSHOT_SOLO_SETTLEMENT_MIN_LOADS,
      teamSettlementMinLoads: RECRUITING_SNAPSHOT_TEAM_SETTLEMENT_MIN_LOADS,
      localLoadedMileMax: getRecruitingSnapshotLocalLoadedMileMax(),
      note: `Historical won-load gross revenue only. Settlement-month averages use ${RECRUITING_SNAPSHOT_SOLO_SETTLEMENT_MIN_LOADS}+ solo loads or ${RECRUITING_SNAPSHOT_TEAM_SETTLEMENT_MIN_LOADS}+ team loads. All-mile and driver-share rates use linehaul work only; local/day-work remains in gross but is excluded from rate and deadhead metrics. Contractor net-pay averages exclude company trucks 1161 and 1123 plus any truck-months without tracked settlement pay. Not a settlement guarantee.`
    },
    segments,
    unknownSegment,
    warnings: [
      rosterWarning,
      unknownSegment.metrics.loadCount > 0
        ? `${unknownSegment.metrics.loadCount.toLocaleString('en-US')} load(s) were not classified as Solo or Team because the truck was not matched to a recognized Driver Roster Function.`
        : ''
    ].filter(Boolean),
    counts: {
      sourceLists: sourceLists.length,
      scannedRecords: itemsWithSource.length,
      usableLoads: loads.length,
      linehaulLoads: loads.filter((load) => !load.IsRecruitingLocal).length,
      localLoads: loads.filter((load) => load.IsRecruitingLocal).length,
      unclassifiedLoads: unknownSegment.metrics.loadCount
    }
  };
}

async function getRecruitingSnapshotReportPayload(options = {}) {
  const windowDef = getRecruitingSnapshotWindow(options.months || 12);
  const token = await getGraphToken();
  const allLists = await getSearchableBidLists(token);
  const sourceLists = getRecruitingSnapshotSourceLists(allLists, windowDef);

  if (sourceLists.length === 0) {
    const error = new Error(`No Bid Listing source list was found for ${windowDef.label}.`);
    error.statusCode = 404;
    throw error;
  }

  const settled = await mapSequentialSettled(sourceLists, async (sourceList) => {
    const items = await getAllListItemsWithFields(
      token,
      sourceList.listId,
      getDriverSummaryFieldSelect(),
      { mapItem: (item) => ({ record: getDriverSummaryItem(item, sourceList), sourceList }) }
    );

    return items;
  });

  const successfulItemsRaw = settled
    .filter((result) => result.status === 'fulfilled')
    .flatMap((result) => result.value);
  const dedupedItems = dedupeBidReportItems(successfulItemsRaw);
  const successfulItems = dedupedItems.items;

  const listWarnings = settled
    .map((result, index) => ({ result, list: sourceLists[index] }))
    .filter((entry) => entry.result.status === 'rejected')
    .map((entry) => `${entry.list.label}: ${entry.result.reason?.message || 'Unable to load list.'}`);

  let rosterItems = [];
  let rosterWarning = '';

  try {
    rosterItems = await getDriverRosterItems(token);
  } catch (error) {
    rosterWarning = error.message || 'Driver Roster could not be loaded, so Function classification may be incomplete.';
  }

  const report = buildRecruitingSnapshotReport(
    successfulItems,
    sourceLists,
    rosterItems,
    rosterWarning,
    windowDef
  );

  return {
    ...report,
    duplicateRecordsRemoved: dedupedItems.duplicateRecordsRemoved,
    warnings: [...(report.warnings || []), ...listWarnings]
  };
}

function getCustomerBookingTrendsListId() {
  return process.env.CUSTOMER_BOOKING_TRENDS_LIST_ID || DEFAULT_CUSTOMER_BOOKING_TRENDS_LIST_ID;
}

function getCustomerBookingTrendsSourceFieldSelect() {
  return [
    'BOLNumber_x0028_Won_x0029_',
    'BidID',
    'Company',
    'CustomerCode',
    'Pickup_x0020_Offer_x0020_Date',
    'Status',
    'Quoted_x0020_Total',
    'FinalBillableTotal',
    'Loaded_x0020_Miles'
  ].join(',');
}

function getCustomerBookingTrendRecordFromBidItem(item, sourceList) {
  const f = item.fields || {};
  const pickup = getUtcYearMonth(f.Pickup_x0020_Offer_x0020_Date);
  const status = normalizeText(getChoiceValue(f.Status || f['Status/Value'] || ''));

  if (!pickup) return null;
  if (status !== 'won' && status !== 'tonu') return null;

  const customer = getChoiceValue(f.Company || f['Company/Value'] || '');
  const quotedTotal = getNumberValue(f.Quoted_x0020_Total);
  const finalBillableTotal = getNumberValue(f.FinalBillableTotal);
  const revenue = finalBillableTotal > 0 ? finalBillableTotal : quotedTotal;
  const loadedMiles = getNumberValue(f.Loaded_x0020_Miles);

  return {
    id: item.id || '',
    SourceListId: sourceList?.listId || '',
    SourceYear: sourceList?.year || '',
    BOL: f.BOLNumber_x0028_Won_x0029_ || '',
    BidID: f.BidID || '',
    Customer: customer,
    CustomerCode: f.CustomerCode || '',
    BookingYear: pickup.year,
    BookingMonth: pickup.month,
    Jobs: 1,
    Revenue: revenue,
    LoadedMiles: loadedMiles,
    RatePerLoadedMile: loadedMiles > 0 ? revenue / loadedMiles : 0,
    Status: getChoiceValue(f.Status || f['Status/Value'] || '')
  };
}

function getCustomerBookingTrendsFieldSelect() {
  return [
    'Customer',
    'BookingYear',
    'BookingMonth',
    'Jobs',
    'Revenue',
    'Average_x0024__x002f_LoadedMile',
    '_x0025_ofRevenue'
  ].join(',');
}

function getCustomerTrendReportLockStatus(year, month, now = new Date()) {
  return getDriverSummaryLockStatus(year, month, now);
}

function getTrendPercentChange(currentValue, previousValue) {
  const current = Number(currentValue || 0);
  const previous = Number(previousValue || 0);

  if (previous <= 0) return null;

  return (current - previous) / previous;
}

function getCustomerTrendBucket(currentRevenue, previousRevenue) {
  const current = Number(currentRevenue || 0);
  const previous = Number(previousRevenue || 0);

  if (current > 0 && previous <= 0) return 'newReturning';
  if (current <= 0 && previous > 0) return 'dormant';
  if (current > previous) return 'growing';
  if (current < previous) return 'declining';
  if (current > 0) return 'steady';
  return 'inactive';
}

function getCustomerTrendBucketLabel(bucket) {
  switch (bucket) {
    case 'growing':
      return 'Growing';
    case 'declining':
      return 'Declining';
    case 'dormant':
      return 'Dormant';
    case 'newReturning':
      return 'New / Returning';
    case 'steady':
      return 'Steady';
    default:
      return 'Inactive';
  }
}

function getCustomerBookingTrendItem(item) {
  const f = item.fields || {};
  const jobs = getNumberValue(f.Jobs);
  const revenue = getNumberValue(f.Revenue);
  const ratePerLoadedMile = getNumberValue(f.Average_x0024__x002f_LoadedMile);
  const percentOfRevenue = getNumberValue(f._x0025_ofRevenue);

  return {
    id: item.id || '',
    Customer: getChoiceValue(f.Customer || f['Customer/Value'] || ''),
    BookingYear: Number(f.BookingYear || 0),
    BookingMonth: Number(f.BookingMonth || 0),
    Jobs: jobs,
    Revenue: revenue,
    RatePerLoadedMile: ratePerLoadedMile,
    PercentOfRevenue: percentOfRevenue
  };
}

function makeEmptyCustomerTrendYear(year) {
  return {
    year,
    jobs: 0,
    revenue: 0,
    ratePerLoadedMile: 0,
    revenueShare: 0,
    rateWeightedTotal: 0,
    rateWeight: 0,
    activeMonths: 0
  };
}

function addRateToCustomerTrendAggregate(target, rate, jobs) {
  const cleanRate = Number(rate || 0);
  const cleanJobs = Number(jobs || 0);

  if (cleanRate <= 0) return;

  target.activeMonths += 1;

  if (cleanJobs > 0) {
    target.rateWeightedTotal += cleanRate * cleanJobs;
    target.rateWeight += cleanJobs;
    return;
  }

  target.rateWeightedTotal += cleanRate;
  target.rateWeight += 1;
}

function finalizeCustomerTrendAggregate(target) {
  return {
    ...target,
    ratePerLoadedMile: target.rateWeight > 0 ? target.rateWeightedTotal / target.rateWeight : 0
  };
}

function buildCustomerTrendInsights(row, currentYear, previousYear) {
  const current = row.yearDetailsByYear[String(currentYear)] || makeEmptyCustomerTrendYear(currentYear);
  const previous = row.yearDetailsByYear[String(previousYear)] || makeEmptyCustomerTrendYear(previousYear);
  const insights = [];

  if (current.revenue > 0 && previous.revenue > 0) {
    const change = getTrendPercentChange(current.revenue, previous.revenue);
    const absChange = current.revenue - previous.revenue;
    const direction = absChange >= 0 ? 'up' : 'down';
    insights.push(`Revenue is ${direction} ${Math.abs(change * 100).toLocaleString('en-US', { maximumFractionDigits: 1 })}% versus ${previousYear} through the same month.`);
  }

  if (current.revenue > 0 && previous.revenue <= 0) {
    insights.push(`This customer has current-year revenue with no ${previousYear} revenue through the same month.`);
  }

  if (current.revenue <= 0 && previous.revenue > 0) {
    insights.push(`This customer had ${previousYear} revenue through this month, but no current-year revenue in the same window.`);
  }

  if (current.jobs > previous.jobs && current.revenue < previous.revenue && previous.revenue > 0) {
    insights.push('Job count is higher, but revenue is lower than the prior-year comparison window. Rate/mix may need a closer look.');
  }

  if (current.ratePerLoadedMile > 0 && previous.ratePerLoadedMile > 0 && current.ratePerLoadedMile < previous.ratePerLoadedMile) {
    insights.push('Average $ / loaded mile is below the prior-year comparison window.');
  }

  if (insights.length === 0) {
    insights.push('No major trend flag was detected for the selected comparison window.');
  }

  return insights;
}

function buildCustomerBookingTrendsResponse(items, throughYear, throughMonth) {
  const startYear = ARCHIVE_YEAR_MIN;
  const years = [];

  for (let year = startYear; year <= throughYear; year += 1) {
    years.push(year);
  }

  const monthKeys = Array.from({ length: 12 }, (_, index) => ({
    month: index + 1,
    name: getMonthName(index + 1),
    shortName: getShortMonthName(index + 1),
    inComparisonWindow: index + 1 <= throughMonth
  }));

  const trendItems = items
    .map((item) => (item?.fields ? getCustomerBookingTrendItem(item) : item))
    .filter(Boolean)
    .filter((record) => (
      record.Customer &&
      years.includes(record.BookingYear) &&
      record.BookingMonth >= 1 &&
      record.BookingMonth <= 12 &&
      record.BookingMonth <= throughMonth
    ));

  const totalsByYear = new Map(years.map((year) => [year, makeEmptyCustomerTrendYear(year)]));
  const customerMap = new Map();

  function ensureCustomer(customer) {
    const key = normalizeSearchValue(customer);

    if (!customerMap.has(key)) {
      const yearDetailsByYear = {};
      const monthlyByMonth = {};

      years.forEach((year) => {
        yearDetailsByYear[String(year)] = makeEmptyCustomerTrendYear(year);
      });

      monthKeys.forEach((month) => {
        monthlyByMonth[String(month.month)] = {
          month: month.month,
          monthName: month.name,
          shortName: month.shortName,
          years: Object.fromEntries(years.map((year) => [String(year), makeEmptyCustomerTrendYear(year)]))
        };
      });

      customerMap.set(key, {
        customer,
        yearDetailsByYear,
        monthlyByMonth
      });
    }

    return customerMap.get(key);
  }

  trendItems.forEach((record) => {
    const customer = ensureCustomer(record.Customer);
    const yearKey = String(record.BookingYear);
    const monthKey = String(record.BookingMonth);
    const customerYear = customer.yearDetailsByYear[yearKey];
    const customerMonthYear = customer.monthlyByMonth[monthKey]?.years?.[yearKey];
    const totalYear = totalsByYear.get(record.BookingYear);

    if (!customerYear || !customerMonthYear || !totalYear) return;

    customerYear.jobs += record.Jobs;
    customerYear.revenue += record.Revenue;
    addRateToCustomerTrendAggregate(customerYear, record.RatePerLoadedMile, record.Jobs);

    customerMonthYear.jobs += record.Jobs;
    customerMonthYear.revenue += record.Revenue;
    addRateToCustomerTrendAggregate(customerMonthYear, record.RatePerLoadedMile, record.Jobs);

    totalYear.jobs += record.Jobs;
    totalYear.revenue += record.Revenue;
    addRateToCustomerTrendAggregate(totalYear, record.RatePerLoadedMile, record.Jobs);
  });

  const finalizedTotalsByYear = Object.fromEntries(
    years.map((year) => {
      const total = finalizeCustomerTrendAggregate(totalsByYear.get(year));
      return [String(year), total];
    })
  );

  const currentYearTotal = finalizedTotalsByYear[String(throughYear)] || makeEmptyCustomerTrendYear(throughYear);
  const previousYear = throughYear - 1;

  const rows = Array.from(customerMap.values())
    .map((entry) => {
      const yearDetailsByYear = Object.fromEntries(
        years.map((year) => {
          const detail = finalizeCustomerTrendAggregate(entry.yearDetailsByYear[String(year)]);
          const total = finalizedTotalsByYear[String(year)] || makeEmptyCustomerTrendYear(year);
          return [
            String(year),
            {
              ...detail,
              revenueShare: total.revenue > 0 ? detail.revenue / total.revenue : 0
            }
          ];
        })
      );

      const monthlyBreakdown = monthKeys.map((month) => ({
        month: month.month,
        monthName: month.name,
        shortName: month.shortName,
        inComparisonWindow: month.inComparisonWindow,
        years: Object.fromEntries(
          years.map((year) => {
            const monthlyDetail = finalizeCustomerTrendAggregate(entry.monthlyByMonth[String(month.month)].years[String(year)]);
            return [String(year), monthlyDetail];
          })
        )
      }));

      const current = yearDetailsByYear[String(throughYear)] || makeEmptyCustomerTrendYear(throughYear);
      const previous = yearDetailsByYear[String(previousYear)] || makeEmptyCustomerTrendYear(previousYear);
      const bucket = getCustomerTrendBucket(current.revenue, previous.revenue);
      const yoyRevenueChange = getTrendPercentChange(current.revenue, previous.revenue);

      const row = {
        customer: entry.customer,
        currentYear: throughYear,
        previousYear,
        bucket,
        bucketLabel: getCustomerTrendBucketLabel(bucket),
        currentRevenue: current.revenue,
        previousRevenue: previous.revenue,
        currentJobs: current.jobs,
        previousJobs: previous.jobs,
        currentRatePerLoadedMile: current.ratePerLoadedMile,
        previousRatePerLoadedMile: previous.ratePerLoadedMile,
        revenueShare: currentYearTotal.revenue > 0 ? current.revenue / currentYearTotal.revenue : 0,
        yoyRevenueChange,
        yearDetails: years.map((year) => yearDetailsByYear[String(year)]),
        yearDetailsByYear,
        monthlyBreakdown
      };

      return {
        ...row,
        insights: buildCustomerTrendInsights(row, throughYear, previousYear)
      };
    })
    .filter((row) => years.some((year) => Number(row.yearDetailsByYear[String(year)]?.revenue || 0) > 0))
    .sort((a, b) => {
      const currentDiff = Number(b.currentRevenue || 0) - Number(a.currentRevenue || 0);
      if (currentDiff !== 0) return currentDiff;

      return String(a.customer || '').localeCompare(String(b.customer || ''));
    });

  const currentActiveRows = rows.filter((row) => row.currentRevenue > 0);
  const top10Revenue = currentActiveRows
    .slice(0, 10)
    .reduce((sum, row) => sum + Number(row.currentRevenue || 0), 0);

  const bucketCounts = rows.reduce(
    (acc, row) => {
      acc.all += 1;
      acc[row.bucket] = (acc[row.bucket] || 0) + 1;
      return acc;
    },
    { all: 0, growing: 0, declining: 0, dormant: 0, newReturning: 0, steady: 0, inactive: 0 }
  );

  return {
    success: true,
    reportType: 'customerBookingTrends',
    reportLabel: `Customer Booking Trends through ${getReportMonthLabel(throughYear, throughMonth)}`,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    status: 'available',
    anchorDate: 'Booking Month',
    throughYear,
    throughMonth,
    throughMonthLabel: getReportMonthLabel(throughYear, throughMonth),
    comparedYears: years,
    recordsScanned: items.length,
    rowsScanned: trendItems.length,
    customerCount: rows.length,
    bucketCounts,
    totalsByYear: finalizedTotalsByYear,
    summary: {
      currentYear: throughYear,
      currentRevenue: currentYearTotal.revenue,
      currentJobs: currentYearTotal.jobs,
      currentRatePerLoadedMile: currentYearTotal.ratePerLoadedMile,
      activeCustomers: currentActiveRows.length,
      top10RevenueShare: currentYearTotal.revenue > 0 ? top10Revenue / currentYearTotal.revenue : 0
    },
    monthKeys,
    rows
  };
}


function getReportMonthWindow(yearValue, monthValue) {
  const year = Number(yearValue);
  const month = Number(monthValue);
  const startKey = `${year}-${String(month).padStart(2, '0')}-01`;
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const endKey = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;

  return {
    year,
    month,
    startKey,
    endKey,
    monthKey: `${year}-${String(month).padStart(2, '0')}`,
    reportLabel: getReportMonthLabel(year, month)
  };
}

function isDateKeyInReportWindow(value, window) {
  const dateKey = normalizeEasternDateOnly(value) || String(value || '').slice(0, 10);
  return Boolean(dateKey && dateKey >= window.startKey && dateKey < window.endKey);
}

function getMonthlyOperationsBidFieldSelect() {
  return [
    'BOLNumber_x0028_Won_x0029_',
    'BidID',
    'Date_x0020_Solicited',
    'Company',
    'CustomerCode',
    'Pickup_x0020_Offer_x0020_Date',
    'Expected_x0020_Delivery_x0020_Da',
    'Shipment_x0020_Origin',
    'Shipment_x0020_Destination',
    'Route',
    'Status',
    'Truck_x0020_Number',
    'Operator_x002f_Team',
    'TMSName',
    'FinalBillableTotal',
    'Quoted_x0020_Total',
    'Loaded_x0020_Miles',
    'Empty_x0020__x0028_Deadhead_x002',
    'Empty_x0020__x0028_Deadhead_x0029__x0020_Miles',
    'NetPayabletoDriver',
    'Created',
    'Modified'
  ].join(',');
}

function getMonthlyOperationsAvailableFieldSelect() {
  return [
    'DateSent',
    'TimeofDay',
    'DriverName',
    'UnitNo',
    'EquipmentType',
    'CurrentLocation',
    'Proximity1',
    'Proximity1Time',
    'Proximity2',
    'Proximity2Time',
    'Proximity3',
    'Proximity3Time',
    'Proximity4',
    'Proximity4Time',
    'Created',
    'Modified'
  ].join(',');
}

function getDateFromBidId(value) {
  const match = String(value || '').match(/Q-(\d{4})(\d{2})(\d{2})/i);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : '';
}

function cleanMonthlyOperationsBidItem(item, sourceList) {
  const f = item.fields || {};
  const status = getChoiceValue(f.Status || f['Status/Value'] || '');
  const customer = getChoiceValue(f.Company || f['Company/Value'] || '');
  const driver = getChoiceValue(f.Operator_x002f_Team || f['Operator_x002f_Team/Value'] || '') || getChoiceValue(f.TMSName || '');
  const truck = getChoiceValue(f.Truck_x0020_Number || f['Truck_x0020_Number/Value'] || '');
  const finalBillableTotal = getNumberValue(f.FinalBillableTotal);
  const quotedTotal = getNumberValue(f.Quoted_x0020_Total);
  const revenue = finalBillableTotal > 0 ? finalBillableTotal : quotedTotal;
  const loadedMiles = getNumberValue(f.Loaded_x0020_Miles);
  const emptyMiles = getNumberValue(
    f.Empty_x0020__x0028_Deadhead_x0029__x0020_Miles ??
    f.Empty_x0020__x0028_Deadhead_x002
  );
  const totalMiles = loadedMiles + emptyMiles;
  const solicitDate = normalizeEasternDateOnly(f.Date_x0020_Solicited) || getDateFromBidId(f.BidID) || normalizeEasternDateOnly(f.Created || item.createdDateTime);
  const pickupDate = normalizeEasternDateOnly(f.Pickup_x0020_Offer_x0020_Date);
  const origin = getChoiceValue(f.Shipment_x0020_Origin || f['Shipment_x0020_Origin/Value'] || '');
  const destination = getChoiceValue(f.Shipment_x0020_Destination || f['Shipment_x0020_Destination/Value'] || '');
  const route = String(f.Route || '').trim() || [origin, destination].filter(Boolean).join(' → ');

  return {
    id: item.id || '',
    SourceListId: sourceList?.listId || '',
    SourceList: sourceList?.label || '',
    SourceYear: sourceList?.year || '',
    BOL: f.BOLNumber_x0028_Won_x0029_ || '',
    BidID: f.BidID || '',
    Customer: customer || 'Unknown Customer',
    CustomerCode: f.CustomerCode || '',
    Driver: driver || 'Unassigned',
    Truck: truck || '',
    Status: status || '',
    StatusKey: normalizeText(status),
    SolicitDate: solicitDate,
    PickupDate: pickupDate,
    PickupDateDisplay: formatShortDate(pickupDate),
    DeliveryDate: normalizeEasternDateOnly(f.Expected_x0020_Delivery_x0020_Da),
    Origin: origin,
    Destination: destination,
    Route: route || 'Unknown Route',
    Revenue: revenue,
    LoadedMiles: loadedMiles,
    EmptyMiles: emptyMiles,
    TotalMiles: totalMiles,
    DriverPay: getNumberValue(f.NetPayabletoDriver),
    RatePerLoadedMile: loadedMiles > 0 ? revenue / loadedMiles : 0,
    RatePerAllMiles: totalMiles > 0 ? revenue / totalMiles : 0
  };
}

function makeMonthlyOpsAggregate(label, extra = {}) {
  return {
    label,
    jobs: 0,
    revenue: 0,
    loadedMiles: 0,
    emptyMiles: 0,
    totalMiles: 0,
    driverPay: 0,
    ...extra
  };
}

function finalizeMonthlyOpsAggregate(row, totalRevenue = 0) {
  return {
    ...row,
    avgLoadedMile: row.loadedMiles > 0 ? row.revenue / row.loadedMiles : 0,
    avgAllMile: row.totalMiles > 0 ? row.revenue / row.totalMiles : 0,
    revenueShare: totalRevenue > 0 ? row.revenue / totalRevenue : 0
  };
}

function addMonthlyOpsLoadToAggregate(target, load) {
  target.jobs += 1;
  target.revenue += Number(load.Revenue || 0);
  target.loadedMiles += Number(load.LoadedMiles || 0);
  target.emptyMiles += Number(load.EmptyMiles || 0);
  target.totalMiles += Number(load.TotalMiles || 0);
  target.driverPay += Number(load.DriverPay || 0);
}

function sortMonthlyOpsRows(rows, primary = 'revenue', labelKey = 'label') {
  return [...rows].sort((a, b) => {
    const diff = Number(b?.[primary] || 0) - Number(a?.[primary] || 0);
    if (diff !== 0) return diff;
    return String(a?.[labelKey] || '').localeCompare(String(b?.[labelKey] || ''), undefined, { numeric: true, sensitivity: 'base' });
  });
}

function buildMonthlyOpsBidSections(bookedLoads, totalRevenue) {
  const customerMap = new Map();
  const driverMap = new Map();
  const routeMap = new Map();

  bookedLoads.forEach((load) => {
    const customerKey = normalizeSearchValue(load.Customer || 'Unknown Customer') || 'unknown-customer';
    if (!customerMap.has(customerKey)) {
      customerMap.set(customerKey, makeMonthlyOpsAggregate(load.Customer || 'Unknown Customer', {
        customer: load.Customer || 'Unknown Customer',
        loads: []
      }));
    }
    addMonthlyOpsLoadToAggregate(customerMap.get(customerKey), load);
    customerMap.get(customerKey).loads.push(load);

    const driverKey = normalizeSearchValue(load.Driver || 'Unassigned') || 'unassigned';
    if (!driverMap.has(driverKey)) {
      driverMap.set(driverKey, makeMonthlyOpsAggregate(load.Driver || 'Unassigned', {
        driver: load.Driver || 'Unassigned',
        trucks: new Set(),
        loads: []
      }));
    }
    const driver = driverMap.get(driverKey);
    addMonthlyOpsLoadToAggregate(driver, load);
    if (load.Truck) driver.trucks.add(load.Truck);
    driver.loads.push(load);

    const routeLabel = load.Route || [load.Origin, load.Destination].filter(Boolean).join(' → ') || 'Unknown Route';
    const routeKey = normalizeSearchValue(routeLabel) || 'unknown-route';
    if (!routeMap.has(routeKey)) {
      routeMap.set(routeKey, makeMonthlyOpsAggregate(routeLabel, {
        route: routeLabel,
        origin: load.Origin || '',
        destination: load.Destination || '',
        loads: []
      }));
    }
    addMonthlyOpsLoadToAggregate(routeMap.get(routeKey), load);
    routeMap.get(routeKey).loads.push(load);
  });

  const customers = sortMonthlyOpsRows(
    Array.from(customerMap.values()).map((row) => finalizeMonthlyOpsAggregate(row, totalRevenue)),
    'revenue',
    'customer'
  );

  const drivers = sortMonthlyOpsRows(
    Array.from(driverMap.values()).map((row) => finalizeMonthlyOpsAggregate({
      ...row,
      trucks: Array.from(row.trucks).sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true })).join(', '),
      netRateAllMile: row.totalMiles > 0 ? row.driverPay / row.totalMiles : 0
    }, totalRevenue)),
    'revenue',
    'driver'
  );

  const routes = sortMonthlyOpsRows(
    Array.from(routeMap.values()).map((row) => finalizeMonthlyOpsAggregate(row, totalRevenue)),
    'revenue',
    'route'
  );

  return { customers, drivers, routes };
}

function buildMonthlyOpsAvailabilitySections(availableItems, window) {
  const records = availableItems
    .map(cleanAvailableTruckRecord)
    .filter((record) => isDateKeyInReportWindow(record.dateSent || record.createdAt, window));

  const driverDayCityKeys = new Map();
  const driverDayKeys = new Map();

  records.forEach((record) => {
    const city = String(record.currentLocation || '').trim();
    const driver = String(record.driverName || record.unitNo || 'Unassigned').trim();
    const dateOnly = normalizeEasternDateOnly(record.dateSent || record.createdAt);

    if (!dateOnly || !driver) return;

    const driverDayKey = `${normalizeSearchValue(driver)}|${dateOnly}`;
    if (!driverDayKeys.has(driverDayKey)) {
      driverDayKeys.set(driverDayKey, {
        driver,
        dateOnly,
        unitNo: record.unitNo || '',
        equipmentType: record.equipmentType || '',
        currentLocation: record.currentLocation || '',
        timeOfDay: record.timeOfDay || ''
      });
    }

    if (!city) return;

    const cityKey = `${normalizeSearchValue(city)}|${normalizeSearchValue(driver)}|${dateOnly}`;
    if (!driverDayCityKeys.has(cityKey)) {
      driverDayCityKeys.set(cityKey, {
        city,
        driver,
        dateOnly,
        unitNo: record.unitNo || '',
        equipmentType: record.equipmentType || '',
        currentLocation: record.currentLocation || '',
        timeOfDay: record.timeOfDay || ''
      });
    }
  });

  const cityMap = new Map();
  Array.from(driverDayCityKeys.values()).forEach((row) => {
    const key = normalizeSearchValue(row.city);
    if (!key) return;
    const current = cityMap.get(key) || { city: row.city, driverDays: 0, rows: [] };
    current.driverDays += 1;
    current.rows.push(row);
    cityMap.set(key, current);
  });

  const driverMap = new Map();
  Array.from(driverDayKeys.values()).forEach((row) => {
    const key = normalizeSearchValue(row.driver);
    if (!key) return;
    const current = driverMap.get(key) || { driver: row.driver, days: 0, rows: [] };
    current.days += 1;
    current.rows.push(row);
    driverMap.set(key, current);
  });

  const topEmptyCities = Array.from(cityMap.values())
    .map((row) => ({
      ...row,
      rows: row.rows.sort((a, b) => String(a.dateOnly || '').localeCompare(String(b.dateOnly || '')) || String(a.driver || '').localeCompare(String(b.driver || '')))
    }))
    .sort((a, b) => b.driverDays - a.driverDays || String(a.city).localeCompare(String(b.city)))
    .slice(0, 10);

  const driverDays = Array.from(driverMap.values())
    .map((row) => ({
      ...row,
      rows: row.rows.sort((a, b) => String(a.dateOnly || '').localeCompare(String(b.dateOnly || '')))
    }))
    .sort((a, b) => b.days - a.days || String(a.driver).localeCompare(String(b.driver)))
    .slice(0, 25);

  const driverDayRows = Array.from(driverDayKeys.values())
    .sort((a, b) => String(a.dateOnly || '').localeCompare(String(b.dateOnly || '')) || String(a.driver || '').localeCompare(String(b.driver || '')));

  const cityDayRows = Array.from(driverDayCityKeys.values())
    .sort((a, b) => String(a.dateOnly || '').localeCompare(String(b.dateOnly || '')) || String(a.city || '').localeCompare(String(b.city || '')) || String(a.driver || '').localeCompare(String(b.driver || '')));

  return {
    totalPostings: records.length,
    driverDayCityCount: driverDayCityKeys.size,
    driverDayCount: driverDayKeys.size,
    topEmptyCities,
    driverDays,
    driverDayRows,
    cityDayRows,
    records
  };
}

function buildMonthlyOpsNoAvailabilitySections(noAvailabilityRows, window) {
  const monthlyRows = dedupeNoAvailabilityRows(noAvailabilityRows)
    .rows
    .filter((row) => isDateKeyInReportWindow(row.solicitDateKey || row.solicitDate, window))
    .sort((a, b) => String(a.solicitDateKey || a.solicitDate || '').localeCompare(String(b.solicitDateKey || b.solicitDate || '')) || String(a.company || '').localeCompare(String(b.company || '')));

  const companyDateMap = new Map();
  monthlyRows.forEach((row) => {
    const company = row.company || 'Unknown';
    const dateOnly = normalizeEasternDateOnly(row.solicitDateKey || row.solicitDate);
    if (!dateOnly) return;
    const key = `${normalizeSearchValue(company)}|${dateOnly}`;
    if (!companyDateMap.has(key)) {
      companyDateMap.set(key, {
        company,
        dateOnly,
        count: 0,
        miles: 0
      });
    }
    const current = companyDateMap.get(key);
    current.count += 1;
    current.miles += Number(row.totalMiles || 0);
  });

  const customerMap = new Map();
  Array.from(companyDateMap.values()).forEach((row) => {
    const key = normalizeSearchValue(row.company);
    if (!key) return;
    const current = customerMap.get(key) || { company: row.company, daysNoAvail: 0, requests: 0, miles: 0, rows: [] };
    current.daysNoAvail += 1;
    current.requests += row.count;
    current.miles += row.miles;
    current.rows.push(...monthlyRows.filter((sourceRow) =>
      normalizeSearchValue(sourceRow.company) === key &&
      normalizeEasternDateOnly(sourceRow.solicitDateKey || sourceRow.solicitDate) === row.dateOnly
    ));
    customerMap.set(key, current);
  });

  const keyCustomers = Array.from(customerMap.values())
    .sort((a, b) => b.daysNoAvail - a.daysNoAvail || b.requests - a.requests || String(a.company).localeCompare(String(b.company)))
    .slice(0, 25);

  return {
    totalNoAvailability: monthlyRows.length,
    uniqueCustomers: customerMap.size,
    keyCustomers,
    rows: monthlyRows
  };
}

function buildMonthlyOperationsStory(summary, sections = {}) {
  const topCustomer = summary.topCustomer || '';
  const topRoute = summary.topRoute || '';
  const topEmptyCity = summary.topEmptyCity || '';
  const topNoAvailCustomer = summary.topNoAvailabilityCustomer || '';
  const story = [];

  story.push(`${summary.reportLabel} closed with ${summary.totalBookings.toLocaleString('en-US')} booking${summary.totalBookings === 1 ? '' : 's'} on ${summary.totalOffers.toLocaleString('en-US')} offer${summary.totalOffers === 1 ? '' : 's'}, for a ${Math.round((summary.winRate || 0) * 1000) / 10}% win rate.`);

  if (summary.grossRevenue > 0) {
    story.push(`Gross revenue landed at ${formatCurrencyValue(summary.grossRevenue)}, averaging ${formatCurrencyValue(summary.avgLoadedMile)} per loaded mile and ${formatCurrencyValue(summary.avgAllMile)} across all miles.`);
  }

  if (topCustomer || topRoute) {
    story.push([topCustomer ? `Top customer: ${topCustomer}` : '', topRoute ? `top route: ${topRoute}` : ''].filter(Boolean).join('; ') + '.');
  }

  if (topEmptyCity || topNoAvailCustomer) {
    story.push([topEmptyCity ? `Availability pressure showed up most often around ${topEmptyCity}` : '', topNoAvailCustomer ? `No-availability misses were led by ${topNoAvailCustomer}` : ''].filter(Boolean).join('; ') + '.');
  }

  if ((sections.noAvailability?.totalNoAvailability || 0) === 0 && (sections.availability?.driverDayCount || 0) === 0) {
    story.push('Availability and no-availability source sections came back quiet for this month. That can be good news, or it can mean source activity was sparse.');
  }

  return story;
}

function buildMonthlyOperationsSummaryResponse({ bidItems, availableItems, noAvailabilityRows, sourceList, year, month, sourceWarnings = [], failedLists = [], duplicateRecordsRemoved = 0 }) {
  const window = getReportMonthWindow(year, month);
  const bidRecords = bidItems.map((item) => (
    cleanMonthlyOperationsBidItem(item, getBidReportItemSourceList(item, sourceList))
  ));
  const offerRows = bidRecords.filter((record) => isDateKeyInReportWindow(record.SolicitDate, window));
  const bookedLoads = bidRecords
    .filter((record) => isDateKeyInReportWindow(record.PickupDate, window))
    .filter((record) => record.StatusKey === 'won' || record.StatusKey === 'tonu');

  const totals = bookedLoads.reduce((acc, load) => {
    acc.grossRevenue += Number(load.Revenue || 0);
    acc.loadedMiles += Number(load.LoadedMiles || 0);
    acc.emptyMiles += Number(load.EmptyMiles || 0);
    acc.totalMiles += Number(load.TotalMiles || 0);
    acc.driverPay += Number(load.DriverPay || 0);
    return acc;
  }, {
    grossRevenue: 0,
    loadedMiles: 0,
    emptyMiles: 0,
    totalMiles: 0,
    driverPay: 0
  });

  const bidSections = buildMonthlyOpsBidSections(bookedLoads, totals.grossRevenue);
  const availability = buildMonthlyOpsAvailabilitySections(availableItems, window);
  const noAvailability = buildMonthlyOpsNoAvailabilitySections(noAvailabilityRows, window);
  const topCustomer = bidSections.customers[0] || null;
  const topRoute = bidSections.routes[0] || null;
  const topEmptyCity = availability.topEmptyCities[0] || null;
  const topNoAvailabilityCustomer = noAvailability.keyCustomers[0] || null;

  const summary = {
    reportLabel: window.reportLabel,
    totalOffers: offerRows.length,
    totalBookings: bookedLoads.length,
    winRate: offerRows.length > 0 ? bookedLoads.length / offerRows.length : 0,
    grossRevenue: totals.grossRevenue,
    loadedMiles: totals.loadedMiles,
    emptyMiles: totals.emptyMiles,
    totalMiles: totals.totalMiles,
    driverPay: totals.driverPay,
    avgLoadedMile: totals.loadedMiles > 0 ? totals.grossRevenue / totals.loadedMiles : 0,
    avgAllMile: totals.totalMiles > 0 ? totals.grossRevenue / totals.totalMiles : 0,
    emptyMilePercent: totals.totalMiles > 0 ? totals.emptyMiles / totals.totalMiles : 0,
    noAvailabilityCount: noAvailability.totalNoAvailability,
    driverDaysListed: availability.driverDayCount,
    topCustomer: topCustomer?.customer || '',
    topCustomerRevenue: topCustomer?.revenue || 0,
    topRoute: topRoute?.route || '',
    topRouteRevenue: topRoute?.revenue || 0,
    topEmptyCity: topEmptyCity?.city || '',
    topEmptyCityDriverDays: topEmptyCity?.driverDays || 0,
    topNoAvailabilityCustomer: topNoAvailabilityCustomer?.company || '',
    topNoAvailabilityCustomerDays: topNoAvailabilityCustomer?.daysNoAvail || 0
  };

  const sections = {
    offers: offerRows,
    bookings: bookedLoads,
    customers: bidSections.customers,
    drivers: bidSections.drivers,
    routes: bidSections.routes.slice(0, 25),
    availability,
    noAvailability
  };

  return {
    success: true,
    reportType: 'monthlyOperationsSummary',
    reportLabel: `${window.reportLabel} Monthly Operations Summary`,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    status: 'available',
    anchorDate: 'Offers by Date Solicited; bookings by Pickup Offer Date',
    year,
    month,
    monthKey: window.monthKey,
    includedStatuses: ['Won', 'TONU'],
    summary,
    story: buildMonthlyOperationsStory(summary, sections),
    sections,
    source: 'Bid Listing + Available Trucks Single Line + No Availability',
    sourceList: sourceList ? { label: sourceList.label, year: sourceList.year, listId: sourceList.listId } : null,
    sourceRecordsScanned: {
      bidListing: bidItems.length,
      availableTrucks: availableItems.length,
      noAvailability: noAvailabilityRows.length
    },
    duplicateRecordsRemoved,
    sourceWarnings,
    failedLists
  };
}

async function getMonthlyOperationsSummaryPayload(monthValue, yearValue) {
  const month = parseReportInteger(monthValue, 'month', 1, 12);
  const year = parseReportInteger(yearValue, 'year', ARCHIVE_YEAR_MIN, getMaximumReportYear());
  const lockStatus = getDriverSummaryLockStatus(year, month);

  if (!lockStatus.isUnlocked) {
    const lockedError = new Error(`${lockStatus.reportLabel} Monthly Operations Summary is not available yet.`);
    lockedError.statusCode = 423;
    lockedError.payload = {
      success: false,
      error: 'REPORT_LOCKED',
      message: `${lockStatus.reportLabel} Monthly Operations Summary is not available yet.`,
      reportLabel: lockStatus.reportLabel,
      unlockLabel: lockStatus.unlockLabel,
      lockReason:
        'Monthly Operations Summary unlocks at 8:00 AM Eastern on the 5th day of the following month, matching Customer Booking Trends and Monthly Driver Summary timing.'
    };
    throw lockedError;
  }

  const token = await getGraphToken();
  const sourceLists = await getBidReportSourceLists(token, [year]);

  if (sourceLists.length === 0) {
    const notFoundError = new Error(`No Bid Listing source list was found for ${year}.`);
    notFoundError.statusCode = 404;
    throw notFoundError;
  }
  const sourceList = buildBidReportSourceSummary(sourceLists, year);

  const sourceWarnings = [];
  const failedLists = [];

  const [bidBundle, availableResult, noAvailabilityResult] = await mapSequentialSettled([
    () => getBidReportItemsFromSources(token, sourceLists, getMonthlyOperationsBidFieldSelect()),
    () => getAllListItemsWithFieldsResilient(token, getAvailableTrucksSingleLineListId(), getMonthlyOperationsAvailableFieldSelect()),
    () => mapSequentialSettled(getNoAvailabilitySources(), (source) => (
      getAllListItemsWithFields(token, source.listId, getNoAvailabilityFieldSelect(), {
        mapItem: (item) => cleanNoAvailabilityItem(item, source)
      })
    ))
  ], (read) => read());

  if (bidBundle.status === 'rejected') {
    const error = new Error(bidBundle.reason?.message || 'Unable to load Bid Listing source for Monthly Operations Summary.');
    error.statusCode = 500;
    throw error;
  }

  sourceWarnings.push(...(bidBundle.value.sourceWarnings || []));
  failedLists.push(...(bidBundle.value.failedLists || []));

  let availableItems = [];
  if (availableResult.status === 'fulfilled') {
    availableItems = availableResult.value.items || [];
    if (availableResult.value.usedFallback) {
      sourceWarnings.push({
        SourceList: 'Available Trucks Single Line',
        warning: 'Selected field fetch failed for Available Trucks, so the server retried with full fields.',
        detail: availableResult.value.warning
      });
    }
  } else {
    failedLists.push({
      SourceList: 'Available Trucks Single Line',
      error: availableResult.reason?.message || 'Unknown Available Trucks failure'
    });
  }

  let noAvailabilityRows = [];
  if (noAvailabilityResult.status === 'fulfilled') {
    noAvailabilityRows = noAvailabilityResult.value
      .filter((result) => result.status === 'fulfilled')
      .flatMap((result) => result.value);

    noAvailabilityResult.value
      .map((result, index) => ({ result, source: getNoAvailabilitySources()[index] }))
      .filter((entry) => entry.result.status === 'rejected')
      .forEach((entry) => {
        failedLists.push({
          SourceList: entry.source?.label || 'No Availability',
          error: entry.result.reason?.message || 'Unknown No Availability failure'
        });
      });
  } else {
    failedLists.push({
      SourceList: 'No Availability',
      error: noAvailabilityResult.reason?.message || 'Unknown No Availability failure'
    });
  }

  return buildMonthlyOperationsSummaryResponse({
    bidItems: bidBundle.value.items || [],
    availableItems,
    noAvailabilityRows,
    sourceList,
    year,
    month,
    sourceWarnings,
    failedLists,
    duplicateRecordsRemoved: bidBundle.value.duplicateRecordsRemoved || 0
  });
}

function createMonthlyOperationsSummaryPdfBuffer(report) {
  const writer = createPdfReportWriter({
    title: report.reportLabel || 'Monthly Operations Summary',
    subtitle: `Generated: ${report.generatedAt || '-'}    Anchor: ${report.anchorDate || '-'}`
  });
  const summary = report.summary || {};
  const sections = report.sections || {};

  writer.addSectionTitle('Monthly Brief');
  (report.story || []).forEach((line) => writer.addTextLine(line));
  writer.addTextLine([
    `Offers ${formatPdfNumber(summary.totalOffers)}`,
    `Bookings ${formatPdfNumber(summary.totalBookings)}`,
    `Win ${formatPdfNumber((summary.winRate || 0) * 100)}%`,
    `Gross ${formatPdfMoney(summary.grossRevenue)}`,
    `$/Loaded ${formatPdfMoney(summary.avgLoadedMile)}`,
    `$/All ${formatPdfMoney(summary.avgAllMile)}`,
    `Empty ${formatPdfNumber((summary.emptyMilePercent || 0) * 100)}%`
  ].join('   |   '), { font: 'F2' });

  writer.addSectionTitle('Bookings by Customer', `${formatPdfNumber((sections.customers || []).length)} customer(s)`);
  writer.addTable([
    { label: 'Customer', width: 190, value: (row) => row.customer || '-' },
    { label: 'Jobs', width: 52, value: (row) => formatPdfNumber(row.jobs) },
    { label: 'Revenue', width: 95, value: (row) => formatPdfMoney(row.revenue) },
    { label: '$/Loaded', width: 80, value: (row) => formatPdfMoney(row.avgLoadedMile) },
    { label: '% Rev', width: 62, value: (row) => `${formatPdfNumber((row.revenueShare || 0) * 100)}%` },
    { label: 'Loaded Mi', width: 76, value: (row) => formatPdfNumber(row.loadedMiles) },
    { label: 'Empty Mi', width: 70, value: (row) => formatPdfNumber(row.emptyMiles) }
  ], (sections.customers || []).slice(0, 25), 'No customer bookings found for this month.');

  writer.addSectionTitle('Driver Statistics', `${formatPdfNumber((sections.drivers || []).length)} driver(s)`);
  writer.addTable([
    { label: 'Driver', width: 132, value: (row) => row.driver || '-' },
    { label: 'Truck(s)', width: 70, mono: true, value: (row) => row.trucks || '-' },
    { label: 'Jobs', width: 42, value: (row) => formatPdfNumber(row.jobs) },
    { label: 'Revenue', width: 90, value: (row) => formatPdfMoney(row.revenue) },
    { label: 'Driver Pay', width: 90, value: (row) => formatPdfMoney(row.driverPay) },
    { label: 'Loaded', width: 62, value: (row) => formatPdfNumber(row.loadedMiles) },
    { label: 'Empty', width: 58, value: (row) => formatPdfNumber(row.emptyMiles) },
    { label: '$/All', width: 62, value: (row) => formatPdfMoney(row.avgAllMile) },
    { label: 'Net $/All', width: 78, value: (row) => formatPdfMoney(row.netRateAllMile) }
  ], (sections.drivers || []).slice(0, 25), 'No driver activity found for this month.');

  writer.addSectionTitle('Top Routes', `${formatPdfNumber((sections.routes || []).length)} route(s)`);
  writer.addTable([
    { label: 'Route', width: 315, value: (row) => row.route || '-' },
    { label: 'Jobs', width: 48, value: (row) => formatPdfNumber(row.jobs) },
    { label: 'Revenue', width: 95, value: (row) => formatPdfMoney(row.revenue) },
    { label: '$/All', width: 75, value: (row) => formatPdfMoney(row.avgAllMile) },
    { label: 'Loaded Mi', width: 78, value: (row) => formatPdfNumber(row.loadedMiles) },
    { label: 'Empty Mi', width: 74, value: (row) => formatPdfNumber(row.emptyMiles) }
  ], (sections.routes || []).slice(0, 15), 'No route activity found for this month.');

  writer.addSectionTitle('Availability Pressure');
  writer.addTable([
    { label: 'Available Empty City', width: 240, value: (row) => row.city || '-' },
    { label: 'Driver-Days Listed', width: 120, value: (row) => formatPdfNumber(row.driverDays) }
  ], sections.availability?.topEmptyCities || [], 'No monthly available-empty city rows found.');
  writer.addTable([
    { label: 'Driver', width: 240, value: (row) => row.driver || '-' },
    { label: 'Days Empty / Listed', width: 120, value: (row) => formatPdfNumber(row.days) }
  ], sections.availability?.driverDays || [], 'No monthly driver-days listed rows found.');

  writer.addSectionTitle('No Availability - Key Customers', `${formatPdfNumber(sections.noAvailability?.totalNoAvailability || 0)} request(s)`);
  writer.addTable([
    { label: 'Customer', width: 260, value: (row) => row.company || '-' },
    { label: 'Days No Avail', width: 110, value: (row) => formatPdfNumber(row.daysNoAvail) },
    { label: 'Requests', width: 90, value: (row) => formatPdfNumber(row.requests) },
    { label: 'Missed Miles', width: 110, value: (row) => formatPdfNumber(row.miles) }
  ], sections.noAvailability?.keyCustomers || [], 'No No Availability rows found for this month.');

  if ((report.failedLists || []).length > 0 || (report.sourceWarnings || []).length > 0) {
    writer.addSectionTitle('Source Notes');
    (report.sourceWarnings || []).forEach((entry) => writer.addTextLine(`${entry.SourceList}: ${entry.warning || entry.detail || '-'}`));
    (report.failedLists || []).forEach((entry) => writer.addTextLine(`${entry.SourceList}: ${entry.error || '-'}`));
  }

  return writer.finish();
}


function getNoAvailabilitySources() {
  return [
    {
      key: 'main',
      label: 'No Availability',
      sourceYear: 'Main',
      listId:
        process.env.VITE_KOLE_NO_AVAILABILITY_MAIN_LIST_ID ||
        process.env.KOLE_NO_AVAILABILITY_MAIN_LIST_ID ||
        DEFAULT_NO_AVAILABILITY_MAIN_LIST_ID
    },
    {
      key: '2025',
      label: '2025 No Availability',
      sourceYear: 2025,
      listId:
        process.env.VITE_KOLE_NO_AVAILABILITY_2025_LIST_ID ||
        process.env.KOLE_NO_AVAILABILITY_2025_LIST_ID ||
        DEFAULT_NO_AVAILABILITY_2025_LIST_ID
    },
    {
      key: '2024',
      label: '2024 No Availability',
      sourceYear: 2024,
      listId:
        process.env.VITE_KOLE_NO_AVAILABILITY_2024_LIST_ID ||
        process.env.KOLE_NO_AVAILABILITY_2024_LIST_ID ||
        DEFAULT_NO_AVAILABILITY_2024_LIST_ID
    }
  ].filter((source) => source.listId);
}

function getNoAvailabilityFieldSelect() {
  return [
    'Company',
    'Requestor',
    'Solicit_x0020_Date',
    'Pickup_x0020_Location',
    'Delivery_x0020_Location',
    'Shipment_x0020_Type',
    'Total_x0020_Miles',
    'Created',
    'Modified'
  ].join(',');
}

function getNoAvailabilityReportYear(value) {
  const dateKey = normalizeEasternDateOnly(value);
  return dateKey ? Number(dateKey.slice(0, 4)) : null;
}

function cleanNoAvailabilityItem(item, source) {
  const f = item.fields || {};
  const solicitDate = f.Solicit_x0020_Date || '';
  const solicitDateKey = normalizeEasternDateOnly(solicitDate);
  const company = getChoiceValue(f.Company || f['Company/Value'] || '');
  const requestor = getChoiceValue(f.Requestor || f['Requestor/Value'] || '');
  const pickupLocation = getChoiceValue(f.Pickup_x0020_Location || f['Pickup_x0020_Location/Value'] || '');
  const deliveryLocation = getChoiceValue(f.Delivery_x0020_Location || f['Delivery_x0020_Location/Value'] || '');
  const shipmentType = getChoiceValue(f.Shipment_x0020_Type || f['Shipment_x0020_Type/Value'] || '');
  const totalMiles = getNumberValue(f.Total_x0020_Miles);

  return {
    id: item.id || f.id || '',
    SourceListId: source.listId,
    sourceKey: source.key,
    sourceLabel: source.label,
    sourceYear: source.sourceYear,
    reportYear: getNoAvailabilityReportYear(solicitDate),
    solicitDate,
    solicitDateKey,
    company,
    requestor,
    pickupLocation,
    deliveryLocation,
    shipmentType,
    totalMiles,
    created: f.Created || item.createdDateTime || '',
    modified: f.Modified || item.lastModifiedDateTime || '',
    webUrl: item.webUrl || ''
  };
}

function buildNoAvailabilityDedupKey(row) {
  return [
    row.solicitDateKey,
    normalizeSearchValue(row.company),
    normalizeSearchValue(row.requestor),
    normalizeSearchValue(row.pickupLocation),
    normalizeSearchValue(row.deliveryLocation),
    normalizeSearchValue(row.shipmentType),
    Number(row.totalMiles || 0)
  ].join('|');
}

function dedupeNoAvailabilityRows(rows) {
  const seen = new Map();
  let duplicateCount = 0;

  rows.forEach((row) => {
    const key = buildNoAvailabilityDedupKey(row);
    const existing = seen.get(key);

    if (!existing) {
      seen.set(key, row);
      return;
    }

    duplicateCount += 1;

    const existingIsMain = existing.sourceKey === 'main';
    const rowIsArchive = row.sourceKey !== 'main';
    const rowModified = new Date(row.modified || row.created || 0).getTime() || 0;
    const existingModified = new Date(existing.modified || existing.created || 0).getTime() || 0;

    if ((existingIsMain && rowIsArchive) || rowModified > existingModified) {
      seen.set(key, row);
    }
  });

  return {
    rows: Array.from(seen.values()),
    duplicateCount
  };
}

const US_STATE_ABBREVIATIONS = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT', delaware: 'DE', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY', district: 'DC', 'district of columbia': 'DC'
};

const US_STATE_ABBREVIATION_SET = new Set(Object.values(US_STATE_ABBREVIATIONS));

function formatNoAvailabilityName(value) {
  const clean = String(value || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();

  if (!clean) return '';

  return clean.replace(/\b([a-z])/g, (match) => match.toUpperCase());
}

function getNoAvailabilityStateAbbreviation(value) {
  const clean = String(value || '')
    .trim()
    .replace(/\./g, '')
    .replace(/\b\d{5}(?:-\d{4})?\b/g, '')
    .replace(/[^a-zA-Z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!clean) return '';

  const upper = clean.toUpperCase();
  if (US_STATE_ABBREVIATION_SET.has(upper)) return upper;

  return US_STATE_ABBREVIATIONS[clean.toLowerCase()] || '';
}

function normalizeNoAvailabilityCityState(value) {
  const raw = String(value || '')
    .trim()
    .replace(/\b\d{5}(?:-\d{4})?\b/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+,/g, ',')
    .replace(/,\s*/g, ', ')
    .replace(/,+$/g, '')
    .trim();

  if (!raw) return '';

  const commaParts = raw.split(',').map((part) => part.trim()).filter(Boolean);

  if (commaParts.length >= 2) {
    const state = getNoAvailabilityStateAbbreviation(commaParts[commaParts.length - 1]);
    const city = commaParts.length > 2 ? commaParts[commaParts.length - 2] : commaParts[0];

    if (state && city) {
      return `${formatNoAvailabilityName(city)}, ${state}`;
    }
  }

  const parts = raw.split(' ').map((part) => part.trim()).filter(Boolean);

  for (let size = Math.min(3, parts.length); size >= 1; size -= 1) {
    const stateCandidate = parts.slice(parts.length - size).join(' ');
    const state = getNoAvailabilityStateAbbreviation(stateCandidate);
    const city = parts.slice(0, parts.length - size).join(' ');

    if (state && city) {
      return `${formatNoAvailabilityName(city)}, ${state}`;
    }
  }

  return formatNoAvailabilityName(raw);
}

function getNoAvailabilityMonthKey(row) {
  const dateKey = row.solicitDateKey || normalizeEasternDateOnly(row.solicitDate || row.created || '');
  return /^\d{4}-\d{2}-\d{2}$/.test(dateKey) ? dateKey.slice(0, 7) : '';
}

function getNoAvailabilityMonthLabel(monthKey) {
  if (!/^\d{4}-\d{2}$/.test(String(monthKey || ''))) return 'Unknown';

  const [year, month] = String(monthKey).split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, 1));

  return date.toLocaleDateString('en-US', {
    timeZone: 'UTC',
    month: 'long',
    year: 'numeric'
  });
}

function getNoAvailabilityLocationPoints(row) {
  return [
    { role: 'pickup', cityState: normalizeNoAvailabilityCityState(row.pickupLocation) },
    { role: 'delivery', cityState: normalizeNoAvailabilityCityState(row.deliveryLocation) }
  ].filter((point) => point.cityState);
}

function getNoAvailabilityTopCustomers(rows, limit = 5) {
  const counts = new Map();

  rows.forEach((row) => {
    const key = normalizeSearchValue(row.company);
    if (!key) return;

    const current = counts.get(key) || { customer: row.company, count: 0, miles: 0 };
    current.count += 1;
    current.miles += Number(row.totalMiles || 0);
    counts.set(key, current);
  });

  return Array.from(counts.values())
    .sort((a, b) => b.count - a.count || b.miles - a.miles || String(a.customer).localeCompare(String(b.customer)))
    .slice(0, limit)
    .map((entry) => ({
      ...entry,
      percentage: rows.length > 0 ? entry.count / rows.length : 0
    }));
}

function getNoAvailabilityTopCustomer(rows) {
  return getNoAvailabilityTopCustomers(rows, 1)[0] || { customer: '', count: 0, miles: 0, percentage: 0 };
}

function getNoAvailabilityTopCityStates(rows, limit = 5) {
  const counts = new Map();
  let totalLocationHits = 0;

  rows.forEach((row) => {
    const points = getNoAvailabilityLocationPoints(row);
    totalLocationHits += points.length;

    points.forEach((point) => {
      const key = normalizeSearchValue(point.cityState);
      if (!key) return;

      const current = counts.get(key) || {
        cityState: point.cityState,
        count: 0,
        pickupCount: 0,
        deliveryCount: 0,
        miles: 0,
        uniqueCustomers: new Set()
      };

      current.count += 1;
      current.miles += Number(row.totalMiles || 0);
      if (point.role === 'pickup') current.pickupCount += 1;
      if (point.role === 'delivery') current.deliveryCount += 1;
      if (normalizeSearchValue(row.company)) current.uniqueCustomers.add(normalizeSearchValue(row.company));
      counts.set(key, current);
    });
  });

  return Array.from(counts.values())
    .map((entry) => ({
      cityState: entry.cityState,
      count: entry.count,
      pickupCount: entry.pickupCount,
      deliveryCount: entry.deliveryCount,
      miles: entry.miles,
      uniqueCustomers: entry.uniqueCustomers.size,
      percentage: totalLocationHits > 0 ? entry.count / totalLocationHits : 0
    }))
    .sort((a, b) => b.count - a.count || b.miles - a.miles || String(a.cityState).localeCompare(String(b.cityState)))
    .slice(0, limit);
}

function getNoAvailabilityTopMonths(rows, limit = 5) {
  const counts = new Map();

  rows.forEach((row) => {
    const monthKey = getNoAvailabilityMonthKey(row) || 'Unknown';
    const current = counts.get(monthKey) || {
      monthKey,
      monthLabel: getNoAvailabilityMonthLabel(monthKey),
      count: 0,
      miles: 0,
      uniqueCustomers: new Set(),
      uniqueCityStates: new Set()
    };

    current.count += 1;
    current.miles += Number(row.totalMiles || 0);
    if (normalizeSearchValue(row.company)) current.uniqueCustomers.add(normalizeSearchValue(row.company));

    getNoAvailabilityLocationPoints(row).forEach((point) => {
      current.uniqueCityStates.add(normalizeSearchValue(point.cityState));
    });

    counts.set(monthKey, current);
  });

  return Array.from(counts.values())
    .map((entry) => ({
      monthKey: entry.monthKey,
      monthLabel: entry.monthLabel,
      count: entry.count,
      miles: entry.miles,
      uniqueCustomers: entry.uniqueCustomers.size,
      uniqueCityStates: entry.uniqueCityStates.size,
      percentage: rows.length > 0 ? entry.count / rows.length : 0
    }))
    .sort((a, b) => b.count - a.count || b.miles - a.miles || String(b.monthKey).localeCompare(String(a.monthKey)))
    .slice(0, limit);
}

function getNoAvailabilityMonthlyTrend(rows) {
  return getNoAvailabilityTopMonths(rows, 999)
    .sort((a, b) => String(a.monthKey).localeCompare(String(b.monthKey)));
}

function getNoAvailabilityTopLanes(rows, limit = 5) {
  const counts = new Map();

  rows.forEach((row) => {
    const pickup = normalizeNoAvailabilityCityState(row.pickupLocation);
    const delivery = normalizeNoAvailabilityCityState(row.deliveryLocation);

    if (!pickup || !delivery) return;

    const lane = `${pickup} → ${delivery}`;
    const key = normalizeSearchValue(lane);
    const current = counts.get(key) || {
      lane,
      pickup,
      delivery,
      count: 0,
      miles: 0,
      uniqueCustomers: new Set()
    };

    current.count += 1;
    current.miles += Number(row.totalMiles || 0);
    if (normalizeSearchValue(row.company)) current.uniqueCustomers.add(normalizeSearchValue(row.company));
    counts.set(key, current);
  });

  return Array.from(counts.values())
    .map((entry) => ({
      lane: entry.lane,
      pickup: entry.pickup,
      delivery: entry.delivery,
      count: entry.count,
      miles: entry.miles,
      uniqueCustomers: entry.uniqueCustomers.size,
      percentage: rows.length > 0 ? entry.count / rows.length : 0
    }))
    .sort((a, b) => b.count - a.count || b.miles - a.miles || String(a.lane).localeCompare(String(b.lane)))
    .slice(0, limit);
}

function getNoAvailabilityFieldBreakdown(rows, fieldName, outputName, limit = 5) {
  const counts = new Map();

  rows.forEach((row) => {
    const value = String(row[fieldName] || '').trim();
    const key = normalizeSearchValue(value);
    if (!key) return;

    const current = counts.get(key) || { [outputName]: value, count: 0, miles: 0, uniqueCustomers: new Set() };
    current.count += 1;
    current.miles += Number(row.totalMiles || 0);
    if (normalizeSearchValue(row.company)) current.uniqueCustomers.add(normalizeSearchValue(row.company));
    counts.set(key, current);
  });

  return Array.from(counts.values())
    .map((entry) => ({
      [outputName]: entry[outputName],
      count: entry.count,
      miles: entry.miles,
      uniqueCustomers: entry.uniqueCustomers.size,
      percentage: rows.length > 0 ? entry.count / rows.length : 0
    }))
    .sort((a, b) => b.count - a.count || b.miles - a.miles || String(a[outputName]).localeCompare(String(b[outputName])))
    .slice(0, limit);
}

function getNoAvailabilityYearBreakdown(rows) {
  const byYear = new Map();

  rows.forEach((row) => {
    const year = row.reportYear || 'Unknown';
    const current = byYear.get(year) || { year, count: 0, miles: 0, uniqueCustomers: new Set(), uniqueCityStates: new Set() };
    current.count += 1;
    current.miles += Number(row.totalMiles || 0);
    if (normalizeSearchValue(row.company)) current.uniqueCustomers.add(normalizeSearchValue(row.company));
    getNoAvailabilityLocationPoints(row).forEach((point) => current.uniqueCityStates.add(normalizeSearchValue(point.cityState)));
    byYear.set(year, current);
  });

  return Array.from(byYear.values())
    .map((entry) => ({
      year: entry.year,
      count: entry.count,
      miles: entry.miles,
      uniqueCustomers: entry.uniqueCustomers.size,
      uniqueCityStates: entry.uniqueCityStates.size
    }))
    .sort((a, b) => Number(b.year || 0) - Number(a.year || 0));
}

function buildNoAvailabilityInsights(rows, analytics, summary) {
  const insights = [];

  if (rows.length === 0) return insights;

  const peakMonth = analytics.topMonths[0];
  if (peakMonth) {
    insights.push({
      title: 'Highest month',
      value: peakMonth.monthLabel,
      detail: `${peakMonth.monthLabel} produced ${peakMonth.count} no availability record(s), covering ${peakMonth.uniqueCustomers} customer(s) and ${Math.round(peakMonth.miles).toLocaleString('en-US')} missed mile(s).`,
      tone: 'warning'
    });
  }

  const topCity = analytics.topCityStates[0];
  if (topCity) {
    insights.push({
      title: 'Hot city/state',
      value: topCity.cityState,
      detail: `${topCity.cityState} appeared ${topCity.count} time(s) across pickup and delivery points (${topCity.pickupCount} pickup / ${topCity.deliveryCount} delivery).`,
      tone: 'info'
    });
  }

  const topCustomersShare = summary.topFiveCustomersShare || 0;
  if (analytics.topCustomers[0]) {
    insights.push({
      title: 'Customer concentration',
      value: `${Math.round(topCustomersShare * 1000) / 10}%`,
      detail: `The top five customers account for ${Math.round(topCustomersShare * 1000) / 10}% of the no availability records in this window.`,
      tone: topCustomersShare >= 0.35 ? 'warning' : 'neutral'
    });
  }

  const topLane = analytics.topLanes[0];
  if (topLane && topLane.count > 1) {
    insights.push({
      title: 'Repeated lane',
      value: topLane.lane,
      detail: `${topLane.lane} repeated ${topLane.count} time(s). That may point to a lane worth targeted capacity planning.`,
      tone: 'info'
    });
  }

  const topShipmentType = analytics.shipmentTypes[0];
  if (topShipmentType) {
    insights.push({
      title: 'Common shipment type',
      value: topShipmentType.shipmentType,
      detail: `${topShipmentType.shipmentType} is the most common type in this report at ${topShipmentType.count} no availability record(s).`,
      tone: 'neutral'
    });
  }

  return insights;
}

function buildNoAvailabilityResponse(rawRows, options = {}) {
  const { duplicateCount, rows: dedupedRows } = dedupeNoAvailabilityRows(rawRows);
  const targetYear = options.year && options.year !== 'all' ? Number(options.year) : null;
  const filteredRows = targetYear
    ? dedupedRows.filter((row) => Number(row.reportYear) === targetYear)
    : dedupedRows;

  const rows = filteredRows
    .map((row) => ({
      ...row,
      pickupCityState: normalizeNoAvailabilityCityState(row.pickupLocation),
      deliveryCityState: normalizeNoAvailabilityCityState(row.deliveryLocation)
    }))
    .sort((a, b) => {
      const dateDiff = new Date(b.solicitDate || b.created || 0) - new Date(a.solicitDate || a.created || 0);
      if (dateDiff !== 0) return dateDiff;
      return String(a.company || '').localeCompare(String(b.company || ''));
    });

  const uniqueCustomerKeys = new Set(rows.map((row) => normalizeSearchValue(row.company)).filter(Boolean));
  const uniqueCityStateKeys = new Set(
    rows.flatMap((row) => getNoAvailabilityLocationPoints(row).map((point) => normalizeSearchValue(point.cityState))).filter(Boolean)
  );
  const topCustomers = getNoAvailabilityTopCustomers(rows, 5);
  const topCustomer = topCustomers[0] || { customer: '', count: 0, miles: 0, percentage: 0 };
  const topCityStates = getNoAvailabilityTopCityStates(rows, 5);
  const topCityState = topCityStates[0] || { cityState: '', count: 0, pickupCount: 0, deliveryCount: 0, miles: 0, percentage: 0 };
  const topMonths = getNoAvailabilityTopMonths(rows, 5);
  const highestMonth = topMonths[0] || { monthLabel: '', count: 0, miles: 0, percentage: 0 };
  const totalMiles = rows.reduce((sum, row) => sum + Number(row.totalMiles || 0), 0);
  const mostRecentSolicitDate = rows[0]?.solicitDate || '';
  const mostRecentModifiedDate = rows
    .map((row) => row.modified || row.created || '')
    .filter(Boolean)
    .sort((a, b) => new Date(b) - new Date(a))[0] || '';
  const reportLabel = targetYear ? `No Availability - ${targetYear}` : 'No Availability - All Years';

  const analytics = {
    topCustomers,
    topCityStates,
    topMonths,
    monthlyTrend: getNoAvailabilityMonthlyTrend(rows),
    topLanes: getNoAvailabilityTopLanes(rows, 5),
    topRequestors: getNoAvailabilityFieldBreakdown(rows, 'requestor', 'requestor', 5),
    shipmentTypes: getNoAvailabilityFieldBreakdown(rows, 'shipmentType', 'shipmentType', 5)
  };

  const summary = {
    totalNoAvailability: rows.length,
    uniqueCustomers: uniqueCustomerKeys.size,
    uniqueCityStates: uniqueCityStateKeys.size,
    topCustomer: topCustomer.customer,
    topCustomerCount: topCustomer.count,
    topCustomerMiles: topCustomer.miles,
    topCustomerShare: topCustomer.percentage,
    topCityState: topCityState.cityState,
    topCityStateCount: topCityState.count,
    topCityStatePickupCount: topCityState.pickupCount,
    topCityStateDeliveryCount: topCityState.deliveryCount,
    topCityStateShare: topCityState.percentage,
    highestMonth: highestMonth.monthLabel,
    highestMonthCount: highestMonth.count,
    highestMonthMiles: highestMonth.miles,
    highestMonthShare: highestMonth.percentage,
    topFiveCustomersShare: rows.length > 0 ? topCustomers.reduce((sum, entry) => sum + entry.count, 0) / rows.length : 0,
    totalMissedMiles: totalMiles,
    averageMissedMiles: rows.length > 0 ? totalMiles / rows.length : 0,
    mostRecentSolicitDate,
    mostRecentModifiedDate,
    duplicateRowsRemoved: duplicateCount
  };

  return {
    success: true,
    reportType: 'noAvailability',
    reportLabel,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    selectedYear: targetYear || 'all',
    anchorDate: 'Solicit Date',
    count: rows.length,
    rows,
    summary,
    analytics,
    insights: buildNoAvailabilityInsights(rows, analytics, summary),
    yearBreakdown: getNoAvailabilityYearBreakdown(dedupedRows)
  };
}

function getGrossRevenueFieldSelect(includeAdminFee = false) {
  const fields = [
    'BOLNumber_x0028_Won_x0029_',
    'BidID',
    'Company',
    'Pickup_x0020_Offer_x0020_Date',
    'Expected_x0020_Delivery_x0020_Da',
    'Truck_x0020_Number',
    'Operator_x002f_Team',
    'TMSName',
    'Status',
    'Quoted_x0020_Total',
    'FinalBillableTotal',
    'Permits_x002f_Escort_x0020_Fees_'
  ];

  if (includeAdminFee) fields.push('AdminFee');

  return fields.join(',');
}

// The projection uses the same revenue math but doesn't need driver pay or route data.
function getGrossRevenueLoadFieldSelect(sourceList) {
  return [
    getGrossRevenueFieldSelect(sourceList.label === 'Bid Listing'),
    'Shipment_x0020_Origin', 'Shipment_x0020_Destination',
    'Processed', 'FinalSettleSent', 'PpwrkSubmitted', 'PpwrkSubmittedTime',
    'LinehaulDriverPay', 'FuelSurchargeDriverPay', 'TarpingDriverPay',
    'AdditionalDriverPay', 'NetPayabletoDriver', 'EstimatedDriverPay'
  ].join(',');
}

function getGrossRevenueSettlementDate(fields) {
  // Match Weekly Settlement's main window, including exactly noon Eastern.
  // The comparable encodes Eastern wall-clock parts, so DST cannot move the cutoff.
  const submitted = parsePaperworkSubmittedTimestamp(fields.PpwrkSubmitted, fields.PpwrkSubmittedTime);
  if (!submitted) return '';
  const day = new Date(submitted.comparable);
  const parts = { year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate() };
  if (formatIsoDateParts(parts) !== submitted.isoDate) return '';
  let daysToThursday = (4 - day.getUTCDay() + 7) % 7;
  if (daysToThursday === 0 && submitted.comparable > getEasternComparableFromDateParts(parts, 12)) {
    daysToThursday = 7;
  }
  return formatIsoDateParts(getPayrollDatePartsFromCutoff(addDaysToDateParts(parts, daysToThursday)));
}

function getGrossRevenuePayout(fields) {
  const money = (value) => parseContractNumber(String(value ?? '').trim());
  const linehaul = money(fields.LinehaulDriverPay);
  const fuelSurcharge = money(fields.FuelSurchargeDriverPay);
  const tarping = money(fields.TarpingDriverPay);
  const additional = money(fields.AdditionalDriverPay);
  const components = [linehaul, fuelSurcharge, tarping, additional].filter((value) => value !== null);
  const net = money(fields.NetPayabletoDriver);
  const estimate = money(fields.EstimatedDriverPay);
  const processed = fields.Processed == null && fields.FinalSettleSent == null
    ? null
    : isOrderEditSettled(fields);

  // A component subtotal or an estimate must never count as a posted net.
  let amount = null;
  let basis = '';
  if (processed && net !== null) {
    amount = net;
    basis = 'net';
  } else if (!processed && (estimate ?? net) !== null) {
    amount = estimate ?? net;
    basis = 'estimate';
  } else if (components.length) {
    amount = components.reduce((sum, value) => sum + value, 0);
    basis = 'components';
  } else if (estimate !== null) {
    amount = estimate;
    basis = 'estimate';
  }

  return {
    linehaul, fuelSurcharge, tarping, additional, amount, basis, processed,
    settlementDate: getGrossRevenueSettlementDate(fields)
  };
}

function getGrossRevenueReportItem(item, sourceList, includePayout = true) {
  const f = item.fields || {};
  const truck = getChoiceValue(f.Truck_x0020_Number || f['Truck_x0020_Number/Value'] || '');
  const operatorTeam = getChoiceValue(f.Operator_x002f_Team || f['Operator_x002f_Team/Value'] || '');
  const customer = getChoiceValue(f.Company || f['Company/Value'] || '');
  const quotedTotal = getNumberValue(f.Quoted_x0020_Total);
  const adminFees = getNumberValue(f.AdminFee);
  const permitsEscortFees = getNumberValue(f.Permits_x002f_Escort_x0020_Fees_);
  const grossRevenue = Math.max(0, quotedTotal - permitsEscortFees);

  return {
    id: item.id || '',
    SourceListId: sourceList.listId,
    SourceYear: sourceList.year,
    BOL: f.BOLNumber_x0028_Won_x0029_ || '',
    BidID: f.BidID || '',
    Customer: customer || '',
    Truck: truck || 'Unassigned Truck',
    Operator: f.TMSName || operatorTeam || 'Unknown Operator',
    Status: f.Status || '',
    PickupDate: f.Pickup_x0020_Offer_x0020_Date || '',
    DeliveryDate: f.Expected_x0020_Delivery_x0020_Da || '',
    PickupDateDisplay: formatShortDate(f.Pickup_x0020_Offer_x0020_Date),
    ...(includePayout && {
      Origin: f.Shipment_x0020_Origin || '',
      Destination: f.Shipment_x0020_Destination || '',
      DeliveryDateDisplay: formatShortDate(f.Expected_x0020_Delivery_x0020_Da),
      DriverPayout: getGrossRevenuePayout(f)
    }),
    QuotedTotal: quotedTotal,
    AdminFees: adminFees,
    PermitsEscortFees: permitsEscortFees,
    GrossRevenue: grossRevenue
  };
}

function buildGrossRevenueTotalsResponse(items, sourceList, year, rosterByTruck = new Map(), includePayout = true) {
  const monthNames = Array.from({ length: 12 }, (_, index) => getMonthName(index + 1));
  const monthKeys = monthNames.map((name, index) => ({
    month: index + 1,
    name,
    shortName: getShortMonthName(index + 1)
  }));
  const elapsedMonthCount = getElapsedMonthCountForReportYear(year);

  const makeEmptyMonthlyMap = () => Object.fromEntries(monthKeys.map((month) => [month.month, 0]));

  function ensureTruckGroup(truck, seed = {}) {
    const key = truck || 'Unassigned Truck';

    if (!truckMap.has(key)) {
      const roster = rosterByTruck?.get?.(normalizeTruckKey(key)) || null;

      truckMap.set(key, {
        truck: key,
        operator: seed.operator || roster?.tmsName || roster?.operatorTeamName || 'Unknown Operator',
        rosterStatus: seed.rosterStatus || roster?.status || '',
        rosterTermDate: seed.rosterTermDate || roster?.termDate || '',
        rosterStartDate: seed.rosterStartDate || roster?.startDate || '',
        isRosterOnly: seed.isRosterOnly ?? false,
        monthTotals: makeEmptyMonthlyMap(),
        monthLoadCounts: makeEmptyMonthlyMap(),
        totalGrossRevenue: 0,
        loadCount: 0,
        adminFeeTotal: 0,
        permitEscortTotal: 0,
        loads: []
      });
    }

    return truckMap.get(key);
  }

  const targetItems = items
    .map((item) => getGrossRevenueReportItem(item, getBidReportItemSourceList(item, sourceList), includePayout))
    .filter((record) => {
      const pickup = getUtcYearMonth(record.PickupDate);
      if (!pickup) return false;

      const status = normalizeText(record.Status);

      return (
        pickup.year === Number(year) &&
        (status === 'won' || status === 'tonu')
      );
    });

  const truckMap = new Map();

  targetItems.forEach((load) => {
    const group = ensureTruckGroup(load.Truck || 'Unassigned Truck');
    const pickup = getUtcYearMonth(load.PickupDate);

    group.isRosterOnly = false;

    if ((!group.operator || group.operator === 'Unknown Operator') && load.Operator) {
      group.operator = load.Operator;
    }

    group.monthTotals[pickup.month] += load.GrossRevenue;
    group.monthLoadCounts[pickup.month] += 1;
    group.totalGrossRevenue += load.GrossRevenue;
    group.adminFeeTotal += load.AdminFees;
    group.permitEscortTotal += load.PermitsEscortFees;
    group.loadCount += 1;
    group.loads.push(load);
  });

  const trucks = Array.from(truckMap.values())
    .map((group) => {
      const monthsWithRevenue = monthKeys.filter((month) => group.monthTotals[month.month] > 0).length;

      return {
        ...group,
        averageMonthlyRevenue: safeAverage(group.totalGrossRevenue, elapsedMonthCount),
        averageActiveMonthRevenue: safeAverage(group.totalGrossRevenue, elapsedMonthCount),
        averageRevenueMonthRevenue: safeAverage(group.totalGrossRevenue, monthsWithRevenue),
        monthsElapsed: elapsedMonthCount,
        monthsWithRevenue
      };
    })
    .sort((a, b) => String(a.truck).localeCompare(String(b.truck), undefined, { numeric: true }));

  const monthlyTotals = Object.fromEntries(monthKeys.map((month) => [month.month, 0]));
  const monthlyLoadCounts = Object.fromEntries(monthKeys.map((month) => [month.month, 0]));
  let totalGrossRevenue = 0;
  let totalAdminFees = 0;
  let totalPermitEscortExcluded = 0;
  let totalLoadCount = 0;

  trucks.forEach((truck) => {
    monthKeys.forEach((month) => {
      monthlyTotals[month.month] += truck.monthTotals[month.month] || 0;
      monthlyLoadCounts[month.month] += truck.monthLoadCounts?.[month.month] || 0;
    });

    totalGrossRevenue += truck.totalGrossRevenue;
    totalAdminFees += truck.adminFeeTotal;
    totalPermitEscortExcluded += truck.permitEscortTotal;
    totalLoadCount += truck.loadCount;
  });

  const reportMonthsWithRevenue = monthKeys.filter((month) => monthlyTotals[month.month] > 0).length;

  return {
    success: true,
    reportType: 'grossRevenueTotals',
    reportLabel: `${year} Gross Revenue Totals`,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    dataSource: sourceList?.label || 'Bid Listing',
    year: Number(year),
    anchorDate: 'Pickup Offer Date',
    includedStatuses: ['Won', 'TONU'],
    revenueBasis: 'Quoted/final billable total less permits and escort fees',
    months: monthKeys,
    totals: {
      loadCount: totalLoadCount,
      totalGrossRevenue,
      totalAdminFees,
      totalPermitEscortExcluded,
      averageMonthlyRevenue: safeAverage(totalGrossRevenue, elapsedMonthCount),
      averageActiveMonthRevenue: safeAverage(totalGrossRevenue, elapsedMonthCount),
      averageRevenueMonthRevenue: safeAverage(totalGrossRevenue, reportMonthsWithRevenue),
      monthsElapsed: elapsedMonthCount,
      monthsWithRevenue: reportMonthsWithRevenue,
      monthlyTotals,
      monthlyLoadCounts
    },
    trucks
  };
}

function isExcludedRevenueProjectionRosterRow(roster = {}) {
  const truckKey = normalizeTruckKey(roster?.truck);
  const tmsNameKey = normalizeSearchValue(roster?.tmsName || '');
  const operatorTeamKey = normalizeSearchValue(roster?.operatorTeamName || '');

  return (
    truckKey === '5550' ||
    tmsNameKey.includes('new vision') ||
    operatorTeamKey.includes('new vision')
  );
}

function getRevenueProjectionBasisInfo(year, monthKeys = []) {
  const current = getEasternParts();
  const selectedYear = Number(year);

  if (selectedYear < current.year) {
    return {
      basisMonths: monthKeys,
      completedMonths: monthKeys,
      includesPartialMonth: false,
      includesProratedCurrentMonth: false,
      isCurrentYear: false,
      currentYear: current.year,
      basisLabel: 'Full completed year basis'
    };
  }

  if (selectedYear > current.year) {
    return {
      basisMonths: [],
      completedMonths: [],
      includesPartialMonth: false,
      includesProratedCurrentMonth: false,
      isCurrentYear: false,
      currentYear: current.year,
      basisLabel: 'Future year basis unavailable until revenue exists'
    };
  }

  const currentMonth = Number(current.month);
  const currentMonthDays = getDaysInMonth(current.year, currentMonth);
  const currentDay = Math.min(Math.max(Number(current.day) || 1, 1), currentMonthDays);
  const completedYtdMonths = monthKeys.filter((month) => Number(month.month) < currentMonth);
  const ytdMonths = monthKeys.filter((month) => Number(month.month) <= currentMonth);
  const currentMonthMeta = monthKeys.find((month) => Number(month.month) === currentMonth) || null;
  const currentMonthLabel = currentMonthMeta?.shortName || currentMonthMeta?.name || 'current month';
  const completedMonthLabel = completedYtdMonths.map((month) => month.shortName || month.name).join(' / ');
  const basisListLabel = completedMonthLabel
    ? `${completedMonthLabel} / ${currentMonthLabel} paced`
    : `${currentMonthLabel} paced`;

  return {
    basisMonths: ytdMonths,
    completedMonths: completedYtdMonths,
    includesPartialMonth: true,
    includesProratedCurrentMonth: true,
    isCurrentYear: true,
    currentYear: Number(current.year),
    currentMonth,
    currentDay,
    currentMonthDays,
    currentMonthCompletionRatio: currentMonthDays > 0 ? currentDay / currentMonthDays : 1,
    currentMonthRemainingRatio: currentMonthDays > 0 ? Math.max(0, currentMonthDays - currentDay) / currentMonthDays : 0,
    remainingFullMonthsAfterCurrent: Math.max(0, 12 - currentMonth),
    basisLabel: ytdMonths.length > 0
      ? `Completed months + paced current month (${basisListLabel})`
      : 'Current year basis unavailable until revenue exists'
  };
}

function getRevenueProjectionPaceLabel(averageMonthlyRevenue, fleetAverageMonthlyRevenuePerDriver) {
  const driverAverage = Number(averageMonthlyRevenue || 0);
  const fleetAverage = Number(fleetAverageMonthlyRevenuePerDriver || 0);

  if (driverAverage <= 0) return 'No revenue';
  if (fleetAverage <= 0) return 'No fleet average';

  const ratio = driverAverage / fleetAverage;

  if (ratio >= 1.15) return 'Ahead';
  if (ratio <= 0.85) return 'Behind';
  return 'On pace';
}

function formatProjectionDateInput(year, month, day) {
  return [
    String(Number(year || 0)).padStart(4, '0'),
    String(Number(month || 1)).padStart(2, '0'),
    String(Number(day || 1)).padStart(2, '0')
  ].join('-');
}

function getProjectionMonthPeriod(year, month) {
  const daysInMonth = getDaysInMonth(year, month);

  return {
    year: Number(year),
    month: Number(month),
    label: new Date(Date.UTC(Number(year), Number(month) - 1, 1)).toLocaleDateString('en-US', {
      timeZone: 'UTC',
      month: 'short',
      year: 'numeric'
    }),
    startDate: formatProjectionDateInput(year, month, 1),
    endDate: formatProjectionDateInput(year, month, daysInMonth),
    days: daysInMonth
  };
}

function getProjectionDateRangeDays(startDate, endDate) {
  const startTime = getDateOnlyTime(startDate);
  const endTime = getDateOnlyTime(endDate);

  if (startTime === null || endTime === null || endTime < startTime) return [];

  const days = [];
  let current = String(startDate || '').trim();
  while (current && current <= endDate) {
    days.push(current);
    current = addDaysToDateInput(current, 1);
  }

  return days;
}

function getProjectionFuturePeriods(year, basisInfo = {}) {
  if (!basisInfo.isCurrentYear) return [];

  const projectionYear = Number(year);
  const currentYear = Number(basisInfo.currentYear || projectionYear);
  if (projectionYear !== currentYear) return [];

  const currentMonth = Number(basisInfo.currentMonth || 0);
  const currentDay = Number(basisInfo.currentDay || 0);
  const currentMonthDays = Number(basisInfo.currentMonthDays || getDaysInMonth(projectionYear, currentMonth));
  const periods = [];

  if (currentMonth >= 1 && currentMonth <= 12 && currentDay < currentMonthDays) {
    periods.push({
      ...getProjectionMonthPeriod(projectionYear, currentMonth),
      periodType: 'currentMonthRemainder',
      label: 'Current month remainder',
      startDate: formatProjectionDateInput(projectionYear, currentMonth, currentDay + 1),
      endDate: formatProjectionDateInput(projectionYear, currentMonth, currentMonthDays),
      days: currentMonthDays - currentDay
    });
  }

  for (let month = currentMonth + 1; month <= 12; month += 1) {
    periods.push({
      ...getProjectionMonthPeriod(projectionYear, month),
      periodType: 'futureFullMonth'
    });
  }

  return periods.filter((period) => Number(period.days || 0) > 0);
}

function getRevenueProjectionOffTimeAdjustment(rows = [], activeDrivers = [], year, basisInfo = {}, warning = '') {
  const activeTruckKeys = new Set(
    (activeDrivers || [])
      .map((driver) => normalizeTruckKey(driver?.truck))
      .filter(Boolean)
  );
  const activeDriverCount = (activeDrivers || []).length;
  const periods = getProjectionFuturePeriods(year, basisInfo);
  const periodDaySets = periods.map(() => new Set());
  let ignoredRows = 0;
  let matchedRows = 0;

  (rows || []).forEach((row) => {
    if (!row || row.isCancelled) return;

    const truckKey = normalizeTruckKey(row.truckNumber || row.TruckNumber || '');
    if (!truckKey || !activeTruckKeys.has(truckKey)) {
      ignoredRows += 1;
      return;
    }

    const startDate = normalizeEasternDateOnly(row.startDate || row.StartDate);
    const endDate = normalizeEasternDateOnly(row.endDate || row.EndDate || startDate);
    if (!startDate || !endDate) return;

    let rowMatched = false;

    periods.forEach((period, index) => {
      const overlapStart = startDate > period.startDate ? startDate : period.startDate;
      const overlapEnd = endDate < period.endDate ? endDate : period.endDate;
      const overlapDays = getProjectionDateRangeDays(overlapStart, overlapEnd);

      if (!overlapDays.length) return;
      rowMatched = true;

      overlapDays.forEach((dateValue) => {
        periodDaySets[index].add(`${truckKey}|${dateValue}`);
      });
    });

    if (rowMatched) matchedRows += 1;
  });

  const periodSummaries = periods.map((period, index) => {
    const knownOffDays = periodDaySets[index].size;
    const baselineDriverDays = activeDriverCount * Number(period.days || 0);
    const availableDriverDays = Math.max(0, baselineDriverDays - knownOffDays);
    const availabilityRatio = baselineDriverDays > 0 ? availableDriverDays / baselineDriverDays : 1;

    return {
      ...period,
      activeDriverCount,
      baselineDriverDays,
      knownOffDays,
      availableDriverDays,
      availabilityRatio
    };
  });

  const currentMonthKnownOffDays = periodSummaries
    .filter((period) => period.periodType === 'currentMonthRemainder')
    .reduce((sum, period) => sum + Number(period.knownOffDays || 0), 0);
  const futureFullMonthKnownOffDays = periodSummaries
    .filter((period) => period.periodType === 'futureFullMonth')
    .reduce((sum, period) => sum + Number(period.knownOffDays || 0), 0);
  const futureKnownOffDays = periodSummaries
    .reduce((sum, period) => sum + Number(period.knownOffDays || 0), 0);
  const baselineDriverDays = periodSummaries
    .reduce((sum, period) => sum + Number(period.baselineDriverDays || 0), 0);
  const availableDriverDays = periodSummaries
    .reduce((sum, period) => sum + Number(period.availableDriverDays || 0), 0);

  return {
    checked: true,
    warning: warning || '',
    activeDriverCount,
    periods: periodSummaries,
    matchedRows,
    ignoredRows,
    futureKnownOffDays,
    currentMonthKnownOffDays,
    futureFullMonthKnownOffDays,
    baselineDriverDays,
    availableDriverDays,
    availabilityRatio: baselineDriverDays > 0 ? availableDriverDays / baselineDriverDays : 1
  };
}

function getProjectionAvailabilityRatioForDriverCount(period = {}, driverCount = 0) {
  const cleanDriverCount = Math.max(0, Number(driverCount || 0));
  const periodDays = Math.max(0, Number(period.days || 0));
  const baselineDriverDays = cleanDriverCount * periodDays;

  if (baselineDriverDays <= 0) return 0;

  const knownOffDays = Math.min(Math.max(0, Number(period.knownOffDays || 0)), baselineDriverDays);
  return Math.max(0, (baselineDriverDays - knownOffDays) / baselineDriverDays);
}


function normalizeProjectionDateOnly(value) {
  if (!value) return '';

  const raw = String(value).trim();
  const dateOnlyMatch = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  if (dateOnlyMatch) return dateOnlyMatch[1];

  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return '';

  return [
    parsed.getUTCFullYear(),
    String(parsed.getUTCMonth() + 1).padStart(2, '0'),
    String(parsed.getUTCDate()).padStart(2, '0')
  ].join('-');
}

function getProjectionDateYearMonth(dateValue) {
  const normalized = normalizeProjectionDateOnly(dateValue);
  if (!normalized) return null;

  const [year, month, day] = normalized.split('-').map(Number);
  if (!year || !month || !day) return null;

  return { year, month, day, date: normalized };
}

function getRevenueProjectionLoads(items = [], sourceList = {}, year) {
  const selectedYear = Number(year);

  return (items || [])
    .map((item) => getGrossRevenueReportItem(item, getBidReportItemSourceList(item, sourceList), false))
    .map((load) => {
      const pickup = getProjectionDateYearMonth(load.PickupDate);
      const deliveryDate = normalizeProjectionDateOnly(load.DeliveryDate) || pickup?.date || '';

      return {
        ...load,
        pickupDateInput: pickup?.date || '',
        deliveryDateInput: deliveryDate,
        pickupYear: pickup?.year || 0,
        pickupMonth: pickup?.month || 0,
        pickupDay: pickup?.day || 0
      };
    })
    .filter((load) => {
      const status = normalizeText(load.Status);
      return (
        load.pickupYear === selectedYear &&
        (status === 'won' || status === 'tonu')
      );
    });
}

function getRevenueProjectionCurrentDateInput(year, basisInfo = {}) {
  const currentYear = Number(basisInfo.currentYear || getEasternParts().year || year);
  const currentMonth = Number(basisInfo.currentMonth || getEasternParts().month || 1);
  const currentDay = Number(basisInfo.currentDay || getEasternParts().day || 1);

  return formatProjectionDateInput(currentYear, currentMonth, currentDay);
}

function getRevenueProjectionDatePeriod(periodType, label, startDate, endDate, extra = {}) {
  const days = getProjectionDateRangeDays(startDate, endDate);

  return {
    periodType,
    label,
    startDate,
    endDate,
    days: days.length,
    dayValues: days,
    ...extra
  };
}

function addProjectionLoadDaysToSet(set, load = {}, period = {}) {
  const truckKey = normalizeTruckKey(load.Truck || load.truck || '');
  if (!truckKey || !load.pickupDateInput) return;

  const loadStart = load.pickupDateInput;
  const loadEnd = load.deliveryDateInput && load.deliveryDateInput >= loadStart
    ? load.deliveryDateInput
    : loadStart;
  const overlapStart = loadStart > period.startDate ? loadStart : period.startDate;
  const overlapEnd = loadEnd < period.endDate ? loadEnd : period.endDate;
  const overlapDays = getProjectionDateRangeDays(overlapStart, overlapEnd);

  overlapDays.forEach((dateValue) => {
    set.add(`${truckKey}|${dateValue}`);
  });
}

function getRevenueProjectionCapacityModel(rows = [], activeDrivers = [], year, basisInfo = {}, futureLoads = [], warning = '') {
  const activeTruckKeys = new Set(
    (activeDrivers || [])
      .map((driver) => normalizeTruckKey(driver?.truck))
      .filter(Boolean)
  );
  const activeDriverCount = (activeDrivers || []).length;
  const selectedYear = Number(year);
  const currentDate = getRevenueProjectionCurrentDateInput(year, basisInfo);
  const currentMonth = Number(basisInfo.currentMonth || getEasternParts().month || 1);
  const currentDay = Number(basisInfo.currentDay || getEasternParts().day || 1);
  const currentMonthDays = Number(basisInfo.currentMonthDays || getDaysInMonth(selectedYear, currentMonth));
  const periods = [];

  if (basisInfo.isCurrentYear) {
    periods.push(getRevenueProjectionDatePeriod(
      'elapsedYear',
      'Year to date through today',
      formatProjectionDateInput(selectedYear, 1, 1),
      currentDate,
      { year: selectedYear, month: 0 }
    ));

    if (currentDay < currentMonthDays) {
      periods.push(getRevenueProjectionDatePeriod(
        'currentMonthRemainder',
        'Current month remainder',
        formatProjectionDateInput(selectedYear, currentMonth, currentDay + 1),
        formatProjectionDateInput(selectedYear, currentMonth, currentMonthDays),
        { year: selectedYear, month: currentMonth }
      ));
    }

    for (let month = currentMonth + 1; month <= 12; month += 1) {
      const monthPeriod = getProjectionMonthPeriod(selectedYear, month);
      periods.push(getRevenueProjectionDatePeriod(
        'futureFullMonth',
        monthPeriod.label,
        monthPeriod.startDate,
        monthPeriod.endDate,
        { year: selectedYear, month }
      ));
    }
  }

  const periodOffDaySets = periods.map(() => new Set());
  const periodBookedDaySets = periods.map(() => new Set());
  let ignoredRows = 0;
  let matchedRows = 0;

  (rows || []).forEach((row) => {
    if (!row || row.isCancelled) return;

    const truckKey = normalizeTruckKey(row.truckNumber || row.TruckNumber || '');
    if (!truckKey || !activeTruckKeys.has(truckKey)) {
      ignoredRows += 1;
      return;
    }

    const startDate = normalizeEasternDateOnly(row.startDate || row.StartDate);
    const endDate = normalizeEasternDateOnly(row.endDate || row.EndDate || startDate);
    if (!startDate || !endDate) return;

    let rowMatched = false;

    periods.forEach((period, index) => {
      const overlapStart = startDate > period.startDate ? startDate : period.startDate;
      const overlapEnd = endDate < period.endDate ? endDate : period.endDate;
      const overlapDays = getProjectionDateRangeDays(overlapStart, overlapEnd);

      if (!overlapDays.length) return;
      rowMatched = true;

      overlapDays.forEach((dateValue) => {
        periodOffDaySets[index].add(`${truckKey}|${dateValue}`);
      });
    });

    if (rowMatched) matchedRows += 1;
  });

  (futureLoads || []).forEach((load) => {
    const truckKey = normalizeTruckKey(load.Truck || '');
    if (!truckKey || !activeTruckKeys.has(truckKey)) return;

    periods.forEach((period, index) => {
      if (period.periodType === 'elapsedYear') return;
      addProjectionLoadDaysToSet(periodBookedDaySets[index], load, period);
    });
  });

  const periodSummaries = periods.map((period, index) => {
    const knownOffDays = periodOffDaySets[index].size;
    const knownBookedDriverDays = periodBookedDaySets[index].size;
    const unavailableSet = new Set([
      ...Array.from(periodOffDaySets[index]),
      ...Array.from(periodBookedDaySets[index])
    ]);
    const knownUnavailableDriverDays = unavailableSet.size;
    const baselineDriverDays = activeDriverCount * Number(period.days || 0);
    const availableDriverDays = Math.max(0, baselineDriverDays - knownOffDays);
    const openDriverDays = Math.max(0, baselineDriverDays - knownUnavailableDriverDays);
    const availabilityRatio = baselineDriverDays > 0 ? availableDriverDays / baselineDriverDays : 1;
    const openCapacityRatio = baselineDriverDays > 0 ? openDriverDays / baselineDriverDays : 1;

    return {
      ...period,
      dayValues: undefined,
      activeDriverCount,
      baselineDriverDays,
      knownOffDays,
      knownBookedDriverDays,
      knownUnavailableDriverDays,
      availableDriverDays,
      openDriverDays,
      availabilityRatio,
      openCapacityRatio
    };
  });

  const sumBy = (filterFn, field) => periodSummaries
    .filter(filterFn)
    .reduce((sum, period) => sum + Number(period[field] || 0), 0);

  const elapsedPeriod = periodSummaries.find((period) => period.periodType === 'elapsedYear') || null;
  const futurePeriods = periodSummaries.filter((period) => period.periodType !== 'elapsedYear');

  return {
    checked: true,
    warning: warning || '',
    activeDriverCount,
    periods: periodSummaries,
    elapsedPeriod,
    futurePeriods,
    matchedRows,
    ignoredRows,
    futureKnownOffDays: sumBy((period) => period.periodType !== 'elapsedYear', 'knownOffDays'),
    elapsedKnownOffDays: sumBy((period) => period.periodType === 'elapsedYear', 'knownOffDays'),
    currentMonthKnownOffDays: sumBy((period) => period.periodType === 'currentMonthRemainder', 'knownOffDays'),
    futureFullMonthKnownOffDays: sumBy((period) => period.periodType === 'futureFullMonth', 'knownOffDays'),
    futureKnownBookedDriverDays: sumBy((period) => period.periodType !== 'elapsedYear', 'knownBookedDriverDays'),
    currentMonthKnownBookedDriverDays: sumBy((period) => period.periodType === 'currentMonthRemainder', 'knownBookedDriverDays'),
    futureFullMonthKnownBookedDriverDays: sumBy((period) => period.periodType === 'futureFullMonth', 'knownBookedDriverDays'),
    futureOpenDriverDays: sumBy((period) => period.periodType !== 'elapsedYear', 'openDriverDays'),
    currentMonthOpenDriverDays: sumBy((period) => period.periodType === 'currentMonthRemainder', 'openDriverDays'),
    futureFullMonthOpenDriverDays: sumBy((period) => period.periodType === 'futureFullMonth', 'openDriverDays'),
    baselineDriverDays: sumBy(() => true, 'baselineDriverDays'),
    availableDriverDays: sumBy(() => true, 'availableDriverDays'),
    openDriverDays: sumBy(() => true, 'openDriverDays'),
    availabilityRatio: sumBy(() => true, 'baselineDriverDays') > 0
      ? sumBy(() => true, 'availableDriverDays') / sumBy(() => true, 'baselineDriverDays')
      : 1
  };
}

function getProjectionOpenDriverDaysForDriverCount(period = {}, driverCount = 0) {
  const cleanDriverCount = Math.max(0, Number(driverCount || 0));
  const periodDays = Math.max(0, Number(period.days || 0));
  const baselineDriverDays = cleanDriverCount * periodDays;

  if (baselineDriverDays <= 0) return 0;

  const fixedUnavailableDriverDays = Math.min(
    Math.max(0, Number(period.knownUnavailableDriverDays || period.knownOffDays || 0)),
    baselineDriverDays
  );

  return Math.max(0, baselineDriverDays - fixedUnavailableDriverDays);
}

function buildYearlyRevenueProjectionResponse(items, sourceList, year, rosterItems = [], driverTimeOffResult = {}) {
  const rosterByTruck = new Map();

  rosterItems.forEach((roster) => {
    const truckKey = normalizeTruckKey(roster.truck);
    if (!truckKey) return;
    if (!rosterByTruck.has(truckKey) || normalizeText(roster.status) === 'active') {
      rosterByTruck.set(truckKey, roster);
    }
  });

  const grossReport = buildGrossRevenueTotalsResponse(items, sourceList, year, rosterByTruck, false);
  const months = grossReport.months || [];
  const monthlyTotalsByNumber = grossReport.totals?.monthlyTotals || {};
  const monthlyLoadCountsByNumber = grossReport.totals?.monthlyLoadCounts || {};
  const basisInfo = getRevenueProjectionBasisInfo(year, months);
  const basisMonthNumbers = new Set((basisInfo.basisMonths || []).map((month) => Number(month.month)));
  const completedMonthNumbers = new Set((basisInfo.completedMonths || []).map((month) => Number(month.month)));
  const currentMonthNumber = Number(basisInfo.currentMonth || getEasternParts().month);
  const currentMonthMeta = months.find((month) => Number(month.month) === currentMonthNumber) || null;
  const selectedYearNumber = Number(year);
  const currentYearNumber = Number(basisInfo.currentYear || getEasternParts().year);
  const isCurrentProjectionYear = Boolean(basisInfo.isCurrentYear && selectedYearNumber === currentYearNumber);
  const currentMonthCompletionRatio = Number(basisInfo.currentMonthCompletionRatio || 1);
  const currentMonthRemainingRatio = Number(basisInfo.currentMonthRemainingRatio || 0);
  const remainingFullMonthsAfterCurrent = isCurrentProjectionYear
    ? Number(basisInfo.remainingFullMonthsAfterCurrent || 0)
    : 0;
  const shouldProrateCurrentMonth = Boolean(
    basisInfo.includesProratedCurrentMonth &&
    isCurrentProjectionYear &&
    currentMonthCompletionRatio > 0
  );

  function getProjectionBasisValueForMonth(month, value) {
    const monthNumber = Number(month?.month);
    const numericValue = Number(value || 0);

    if (shouldProrateCurrentMonth && monthNumber === currentMonthNumber) {
      return numericValue / currentMonthCompletionRatio;
    }

    return numericValue;
  }

  const currentDateInput = getRevenueProjectionCurrentDateInput(selectedYearNumber, basisInfo);
  const projectionLoads = getRevenueProjectionLoads(items, sourceList, year);
  const elapsedRevenueLoads = projectionLoads.filter((load) => (
    !isCurrentProjectionYear || !load.pickupDateInput || load.pickupDateInput <= currentDateInput
  ));
  const futureBookedLoads = projectionLoads.filter((load) => (
    isCurrentProjectionYear && load.pickupDateInput && load.pickupDateInput > currentDateInput
  ));

  const emptyMonthStats = () => ({
    revenue: 0,
    loadCount: 0,
    elapsedRevenue: 0,
    elapsedLoadCount: 0,
    futureBookedRevenue: 0,
    futureBookedLoadCount: 0
  });
  const monthStatsByNumber = new Map(months.map((month) => [Number(month.month), emptyMonthStats()]));

  projectionLoads.forEach((load) => {
    const monthNumber = Number(load.pickupMonth || 0);
    if (!monthStatsByNumber.has(monthNumber)) return;

    const stats = monthStatsByNumber.get(monthNumber);
    const revenue = Number(load.GrossRevenue || 0);
    const isFutureBooked = Boolean(isCurrentProjectionYear && load.pickupDateInput && load.pickupDateInput > currentDateInput);

    stats.revenue += revenue;
    stats.loadCount += 1;

    if (isFutureBooked) {
      stats.futureBookedRevenue += revenue;
      stats.futureBookedLoadCount += 1;
    } else {
      stats.elapsedRevenue += revenue;
      stats.elapsedLoadCount += 1;
    }
  });

  const activeDrivers = rosterItems
    .filter((roster) => normalizeText(roster.status) === 'active')
    .filter((roster) => !isExcludedRevenueProjectionRosterRow(roster))
    .sort(sortDriverRosterRecords);
  const activeDriverCount = activeDrivers.length;
  const driverTimeOffRows = Array.isArray(driverTimeOffResult)
    ? driverTimeOffResult
    : (driverTimeOffResult?.rows || []);
  const driverTimeOffWarning = Array.isArray(driverTimeOffResult)
    ? ''
    : (driverTimeOffResult?.warning || '');
  const offTimeAdjustment = getRevenueProjectionCapacityModel(
    driverTimeOffRows,
    activeDrivers,
    selectedYearNumber,
    basisInfo,
    futureBookedLoads,
    driverTimeOffWarning
  );
  const currentMonthRemainderPeriod = (offTimeAdjustment.periods || [])
    .find((period) => period.periodType === 'currentMonthRemainder') || null;
  const futureProjectionPeriods = (offTimeAdjustment.periods || [])
    .filter((period) => period.periodType !== 'elapsedYear');
  const futureFullMonthPeriods = (offTimeAdjustment.periods || [])
    .filter((period) => period.periodType === 'futureFullMonth');
  const elapsedPeriod = offTimeAdjustment.elapsedPeriod || null;
  const elapsedAvailableDriverDays = Number(elapsedPeriod?.availableDriverDays || 0);
  const elapsedBaselineDriverDays = Number(elapsedPeriod?.baselineDriverDays || 0);

  const actualRevenueThroughCurrentMonth = isCurrentProjectionYear
    ? elapsedRevenueLoads.reduce((sum, load) => sum + Number(load.GrossRevenue || 0), 0)
    : projectionLoads.reduce((sum, load) => sum + Number(load.GrossRevenue || 0), 0);
  const futureBookedRevenue = futureBookedLoads.reduce((sum, load) => sum + Number(load.GrossRevenue || 0), 0);
  const futureBookedLoadCount = futureBookedLoads.length;
  const projectionKnownRevenue = actualRevenueThroughCurrentMonth + futureBookedRevenue;
  const revenuePerAvailableDriverDay = elapsedAvailableDriverDays > 0
    ? actualRevenueThroughCurrentMonth / elapsedAvailableDriverDays
    : 0;
  const averageDaysPerMonth = 365 / 12;
  const averageMonthlyRevenuePerActiveDriver = revenuePerAvailableDriverDay * averageDaysPerMonth;
  const averageMonthlyRevenue = averageMonthlyRevenuePerActiveDriver * activeDriverCount;
  const annualizedRevenuePerActiveDriver = averageMonthlyRevenuePerActiveDriver * 12;
  const futureOpenDriverDays = Number(offTimeAdjustment.futureOpenDriverDays || 0);
  const futureBaselineDriverDays = futureProjectionPeriods
    .reduce((sum, period) => sum + Number(period.baselineDriverDays || 0), 0);
  const projectedOpenFutureRevenue = revenuePerAvailableDriverDay * futureOpenDriverDays;
  const projectedOpenFutureRevenueBeforeKnownCapacity = revenuePerAvailableDriverDay * futureBaselineDriverDays;
  const projectedAnnualRevenue = isCurrentProjectionYear
    ? projectionKnownRevenue + projectedOpenFutureRevenue
    : (basisInfo.basisMonths.length >= 12
        ? actualRevenueThroughCurrentMonth
        : actualRevenueThroughCurrentMonth + (averageMonthlyRevenuePerActiveDriver * activeDriverCount * Math.max(0, 12 - basisInfo.basisMonths.length)));
  const projectedAnnualRevenueBeforeOffTime = isCurrentProjectionYear
    ? projectionKnownRevenue + projectedOpenFutureRevenueBeforeKnownCapacity
    : projectedAnnualRevenue;
  const projectedRemainingRevenue = Math.max(0, projectedAnnualRevenue - projectionKnownRevenue);
  const projectedRemainingRevenueBeforeOffTime = Math.max(0, projectedAnnualRevenueBeforeOffTime - projectionKnownRevenue);
  const offTimeProjectedRevenueReduction = Math.max(0, projectedAnnualRevenueBeforeOffTime - projectedAnnualRevenue);

  const completedMonthRevenue = months
    .filter((month) => completedMonthNumbers.has(Number(month.month)))
    .reduce((sum, month) => sum + Number(monthStatsByNumber.get(Number(month.month))?.revenue || 0), 0);
  const completedMonthLoadCount = months
    .filter((month) => completedMonthNumbers.has(Number(month.month)))
    .reduce((sum, month) => sum + Number(monthStatsByNumber.get(Number(month.month))?.loadCount || 0), 0);
  const currentMonthStats = monthStatsByNumber.get(currentMonthNumber) || emptyMonthStats();
  const currentMonthRevenue = Number(currentMonthStats.elapsedRevenue || 0);
  const currentMonthFutureBookedRevenue = Number(currentMonthStats.futureBookedRevenue || 0);
  const currentMonthTotalKnownRevenue = currentMonthRevenue + currentMonthFutureBookedRevenue;
  const currentMonthLoadCount = Number(currentMonthStats.elapsedLoadCount || 0);
  const currentMonthFutureBookedLoadCount = Number(currentMonthStats.futureBookedLoadCount || 0);
  const currentMonthOpenDriverDays = Number(offTimeAdjustment.currentMonthOpenDriverDays || 0);
  const currentMonthOpenProjectedRevenue = revenuePerAvailableDriverDay * currentMonthOpenDriverDays;
  const currentMonthProjectedRevenue = currentMonthTotalKnownRevenue + currentMonthOpenProjectedRevenue;
  const currentMonthBaselineFutureDriverDays = currentMonthRemainderPeriod
    ? Number(currentMonthRemainderPeriod.baselineDriverDays || 0)
    : 0;
  const currentMonthProjectedRevenueBeforeOffTime = currentMonthTotalKnownRevenue + (revenuePerAvailableDriverDay * currentMonthBaselineFutureDriverDays);
  const currentMonthRemainingProjectedRevenue = currentMonthOpenProjectedRevenue;
  const currentMonthRemainingProjectedRevenueBeforeOffTime = revenuePerAvailableDriverDay * currentMonthBaselineFutureDriverDays;
  const currentMonthIsBasis = monthlyTotalsByNumber[currentMonthNumber] !== undefined && basisMonthNumbers.has(currentMonthNumber);
  const currentPartialMonthRevenue = currentMonthIsBasis ? 0 : currentMonthRevenue;
  const currentPartialMonthLoadCount = currentMonthIsBasis ? 0 : currentMonthLoadCount;
  const basisMonthCount = basisInfo.basisMonths.length;
  const basisActualRevenue = actualRevenueThroughCurrentMonth;
  const basisRevenue = projectionKnownRevenue;
  const basisLoadCount = elapsedRevenueLoads.length + futureBookedLoadCount;
  const remainingProjectionMonthWeight = activeDriverCount > 0
    ? futureOpenDriverDays / activeDriverCount / averageDaysPerMonth
    : 0;
  const ytdGrossRevenue = projectionLoads.reduce((sum, load) => sum + Number(load.GrossRevenue || 0), 0);
  const ytdLoadCount = projectionLoads.length;

  const monthlyTotals = months.map((month) => {
    const monthNumber = Number(month.month);
    const stats = monthStatsByNumber.get(monthNumber) || emptyMonthStats();
    const isCurrentMonth = isCurrentProjectionYear && monthNumber === currentMonthNumber;
    const isBasisMonth = basisMonthNumbers.has(monthNumber);
    const isCompletedBasisMonth = completedMonthNumbers.has(monthNumber);
    const isProratedBasisMonth = Boolean(isCurrentMonth && isBasisMonth && shouldProrateCurrentMonth);
    const projectedBasisRevenue = isCurrentMonth
      ? currentMonthProjectedRevenue
      : stats.revenue;
    const currentMonthBeforeCapacityRevenue = isCurrentMonth
      ? currentMonthProjectedRevenueBeforeOffTime
      : stats.revenue;
    const currentMonthOpenRevenue = isCurrentMonth
      ? currentMonthOpenProjectedRevenue
      : 0;

    return {
      ...month,
      revenue: Number(stats.revenue || 0),
      loadCount: Number(stats.loadCount || 0),
      elapsedRevenue: Number(stats.elapsedRevenue || 0),
      elapsedLoadCount: Number(stats.elapsedLoadCount || 0),
      futureBookedRevenue: Number(stats.futureBookedRevenue || 0),
      futureBookedLoadCount: Number(stats.futureBookedLoadCount || 0),
      basisRevenue: projectedBasisRevenue,
      projectedBasisRevenue,
      currentMonthBeforeCapacityRevenue,
      currentMonthOpenProjectedRevenue: currentMonthOpenRevenue,
      isBasisMonth,
      isCompletedBasisMonth,
      isCurrentMonth,
      isProratedBasisMonth,
      currentMonthElapsedDay: isCurrentMonth ? Number(basisInfo.currentDay || 0) : 0,
      currentMonthDays: isCurrentMonth ? Number(basisInfo.currentMonthDays || 0) : 0,
      currentMonthCompletionRatio: isCurrentMonth ? currentMonthCompletionRatio : 0,
      currentMonthRemainingRatio: isCurrentMonth ? currentMonthRemainingRatio : 0
    };
  });

  function getProjectedAnnualRevenueForDriverCount(driverCount, monthlyRevenuePerDriver = averageMonthlyRevenuePerActiveDriver) {
    const cleanDriverCount = Math.max(0, Number(driverCount || 0));
    const cleanMonthlyRevenuePerDriver = Number(monthlyRevenuePerDriver || 0);
    const cleanRevenuePerDriverDay = averageDaysPerMonth > 0
      ? cleanMonthlyRevenuePerDriver / averageDaysPerMonth
      : 0;

    if (isCurrentProjectionYear) {
      const openDriverDays = futureProjectionPeriods.reduce((sum, period) => (
        sum + getProjectionOpenDriverDaysForDriverCount(period, cleanDriverCount)
      ), 0);

      return projectionKnownRevenue + (cleanRevenuePerDriverDay * openDriverDays);
    }

    if (basisMonthCount >= 12) {
      return actualRevenueThroughCurrentMonth;
    }

    return actualRevenueThroughCurrentMonth + (cleanMonthlyRevenuePerDriver * cleanDriverCount * Math.max(0, 12 - basisMonthCount));
  }

  function getUnadjustedProjectedAnnualRevenueForDriverCount(driverCount, monthlyRevenuePerDriver = averageMonthlyRevenuePerActiveDriver) {
    const cleanDriverCount = Math.max(0, Number(driverCount || 0));
    const cleanMonthlyRevenuePerDriver = Number(monthlyRevenuePerDriver || 0);
    const cleanRevenuePerDriverDay = averageDaysPerMonth > 0
      ? cleanMonthlyRevenuePerDriver / averageDaysPerMonth
      : 0;

    if (isCurrentProjectionYear) {
      const baselineDriverDays = futureProjectionPeriods.reduce((sum, period) => (
        sum + (cleanDriverCount * Number(period.days || 0))
      ), 0);

      return projectionKnownRevenue + (cleanRevenuePerDriverDay * baselineDriverDays);
    }

    if (basisMonthCount >= 12) {
      return actualRevenueThroughCurrentMonth;
    }

    return actualRevenueThroughCurrentMonth + (cleanMonthlyRevenuePerDriver * cleanDriverCount * Math.max(0, 12 - basisMonthCount));
  }
  const grossTruckByKey = new Map((grossReport.trucks || []).map((truck) => [normalizeTruckKey(truck.truck), truck]));
  const elapsedStartDate = formatProjectionDateInput(selectedYearNumber, 1, 1);
  const elapsedEndDate = currentDateInput;
  const futureStartDate = addDaysToDateInput(currentDateInput, 1);
  const futureEndDate = formatProjectionDateInput(selectedYearNumber, 12, 31);
  const elapsedYearDays = isCurrentProjectionYear
    ? getProjectionDateRangeDays(elapsedStartDate, elapsedEndDate).length
    : 0;
  const futureYearDays = isCurrentProjectionYear && futureStartDate <= futureEndDate
    ? getProjectionDateRangeDays(futureStartDate, futureEndDate).length
    : 0;
  const driverPaceFullConfidenceLoads = Number(process.env.REVENUE_PROJECTION_DRIVER_PACE_SAMPLE_LOADS || 25);
  const driverPaceFullConfidenceDays = Number(process.env.REVENUE_PROJECTION_DRIVER_PACE_SAMPLE_DAYS || 90);

  function getProjectionDriverActiveStartDate(roster = {}, fallbackStartDate = elapsedStartDate) {
    const rosterStartDate = normalizeProjectionDateOnly(roster?.startDate || roster?.StartDate || '');

    if (!rosterStartDate) return fallbackStartDate;

    return rosterStartDate > fallbackStartDate ? rosterStartDate : fallbackStartDate;
  }

  function getRevenueProjectionDriverPaceConfidence(loadCount = 0, availableDays = 0) {
    const cleanLoadCount = Math.max(0, Number(loadCount || 0));
    const cleanAvailableDays = Math.max(0, Number(availableDays || 0));
    const loadConfidence = driverPaceFullConfidenceLoads > 0
      ? Math.min(1, cleanLoadCount / driverPaceFullConfidenceLoads)
      : 1;
    const dayConfidence = driverPaceFullConfidenceDays > 0
      ? Math.min(1, cleanAvailableDays / driverPaceFullConfidenceDays)
      : 1;

    if (cleanLoadCount <= 0 || cleanAvailableDays <= 0) {
      return {
        confidence: 0,
        loadConfidence,
        dayConfidence,
        fullConfidenceLoads: driverPaceFullConfidenceLoads,
        fullConfidenceDays: driverPaceFullConfidenceDays,
        isBuildingSample: true
      };
    }

    const confidence = Math.max(0, Math.min(1, loadConfidence, dayConfidence));

    return {
      confidence,
      loadConfidence,
      dayConfidence,
      fullConfidenceLoads: driverPaceFullConfidenceLoads,
      fullConfidenceDays: driverPaceFullConfidenceDays,
      isBuildingSample: confidence < 1
    };
  }

  function getLoadsByTruckMap(loads = []) {
    const map = new Map();

    (loads || []).forEach((load) => {
      const truckKey = normalizeTruckKey(load.Truck || load.truck || '');
      if (!truckKey) return;
      if (!map.has(truckKey)) map.set(truckKey, []);
      map.get(truckKey).push(load);
    });

    return map;
  }

  const elapsedLoadsByTruck = getLoadsByTruckMap(elapsedRevenueLoads);
  const futureLoadsByTruck = getLoadsByTruckMap(futureBookedLoads);

  function getProjectionOffDaySetForTruck(truckKey, startDate, endDate) {
    const dates = new Set();
    const cleanTruckKey = normalizeTruckKey(truckKey);

    if (!cleanTruckKey || !startDate || !endDate || endDate < startDate) return dates;

    (driverTimeOffRows || []).forEach((row) => {
      if (!row || row.isCancelled) return;

      const rowTruckKey = normalizeTruckKey(row.truckNumber || row.TruckNumber || '');
      if (rowTruckKey !== cleanTruckKey) return;

      const rowStart = normalizeEasternDateOnly(row.startDate || row.StartDate);
      const rowEnd = normalizeEasternDateOnly(row.endDate || row.EndDate || rowStart);
      if (!rowStart || !rowEnd) return;

      const overlapStart = rowStart > startDate ? rowStart : startDate;
      const overlapEnd = rowEnd < endDate ? rowEnd : endDate;

      getProjectionDateRangeDays(overlapStart, overlapEnd).forEach((dateValue) => dates.add(dateValue));
    });

    return dates;
  }

  function getProjectionBookedDaySetForTruck(loads = [], startDate, endDate) {
    const dates = new Set();

    if (!startDate || !endDate || endDate < startDate) return dates;

    (loads || []).forEach((load) => {
      const loadStart = load.pickupDateInput;
      if (!loadStart) return;

      const loadEnd = load.deliveryDateInput && load.deliveryDateInput >= loadStart
        ? load.deliveryDateInput
        : loadStart;
      const overlapStart = loadStart > startDate ? loadStart : startDate;
      const overlapEnd = loadEnd < endDate ? loadEnd : endDate;

      getProjectionDateRangeDays(overlapStart, overlapEnd).forEach((dateValue) => dates.add(dateValue));
    });

    return dates;
  }

  const driverRows = activeDrivers.map((roster) => {
    const truckKey = normalizeTruckKey(roster.truck);
    const truckRevenue = grossTruckByKey.get(truckKey) || null;
    const driverElapsedStartDate = isCurrentProjectionYear
      ? getProjectionDriverActiveStartDate(roster, elapsedStartDate)
      : elapsedStartDate;
    const driverFutureStartDate = isCurrentProjectionYear
      ? getProjectionDriverActiveStartDate(roster, futureStartDate)
      : futureStartDate;
    const actualLoadsForDriver = isCurrentProjectionYear
      ? (elapsedLoadsByTruck.get(truckKey) || []).filter((load) => !driverElapsedStartDate || !load.pickupDateInput || load.pickupDateInput >= driverElapsedStartDate)
      : (elapsedLoadsByTruck.get(truckKey) || []);
    const futureLoadsForDriver = isCurrentProjectionYear
      ? (futureLoadsByTruck.get(truckKey) || []).filter((load) => !driverFutureStartDate || !load.pickupDateInput || load.pickupDateInput >= driverFutureStartDate)
      : (futureLoadsByTruck.get(truckKey) || []);
    const actualRevenue = isCurrentProjectionYear
      ? actualLoadsForDriver.reduce((sum, load) => sum + Number(load.GrossRevenue || 0), 0)
      : Number(truckRevenue?.totalGrossRevenue || 0);
    const futureBookedRevenueForDriver = isCurrentProjectionYear
      ? futureLoadsForDriver.reduce((sum, load) => sum + Number(load.GrossRevenue || 0), 0)
      : 0;
    const knownRevenueForDriver = actualRevenue + futureBookedRevenueForDriver;
    const actualLoadCount = isCurrentProjectionYear
      ? actualLoadsForDriver.length
      : Number(truckRevenue?.loadCount || 0);
    const futureBookedLoadCountForDriver = isCurrentProjectionYear
      ? futureLoadsForDriver.length
      : 0;
    const driverElapsedYearDays = isCurrentProjectionYear && driverElapsedStartDate <= elapsedEndDate
      ? getProjectionDateRangeDays(driverElapsedStartDate, elapsedEndDate).length
      : 0;
    const driverFutureYearDays = isCurrentProjectionYear && driverFutureStartDate <= futureEndDate
      ? getProjectionDateRangeDays(driverFutureStartDate, futureEndDate).length
      : 0;
    const elapsedOffDaySet = isCurrentProjectionYear && driverElapsedYearDays > 0
      ? getProjectionOffDaySetForTruck(truckKey, driverElapsedStartDate, elapsedEndDate)
      : new Set();
    const futureOffDaySet = isCurrentProjectionYear && driverFutureYearDays > 0
      ? getProjectionOffDaySetForTruck(truckKey, driverFutureStartDate, futureEndDate)
      : new Set();
    const futureBookedDaySet = isCurrentProjectionYear && driverFutureYearDays > 0
      ? getProjectionBookedDaySetForTruck(futureLoadsForDriver, driverFutureStartDate, futureEndDate)
      : new Set();
    const futureUnavailableDaySet = new Set([
      ...Array.from(futureOffDaySet),
      ...Array.from(futureBookedDaySet)
    ]);
    const elapsedAvailableDriverDaysForDriver = isCurrentProjectionYear
      ? Math.max(0, driverElapsedYearDays - elapsedOffDaySet.size)
      : 0;
    const futureOpenDriverDaysForDriver = isCurrentProjectionYear
      ? Math.max(0, driverFutureYearDays - futureUnavailableDaySet.size)
      : 0;
    const observedRevenuePerAvailableDriverDayForDriver = isCurrentProjectionYear
      ? safeAverage(actualRevenue, elapsedAvailableDriverDaysForDriver)
      : 0;
    const paceConfidence = isCurrentProjectionYear
      ? getRevenueProjectionDriverPaceConfidence(actualLoadCount, elapsedAvailableDriverDaysForDriver)
      : { confidence: 1, loadConfidence: 1, dayConfidence: 1, isBuildingSample: false, fullConfidenceLoads: driverPaceFullConfidenceLoads, fullConfidenceDays: driverPaceFullConfidenceDays };
    const driverPaceConfidence = Number(paceConfidence.confidence || 0);
    const blendedRevenuePerAvailableDriverDayForDriver = isCurrentProjectionYear
      ? ((observedRevenuePerAvailableDriverDayForDriver * driverPaceConfidence) + (revenuePerAvailableDriverDay * (1 - driverPaceConfidence)))
      : 0;
    const revenuePerAvailableDriverDayForDriver = isCurrentProjectionYear
      ? blendedRevenuePerAvailableDriverDayForDriver
      : 0;
    const capacityAverageMonthlyRevenue = isCurrentProjectionYear
      ? revenuePerAvailableDriverDayForDriver * averageDaysPerMonth
      : safeAverage(Number(truckRevenue?.totalGrossRevenue || 0), Math.max(1, basisMonthCount || 12));
    const projectedAnnualRevenueForDriver = isCurrentProjectionYear
      ? knownRevenueForDriver + (revenuePerAvailableDriverDayForDriver * futureOpenDriverDaysForDriver)
      : capacityAverageMonthlyRevenue * 12;

    return {
      truck: roster.truck || truckRevenue?.truck || '',
      operator: getRosterReportDisplayName(roster) || truckRevenue?.operator || 'Unknown Operator',
      rosterStatus: roster.status || '',
      ytdRevenue: actualRevenue,
      actualRevenue,
      actualLoadCount,
      futureBookedRevenue: futureBookedRevenueForDriver,
      futureBookedLoadCount: futureBookedLoadCountForDriver,
      knownRevenue: knownRevenueForDriver,
      basisRevenue: knownRevenueForDriver,
      basisLoadCount: actualLoadCount + futureBookedLoadCountForDriver,
      paceRevenue: actualRevenue,
      paceLoadCount: actualLoadCount,
      paceMonthCount: isCurrentProjectionYear ? 0 : basisMonthCount,
      paceBasisLabel: isCurrentProjectionYear
        ? (paceConfidence.isBuildingSample
            ? `${Math.round(driverPaceConfidence * 100)}% driver sample / ${Math.round((1 - driverPaceConfidence) * 100)}% fleet baseline`
            : 'Driver pace × open driver-days')
        : `${basisInfo.basisMonths.map((month) => month.shortName || month.name).join(' / ')} pace`,
      driverActiveStartDate: driverElapsedStartDate,
      driverFutureStartDate,
      elapsedYearDays: driverElapsedYearDays,
      elapsedAvailableDriverDays: elapsedAvailableDriverDaysForDriver,
      futureOpenDriverDays: futureOpenDriverDaysForDriver,
      futureOffDays: futureOffDaySet.size,
      futureBookedDriverDays: futureBookedDaySet.size,
      futureUnavailableDriverDays: futureUnavailableDaySet.size,
      observedRevenuePerAvailableDriverDay: observedRevenuePerAvailableDriverDayForDriver,
      fleetRevenuePerAvailableDriverDay: revenuePerAvailableDriverDay,
      revenuePerAvailableDriverDay: revenuePerAvailableDriverDayForDriver,
      averageMonthlyRevenue: capacityAverageMonthlyRevenue,
      projectedAnnualRevenue: projectedAnnualRevenueForDriver,
      loadCount: actualLoadCount + futureBookedLoadCountForDriver,
      paceConfidence: driverPaceConfidence,
      paceConfidencePercent: Math.round(driverPaceConfidence * 100),
      paceLoadConfidence: Number(paceConfidence.loadConfidence || 0),
      paceDayConfidence: Number(paceConfidence.dayConfidence || 0),
      paceFullConfidenceLoads: Number(paceConfidence.fullConfidenceLoads || driverPaceFullConfidenceLoads),
      paceFullConfidenceDays: Number(paceConfidence.fullConfidenceDays || driverPaceFullConfidenceDays),
      usesFleetBaselinePace: Boolean(isCurrentProjectionYear && paceConfidence.isBuildingSample),
      paceLabel: isCurrentProjectionYear && paceConfidence.isBuildingSample
        ? 'Building sample'
        : getRevenueProjectionPaceLabel(capacityAverageMonthlyRevenue, averageMonthlyRevenuePerActiveDriver),
      hasNoRevenue: actualRevenue <= 0 && futureBookedRevenueForDriver <= 0,
      hasLimitedPaceHistory: Boolean(isCurrentProjectionYear && paceConfidence.isBuildingSample)
    };
  }).sort((a, b) => b.projectedAnnualRevenue - a.projectedAnnualRevenue || String(a.operator || '').localeCompare(String(b.operator || ''), undefined, { numeric: true }));

  const scenarios = [
    { key: 'conservative', label: 'Conservative', multiplier: 0.9, note: '10% below current per-driver run rate for the remaining year' },
    { key: 'base', label: 'Base Run Rate', multiplier: 1, note: 'Current per-driver run rate for the remaining year' },
    { key: 'stretch', label: 'Stretch', multiplier: 1.1, note: '10% above current per-driver run rate for the remaining year' }
  ].map((scenario) => {
    const scenarioMonthlyPerDriver = averageMonthlyRevenuePerActiveDriver * scenario.multiplier;

    return {
      ...scenario,
      averageMonthlyRevenuePerDriver: scenarioMonthlyPerDriver,
      annualizedRevenuePerDriver: scenarioMonthlyPerDriver * 12,
      projectedAnnualRevenue: getProjectedAnnualRevenueForDriverCount(activeDriverCount, scenarioMonthlyPerDriver)
    };
  });

  const sensitivityDriverCounts = uniqueNonEmpty([
    Math.max(0, activeDriverCount - 1),
    activeDriverCount,
    activeDriverCount + 1,
    activeDriverCount + 2
  ]).map((value) => Number(value)).filter((value) => value > 0);

  const driverCountSensitivity = sensitivityDriverCounts.map((driverCount) => {
    const projected = getProjectedAnnualRevenueForDriverCount(driverCount);

    return {
      driverCount,
      projectedAnnualRevenue: projected,
      differenceFromCurrent: projected - projectedAnnualRevenue,
      remainingYearOnly: isCurrentProjectionYear
    };
  });

  return {
    success: true,
    reportType: 'yearlyRevenueProjection',
    reportLabel: `${year} Yearly Revenue Projection`,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    dataSource: sourceList?.label || 'Bid Listing',
    sourceListId: sourceList?.listId || '',
    year: Number(year),
    anchorDate: 'Pickup Offer Date',
    revenueBasis: grossReport.revenueBasis,
    includedStatuses: grossReport.includedStatuses,
    basisLabel: basisInfo.basisLabel,
    basisIncludesPartialMonth: basisInfo.includesPartialMonth,
    basisIncludesProratedCurrentMonth: basisInfo.includesProratedCurrentMonth,
    summary: {
      activeDriverCount,
      basisMonthCount,
      basisRevenue,
      basisActualRevenue,
      basisLoadCount,
      averageMonthlyRevenue,
      averageMonthlyRevenuePerActiveDriver,
      annualizedRevenuePerActiveDriver,
      projectedAnnualRevenue,
      projectedAnnualRevenueBeforeOffTime,
      projectedRemainingRevenue,
      projectedRemainingRevenueBeforeOffTime,
      offTimeProjectedRevenueReduction,
      ytdGrossRevenue,
      ytdLoadCount,
      completedMonthRevenue,
      completedMonthLoadCount,
      actualRevenueThroughCurrentMonth,
      futureBookedRevenue,
      futureBookedLoadCount,
      projectionKnownRevenue,
      projectionLockedRevenue: projectionKnownRevenue,
      projectedOpenFutureRevenue,
      revenuePerAvailableDriverDay,
      elapsedAvailableDriverDays,
      elapsedBaselineDriverDays,
      futureOpenDriverDays,
      futureBaselineDriverDays,
      currentPartialMonthRevenue,
      currentPartialMonthLoadCount,
      currentMonthRevenue,
      currentMonthFutureBookedRevenue,
      currentMonthFutureBookedLoadCount,
      currentMonthTotalKnownRevenue,
      currentMonthOpenDriverDays,
      currentMonthOpenProjectedRevenue,
      currentMonthProjectedRevenue,
      currentMonthProjectedRevenueBeforeOffTime,
      currentMonthRemainingProjectedRevenue,
      currentMonthRemainingProjectedRevenueBeforeOffTime,
      currentMonthLoadCount,
      currentMonthIsBasis,
      currentMonthElapsedDay: Number(basisInfo.currentDay || 0),
      currentMonthDays: Number(basisInfo.currentMonthDays || 0),
      currentMonthCompletionRatio: Number(basisInfo.currentMonthCompletionRatio || 0),
      currentMonthRemainingRatio,
      remainingFullMonthsAfterCurrent,
      remainingProjectionMonthWeight,
      sensitivityAppliesToRemainingYear: isCurrentProjectionYear,
      currentPartialMonthName: currentMonthMeta?.name || '',
      currentMonthName: currentMonthMeta?.name || ''
    },
    monthlyTotals,
    scenarios,
    driverCountSensitivity,
    offTimeAdjustment: {
      ...offTimeAdjustment,
      projectedAnnualRevenueBeforeOffTime,
      projectedAnnualRevenueAfterOffTime: projectedAnnualRevenue,
      projectedRevenueReduction: offTimeProjectedRevenueReduction,
      currentMonthProjectedRevenueBeforeOffTime,
      currentMonthProjectedRevenueAfterOffTime: currentMonthProjectedRevenue,
      currentMonthProjectedRevenueReduction: Math.max(0, currentMonthProjectedRevenueBeforeOffTime - currentMonthProjectedRevenue)
    },
    driverRows,
    grossRevenueTotals: grossReport.totals
  };
}

function getOrdersDueForSettlementFieldSelect() {
  return [
    'BOLNumber_x0028_Won_x0029_',
    'BidID',
    'Company',
    'Expected_x0020_Delivery_x0020_Da',
    'Pickup_x0020_Offer_x0020_Date',
    'Shipment_x0020_Origin',
    'Shipment_x0020_Destination',
    'Pickup2State',
    'Delivery1State',
    'Truck_x0020_Number',
    'Operator_x002f_Team',
    'TMSName',
    'Status',
    'Processed',
    'FinalSettleSent',
    'Quoted_x0020_Total',
    'FinalBillableTotal',
    'EstimatedDriverPay',
    'LinehaulDriverPay',
    'FuelSurchargeDriverPay',
    'TarpingDriverPay',
    'AdditionalDriverPay',
    'NetPayabletoDriver'
  ].join(',');
}

function getOrdersDueForSettlementItem(item, sourceList) {
  const f = item.fields || {};
  const truck = getChoiceValue(f.Truck_x0020_Number || f['Truck_x0020_Number/Value'] || '');
  const operatorTeam = getChoiceValue(f.Operator_x002f_Team || f['Operator_x002f_Team/Value'] || '');
  const customer = getChoiceValue(f.Company || f['Company/Value'] || '');
  const finalBillableTotal = getNumberValue(f.FinalBillableTotal);
  const quotedTotal = getNumberValue(f.Quoted_x0020_Total);
  const netDriverPay = getNumberValue(f.NetPayabletoDriver);
  const estimatedDriverPay = getNumberValue(f.EstimatedDriverPay);
  const componentDriverPay = [
    f.LinehaulDriverPay,
    f.FuelSurchargeDriverPay,
    f.TarpingDriverPay,
    f.AdditionalDriverPay
  ].reduce((sum, value) => sum + getNumberValue(value), 0);

  return {
    id: item.id || '',
    webUrl: item.webUrl || '',
    SourceListId: sourceList.listId,
    SourceYear: sourceList.year,
    BOL: f.BOLNumber_x0028_Won_x0029_ || '',
    BidID: f.BidID || '',
    Customer: customer || '',
    Operator: f.TMSName || operatorTeam || 'Unknown Operator',
    OperatorTeam: operatorTeam || '',
    Truck: truck || '',
    Status: f.Status || '',
    Processed: f.Processed ?? false,
    IsProcessed: parseBoolean(f.Processed),
    IsSettled: parseBoolean(f.Processed),
    FinalSettleSent: f.FinalSettleSent ?? false,
    PickupDate: f.Pickup_x0020_Offer_x0020_Date || '',
    DeliveryDate: f.Expected_x0020_Delivery_x0020_Da || '',
    PickupDateDisplay: formatShortDate(f.Pickup_x0020_Offer_x0020_Date),
    DeliveryDate: f.Expected_x0020_Delivery_x0020_Da || '',
    DeliveryDateDisplay: formatShortDate(f.Expected_x0020_Delivery_x0020_Da),
    Origin: f.Shipment_x0020_Origin || '',
    Destination: f.Shipment_x0020_Destination || '',
    OriginST: f.Pickup2State || '',
    DestST: f.Delivery1State || '',
    Route: [f.Shipment_x0020_Origin, f.Shipment_x0020_Destination].filter(Boolean).join(' to '),
    BidAmount: finalBillableTotal > 0 ? finalBillableTotal : quotedTotal,
    DriverPay: netDriverPay > 0 ? netDriverPay : (estimatedDriverPay > 0 ? estimatedDriverPay : componentDriverPay)
  };
}

function getDateOnlyComparable(value) {
  if (!value) return '';

  const raw = String(value).trim();
  const dateOnlyMatch = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  if (dateOnlyMatch) return dateOnlyMatch[1];

  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return '';

  return getCachedDateFormatter('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

function sortOrdersDueForSettlementRows(a, b) {
  const deliveryDiff = String(a.DeliveryDate || '').localeCompare(String(b.DeliveryDate || ''));
  if (deliveryDiff !== 0) return deliveryDiff;

  const operatorDiff = String(a.Operator || '').localeCompare(String(b.Operator || ''), undefined, { numeric: true });
  if (operatorDiff !== 0) return operatorDiff;

  return String(a.BOL || '').localeCompare(String(b.BOL || ''), undefined, { numeric: true });
}

function buildOrdersDueForSettlementResponse(items, sourceList, uploadEvidenceSets = {}) {
  const today = formatEasternDate();
  const deliveryEvidenceBols = uploadEvidenceSets?.deliveryEvidenceBols instanceof Set
    ? uploadEvidenceSets.deliveryEvidenceBols
    : new Set();

  const rows = items
    .map((item) => {
      const record = getOrdersDueForSettlementItem(item, sourceList);
      const bolKey = normalizeBolKey(record.BOL);

      return {
        ...record,
        DeliveryFilesLogged: bolKey ? deliveryEvidenceBols.has(bolKey) : false
      };
    })
    .filter((record) => {
      const status = normalizeText(record.Status);
      const delivery = getDateOnlyComparable(record.DeliveryDate);

      return (
        (status === 'won' || status === 'tonu') &&
        !parseBoolean(record.Processed) &&
        !parseBoolean(record.FinalSettleSent) &&
        delivery &&
        delivery <= today &&
        record.DeliveryFilesLogged
      );
    })
    .sort(sortOrdersDueForSettlementRows);

  const totals = getSettlementTotals(rows);

  return {
    success: true,
    reportType: 'ordersDueForSettlement',
    reportLabel: 'Orders Due for Settlement',
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    dataSource: sourceList.label,
    targetDate: today,
    criteria: {
      deliveryDate: 'todayOrEarlier',
      requireDeliveryFilesLogged: true,
      processed: false,
      finalSettleSent: false,
      status: ['Won', 'TONU']
    },
    evidence: {
      uploadDigestRowsScanned: Number(uploadEvidenceSets?.uploadDigestCount || 0)
    },
    count: rows.length,
    totals,
    rows
  };
}



function getPermitGovernanceFieldSelect() {
  return [
    'BOLNumber_x0028_Won_x0029_',
    'BidID',
    'Company',
    'Pickup_x0020_Offer_x0020_Date',
    'Expected_x0020_Delivery_x0020_Da',
    'Shipment_x0020_Origin',
    'Shipment_x0020_Destination',
    'Pickup2State',
    'Delivery1State',
    'Truck_x0020_Number',
    'Operator_x002f_Team',
    'TMSName',
    'Status',
    'PermitsRequested',
    'Permits_x002f_Escort_x0020_Fees_',
    'Freight_x0020_Description',
    'Length',
    'Width',
    'Height'
  ].join(',');
}

const ACTUAL_PERMIT_COST_FIELD_NAMES = Object.freeze([
  'ActualPilotandPermitFees',
  'Actual_x0020_PilotandPermitFees',
  'Actual_x0020_Pilot_x0020_and_x0020_Permit_x0020_Fees',
  'Actual_x0020_Permit_x0020_Cost',
  'ActualPermitCost',
  'Actual_x0020_Permit_x0020_Costs',
  'Permit_x0020_Cost',
  'PermitCost',
  'Permit_x0020_Actual_x0020_Cost',
  'Actual_x0020_Permits_x002f_Escort_x0020_Fees_',
  'Permits_x002f_Escort_x0020_Actual',
  'ActualPermitsEscortFees',
  'PermitActualCost'
]);

async function getPermitReportItems(token, listId) {
  const columns = await getAllQuoteEngineColumns(token, listId);
  const availableNames = new Set(
    columns
      .map((column) => String(column?.name || '').trim())
      .filter(Boolean)
  );
  const selectedFields = [
    ...getPermitGovernanceFieldSelect().split(','),
    ...ACTUAL_PERMIT_COST_FIELD_NAMES.filter((name) => availableNames.has(name))
  ];

  return getAllListItemsWithFields(
    token,
    listId,
    [...new Set(selectedFields)].join(',')
  );
}

function getFirstExistingFieldValue(fields = {}, fieldNames = []) {
  for (const fieldName of fieldNames) {
    if (!Object.prototype.hasOwnProperty.call(fields, fieldName)) continue;

    const value = fields[fieldName];

    if (value !== null && value !== undefined && value !== '') {
      return { value, fieldName };
    }
  }

  return { value: '', fieldName: '' };
}

function getActualPermitCostField(fields = {}) {
  return getFirstExistingFieldValue(fields, ACTUAL_PERMIT_COST_FIELD_NAMES);
}

function formatPermitDimensionValue(value) {
  if (value === null || value === undefined || value === '') return '';

  const number = Number(value);

  if (Number.isFinite(number)) {
    return `${number}"`;
  }

  return String(value).trim();
}

function getPermitDimensionsDisplay(fields = {}) {
  const length = formatPermitDimensionValue(fields.Length);
  const width = formatPermitDimensionValue(fields.Width);
  const height = formatPermitDimensionValue(fields.Height);

  return [length, width, height].filter(Boolean).join(' × ');
}

function getPermitFolderNameCandidates(bol, operatorTeam) {
  const cleanBol = String(bol || '').trim();
  const cleanOperator = String(operatorTeam || '').trim();
  const bolWithoutPrefix = cleanBol ? cleanBol.replace(/^[A-Za-z]/, '') : '';

  return [
    cleanBol && cleanOperator ? `${cleanBol} (${cleanOperator})` : '',
    bolWithoutPrefix && cleanOperator ? `${bolWithoutPrefix} (${cleanOperator})` : ''
  ].filter(Boolean).filter((value, index, array) => array.indexOf(value) === index);
}

function findPermitFolderMatch(rootItems = [], bol, operatorTeam) {
  const folders = (rootItems || []).filter((item) => item.folder);
  const candidates = getPermitFolderNameCandidates(bol, operatorTeam);
  const normalizedCandidates = candidates.map((candidate) => normalizeSearchValue(candidate));

  for (const candidate of candidates) {
    const exact = folders.find((item) => item.name === candidate);
    if (exact) return { item: exact, matchedFolderName: candidate, matchStrategy: 'exact-name' };
  }

  for (const candidateKey of normalizedCandidates) {
    const normalized = folders.find((item) => normalizeSearchValue(item.name) === candidateKey);
    if (normalized) return { item: normalized, matchedFolderName: normalized.name, matchStrategy: 'normalized-name' };
  }

  const cleanBol = String(bol || '').trim();
  const cleanBolKey = normalizeSearchValue(cleanBol);
  const bolWithoutPrefix = cleanBol ? cleanBol.replace(/^[A-Za-z]/, '') : '';
  const legacyBolKey = normalizeSearchValue(bolWithoutPrefix);
  const bolPrefixMatches = folders.filter((item) => {
    const folderName = normalizeSearchValue(item.name);
    return (
      (cleanBolKey && folderName.startsWith(cleanBolKey)) ||
      (legacyBolKey && folderName.startsWith(legacyBolKey))
    );
  });

  if (bolPrefixMatches.length === 1) {
    return {
      item: bolPrefixMatches[0],
      matchedFolderName: bolPrefixMatches[0].name,
      matchStrategy: 'bol-prefix-fallback'
    };
  }

  return null;
}

function getPermitGovernanceReportItem(item, sourceList, permitRootItems = []) {
  const f = item.fields || {};
  const truck = getChoiceValue(f.Truck_x0020_Number || f['Truck_x0020_Number/Value'] || '');
  const operatorTeam = getChoiceValue(f.Operator_x002f_Team || f['Operator_x002f_Team/Value'] || '');
  const customer = getChoiceValue(f.Company || f['Company/Value'] || '');
  const permitFolder = findPermitFolderMatch(permitRootItems, f.BOLNumber_x0028_Won_x0029_, operatorTeam);
  const actualPermitCost = getActualPermitCostField(f);

  return {
    id: item.id || '',
    webUrl: item.webUrl || '',
    SourceListId: sourceList.listId,
    SourceYear: sourceList.year,
    BOL: f.BOLNumber_x0028_Won_x0029_ || '',
    BidID: f.BidID || '',
    Customer: customer || '',
    Operator: f.TMSName || operatorTeam || 'Unknown Operator',
    OperatorTeam: operatorTeam || '',
    Truck: truck || '',
    Status: f.Status || '',
    PickupDate: f.Pickup_x0020_Offer_x0020_Date || '',
    DeliveryDate: f.Expected_x0020_Delivery_x0020_Da || '',
    PickupDateDisplay: formatShortDate(f.Pickup_x0020_Offer_x0020_Date),
    DeliveryDate: f.Expected_x0020_Delivery_x0020_Da || '',
    DeliveryDateDisplay: formatShortDate(f.Expected_x0020_Delivery_x0020_Da),
    Origin: f.Shipment_x0020_Origin || '',
    Destination: f.Shipment_x0020_Destination || '',
    OriginST: f.Pickup2State || '',
    DestST: f.Delivery1State || '',
    Route: [f.Shipment_x0020_Origin, f.Shipment_x0020_Destination].filter(Boolean).join(' to '),
    FreightDescription: f.Freight_x0020_Description || '',
    Length: f.Length || '',
    Width: f.Width || '',
    Height: f.Height || '',
    DimensionsDisplay: getPermitDimensionsDisplay(f),
    PermitEstimate: getNumberValue(f.Permits_x002f_Escort_x0020_Fees_),
    ActualPermitCost: actualPermitCost.fieldName ? getNumberValue(actualPermitCost.value) : null,
    ActualPermitCostRaw: actualPermitCost.value || '',
    ActualPermitCostField: actualPermitCost.fieldName || '',
    HasActualPermitCost: Boolean(actualPermitCost.fieldName),
    PermitsRequested: parseBoolean(f.PermitsRequested),
    PermitFolderFound: Boolean(permitFolder?.item),
    PermitFolderName: permitFolder?.item?.name || '',
    PermitFolderWebUrl: permitFolder?.item?.webUrl || '',
    PermitFolderId: permitFolder?.item?.id || '',
    PermitFolderLastModified: permitFolder?.item?.lastModifiedDateTime || '',
    PermitFolderMatchedName: permitFolder?.matchedFolderName || '',
    PermitFolderMatchStrategy: permitFolder?.matchStrategy || '',
    PermitFolderFileCount: null,
    PermitFolderItemCount: null,
    PermitFolderAuditError: ''
  };
}

function isPermitGovernanceOperationalRow(record, today) {
  const delivery = getDateOnlyComparable(record.DeliveryDate);
  const status = normalizeText(record.Status);

  return (
    status === 'won' &&
    Boolean(record.BOL) &&
    delivery && delivery >= today
  );
}

function isPermitGovernanceHistoricalRow(record, today) {
  const delivery = getDateOnlyComparable(record.DeliveryDate);
  const status = normalizeText(record.Status);

  return (
    status === 'won' &&
    Boolean(record.BOL) &&
    record.PermitsRequested &&
    delivery &&
    delivery < today
  );
}

function sortPermitGovernanceHistoryRows(a, b) {
  const deliveryDiff = String(b.DeliveryDate || '').localeCompare(String(a.DeliveryDate || ''));
  if (deliveryDiff !== 0) return deliveryDiff;

  const pickupDiff = String(b.PickupDate || '').localeCompare(String(a.PickupDate || ''));
  if (pickupDiff !== 0) return pickupDiff;

  return String(a.BOL || '').localeCompare(String(b.BOL || ''), undefined, { numeric: true });
}

function getPermitGovernanceRowKey(row) {
  return [row.SourceListId || '', row.id || '', row.BOL || '', row.BidID || '']
    .map((value) => String(value || '').trim().toLowerCase())
    .join('|');
}

function getUniquePermitGovernanceRows(sectionRows = []) {
  const seen = new Set();
  const rows = [];

  sectionRows.forEach((row) => {
    const key = getPermitGovernanceRowKey(row);
    if (seen.has(key)) return;

    seen.add(key);
    rows.push(row);
  });

  return rows.sort(sortPermitGovernanceRows);
}

function sortPermitGovernanceRows(a, b) {
  const pickupDiff = String(a.PickupDate || '').localeCompare(String(b.PickupDate || ''));
  if (pickupDiff !== 0) return pickupDiff;

  const deliveryDiff = String(a.DeliveryDate || '').localeCompare(String(b.DeliveryDate || ''));
  if (deliveryDiff !== 0) return deliveryDiff;

  const operatorDiff = String(a.Operator || '').localeCompare(String(b.Operator || ''), undefined, { numeric: true });
  if (operatorDiff !== 0) return operatorDiff;

  return String(a.BOL || '').localeCompare(String(b.BOL || ''), undefined, { numeric: true });
}

async function addPermitFolderAuditCounts(token, rows) {
  const foldersToAudit = Array.from(
    new Map(
      rows
        .filter((row) => row.PermitFolderId)
        .map((row) => [row.PermitFolderId, row])
    ).values()
  );

  const auditResults = new Array(foldersToAudit.length);
  let nextFolderIndex = 0;
  const auditWorker = async () => {
    while (nextFolderIndex < foldersToAudit.length) {
      const index = nextFolderIndex;
      nextFolderIndex += 1;
      const row = foldersToAudit[index];

      try {
        const children = await getAllChildrenFromFolder(
          token,
          process.env.DISPATCH_ONEDRIVE_ID,
          row.PermitFolderId
        );

        auditResults[index] = {
          status: 'fulfilled',
          value: {
            folderId: row.PermitFolderId,
            fileCount: children.filter((child) => child.file).length,
            itemCount: children.length
          }
        };
      } catch (error) {
        auditResults[index] = { status: 'rejected', reason: error };
      }
    }
  };
  const workerCount = Math.min(PERMIT_FOLDER_AUDIT_CONCURRENCY, foldersToAudit.length);
  await Promise.all(
    Array.from({ length: workerCount }, () => auditWorker())
  );

  const auditByFolderId = new Map();

  auditResults.forEach((result, index) => {
    const row = foldersToAudit[index];
    if (!row?.PermitFolderId) return;

    if (result.status === 'fulfilled') {
      auditByFolderId.set(row.PermitFolderId, result.value);
    } else {
      auditByFolderId.set(row.PermitFolderId, {
        folderId: row.PermitFolderId,
        fileCount: null,
        itemCount: null,
        error: result.reason?.message || 'Unable to audit permit folder contents.'
      });
    }
  });

  return rows.map((row) => {
    if (!row.PermitFolderId) return row;

    const audit = auditByFolderId.get(row.PermitFolderId);
    if (!audit) return row;

    return {
      ...row,
      PermitFolderFileCount: audit.fileCount,
      PermitFolderItemCount: audit.itemCount,
      PermitFolderAuditError: audit.error || ''
    };
  });
}

async function buildPermitGovernanceResponse(items, sourceList, options = {}) {
  const today = formatEasternDate();
  const includeFolderAudit = options.includeFolderAudit !== false;
  const warnings = [];
  let permitRootItems = [];
  let permitRootLoaded = false;

  if (process.env.DISPATCH_ONEDRIVE_ID && process.env.PERMIT_REQUESTS_FOLDER_ID && options.token) {
    try {
      permitRootItems = await getAllChildrenFromFolder(
        options.token,
        process.env.DISPATCH_ONEDRIVE_ID,
        process.env.PERMIT_REQUESTS_FOLDER_ID
      );
      permitRootLoaded = true;
    } catch (error) {
      warnings.push(error.message || 'Permit root folder could not be loaded.');
    }
  } else if (includeFolderAudit) {
    warnings.push('Permit folder environment variables are not configured, so permit folder links and file counts could not be checked.');
  }

  const allReportRows = items
    .map((item) => getPermitGovernanceReportItem(item, sourceList, permitRootItems));

  let operationalRows = allReportRows
    .filter((record) => isPermitGovernanceOperationalRow(record, today))
    .sort(sortPermitGovernanceRows);

  let historicalPermittedLoads = allReportRows
    .filter((record) => isPermitGovernanceHistoricalRow(record, today))
    .sort(sortPermitGovernanceHistoryRows);

  if (includeFolderAudit && options.token && permitRootLoaded) {
    operationalRows = await addPermitFolderAuditCounts(options.token, operationalRows);
    historicalPermittedLoads = await addPermitFolderAuditCounts(options.token, historicalPermittedLoads);
  }

  const currentlyPermitted = operationalRows.filter((row) => row.PermitsRequested);
  const ordersNeedingPermits = operationalRows.filter((row) => row.PermitEstimate > 0 && !row.PermitsRequested);
  const permitFolderNeedsDocs = includeFolderAudit && permitRootLoaded
    ? operationalRows.filter((row) => {
        if (!row.PermitsRequested) return false;
        if (!row.PermitFolderFound) return true;
        if (row.PermitFolderAuditError) return true;
        if (row.PermitFolderFileCount === null || row.PermitFolderFileCount === undefined) return false;
        return Number(row.PermitFolderFileCount) <= 1;
      })
    : [];
  const rows = getUniquePermitGovernanceRows([
    ...currentlyPermitted,
    ...ordersNeedingPermits,
    ...permitFolderNeedsDocs
  ]);

  return {
    success: true,
    reportType: 'permitGovernance',
    reportLabel: 'Permit Governance',
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    dataSource: sourceList.label,
    targetDate: today,
    count: rows.length,
    alertCount: ordersNeedingPermits.length,
    counts: {
      currentlyPermitted: currentlyPermitted.length,
      ordersNeedingPermits: ordersNeedingPermits.length,
      permitFolderNeedsDocs: permitFolderNeedsDocs.length,
      historicalPermittedLoads: historicalPermittedLoads.length,
      totalOperationalRows: operationalRows.length,
      totalPermitGovernanceRows: rows.length
    },
    warnings,
    sections: {
      currentlyPermitted,
      ordersNeedingPermits,
      permitFolderNeedsDocs,
      historicalPermittedLoads
    },
    rows
  };
}

function getPermitCostVarianceStatus(variance) {
  if (variance === null || variance === undefined) return 'awaitingActual';
  if (Math.abs(variance) < 0.005) return 'onEstimate';
  return variance > 0 ? 'overEstimate' : 'underEstimate';
}

function buildPermitCostVarianceResponse(items, sourceList) {
  const estimatedLoads = items
    .map((item) => getPermitGovernanceReportItem(item, sourceList))
    .filter((row) => (
      row.PermitEstimate > 0 &&
      ['won', 'tonu'].includes(normalizeText(row.Status))
    ))
    .map((row) => {
      const variance = row.HasActualPermitCost
        ? row.ActualPermitCost - row.PermitEstimate
        : null;

      return {
        ...row,
        PermitVariance: variance,
        PermitVarianceAbsolute: variance === null ? null : Math.abs(variance),
        PermitVariancePercent: variance === null ? null : (variance / row.PermitEstimate) * 100,
        PermitVarianceStatus: getPermitCostVarianceStatus(variance)
      };
    })
    .sort((a, b) => {
      if (a.HasActualPermitCost !== b.HasActualPermitCost) return a.HasActualPermitCost ? -1 : 1;
      const varianceDiff = Number(b.PermitVarianceAbsolute || 0) - Number(a.PermitVarianceAbsolute || 0);
      if (varianceDiff !== 0) return varianceDiff;
      const deliveryDiff = String(b.DeliveryDate || '').localeCompare(String(a.DeliveryDate || ''));
      if (deliveryDiff !== 0) return deliveryDiff;
      return String(a.BOL || a.BidID || '').localeCompare(String(b.BOL || b.BidID || ''), undefined, { numeric: true });
    });

  const comparedRows = estimatedLoads.filter((row) => row.HasActualPermitCost);
  const estimatedCompared = comparedRows.reduce((sum, row) => sum + row.PermitEstimate, 0);
  const actualTotal = comparedRows.reduce((sum, row) => sum + row.ActualPermitCost, 0);
  const netVariance = actualTotal - estimatedCompared;

  return {
    success: true,
    reportType: 'permitCostVariance',
    reportLabel: 'Permit Cost Variance',
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    dataSource: sourceList.label,
    criteria: {
      statuses: ['Won', 'TONU'],
      permitEstimate: 'greaterThanZero',
      varianceFormula: 'actualMinusEstimate'
    },
    count: estimatedLoads.length,
    counts: {
      estimatedLoads: estimatedLoads.length,
      comparedLoads: comparedRows.length,
      awaitingActual: estimatedLoads.length - comparedRows.length,
      overEstimate: comparedRows.filter((row) => row.PermitVarianceStatus === 'overEstimate').length,
      underEstimate: comparedRows.filter((row) => row.PermitVarianceStatus === 'underEstimate').length,
      onEstimate: comparedRows.filter((row) => row.PermitVarianceStatus === 'onEstimate').length
    },
    totals: {
      estimatedAll: estimatedLoads.reduce((sum, row) => sum + row.PermitEstimate, 0),
      estimatedCompared,
      actual: actualTotal,
      variance: netVariance,
      variancePercent: estimatedCompared > 0 ? (netVariance / estimatedCompared) * 100 : null,
      averageAbsoluteVariance: comparedRows.length
        ? comparedRows.reduce((sum, row) => sum + row.PermitVarianceAbsolute, 0) / comparedRows.length
        : null
    },
    rows: estimatedLoads
  };
}

function getReportActionAlertFieldSelect() {
  return Array.from(new Set([
    ...getOrdersDueForSettlementFieldSelect().split(','),
    ...getWonNotRegisteredFieldSelect().split(','),
    ...getPermitGovernanceFieldSelect().split(',')
  ])).join(',');
}

async function buildReportActionAlertsResponse(items, sourceList, options = {}) {
  const ordersDueSettlement = buildOrdersDueForSettlementResponse(items, sourceList, options.uploadEvidenceSets);
  const wonNotRegistered = buildWonNotRegisteredResponse(items, sourceList);
  // Dashboard needs only this count; retain the full report for its drilldown.
  const today = formatEasternDate();
  let permitAlertCount = 0;
  for (const item of items) {
    const fields = item.fields || {};
    const record = {
      BOL: fields.BOLNumber_x0028_Won_x0029_ || '',
      Status: fields.Status || '',
      DeliveryDate: fields.Expected_x0020_Delivery_x0020_Da || '',
      PermitEstimate: getNumberValue(fields.Permits_x002f_Escort_x0020_Fees_),
      PermitsRequested: parseBoolean(fields.PermitsRequested)
    };
    if (isPermitGovernanceOperationalRow(record, today) && record.PermitEstimate > 0 && !record.PermitsRequested) permitAlertCount++;
  }

  const alerts = {
    ordersDueSettlement: {
      reportKey: 'ordersDueSettlement',
      reportLabel: ordersDueSettlement.reportLabel,
      count: ordersDueSettlement.count,
      hasAlert: ordersDueSettlement.count > 0,
      report: ordersDueSettlement
    },
    wonNotRegistered: {
      reportKey: 'wonNotRegistered',
      reportLabel: wonNotRegistered.reportLabel,
      count: wonNotRegistered.count,
      hasAlert: wonNotRegistered.count > 0,
      report: wonNotRegistered
    },
    permitGovernance: {
      reportKey: 'permitGovernance',
      reportLabel: 'Permit Governance',
      count: permitAlertCount,
      hasAlert: permitAlertCount > 0
    }
  };

  return {
    success: true,
    reportType: 'reportActionAlerts',
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    dataSource: sourceList.label,
    totalAlerts: alerts.ordersDueSettlement.count + alerts.wonNotRegistered.count + alerts.permitGovernance.count,
    alerts
  };
}






function getDriverPositionFieldSelect() {
  return [
    'EquipmentID',
    'DriverID',
    'DriverID2',
    'Latitude',
    'Longitude',
    'PositionTimeUTC',
    'EventTimeUTC',
    'Speed',
    'Heading',
    'Odometer',
    'IgnitionStatus',
    'TripStatus',
    'PositionType',
    'MessageType',
    'LastTransactionID',
    'LastUpdatedUTC',
    'RosterMatched',
    'RosterMatchName',
    'ActiveInRoster',
    'CurrentCityState',
    'LastTransform'
  ].join(',');
}

function getIgnitionStatusLabel(value) {
  const normalized = String(value ?? '').trim();

  if (normalized === '1') return 'On';
  if (normalized === '2') return 'Off';

  return normalized || '-';
}

function getTripStatusLabel(value) {
  const normalized = String(value ?? '').trim().toUpperCase();

  if (normalized === 'I') return 'In Trip';
  if (normalized === 'O') return 'Out of Trip';

  return normalized || '-';
}

function getPositionAgeMinutes(value) {
  if (!value) return null;

  const date = new Date(value);
  const time = date.getTime();

  if (Number.isNaN(time)) return null;

  return Math.max(0, Math.round((Date.now() - time) / 60000));
}


function getDriverRosterFieldSelect() {
  return [
    'Operator_x002f_TeamName',
    'PIN',
    'Trucks',
    'TMSName',
    'CellPhone1',
    'CellPhone2',
    'DriverType',
    'Status',
    'TrailerType',
    'BOLLetterPrefix',
    'SoloorTeam',
    'EmailAddress1',
    'EmailAddress2',
    'RegisteredWeight',
    'TractorPlate',
    'TractorYear',
    'TractorVIN',
    'TrailerUnitNumber',
    'TrailerLength',
    'TrailerPlate',
    'TrailerRegisteredState',
    'TrailerYear',
    'TrailerMake',
    'TrailerVIN',
    'SteerAxleWeight',
    'Spacing1to2',
    'Spacing2to3',
    'Spacing3to4',
    'Spacing4to5',
    'OverallLength',
    'LowestDeckHeight',
    'TractorOwner',
    'TrailerOwner',
    'TractorAxles',
    'TractorMake',
    'TractorRegisteredState',
    'TrailerAxles',
    'EmptyWeight',
    'StartDate',
    'TermDate',
    'OrdersTaggedforInactive'
  ].join(',');
}

function cleanPhoneText(value) {
  return String(value || '').replace(/\s+/g, '').trim();
}

function cleanRosterText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function normalizeTruckKey(value) {
  const cleaned = String(value || '').trim().toUpperCase();

  if (!cleaned) return '';

  if (/^0*\d+$/.test(cleaned)) {
    return cleaned.replace(/^0+(?=\d)/, '').padStart(4, '0');
  }

  return cleaned.replace(/[^A-Z0-9]+/g, '');
}

function cleanDriverRosterItem(item) {
  const f = item.fields || {};

  return {
    id: item.id || '',
    webUrl: item.webUrl || '',

    operatorTeamName: cleanRosterText(f.Operator_x002f_TeamName),
    pin: cleanRosterText(f.PIN),
    truck: cleanRosterText(f.Trucks),
    tmsName: cleanRosterText(f.TMSName),
    cellPhone1: cleanPhoneText(f.CellPhone1),
    cellPhone2: cleanPhoneText(f.CellPhone2),
    emailAddress1: cleanRosterText(f.EmailAddress1),
    emailAddress2: cleanRosterText(f.EmailAddress2),

    driverType: cleanRosterText(f.DriverType),
    status: cleanRosterText(f.Status),
    trailerType: cleanRosterText(f.TrailerType),
    bolLetterPrefix: cleanRosterText(f.BOLLetterPrefix),
    soloOrTeam: cleanRosterText(f.SoloorTeam),
    registeredWeight: f.RegisteredWeight ?? '',
    startDate: f.StartDate || '',
    termDate: f.TermDate || '',
    ordersTaggedForInactive: f.OrdersTaggedforInactive ?? false,

    tractorPlate: cleanRosterText(f.TractorPlate),
    tractorYear: cleanRosterText(f.TractorYear),
    tractorMake: cleanRosterText(f.TractorMake),
    tractorVin: cleanRosterText(f.TractorVIN),
    tractorOwner: cleanRosterText(f.TractorOwner),
    tractorAxles: f.TractorAxles ?? '',
    tractorRegisteredState: cleanRosterText(f.TractorRegisteredState),

    trailerUnitNumber: cleanRosterText(f.TrailerUnitNumber),
    trailerLength: cleanRosterText(f.TrailerLength),
    trailerPlate: cleanRosterText(f.TrailerPlate),
    trailerRegisteredState: cleanRosterText(f.TrailerRegisteredState),
    trailerYear: f.TrailerYear ?? '',
    trailerMake: cleanRosterText(f.TrailerMake),
    trailerVin: cleanRosterText(f.TrailerVIN),
    trailerOwner: cleanRosterText(f.TrailerOwner),
    trailerAxles: f.TrailerAxles ?? '',

    emptyWeight: f.EmptyWeight ?? '',
    steerAxleWeight: f.SteerAxleWeight ?? '',
    spacing1to2: f.Spacing1to2 ?? '',
    spacing2to3: f.Spacing2to3 ?? '',
    spacing3to4: f.Spacing3to4 ?? '',
    spacing4to5: f.Spacing4to5 ?? '',
    overallLength: f.OverallLength ?? '',
    lowestDeckHeight: f.LowestDeckHeight ?? ''
  };
}

async function getDriverRosterItems(token) {
  const driverRosterListId = process.env.DRIVER_ROSTER_LIST_ID;

  if (!driverRosterListId) {
    throw new Error('DRIVER_ROSTER_LIST_ID is not configured on the server.');
  }

  const items = await getAllListItemsWithFields(
    token,
    driverRosterListId,
    getDriverRosterFieldSelect()
  );

  return items.map(cleanDriverRosterItem);
}

async function getDriverPositionItems(token, listId) {
  return getAllListItemsWithFields(token, listId, getDriverPositionFieldSelect());
}

function getDriverRosterSiteId() {
  return process.env.DRIVER_ROSTER_SITE_ID || process.env.SITE_ID || '';
}

function assertDriverRosterConfig() {
  const siteId = getDriverRosterSiteId();
  const listId = process.env.DRIVER_ROSTER_LIST_ID || '';
  const missing = [];

  if (!siteId) missing.push('DRIVER_ROSTER_SITE_ID or SITE_ID');
  if (!listId) missing.push('DRIVER_ROSTER_LIST_ID');

  if (missing.length) {
    const error = new Error(`Driver Roster Graph configuration is missing: ${missing.join(', ')}.`);
    error.statusCode = 500;
    throw error;
  }

  return { siteId, listId };
}

const DRIVER_ROSTER_UNIT_MAX_LENGTH = 17;
const DRIVER_FUNCTION_OPTIONS = Object.freeze(['Solo', 'Team', 'Absentee - Solo', 'Absentee - Team']);
const DRIVER_FUNCTION_BY_KEY = new Map(DRIVER_FUNCTION_OPTIONS.map((value) => [value.toLowerCase(), value]));

function cleanDriverRosterDraftText(value) {
  return value == null ? '' : String(value).replace(/\s+/g, ' ').trim();
}

function limitDriverRosterUnitText(value) {
  return cleanDriverRosterDraftText(value).slice(0, DRIVER_ROSTER_UNIT_MAX_LENGTH);
}

function getDefaultTrailerUnitNumberForTruck(truck = '') {
  const cleanTruck = limitDriverRosterUnitText(truck);
  if (!cleanTruck) return '';

  const baseTruck = cleanTruck.length >= DRIVER_ROSTER_UNIT_MAX_LENGTH
    ? cleanTruck.slice(0, DRIVER_ROSTER_UNIT_MAX_LENGTH - 1)
    : cleanTruck;

  return `${baseTruck}A`.slice(0, DRIVER_ROSTER_UNIT_MAX_LENGTH);
}

function normalizeDriverRosterDriverType(value = '') {
  const cleanValue = cleanDriverRosterDraftText(value);
  if (cleanValue.toLowerCase() === 'percentage') return '%';
  return cleanValue;
}

function normalizeDriverFunction(value = '', fallback = '') {
  const cleanValue = cleanDriverRosterDraftText(value) || cleanDriverRosterDraftText(fallback);
  const normalized = DRIVER_FUNCTION_BY_KEY.get(cleanValue.toLowerCase());

  if (!normalized) {
    const error = new Error(`Function must be one of: ${DRIVER_FUNCTION_OPTIONS.join(', ')}.`);
    error.statusCode = 400;
    throw error;
  }

  return normalized;
}

function getDriverRosterDraftValue(body = {}, ...keys) {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(body, key)) return body[key];
  }

  return '';
}

function getDriverRosterDraftText(body = {}, ...keys) {
  return cleanDriverRosterDraftText(getDriverRosterDraftValue(body, ...keys));
}

function getDriverRosterDraftDate(body = {}, ...keys) {
  const value = getDriverRosterDraftText(body, ...keys);
  return isValidDateInput(value) ? value : null;
}

function getDriverRosterDraftNumber(body = {}, fieldLabel, ...keys) {
  const value = getDriverRosterDraftText(body, ...keys);
  if (!value) return null;

  const normalized = value.replace(/,/g, '');
  const number = Number(normalized);

  if (!Number.isFinite(number)) {
    const error = new Error(`${fieldLabel} must be a number.`);
    error.statusCode = 400;
    throw error;
  }

  return number;
}

function setRosterTextField(fields, fieldName, value) {
  const clean = cleanDriverRosterDraftText(value);
  if (clean) fields[fieldName] = clean;
}

function setRosterNumberField(fields, fieldName, value) {
  if (value !== null && value !== undefined && value !== '') fields[fieldName] = value;
}

function buildDriverRosterFieldsFromRecruitingCandidate(candidate = {}, body = {}) {
  const candidateDisplayName = cleanDriverRosterDraftText(candidate.displayName || [candidate.firstName, candidate.lastName].filter(Boolean).join(' '));
  const candidateTitle = cleanDriverRosterDraftText(candidate.title || candidateDisplayName);
  const tmsName = getDriverRosterDraftText(body, 'tmsName', 'TMSName') || candidateDisplayName || candidateTitle;
  const operatorTeamName = getDriverRosterDraftText(body, 'operatorTeamName', 'OperatorTeamName', 'operator_x002f_teamName') || candidateTitle || tmsName;
  const truck = limitDriverRosterUnitText(getDriverRosterDraftValue(body, 'truck', 'Trucks', 'truckNumber'));

  if (!truck) {
    const error = new Error('Truck number is required before creating a Driver Roster record.');
    error.statusCode = 400;
    throw error;
  }

  if (!tmsName && !operatorTeamName) {
    const error = new Error('TMS Name or Operator / Team Name is required before creating a Driver Roster record.');
    error.statusCode = 400;
    throw error;
  }

  const fields = {
    Title: operatorTeamName || tmsName,
    Operator_x002f_TeamName: operatorTeamName || tmsName,
    TMSName: tmsName || operatorTeamName,
    Trucks: truck,
    Status: getDriverRosterDraftText(body, 'status', 'Status') || 'Active',
    StartDate: getDriverRosterDraftDate(body, 'startDate', 'StartDate') || formatEasternDate(),
    OrdersTaggedforInactive: false
  };

  setRosterTextField(fields, 'PIN', getDriverRosterDraftText(body, 'pin', 'PIN'));
  setRosterTextField(fields, 'CellPhone1', getDriverRosterDraftText(body, 'cellPhone1', 'CellPhone1') || candidate.primaryPhone);
  setRosterTextField(fields, 'CellPhone2', getDriverRosterDraftText(body, 'cellPhone2', 'CellPhone2') || candidate.secondaryPhone);
  setRosterTextField(fields, 'EmailAddress1', getDriverRosterDraftText(body, 'emailAddress1', 'EmailAddress1') || candidate.email);
  setRosterTextField(fields, 'EmailAddress2', getDriverRosterDraftText(body, 'emailAddress2', 'EmailAddress2'));
  const driverType = normalizeDriverRosterDriverType(getDriverRosterDraftText(body, 'driverType', 'DriverType') || candidate.relationshipType);
  if (!['%', 'Salaried', 'Per Mile Solo', 'Per Mile Team'].includes(driverType)) {
    throw driverRosterEditError('Select a Driver Type: %, Salaried, Per Mile Solo, or Per Mile Team.');
  }
  fields.DriverType = driverType;
  fields.SoloorTeam = normalizeDriverFunction(
    getDriverRosterDraftText(body, 'soloOrTeam', 'SoloorTeam') || candidate.type
  );
  setRosterTextField(fields, 'BOLLetterPrefix', getDriverRosterDraftText(body, 'bolLetterPrefix', 'BOLLetterPrefix').toUpperCase());
  setRosterTextField(fields, 'TrailerType', getDriverRosterDraftText(body, 'trailerType', 'TrailerType'));

  setRosterTextField(fields, 'TractorPlate', getDriverRosterDraftText(body, 'tractorPlate', 'TractorPlate').toUpperCase());
  setRosterTextField(fields, 'TractorYear', getDriverRosterDraftText(body, 'tractorYear', 'TractorYear'));
  setRosterTextField(fields, 'TractorMake', getDriverRosterDraftText(body, 'tractorMake', 'TractorMake'));
  setRosterTextField(fields, 'TractorVIN', getDriverRosterDraftText(body, 'tractorVin', 'TractorVIN').toUpperCase());
  setRosterTextField(fields, 'TractorOwner', getDriverRosterDraftText(body, 'tractorOwner', 'TractorOwner'));
  setRosterTextField(fields, 'TractorRegisteredState', getDriverRosterDraftText(body, 'tractorRegisteredState', 'TractorRegisteredState').toUpperCase());

  setRosterTextField(fields, 'TrailerUnitNumber', getDefaultTrailerUnitNumberForTruck(fields.Trucks));
  setRosterTextField(fields, 'TrailerLength', getDriverRosterDraftText(body, 'trailerLength', 'TrailerLength'));
  setRosterTextField(fields, 'TrailerPlate', getDriverRosterDraftText(body, 'trailerPlate', 'TrailerPlate').toUpperCase());
  setRosterTextField(fields, 'TrailerRegisteredState', getDriverRosterDraftText(body, 'trailerRegisteredState', 'TrailerRegisteredState').toUpperCase());
  setRosterTextField(fields, 'TrailerMake', getDriverRosterDraftText(body, 'trailerMake', 'TrailerMake'));
  setRosterTextField(fields, 'TrailerVIN', getDriverRosterDraftText(body, 'trailerVin', 'TrailerVIN').toUpperCase());
  setRosterTextField(fields, 'TrailerOwner', getDriverRosterDraftText(body, 'trailerOwner', 'TrailerOwner'));

  setRosterNumberField(fields, 'RegisteredWeight', getDriverRosterDraftNumber(body, 'Registered weight', 'registeredWeight', 'RegisteredWeight'));
  setRosterNumberField(fields, 'TractorAxles', getDriverRosterDraftNumber(body, 'Tractor axles', 'tractorAxles', 'TractorAxles'));
  setRosterNumberField(fields, 'TrailerYear', getDriverRosterDraftNumber(body, 'Trailer year', 'trailerYear', 'TrailerYear'));
  setRosterNumberField(fields, 'TrailerAxles', getDriverRosterDraftNumber(body, 'Trailer axles', 'trailerAxles', 'TrailerAxles'));
  setRosterNumberField(fields, 'EmptyWeight', getDriverRosterDraftNumber(body, 'Empty weight', 'emptyWeight', 'EmptyWeight'));
  setRosterNumberField(fields, 'SteerAxleWeight', getDriverRosterDraftNumber(body, 'Steer axle weight', 'steerAxleWeight', 'SteerAxleWeight'));
  setRosterNumberField(fields, 'Spacing1to2', getDriverRosterDraftNumber(body, 'Spacing 1 to 2', 'spacing1to2', 'Spacing1to2'));
  setRosterNumberField(fields, 'Spacing2to3', getDriverRosterDraftNumber(body, 'Spacing 2 to 3', 'spacing2to3', 'Spacing2to3'));
  setRosterNumberField(fields, 'Spacing3to4', getDriverRosterDraftNumber(body, 'Spacing 3 to 4', 'spacing3to4', 'Spacing3to4'));
  setRosterNumberField(fields, 'Spacing4to5', getDriverRosterDraftNumber(body, 'Spacing 4 to 5', 'spacing4to5', 'Spacing4to5'));
  setRosterNumberField(fields, 'OverallLength', getDriverRosterDraftNumber(body, 'Overall length', 'overallLength', 'OverallLength'));
  setRosterNumberField(fields, 'LowestDeckHeight', getDriverRosterDraftNumber(body, 'Lowest deck height', 'lowestDeckHeight', 'LowestDeckHeight'));

  return fields;
}

async function findActiveDriverRosterMatchByTruck(token, truck) {
  const truckKey = normalizeTruckKey(truck);
  if (!truckKey) return null;

  const rosterItems = await getDriverRosterItems(token);
  return rosterItems.find((item) => {
    if (normalizeTruckKey(item.truck) !== truckKey) return false;
    if (item.termDate) return false;

    const status = normalizeSearchValue(item.status);
    return status !== 'inactive' && status !== 'terminated';
  }) || null;
}

async function getDriverRosterItemById(token, itemId, fullFields = false) {
  const { siteId, listId } = assertDriverRosterConfig();
  const expand = fullFields ? 'fields' : `fields($select=${getDriverRosterFieldSelect()})`;
  return graphGet(
    token,
    `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${listId}/items/${encodeURIComponent(itemId)}?$select=id,webUrl,eTag&$expand=${expand}`
  );
}

function getDriverRosterDateOnly(value) {
  const match = String(value || '').trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return match?.[1] || '';
}

function clearDriverRosterMutationCaches() {
  cachedLargeReports.delete('cachedOperationsToday');
  cachedOperationsTodayAt = 0;
}

const inFlightDriverRosterEdits = new Set();
const inFlightDriverRosterTruckEdits = new Set();
const inFlightRecruitingRosterCreates = new Set();
const driverKernelService = createDriverKernelService({
  graphGet,
  graphPutBinary,
  getDriveId: () => process.env.DISPATCH_ONEDRIVE_ID || '',
  getFolderPath: () => process.env.DRIVER_KERNEL_FOLDER_PATH || '/TMS Kernels/DriverInformation',
  // Encrypted retry tickets survive a process restart without exposing their driver snapshot to the client.
  getRetrySecret: () => process.env.DRIVER_KERNEL_RETRY_SECRET || process.env.CLIENT_SECRET || '',
  formatEasternTimestampText
});

function getDriverRosterEditItemId(value) {
  const itemId = String(value || '').trim();
  if (!/^\d+$/.test(itemId)) throw driverRosterEditError('A valid Driver Roster item ID is required.');
  return itemId;
}

function getDriverRosterEditETag(item) {
  const etag = item?.eTag || item?.['@odata.etag'] || '';
  if (!etag) throw driverRosterEditError('This record could not be version-checked. Reload it before editing.', 503);
  return etag;
}

async function assertDriverRosterTruckAvailable(token, itemId, truck) {
  const { siteId, listId } = assertDriverRosterConfig();
  const truckKey = normalizeTruckKey(truck);
  let url = `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${listId}/items?$select=id,fields&$expand=fields($select=Trucks,Status,TermDate)&$top=${LIST_READ_PAGE_SIZE}`;
  while (url) {
    const page = await graphGet(token, url);
    for (const item of page.value || []) {
      if (String(item.id) !== itemId && normalizeTruckKey(item.fields?.Trucks) === truckKey &&
          normalizeText(item.fields?.Status) === 'active' && !item.fields?.TermDate) {
        throw driverRosterEditError('That truck is already assigned to another active driver.', 409, 'DRIVER_ROSTER_TRUCK_ASSIGNED');
      }
    }
    url = page['@odata.nextLink'] || null;
  }
}

function getDriverRosterTerminationDate(value) {
  const terminationDate = cleanRosterText(value);

  if (!isValidDateInput(terminationDate)) {
    const error = new Error('Termination date must be provided as YYYY-MM-DD.');
    error.statusCode = 400;
    error.safeForClient = true;
    throw error;
  }

  const [year, month, day] = terminationDate.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  const isRealDate = (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );

  if (!isRealDate) {
    const error = new Error('Termination date must be a valid calendar date.');
    error.statusCode = 400;
    error.safeForClient = true;
    throw error;
  }

  if (terminationDate > formatEasternDate()) {
    const error = new Error('Termination date cannot be in the future.');
    error.statusCode = 400;
    error.safeForClient = true;
    throw error;
  }

  return terminationDate;
}



function normalizeDriverSnapshotTruckKey(value) {
  const raw = getChoiceValue(value);
  const cleaned = String(raw || '').trim().toUpperCase();

  if (!cleaned) return '';

  if (/^0*\d+$/.test(cleaned)) {
    return cleaned.replace(/^0+(?=\d)/, '').padStart(4, '0');
  }

  return normalizeTruckKey(cleaned);
}

function createDriverHistoryYearRow(year) {
  return {
    year,
    revenue: 0,
    orderCount: 0,
    loadCount: 0,
    tonuCount: 0,
    lastLoadDate: '',
    timeOff: {
      totalDays: 0,
      homeTimeDays: 0,
      repairDays: 0,
      suspendedDays: 0,
      otherDays: 0
    }
  };
}

function getDriverHistoryYear(yearMap, year) {
  const safeYear = Number(year);

  if (!Number.isInteger(safeYear)) return null;

  if (!yearMap.has(safeYear)) {
    yearMap.set(safeYear, createDriverHistoryYearRow(safeYear));
  }

  return yearMap.get(safeYear);
}

function addDriverHistoryLastLoadDate(row, dateValue) {
  if (!row || !dateValue) return;

  const nextDate = new Date(dateValue);
  if (Number.isNaN(nextDate.getTime())) return;

  if (!row.lastLoadDate) {
    row.lastLoadDate = dateValue;
    return;
  }

  const currentDate = new Date(row.lastLoadDate);
  if (Number.isNaN(currentDate.getTime()) || nextDate.getTime() > currentDate.getTime()) {
    row.lastLoadDate = dateValue;
  }
}

function getDriverHistoryDateOverlapDays(startDate, endDate, year) {
  const start = getDateOnlyTime(startDate);
  const end = getDateOnlyTime(endDate || startDate);

  if (start === null || end === null || end < start) return 0;

  const yearStart = Date.UTC(Number(year), 0, 1);
  const yearEnd = Date.UTC(Number(year), 11, 31);
  const overlapStart = Math.max(start, yearStart);
  const overlapEnd = Math.min(end, yearEnd);

  if (overlapEnd < overlapStart) return 0;

  return Math.round((overlapEnd - overlapStart) / 86400000) + 1;
}

function addDriverHistoryTimeOffDays(row, reason, days) {
  if (!row || !days) return;

  const normalizedReason = normalizeSearchValue(reason);

  row.timeOff.totalDays += days;

  if (normalizedReason.includes('home')) {
    row.timeOff.homeTimeDays += days;
    return;
  }

  if (normalizedReason.includes('repair')) {
    row.timeOff.repairDays += days;
    return;
  }

  if (normalizedReason.includes('suspend')) {
    row.timeOff.suspendedDays += days;
    row.timeOff.otherDays += days;
    return;
  }

  row.timeOff.otherDays += days;
}

function getDriverHistoryLoadYear(record, sourceList) {
  const pickup = getUtcYearMonth(record?.PickupDate);
  if (pickup?.year) return pickup.year;

  const sourceYear = Number(sourceList?.year);
  return Number.isInteger(sourceYear) ? sourceYear : null;
}

async function getDriverHistorySourceContext(token) {
  const currentEasternYear = getEasternParts().year;
  const sourceLists = await getSearchableBidLists(token);

  const sourceResults = [];
  for (const sourceList of sourceLists) {
    try {
      const result = await getAllListItemsWithFieldsResilient(
        token,
        sourceList.listId,
        getDriverSummaryFieldSelect(),
        { mapItem: (item) => getDriverSummaryItem(item, sourceList) }
      );

      sourceResults.push({
        sourceList,
        records: result.items || [],
        warning: result.warning || ''
      });
    } catch (error) {
      sourceResults.push({
        sourceList,
        records: [],
        warning: error.message || `Unable to load ${sourceList.label || 'Bid Listing source'}.`
      });
    }
  }

  let timeOffResult = { rows: [], warning: '' };
  try {
    timeOffResult = await getDriverTimeOffRows(token);
  } catch (error) {
    timeOffResult = {
      rows: [],
      warning: error.message || 'Unable to load Driver Time Off rows.'
    };
  }

  return {
    currentEasternYear,
    sourceResults,
    timeOffResult
  };
}

function buildDriverHistorySnapshotFromContext(rawTruck, context) {
  const truckKey = normalizeDriverSnapshotTruckKey(rawTruck);

  if (!truckKey) {
    const error = new Error('Truck number is required.');
    error.statusCode = 400;
    throw error;
  }

  const currentEasternYear = context?.currentEasternYear || getEasternParts().year;
  const sourceResults = context?.sourceResults || [];
  const timeOffResult = context?.timeOffResult || { rows: [], warning: '' };
  const yearMap = new Map();
  const warnings = [];

  for (let year = ARCHIVE_YEAR_MIN; year <= currentEasternYear; year += 1) {
    getDriverHistoryYear(yearMap, year);
  }

  sourceResults.forEach(({ sourceList, records, warning }) => {
    if (warning) {
      warnings.push({
        source: sourceList?.label || 'Bid Listing',
        message: warning
      });
    }

    (records || []).forEach((record) => {
      const recordTruckKey = normalizeDriverSnapshotTruckKey(record.Truck);

      if (!recordTruckKey || recordTruckKey !== truckKey) return;

      const status = normalizeText(record.Status);
      if (status !== 'won' && status !== 'tonu') return;

      const year = getDriverHistoryLoadYear(record, sourceList);
      const row = getDriverHistoryYear(yearMap, year);
      if (!row) return;

      row.revenue += getNumberValue(record.QuotedTotal);
      row.orderCount += 1;

      if (status === 'won') row.loadCount += 1;
      if (status === 'tonu') row.tonuCount += 1;

      addDriverHistoryLastLoadDate(row, record.DeliveryDate || record.PickupDate);
    });
  });

  if (timeOffResult.warning) {
    warnings.push({ source: 'Driver Time Off', message: timeOffResult.warning });
  }

  (timeOffResult.rows || []).forEach((row) => {
    if (row.isCancelled) return;

    const rowTruckKey = normalizeDriverSnapshotTruckKey(row.truckNumber);
    if (!rowTruckKey || rowTruckKey !== truckKey) return;

    const startDate = normalizeEasternDateOnly(row.startDate);
    const endDate = normalizeEasternDateOnly(row.endDate || row.startDate);
    const startYear = Number((startDate || '').slice(0, 4));
    const endYear = Number((endDate || startDate || '').slice(0, 4));

    if (!Number.isInteger(startYear) || !Number.isInteger(endYear)) return;

    for (let year = startYear; year <= endYear; year += 1) {
      const days = getDriverHistoryDateOverlapDays(startDate, endDate, year);
      if (!days) continue;

      const yearRow = getDriverHistoryYear(yearMap, year);
      addDriverHistoryTimeOffDays(yearRow, row.reason, days);
    }
  });

  const years = Array.from(yearMap.values())
    .map((row) => ({
      ...row,
      revenue: Number(row.revenue.toFixed(2)),
      timeOff: {
        totalDays: row.timeOff.totalDays,
        homeTimeDays: row.timeOff.homeTimeDays,
        repairDays: row.timeOff.repairDays,
        suspendedDays: row.timeOff.suspendedDays,
        otherDays: row.timeOff.otherDays
      }
    }))
    .sort((a, b) => b.year - a.year);

  const summary = years.reduce((totals, row) => ({
    revenue: totals.revenue + getNumberValue(row.revenue),
    orderCount: totals.orderCount + Number(row.orderCount || 0),
    loadCount: totals.loadCount + Number(row.loadCount || 0),
    tonuCount: totals.tonuCount + Number(row.tonuCount || 0),
    timeOffDays: totals.timeOffDays + Number(row.timeOff?.totalDays || 0),
    homeTimeDays: totals.homeTimeDays + Number(row.timeOff?.homeTimeDays || 0),
    repairDays: totals.repairDays + Number(row.timeOff?.repairDays || 0)
  }), {
    revenue: 0,
    orderCount: 0,
    loadCount: 0,
    tonuCount: 0,
    timeOffDays: 0,
    homeTimeDays: 0,
    repairDays: 0
  });

  summary.revenue = Number(summary.revenue.toFixed(2));

  return {
    success: true,
    truck: String(rawTruck || '').trim(),
    normalizedTruck: truckKey,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    yearRange: {
      start: ARCHIVE_YEAR_MIN,
      end: currentEasternYear
    },
    summary,
    years,
    warnings
  };
}

async function buildDriverHistorySnapshot(token, rawTruck) {
  const context = await getDriverHistorySourceContext(token);
  return buildDriverHistorySnapshotFromContext(rawTruck, context);
}

async function buildDriverHistorySnapshotBatch(token, rawTrucks) {
  const truckMap = new Map();

  (rawTrucks || []).forEach((truck) => {
    const rawTruck = String(truck || '').trim();
    const truckKey = normalizeDriverSnapshotTruckKey(rawTruck);
    if (!truckKey || truckMap.has(truckKey)) return;
    truckMap.set(truckKey, rawTruck);
  });

  const trucks = Array.from(truckMap.values()).slice(0, 80);

  if (!trucks.length) {
    const error = new Error('At least one truck number is required.');
    error.statusCode = 400;
    throw error;
  }

  const context = await getDriverHistorySourceContext(token);
  const snapshots = trucks.map((truck) => buildDriverHistorySnapshotFromContext(truck, context));

  return {
    success: true,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    count: snapshots.length,
    snapshots
  };
}


function getDriverTimeOffListId() {
  return process.env.DRIVER_TIME_OFF_LOG_LIST_ID || process.env.TIME_OFF_LOG_LIST_ID || '';
}

function getDriverTimeOffFieldSelect() {
  return [
    'Title',
    'RecordNumber',
    'TruckNumber',
    'OperatorName',
    'StartDate',
    'EndDate',
    'LaunchingPoint',
    'Reason',
    'Status'
  ].join(',');
}

function cleanDriverTimeOffItem(item) {
  const f = item.fields || {};
  const startDate = normalizeEasternDateOnly(f.StartDate);
  const endDate = normalizeEasternDateOnly(f.EndDate);
  return {
    id: item.id || '',
    webUrl: item.webUrl || '',
    recordNumber: cleanRosterText(f.RecordNumber),
    truckNumber: cleanRosterText(f.TruckNumber),
    operatorName: cleanRosterText(f.OperatorName),
    startDate,
    endDate,
    launchingPoint: cleanRosterText(f.LaunchingPoint),
    reason: cleanRosterText(f.Reason),
    status: cleanRosterText(f.Status || 'Active'),
    isCancelled: normalizeText(f.Status) === 'cancelled',
    title: cleanRosterText(f.Title)
  };
}

function isExcludedDriverTimeOffRow(row = {}) {
  const operatorKey = normalizeSearchValue(row.operatorName || row.OperatorName || '');
  const titleKey = normalizeSearchValue(row.title || row.Title || '');
  const truckKey = normalizeSearchValue(row.truckNumber || row.TruckNumber || '');

  // Business rule: New Vision is a separate entity, not an internal KOLE driver/unit.
  // Hide it from current driver time-off visibility and time-off reporting.
  return (
    operatorKey.includes('new vision') ||
    titleKey.includes('new vision') ||
    truckKey === '5550'
  );
}

function getDateOnlyTime(dateValue) {
  const normalized = normalizeEasternDateOnly(dateValue);
  if (!normalized) return null;
  const time = new Date(`${normalized}T00:00:00Z`).getTime();
  return Number.isNaN(time) ? null : time;
}

function getInclusiveDateSpanDays(startDate, endDate) {
  const start = getDateOnlyTime(startDate);
  const end = getDateOnlyTime(endDate || startDate);
  if (start === null || end === null || end < start) return 0;
  return Math.round((end - start) / 86400000) + 1;
}

function sortDriverTimeOffRows(a, b) {
  const startDiff = (getDateOnlyTime(a.startDate) || 0) - (getDateOnlyTime(b.startDate) || 0);
  if (startDiff !== 0) return startDiff;
  const nameDiff = String(a.operatorName || '').localeCompare(String(b.operatorName || ''), undefined, { numeric: true });
  if (nameDiff !== 0) return nameDiff;
  return String(a.truckNumber || '').localeCompare(String(b.truckNumber || ''), undefined, { numeric: true });
}

function isDriverTimeOffCurrent(row, targetDate = formatEasternDate()) {
  if (!row || row.isCancelled) return false;
  if (!row.startDate) return false;
  const start = row.startDate;
  const end = row.endDate || row.startDate;
  return start <= targetDate && end >= targetDate;
}

function enrichDriverTimeOffRow(row, targetDate = formatEasternDate()) {
  const days = getInclusiveDateSpanDays(row.startDate, row.endDate || row.startDate);
  const isCurrent = isDriverTimeOffCurrent(row, targetDate);
  const startsFuture = row.startDate > targetDate;
  const endedPast = (row.endDate || row.startDate) < targetDate;
  return {
    ...row,
    days,
    isCurrent,
    timingStatus: row.isCancelled ? 'Cancelled' : (isCurrent ? 'Current' : (startsFuture ? 'Upcoming' : (endedPast ? 'Past' : 'Scheduled')))
  };
}

async function getDriverTimeOffRows(token) {
  const listId = getDriverTimeOffListId();
  if (!listId) {
    throw new Error('DRIVER_TIME_OFF_LOG_LIST_ID is not configured on the server.');
  }
  const result = await getAllListItemsWithFieldsResilient(token, listId, getDriverTimeOffFieldSelect());
  return {
    rows: result.items
      .map(cleanDriverTimeOffItem)
      .filter((row) => !isExcludedDriverTimeOffRow(row)),
    warning: result.warning || ''
  };
}

function buildDriverTimeOffCurrentResponse(rows, options = {}) {
  const targetDate = options.targetDate || formatEasternDate();
  const recentDays = Number(options.recentDays || 7);
  const upcomingDays = Number(options.upcomingDays || DRIVER_TIME_OFF_UPCOMING_DAYS);
  const recentStartDate = addDaysToDateInput(targetDate, -Math.max(recentDays, 1));
  const upcomingEndDate = addDaysToDateInput(targetDate, Math.max(upcomingDays, 1));
  const enrichedRows = rows
    .map((row) => enrichDriverTimeOffRow(row, targetDate))
    .filter((row) => !row.isCancelled);
  const currentRows = enrichedRows
    .filter((row) => row.isCurrent)
    .sort(sortDriverTimeOffRows);
  const recentlyEndedRows = enrichedRows
    .filter((row) => {
      const endDate = row.endDate || row.startDate;
      return Boolean(endDate && endDate < targetDate && endDate >= recentStartDate);
    })
    .map((row) => ({
      ...row,
      daysSinceEnded: Math.max(0, Math.round(((getDateOnlyTime(targetDate) || 0) - (getDateOnlyTime(row.endDate || row.startDate) || 0)) / 86400000))
    }))
    .sort((a, b) => {
      const endDiff = String(b.endDate || b.startDate || '').localeCompare(String(a.endDate || a.startDate || ''));
      if (endDiff !== 0) return endDiff;
      return sortDriverTimeOffRows(a, b);
    });
  const upcomingRows = enrichedRows
    .filter((row) => Boolean(row.startDate && row.startDate > targetDate && row.startDate <= upcomingEndDate))
    .map((row) => ({
      ...row,
      daysUntilStart: Math.max(0, Math.round(((getDateOnlyTime(row.startDate) || 0) - (getDateOnlyTime(targetDate) || 0)) / 86400000))
    }))
    .sort(sortDriverTimeOffRows);

  return {
    success: true,
    targetDate,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    count: currentRows.length,
    recentDays,
    upcomingDays,
    recentlyEndedCount: recentlyEndedRows.length,
    upcomingCount: upcomingRows.length,
    records: currentRows,
    recentlyEndedRecords: recentlyEndedRows,
    upcomingRecords: upcomingRows
  };
}

function getDriverTimeOffMonthKey(row) {
  const date = normalizeEasternDateOnly(row.reportStartDate || row.startDate);
  return date ? date.slice(0, 7) : 'Unknown';
}

function getDriverTimeOffMonthLabel(monthKey) {
  if (!/^\d{4}-\d{2}$/.test(String(monthKey || ''))) return 'Unknown';
  const [year, month] = monthKey.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    month: 'short',
    year: 'numeric'
  });
}

function summarizeDriverTimeOffBy(rows, keyFn, labelFn = (key) => key || 'Unknown') {
  const map = new Map();
  rows.forEach((row) => {
    const key = keyFn(row) || 'Unknown';
    const current = map.get(key) || { key, label: labelFn(key), events: 0, days: 0 };
    current.events += 1;
    current.days += Number(row.days || 0);
    map.set(key, current);
  });
  return Array.from(map.values()).sort((a, b) => (b.days - a.days) || (b.events - a.events) || String(a.label).localeCompare(String(b.label)));
}

function buildDriverTimeOffReportResponse(rawRows, options = {}) {
  const year = Number(options.year) || Number(formatEasternDate().slice(0, 4));
  const targetDate = options.targetDate || formatEasternDate();
  const yearStart = `${year}-01-01`;
  const yearEnd = `${year}-12-31`;
  const rows = rawRows
    .map((row) => enrichDriverTimeOffRow(row, targetDate))
    .filter((row) => !row.isCancelled)
    .map((row) => {
      const reportStartDate = row.startDate < yearStart ? yearStart : row.startDate;
      const rowEndDate = row.endDate || row.startDate;
      const reportEndDate = rowEndDate > yearEnd ? yearEnd : rowEndDate;

      return {
        ...row,
        reportStartDate,
        reportEndDate,
        reportDays: reportStartDate <= reportEndDate
          ? getInclusiveDateSpanDays(reportStartDate, reportEndDate)
          : 0
      };
    })
    .filter((row) => row.startDate && row.reportStartDate <= row.reportEndDate && Number(row.reportDays || 0) > 0)
    .sort(sortDriverTimeOffRows);

  const totalDays = rows.reduce((sum, row) => sum + Number(row.reportDays || row.days || 0), 0);
  const uniqueDriverKeys = new Set(rows.map((row) => normalizeSearchValue(row.operatorName || row.truckNumber)).filter(Boolean));
  const currentRows = rows.filter((row) => row.isCurrent);
  const longestEvent = [...rows].sort((a, b) => Number(b.reportDays || b.days || 0) - Number(a.reportDays || a.days || 0))[0] || null;

  const byDriver = summarizeDriverTimeOffBy(
    rows.map((row) => ({ ...row, days: row.reportDays || row.days || 0 })),
    (row) => `${row.operatorName || 'Unknown'}|${row.truckNumber || ''}`,
    (key) => {
      const [name, truck] = String(key).split('|');
      return truck ? `${name} · Truck ${truck}` : name;
    }
  );

  const byReason = summarizeDriverTimeOffBy(
    rows.map((row) => ({ ...row, days: row.reportDays || row.days || 0 })),
    (row) => row.reason || 'Unspecified'
  );

  const byMonth = summarizeDriverTimeOffBy(
    rows.map((row) => ({ ...row, days: row.reportDays || row.days || 0 })),
    getDriverTimeOffMonthKey,
    getDriverTimeOffMonthLabel
  ).sort((a, b) => String(a.key).localeCompare(String(b.key)));

  return {
    success: true,
    year,
    reportLabel: `${year} Driver Time Off`,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    count: rows.length,
    summary: {
      totalEvents: rows.length,
      totalDays,
      uniqueDrivers: uniqueDriverKeys.size,
      currentDriversOff: currentRows.length,
      averageDaysPerEvent: rows.length ? Math.round((totalDays / rows.length) * 10) / 10 : 0,
      longestEventDays: longestEvent ? Number(longestEvent.reportDays || longestEvent.days || 0) : 0,
      longestEventDriver: longestEvent ? longestEvent.operatorName : ''
    },
    analytics: { byDriver, byMonth, byReason },
    currentRecords: currentRows,
    rows
  };
}


function getDriverTimeOffReportFilterKey(row = {}, filterType = '') {
  if (filterType === 'driver') {
    return `${row.operatorName || 'Unknown'}|${row.truckNumber || ''}`;
  }

  if (filterType === 'month') {
    return getDriverTimeOffMonthKey(row);
  }

  if (filterType === 'reason') {
    return row.reason || 'Unspecified';
  }

  return '';
}

function getDriverTimeOffFilterLabel(filterType = '', filterKey = '', providedLabel = '') {
  if (providedLabel) return String(providedLabel).trim();

  if (filterType === 'driver') {
    const [name, truck] = String(filterKey || '').split('|');
    return truck ? `${name} · Truck ${truck}` : name || 'Filtered Driver';
  }

  if (filterType === 'month') {
    return getDriverTimeOffMonthLabel(filterKey);
  }

  if (filterType === 'reason') {
    return filterKey || 'Unspecified';
  }

  return '';
}

function normalizeDriverTimeOffReason(value) {
  const normalized = normalizeSearchValue(value);

  if (normalized.includes('repair')) return 'Repairs';
  return 'Home Time';
}

function applyDriverTimeOffReportFilter(report, options = {}) {
  const filterType = normalizeText(options.filterType);
  const filterKey = String(options.filterKey || '').trim();

  if (!filterType || !filterKey || !['driver', 'month', 'reason'].includes(filterType)) {
    return report;
  }

  const filteredRows = (report.rows || []).filter((row) =>
    getDriverTimeOffReportFilterKey(row, filterType) === filterKey
  );

  const filteredReport = buildDriverTimeOffReportResponse(filteredRows, { year: report.year });
  const filterLabel = getDriverTimeOffFilterLabel(filterType, filterKey, options.filterLabel);

  return {
    ...filteredReport,
    reportLabel: filterLabel ? `${report.reportLabel || `${report.year} Driver Time Off`} - ${filterLabel}` : report.reportLabel,
    generatedAt: report.generatedAt,
    sourceReportLabel: report.reportLabel,
    filter: {
      type: filterType,
      key: filterKey,
      label: filterLabel
    },
    warning: report.warning || ''
  };
}

function buildDriverTimeOffFieldsFromBody(body = {}, rosterOption = null) {
  const startDate = normalizeEasternDateOnly(body.startDate);
  const endDate = normalizeEasternDateOnly(body.endDate);
  const operatorName = cleanRosterText(rosterOption?.driverName || body.operatorName);
  const truckNumber = cleanRosterText(rosterOption?.unitNo || body.truckNumber);
  const launchingPoint = typeof body.launchingPoint === 'string' ? cleanRosterText(body.launchingPoint) : '';
  const reason = normalizeDriverTimeOffReason(body.reason);
  const status = cleanRosterText(body.status || 'Active') || 'Active';

  if (!operatorName) throw new Error('Driver is required.');
  if (!truckNumber) throw new Error('Truck number is required.');
  if (!startDate) throw new Error('Start date is required.');
  if (!endDate) throw new Error('End date is required.');
  if (endDate < startDate) throw new Error('End date cannot be before start date.');
  if (!launchingPoint) throw new Error('Launching point is required. Enter where the driver will start when time off ends.');
  if (launchingPoint.length > 255) throw new Error('Launching point must be 255 characters or fewer.');

  const recordNumber = cleanRosterText(body.recordNumber) || `TO-${Date.now()}`;

  return {
    Title: `${operatorName} ${truckNumber} ${startDate}`.trim(),
    RecordNumber: recordNumber,
    TruckNumber: truckNumber,
    OperatorName: operatorName,
    StartDate: startDate,
    EndDate: endDate,
    LaunchingPoint: launchingPoint,
    Reason: reason,
    Status: status
  };
}

async function resolveDriverTimeOffRosterOption(token, rosterDriverKey) {
  const key = cleanRosterText(rosterDriverKey);
  if (!key) return null;
  const options = await getAvailableTruckRosterOptions(token);
  const option = options.find((entry) => entry.key === key);
  if (!option) throw new Error('Selected driver is not currently available in Driver Roster. Refresh and choose the driver again.');
  return option;
}

async function getDriverRosterByTruck(token) {
  const rosterByTruck = new Map();

  if (!process.env.DRIVER_ROSTER_LIST_ID) {
    return rosterByTruck;
  }

  const rosterItems = await getDriverRosterItems(token);

  rosterItems.forEach((roster) => {
    const truckKey = normalizeTruckKey(roster.truck);
    if (!truckKey) return;

    const existing = rosterByTruck.get(truckKey);
    const isActive = normalizeText(roster.status) === 'active';
    const existingIsActive = normalizeText(existing?.status) === 'active';

    if (!existing || (isActive && !existingIsActive)) {
      rosterByTruck.set(truckKey, roster);
    }
  });

  return rosterByTruck;
}

function sortDriverRosterRecords(a, b) {
  const aName = normalizeText(a.tmsName || a.operatorTeamName);
  const bName = normalizeText(b.tmsName || b.operatorTeamName);

  const nameCompare = aName.localeCompare(bName);
  if (nameCompare !== 0) return nameCompare;

  return normalizeTruckKey(a.truck).localeCompare(normalizeTruckKey(b.truck));
}

function cleanDriverPositionItem(item) {
  const f = item.fields || {};
  const positionAgeMinutes = getPositionAgeMinutes(f.PositionTimeUTC);
  const speed = getNumberValue(f.Speed);

  return {
    id: item.id || '',
    webUrl: item.webUrl || '',

    equipmentId: f.EquipmentID || '',
    driverId: f.DriverID || '',
    driverId2: f.DriverID2 || '',
    driverName: f.RosterMatchName || '',

    latitude: f.Latitude ?? null,
    longitude: f.Longitude ?? null,
    currentCityState: f.CurrentCityState || '',

    positionTimeUtc: f.PositionTimeUTC || '',
    eventTimeUtc: f.EventTimeUTC || '',
    lastUpdatedUtc: f.LastUpdatedUTC || item.lastModifiedDateTime || '',
    positionAgeMinutes,
    isStale: positionAgeMinutes === null ? true : positionAgeMinutes > 24 * 60,

    speed,
    isMoving: speed > 0,
    heading: f.Heading ?? null,
    odometer: f.Odometer ?? null,

    ignitionStatus: f.IgnitionStatus || '',
    ignitionStatusLabel: getIgnitionStatusLabel(f.IgnitionStatus),
    tripStatus: f.TripStatus || '',
    tripStatusLabel: getTripStatusLabel(f.TripStatus),
    positionType: f.PositionType || '',
    messageType: f.MessageType || '',

    lastTransactionId: f.LastTransactionID || '',
    rosterMatched: f.RosterMatched ?? false,
    activeInRoster: f.ActiveInRoster ?? false
  };
}

function sortDriverPositions(a, b) {
  const bTime = new Date(b.positionTimeUtc || b.lastUpdatedUtc || 0).getTime() || 0;
  const aTime = new Date(a.positionTimeUtc || a.lastUpdatedUtc || 0).getTime() || 0;

  if (bTime !== aTime) return bTime - aTime;

  return String(a.equipmentId || '').localeCompare(String(b.equipmentId || ''), undefined, { numeric: true });
}

function parseCutoffDateValue(value) {
  const raw = String(value || '').trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new Error('cutoffDate must be provided as YYYY-MM-DD.');
  }

  const [year, month, day] = raw.split('-').map(Number);
  const check = new Date(Date.UTC(year, month - 1, day));

  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    throw new Error('cutoffDate is not a valid calendar date.');
  }

  return { raw, year, month, day };
}

function addDaysToDateParts(parts, days) {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + Number(days || 0)));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate()
  };
}
function getPayrollDatePartsFromCutoff(cutoffParts) {
  // Payroll is the Wednesday following the cutoff.
  // Normal Thursday cutoff = following Wednesday = +6 days.
  const cutoffDate = new Date(Date.UTC(
    cutoffParts.year,
    cutoffParts.month - 1,
    cutoffParts.day
  ));

  const cutoffDay = cutoffDate.getUTCDay(); // Sunday = 0, Wednesday = 3
  let daysUntilWednesday = (3 - cutoffDay + 7) % 7;

  // "Following Wednesday" means not the same day if someone ever picks a Wednesday cutoff.
  if (daysUntilWednesday === 0) {
    daysUntilWednesday = 7;
  }

  return addDaysToDateParts(cutoffParts, daysUntilWednesday);
}
function formatIsoDateParts(parts) {
  return [
    String(parts.year).padStart(4, '0'),
    String(parts.month).padStart(2, '0'),
    String(parts.day).padStart(2, '0')
  ].join('-');
}

function formatDisplayDateParts(parts) {
  return getCachedDateFormatter('en-US', {
    timeZone: 'UTC',
    month: '2-digit',
    day: '2-digit',
    year: 'numeric'
  }).format(new Date(Date.UTC(parts.year, parts.month - 1, parts.day)));
}

function getEasternComparableFromDateParts(parts, hour = 0, minute = 0, second = 0) {
  return Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(hour || 0),
    Number(minute || 0),
    Number(second || 0)
  );
}

function parsePaperworkSubmittedTimestamp(dateValue, timeValue) {
  const dateRaw = String(dateValue || '').trim();
  const timeRaw = String(timeValue || '').trim();

  if (!dateRaw || !timeRaw) return null;

  let year;
  let month;
  let day;

  const isoDateMatch = dateRaw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const usDateMatch = dateRaw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);

  if (isoDateMatch) {
    year = Number(isoDateMatch[1]);
    month = Number(isoDateMatch[2]);
    day = Number(isoDateMatch[3]);
  } else if (usDateMatch) {
    month = Number(usDateMatch[1]);
    day = Number(usDateMatch[2]);
    year = Number(usDateMatch[3]);
    if (year < 100) year += 2000;
  } else {
    const parsedDate = new Date(dateRaw);
    if (Number.isNaN(parsedDate.getTime())) return null;
    year = parsedDate.getUTCFullYear();
    month = parsedDate.getUTCMonth() + 1;
    day = parsedDate.getUTCDate();
  }

  const compactTime = timeRaw.toUpperCase().replace(/\s+/g, '');
  const timeMatch = compactTime.match(/^(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?(AM|PM)?$/);

  if (!timeMatch) return null;

  let hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2] || 0);
  const second = Number(timeMatch[3] || 0);
  const ampm = timeMatch[4] || '';

  if (ampm === 'PM' && hour < 12) hour += 12;
  if (ampm === 'AM' && hour === 12) hour = 0;

  if (hour > 23 || minute > 59 || second > 59) return null;

  return {
    comparable: getEasternComparableFromDateParts({ year, month, day }, hour, minute, second),
    isoDate: formatIsoDateParts({ year, month, day }),
    displayDate: formatDisplayDateParts({ year, month, day }),
    displayTime: timeRaw,
    hour,
    minute,
    second
  };
}


function getWonNotRegisteredFieldSelect() {
  return [
    'BOLNumber_x0028_Won_x0029_',
    'BidID',
    'Company',
    'Pickup_x0020_Offer_x0020_Date',
    'Shipment_x0020_Origin',
    'Shipment_x0020_Destination',
    'Operator_x002f_Team',
    'Truck_x0020_Number',
    'Status'
  ].join(',');
}

function getWonNotRegisteredItem(item, sourceList) {
  const f = item.fields || {};

  const customer = getChoiceValue(f.Company || f['Company/Value'] || '');
  const driver = getChoiceValue(f.Operator_x002f_Team || f['Operator_x002f_Team/Value'] || '');
  const truck = getChoiceValue(f.Truck_x0020_Number || f['Truck_x0020_Number/Value'] || '');

  return {
    id: item.id || '',
    SourceListId: sourceList.listId,
    SourceList: sourceList.label,
    SourceYear: sourceList.year,
    BOL: f.BOLNumber_x0028_Won_x0029_ || '',
    BidID: f.BidID || '',
    Customer: customer || '',
    Driver: driver || '',
    Truck: truck || '',
    Status: f.Status || '',
    PickupDate: f.Pickup_x0020_Offer_x0020_Date || '',
    DeliveryDate: f.Expected_x0020_Delivery_x0020_Da || '',
    PickupDateDisplay: formatShortDate(f.Pickup_x0020_Offer_x0020_Date),
    Origin: f.Shipment_x0020_Origin || '',
    Destination: f.Shipment_x0020_Destination || ''
  };
}

function sortWonNotRegisteredRows(a, b) {
  const pickupDiff = getPickupSortValue(a) - getPickupSortValue(b);
  if (pickupDiff !== 0) return pickupDiff;

  return String(a.BidID || '').localeCompare(String(b.BidID || ''));
}

function buildWonNotRegisteredResponse(items, sourceList) {
  const rows = items
    .map((item) => getWonNotRegisteredItem(item, sourceList))
    .filter((record) => normalizeText(record.Status) === 'won')
    .filter((record) => !String(record.BOL || '').trim())
    .sort(sortWonNotRegisteredRows);

  return {
    success: true,
    reportType: 'wonNotRegistered',
    reportLabel: 'Orders Won and Not Registered',
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    dataSource: sourceList.label,
    count: rows.length,
    rows
  };
}

function getSettlementFieldSelect() {
  return [
    'BOLNumber_x0028_Won_x0029_',
    'BidID',
    'Company',
    'Pickup_x0020_Offer_x0020_Date',
    'Pickup2State',
    'Delivery1State',
    'Shipment_x0020_Origin',
    'Shipment_x0020_Destination',
    'Truck_x0020_Number',
    'Operator_x002f_Team',
    'TMSName',
    'Status',
    'Processed',
    'PpwrkSubmitted',
    'PpwrkSubmittedTime',
    'FinalBillableTotal',
    'NetPayabletoDriver'
  ].join(',');
}

function getSettlementReportItem(item, sourceList) {
  const f = item.fields || {};
  const truck = getChoiceValue(f.Truck_x0020_Number || f['Truck_x0020_Number/Value'] || '');
  const operatorTeam = getChoiceValue(f.Operator_x002f_Team || f['Operator_x002f_Team/Value'] || '');
  const customer = getChoiceValue(f.Company || f['Company/Value'] || '');
  const submitted = parsePaperworkSubmittedTimestamp(f.PpwrkSubmitted, f.PpwrkSubmittedTime);

  return {
    id: item.id || '',
    SourceListId: sourceList.listId,
    SourceYear: sourceList.year,
    BOL: f.BOLNumber_x0028_Won_x0029_ || '',
    BidID: f.BidID || '',
    Operator: f.TMSName || operatorTeam || 'Unknown Operator',
    OperatorTeam: operatorTeam || '',
    Truck: truck || '',
    Customer: customer || '',
    Status: f.Status || '',
    Processed: f.Processed ?? false,
    PUDate: f.Pickup_x0020_Offer_x0020_Date || '',
    PUDateDisplay: formatShortDate(f.Pickup_x0020_Offer_x0020_Date),
    OriginST: f.Pickup2State || '',
    DestST: f.Delivery1State || '',
    Route: [f.Shipment_x0020_Origin, f.Shipment_x0020_Destination].filter(Boolean).join(' to '),
    BidAmount: getNumberValue(f.FinalBillableTotal),
    DriverPay: getNumberValue(f.NetPayabletoDriver),
    SubmitDate: f.PpwrkSubmitted || '',
    SubmitTime: f.PpwrkSubmittedTime || '',
    SubmitDateDisplay: submitted?.displayDate || '',
    SubmitTimeDisplay: submitted?.displayTime || '',
    SubmittedComparable: submitted?.comparable || null
  };
}

function getSettlementTotals(records) {
  const drivers = new Set();
  const customers = new Set();

  const totals = records.reduce(
    (acc, record) => {
      acc.orderCount += 1;
      acc.bidTotal += getNumberValue(record.BidAmount);
      acc.driverPayTotal += getNumberValue(record.DriverPay);

      if (record.Operator) drivers.add(record.Operator);
      if (record.Customer) customers.add(record.Customer);

      return acc;
    },
    {
      orderCount: 0,
      driverCount: 0,
      customerCount: 0,
      bidTotal: 0,
      driverPayTotal: 0
    }
  );

  totals.driverCount = drivers.size;
  totals.customerCount = customers.size;
  totals.margin = totals.bidTotal - totals.driverPayTotal;

  return totals;
}


function getSettlementDriverKey(record) {
  const operatorKey = normalizeSearchValue(record.Operator || record.OperatorTeam || '');
  const truckKey = normalizeTruckKey(record.Truck);

  return operatorKey || (truckKey ? `truck:${truckKey}` : 'unknown-driver');
}

function getSettlementRevenueMatchKeys(record) {
  const keys = new Set();
  const operatorKey = normalizeSearchValue(record.Operator || '');
  const operatorTeamKey = normalizeSearchValue(record.OperatorTeam || '');
  const truckKey = normalizeTruckKey(record.Truck);

  if (operatorKey) keys.add(`name:${operatorKey}`);
  if (operatorTeamKey) keys.add(`name:${operatorTeamKey}`);
  if (truckKey) keys.add(`truck:${truckKey}`);

  return keys;
}

function getRosterRevenueMatchKeys(roster) {
  const keys = new Set();
  const tmsNameKey = normalizeSearchValue(roster.tmsName || '');
  const operatorTeamKey = normalizeSearchValue(roster.operatorTeamName || '');
  const truckKey = normalizeTruckKey(roster.truck);

  if (tmsNameKey) keys.add(`name:${tmsNameKey}`);
  if (operatorTeamKey) keys.add(`name:${operatorTeamKey}`);
  if (truckKey) keys.add(`truck:${truckKey}`);

  return keys;
}

function buildSettlementDriverPaySummary(records) {
  const summaryByDriver = new Map();

  records.forEach((record) => {
    const key = getSettlementDriverKey(record);
    const existing = summaryByDriver.get(key) || {
      driver: record.Operator || record.OperatorTeam || 'Unknown Operator',
      trucks: new Set(),
      orderCount: 0,
      bidTotal: 0,
      driverPayTotal: 0,
      margin: 0,
      bols: new Set()
    };

    existing.orderCount += 1;
    existing.bidTotal += getNumberValue(record.BidAmount);
    existing.driverPayTotal += getNumberValue(record.DriverPay);
    existing.margin = existing.bidTotal - existing.driverPayTotal;

    if (record.Truck) existing.trucks.add(record.Truck);
    if (record.BOL) existing.bols.add(record.BOL);

    summaryByDriver.set(key, existing);
  });

  return Array.from(summaryByDriver.values())
    .map((row) => ({
      ...row,
      trucks: Array.from(row.trucks).sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true })).join(', '),
      bolCount: row.bols.size,
      bols: Array.from(row.bols).sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }))
    }))
    .sort((a, b) => {
      const nameDiff = String(a.driver || '').localeCompare(String(b.driver || ''), undefined, { numeric: true });
      if (nameDiff !== 0) return nameDiff;

      return String(a.trucks || '').localeCompare(String(b.trucks || ''), undefined, { numeric: true });
    });
}

function buildSettlementRevenueKeySet(records) {
  const keys = new Set();

  records
    .filter((record) => getNumberValue(record.BidAmount) > 0)
    .forEach((record) => {
      getSettlementRevenueMatchKeys(record).forEach((key) => keys.add(key));
    });

  return keys;
}

function hasAnyRevenueKeyMatch(keys, revenueKeys) {
  for (const key of keys) {
    if (revenueKeys.has(key)) return true;
  }

  return false;
}

function isExcludedActiveNoRevenueSettlementRosterRow(roster) {
  const truckKey = normalizeTruckKey(roster?.truck);
  const tmsNameKey = normalizeSearchValue(roster?.tmsName || '');
  const operatorTeamKey = normalizeSearchValue(roster?.operatorTeamName || '');

  // One-off business exception: New Vision / truck 5550 is a placeholder used
  // when work is brokered to a sister company, so it should not trigger the
  // active-driver-with-no-revenue sanity check.
  return (
    truckKey === '5550' &&
    (tmsNameKey.includes('new vision') || operatorTeamKey.includes('new vision'))
  );
}

function buildActiveDriversWithNoSettlementRevenue(rosterItems = [], mainRecords = [], suggestRecords = [], cutoffDate = '') {
  const mainRevenueKeys = buildSettlementRevenueKeySet(mainRecords);
  const suggestRevenueKeys = buildSettlementRevenueKeySet(suggestRecords);
  const normalizedCutoffDate = normalizeEasternDateOnly(cutoffDate);

  return rosterItems
    .filter((roster) => normalizeText(roster.status) === 'active')
    .filter((roster) => {
      const startDate = normalizeEasternDateOnly(roster.startDate);
      return !normalizedCutoffDate || !startDate || startDate <= normalizedCutoffDate;
    })
    .filter((roster) => !isExcludedActiveNoRevenueSettlementRosterRow(roster))
    .map((roster) => {
      const matchKeys = getRosterRevenueMatchKeys(roster);

      return {
        ...roster,
        hasMainSettlementRevenue: hasAnyRevenueKeyMatch(matchKeys, mainRevenueKeys),
        hasLikelyNextWeekRevenue: hasAnyRevenueKeyMatch(matchKeys, suggestRevenueKeys)
      };
    })
    .filter((roster) => !roster.hasMainSettlementRevenue)
    .sort(sortDriverRosterRecords);
}

function sortSettlementRows(a, b) {
  const operatorDiff = String(a.Operator || '').localeCompare(String(b.Operator || ''), undefined, { numeric: true });
  if (operatorDiff !== 0) return operatorDiff;

  const submitDiff = (a.SubmittedComparable || 0) - (b.SubmittedComparable || 0);
  if (submitDiff !== 0) return submitDiff;

  return String(a.BOL || '').localeCompare(String(b.BOL || ''), undefined, { numeric: true });
}

function buildWeeklySettlementResponse(items, sourceLists, cutoffDateValue, activeRosterItems = [], activeRosterWarning = '') {
  const cutoff = parseCutoffDateValue(cutoffDateValue);
  const previousCutoff = addDaysToDateParts(cutoff, -7);
const payrollDate = getPayrollDatePartsFromCutoff(cutoff);

  const previousCutoffNoon = getEasternComparableFromDateParts(previousCutoff, 12, 0, 0);
  const previousCutoffEndOfDay = getEasternComparableFromDateParts(previousCutoff, 23, 59, 59);
  const currentCutoffNoon = getEasternComparableFromDateParts(cutoff, 12, 0, 0);
  const currentCutoffEndOfDay = getEasternComparableFromDateParts(cutoff, 23, 59, 59);

  const sourceById = new Map(sourceLists.map((list) => [list.listId, list]));

  const usableRecords = items
    .map((entry) => getSettlementReportItem(entry.item, sourceById.get(entry.sourceListId) || entry.sourceList))
    .filter((record) => parseBoolean(record.Processed))
    .filter((record) => record.SubmittedComparable !== null);

  const main = [];
  const suggest = [];

  usableRecords.forEach((record) => {
    if (
      record.SubmittedComparable > previousCutoffNoon &&
      record.SubmittedComparable <= currentCutoffNoon
    ) {
      main.push({
        ...record,
        Starred:
          record.SubmittedComparable > previousCutoffNoon &&
          record.SubmittedComparable <= previousCutoffEndOfDay
      });
      return;
    }

    if (
      record.SubmittedComparable > currentCutoffNoon &&
      record.SubmittedComparable <= currentCutoffEndOfDay
    ) {
      suggest.push({
        ...record,
        Starred: false
      });
    }
  });

  main.sort(sortSettlementRows);
  suggest.sort(sortSettlementRows);

  const excludedCount = items
    .map((entry) => getSettlementReportItem(entry.item, sourceById.get(entry.sourceListId) || entry.sourceList))
    .filter((record) => parseBoolean(record.Processed))
    .filter((record) => record.SubmittedComparable === null).length;

  const activeDriversWithoutMainRevenue = buildActiveDriversWithNoSettlementRevenue(
    activeRosterItems,
    main,
    suggest,
    cutoff.raw
  );

  return {
    success: true,
    reportType: 'weeklySettlement',
    reportLabel: `Weekly Settlement Report - Payroll Date ${formatDisplayDateParts(payrollDate)}`,
payrollDate: formatIsoDateParts(payrollDate),
payrollDateLabel: formatDisplayDateParts(payrollDate),

    generatedAt: `${formatEasternTimestamp()} Eastern`,
    dataSource: sourceLists.map((list) => list.label).join(', '),
    cutoffDate: cutoff.raw,
    cutoffLabel: `${formatDisplayDateParts(cutoff)} at 12:00 PM Eastern`,
    previousCutoffDate: formatIsoDateParts(previousCutoff),
    previousCutoffLabel: `${formatDisplayDateParts(previousCutoff)} at 12:00 PM Eastern`,
    mainWindowLabel: `After ${formatDisplayDateParts(previousCutoff)} 12:00 PM through ${formatDisplayDateParts(cutoff)} 12:00 PM Eastern`,
    suggestWindowLabel: `After ${formatDisplayDateParts(cutoff)} 12:00 PM through ${formatDisplayDateParts(cutoff)} 11:59 PM Eastern`,
    totals: {
      main: getSettlementTotals(main),
      suggest: getSettlementTotals(suggest),
      combined: getSettlementTotals([...main, ...suggest])
    },
    driverPaySummary: {
      main: buildSettlementDriverPaySummary(main),
      suggest: buildSettlementDriverPaySummary(suggest)
    },
    activeDriversWithNoRevenue: {
      sourceAvailable: activeRosterItems.length > 0,
      warning: activeRosterWarning,
      count: activeDriversWithoutMainRevenue.length,
      main: activeDriversWithoutMainRevenue
    },
    counts: {
      scannedRecords: items.length,
      usableProcessedRecords: usableRecords.length,
      excludedProcessedRecordsMissingSubmissionTimestamp: excludedCount
    },
    main,
    suggest
  };
}


// ================================
// Recruiting app helpers
// ================================

const RECRUITING_CANDIDATE_STATUS = {
  PROSPECT: 'Prospect',
  APPLIED: 'Applied',
  ACTIVE_QUALIFICATION: 'Active Qualification',
  READY_TO_QUALIFY: 'Ready to Qualify',
  QUALIFIED: 'Qualified',
  DISQUALIFIED: 'Disqualified',
  WITHDRAWN: 'Withdrawn',
  DORMANT: 'Dormant'
};

const RECRUITING_CLOSED_STATUSES = new Set([
  RECRUITING_CANDIDATE_STATUS.QUALIFIED,
  RECRUITING_CANDIDATE_STATUS.DISQUALIFIED,
  RECRUITING_CANDIDATE_STATUS.WITHDRAWN,
  RECRUITING_CANDIDATE_STATUS.DORMANT
]);

const RECRUITING_ALLOWED_CANDIDATE_STATUSES = new Set(Object.values(RECRUITING_CANDIDATE_STATUS));
const RECRUITING_ROSTER_HANDOFF_STATUS = {
  NOT_NEEDED: 'Not Needed',
  PENDING: 'Pending',
  CREATED: 'Created',
  LINKED_EXISTING: 'Linked Existing',
  SKIPPED: 'Skipped'
};
const RECRUITING_ALLOWED_ROSTER_HANDOFF_STATUSES = new Set(Object.values(RECRUITING_ROSTER_HANDOFF_STATUS));

const RECRUITING_FOLDER_ACTIVE_STATUSES = new Set([
  RECRUITING_CANDIDATE_STATUS.PROSPECT,
  RECRUITING_CANDIDATE_STATUS.APPLIED,
  RECRUITING_CANDIDATE_STATUS.ACTIVE_QUALIFICATION,
  RECRUITING_CANDIDATE_STATUS.READY_TO_QUALIFY
]);

function isRecruitingFolderActiveStatus(status) {
  return RECRUITING_FOLDER_ACTIVE_STATUSES.has(cleanRecruitingString(status));
}

const RECRUITING_REQUIREMENT_ORDER = [
  'Background Check',
  'Drug Screen',
  'MVR',
  'Contract',
  'Previous Employment',
  'TWIC'
];

const RECRUITING_ALLOWED_REQUIREMENT_RESULTS = new Set(['Satisfactory', 'Unsatisfactory']);
const RECRUITING_REQUIREMENT_RESULT = {
  SATISFACTORY: 'Satisfactory',
  UNSATISFACTORY: 'Unsatisfactory'
};
const RECRUITING_REQUIREMENT_STATUS = {
  NOT_STARTED: 'Not Started',
  REQUESTED: 'Requested',
  RECEIVED: 'Received',
  COMPLETE: 'Complete',
  FAILED: 'Failed',
  WAIVED: 'Waived'
};
const RECRUITING_CORE_REQUIREMENTS = new Set(RECRUITING_REQUIREMENT_ORDER);

const RECRUITING_CANDIDATE_FIELD_SELECT = [
  'Title',
  'CandidateID',
  'FirstName',
  'LastName',
  'DisplayName',
  'CandidateStatus',
  'CandidateType',
  'TeamID',
  'PrimaryPhone',
  'SecondaryPhone',
  'EmailAddress',
  'HomeStreetAddress',
  'HomeCity',
  'HomeState',
  'HomeZip',
  'ApplicationDate',
  'Source',
  'RelationshipType',
  'OwnsTruck',
  'OwnsTrailer',
  'LastContactDate',
  'NextFollowUpDate',
  'QualifiedDate',
  'DisqualifiedDate',
  'DisqualifiedReason',
  'LinkedDriveRosterTruck',
  'RosterHandoffStatus',
  'CandidateFolderPath',
  'NoteSummary',
  'ActiveFlag',
  'QualificationStartedFlag',
  'RecruitingOwnerLookupId',
  'Created',
  'Modified'
].join(',');

const RECRUITING_REQUIREMENT_FIELD_SELECT = [
  'Title',
  'RequirementID',
  'CandidateID',
  'CandidateName',
  'TeamID',
  'RequirementType',
  'RequirementStatus',
  'RequirementResult',
  'RequiredFlag',
  'RequestedDate',
  'ReceivedDate',
  'CompletedDate',
  'ExpirationDate',
  'DocumentURL',
  'Notes',
  'ActiveFlag',
  'Created',
  'Modified'
].join(',');

const RECRUITING_NOTE_FIELD_SELECT = [
  'Title',
  'NoteID',
  'CandidateID',
  'CandidateName',
  'TeamID',
  'NoteDate',
  'NoteType',
  'NoteBody',
  'Source',
  'CreatedByText',
  'Created',
  'Modified'
].join(',');

function getRecruitingSiteId() {
  return process.env.KOLE_SHAREPOINT_SITE_ID || process.env.SITE_ID || '';
}

function getRecruitingSiteUrl() {
  return String(process.env.KOLE_SHAREPOINT_SITE_URL || '').replace(/\/+$/, '');
}

function getRecruitingApplicantsFolderPath() {
  return String(process.env.RECRUITING_APPLICANTS_FOLDER_PATH || '/Safety/Recruiting/Applicants').replace(/\/+$/, '');
}

function encodeSharePointPath(pathValue) {
  return String(pathValue || '')
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join('/');
}

function getRecruitingOneDriveHost() {
  const explicitHost = cleanRecruitingString(process.env.RECRUITING_ONEDRIVE_HOST);
  if (explicitHost) return explicitHost.replace(/^https?:\/\//i, '').replace(/\/+$/, '');

  const siteUrl = getRecruitingSiteUrl();
  try {
    const host = new URL(siteUrl).hostname;
    if (host.endsWith('.sharepoint.com')) {
      return host.replace('.sharepoint.com', '-my.sharepoint.com');
    }
  } catch (_) {
    // Fall through to KOLE default.
  }

  return 'netorgft3137173-my.sharepoint.com';
}

function getRecruitingOneDriveDocumentsRoot() {
  return cleanRecruitingString(
    process.env.RECRUITING_ONEDRIVE_DOCUMENTS_ROOT ||
    '/personal/dispatch_koletrucking_com/Documents'
  ).replace(/\/+$/, '');
}

function getRecruitingFolderUrl(folderPath) {
  const cleanPath = cleanRecruitingString(folderPath);
  if (!cleanPath) return '';
  if (/^https?:\/\//i.test(cleanPath)) return cleanPath;

  // Recruiting folders live in the Dispatch OneDrive, not the KOLE team-site
  // Shared Documents library. CandidateFolderPath is stored as a plain text path
  // such as /Safety/Recruiting/Applicants/Kristopher Michalsky/. Build the
  // OneDrive web URL from the personal Documents root instead of the team site.
  const oneDriveHost = getRecruitingOneDriveHost();
  const documentsRoot = getRecruitingOneDriveDocumentsRoot();
  if (!oneDriveHost || !documentsRoot) return '';

  const normalizedPath = cleanPath.replace(/^\/+|\/+$/g, '');
  const oneDrivePath = normalizedPath.toLowerCase().startsWith('personal/')
    ? `/${normalizedPath}`
    : `${documentsRoot}/${normalizedPath}`;

  return `https://${oneDriveHost}/my?id=${encodeURIComponent(oneDrivePath)}`;
}

function getRecruitingListIds() {
  return {
    candidates: process.env.RECRUITING_CANDIDATES_LIST_ID || '',
    requirements: process.env.QUALIFICATION_REQUIREMENTS_LIST_ID || '',
    notes: process.env.CANDIDATE_NOTES_LIST_ID || ''
  };
}

function assertRecruitingConfig() {
  const siteId = getRecruitingSiteId();
  const lists = getRecruitingListIds();
  const missing = [];

  if (!siteId) missing.push('KOLE_SHAREPOINT_SITE_ID or SITE_ID');
  if (!lists.candidates) missing.push('RECRUITING_CANDIDATES_LIST_ID');
  if (!lists.requirements) missing.push('QUALIFICATION_REQUIREMENTS_LIST_ID');
  if (!lists.notes) missing.push('CANDIDATE_NOTES_LIST_ID');

  if (missing.length) {
    const error = new Error(`Recruiting Graph configuration is missing: ${missing.join(', ')}.`);
    error.statusCode = 500;
    throw error;
  }

  return { siteId, lists };
}

function getRecruitingListItemsUrl(listId, fieldSelect = '', extraQuery = '') {
  const { siteId } = assertRecruitingConfig();
  const expand = fieldSelect ? `fields($select=${fieldSelect})` : 'fields';
  const query = [`$select=id,createdDateTime,lastModifiedDateTime,webUrl,eTag`, `$expand=${expand}`, '$top=999'];
  if (extraQuery) query.push(extraQuery.replace(/^\?/, ''));
  return `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${listId}/items?${query.join('&')}`;
}

function getRecruitingListItemUrl(listId, itemId, fieldSelect = '') {
  const { siteId } = assertRecruitingConfig();
  const expand = fieldSelect ? `fields($select=${fieldSelect})` : 'fields';
  return `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${listId}/items/${encodeURIComponent(itemId)}?$select=id,createdDateTime,lastModifiedDateTime,webUrl,eTag&$expand=${expand}`;
}

async function graphGetRecruiting(token, url) {
  return graphGet(token, url, {
    Prefer: 'HonorNonIndexedQueriesWarningMayFailRandomly'
  });
}

async function getAllRecruitingItems(token, listId, fieldSelect = '') {
  let url = getRecruitingListItemsUrl(listId, fieldSelect);
  const allItems = [];

  while (url) {
    const data = await graphGetRecruiting(token, url);
    allItems.push(...(data.value || []));
    url = data['@odata.nextLink'] || null;
  }

  return allItems;
}

function escapeODataText(value) {
  return String(value || '').replace(/'/g, "''");
}

async function findRecruitingItemsByField(token, listId, fieldSelect, fieldName, fieldValue) {
  const safeValue = escapeODataText(fieldValue);
  const filter = `$filter=fields/${fieldName} eq '${safeValue}'`;
  const url = getRecruitingListItemsUrl(listId, fieldSelect, filter);

  try {
    const data = await graphGetRecruiting(token, url);
    return data.value || [];
  } catch (error) {
    // Non-indexed SharePoint filters can be moody in Graph. The fallback keeps the app useful
    // while the important fields are being indexed.
    const allItems = await getAllRecruitingItems(token, listId, fieldSelect);
    return allItems.filter((item) => String(item?.fields?.[fieldName] || '') === String(fieldValue || ''));
  }
}

function cleanRecruitingString(value) {
  return value == null ? '' : String(value).trim();
}

function normalizeGraphDateOnly(value) {
  return value ? String(value).slice(0, 10) : null;
}

function recruitingBoolean(value, defaultValue = false) {
  return value == null ? defaultValue : value === true;
}

function normalizeRecruitingCandidate(item) {
  const f = item?.fields || {};
  const status = cleanRecruitingString(f.CandidateStatus || RECRUITING_CANDIDATE_STATUS.APPLIED);
  const folderPath = cleanRecruitingString(f.CandidateFolderPath);
  const folderActive = Boolean(folderPath) && isRecruitingFolderActiveStatus(status);

  return {
    spId: String(item?.id || f.id || ''),
    webUrl: item?.webUrl || '',
    etag: item?.eTag || '',
    title: cleanRecruitingString(f.Title),
    candidateId: cleanRecruitingString(f.CandidateID),
    firstName: cleanRecruitingString(f.FirstName),
    lastName: cleanRecruitingString(f.LastName),
    displayName: cleanRecruitingString(f.DisplayName),
    status,
    type: cleanRecruitingString(f.CandidateType),
    teamId: cleanRecruitingString(f.TeamID),
    primaryPhone: cleanRecruitingString(f.PrimaryPhone),
    secondaryPhone: cleanRecruitingString(f.SecondaryPhone),
    email: cleanRecruitingString(f.EmailAddress),
    homeStreet: cleanRecruitingString(f.HomeStreetAddress),
    homeCity: cleanRecruitingString(f.HomeCity),
    homeState: cleanRecruitingString(f.HomeState),
    homeZip: cleanRecruitingString(f.HomeZip),
    applicationDate: normalizeGraphDateOnly(f.ApplicationDate),
    source: cleanRecruitingString(f.Source),
    relationshipType: cleanRecruitingString(f.RelationshipType),
    ownsTruck: recruitingBoolean(f.OwnsTruck, false),
    ownsTrailer: recruitingBoolean(f.OwnsTrailer, false),
    lastContactDate: normalizeGraphDateOnly(f.LastContactDate),
    nextFollowUpDate: normalizeGraphDateOnly(f.NextFollowUpDate),
    qualifiedDate: normalizeGraphDateOnly(f.QualifiedDate),
    disqualifiedDate: normalizeGraphDateOnly(f.DisqualifiedDate),
    disqualifiedReason: cleanRecruitingString(f.DisqualifiedReason),
    linkedDriveRosterTruck: cleanRecruitingString(f.LinkedDriveRosterTruck),
    rosterHandoffStatus: cleanRecruitingString(f.RosterHandoffStatus),
    folderPath,
    folderUrl: folderActive ? getRecruitingFolderUrl(folderPath) : '',
    folderActive,
    noteSummary: cleanRecruitingString(f.NoteSummary),
    active: recruitingBoolean(f.ActiveFlag, false),
    qualificationStarted: recruitingBoolean(f.QualificationStartedFlag, false),
    recruitingOwnerLookupId: cleanRecruitingString(f.RecruitingOwnerLookupId),
    created: item?.createdDateTime || f.Created || null,
    modified: item?.lastModifiedDateTime || f.Modified || null
  };
}

function normalizeRecruitingRequirement(item) {
  const f = item?.fields || {};
  return {
    spId: String(item?.id || f.id || ''),
    webUrl: item?.webUrl || '',
    etag: item?.eTag || '',
    title: cleanRecruitingString(f.Title),
    requirementId: cleanRecruitingString(f.RequirementID),
    candidateId: cleanRecruitingString(f.CandidateID),
    candidateName: cleanRecruitingString(f.CandidateName),
    teamId: cleanRecruitingString(f.TeamID),
    type: cleanRecruitingString(f.RequirementType),
    status: cleanRecruitingString(f.RequirementStatus),
    result: cleanRecruitingString(f.RequirementResult),
    required: recruitingBoolean(f.RequiredFlag, false),
    active: recruitingBoolean(f.ActiveFlag, false),
    requestedDate: normalizeGraphDateOnly(f.RequestedDate),
    receivedDate: normalizeGraphDateOnly(f.ReceivedDate),
    completedDate: normalizeGraphDateOnly(f.CompletedDate),
    expirationDate: normalizeGraphDateOnly(f.ExpirationDate),
    documentUrl: cleanRecruitingString(f.DocumentURL),
    notes: cleanRecruitingString(f.Notes),
    created: item?.createdDateTime || f.Created || null,
    modified: item?.lastModifiedDateTime || f.Modified || null
  };
}

function normalizeRecruitingNote(item) {
  const f = item?.fields || {};
  return {
    spId: String(item?.id || f.id || ''),
    webUrl: item?.webUrl || '',
    etag: item?.eTag || '',
    title: cleanRecruitingString(f.Title),
    noteId: cleanRecruitingString(f.NoteID),
    candidateId: cleanRecruitingString(f.CandidateID),
    candidateName: cleanRecruitingString(f.CandidateName),
    teamId: cleanRecruitingString(f.TeamID),
    noteDate: normalizeGraphDateOnly(f.NoteDate),
    noteType: cleanRecruitingString(f.NoteType),
    noteBody: cleanRecruitingString(f.NoteBody),
    source: cleanRecruitingString(f.Source),
    createdByText: cleanRecruitingString(f.CreatedByText),
    created: item?.createdDateTime || f.Created || null,
    modified: item?.lastModifiedDateTime || f.Modified || null
  };
}

function sortRecruitingCandidates(a, b) {
  const statusWeight = {
    [RECRUITING_CANDIDATE_STATUS.READY_TO_QUALIFY]: 0,
    [RECRUITING_CANDIDATE_STATUS.ACTIVE_QUALIFICATION]: 1,
    [RECRUITING_CANDIDATE_STATUS.APPLIED]: 2,
    [RECRUITING_CANDIDATE_STATUS.PROSPECT]: 3,
    [RECRUITING_CANDIDATE_STATUS.QUALIFIED]: 4,
    [RECRUITING_CANDIDATE_STATUS.DORMANT]: 5,
    [RECRUITING_CANDIDATE_STATUS.DISQUALIFIED]: 6,
    [RECRUITING_CANDIDATE_STATUS.WITHDRAWN]: 7
  };

  const aWeight = statusWeight[a.status] ?? 99;
  const bWeight = statusWeight[b.status] ?? 99;
  if (aWeight !== bWeight) return aWeight - bWeight;

  return String(b.applicationDate || b.created || '').localeCompare(String(a.applicationDate || a.created || '')) ||
    String(a.displayName || a.title).localeCompare(String(b.displayName || b.title));
}

function sortRecruitingRequirements(a, b) {
  const aIndex = RECRUITING_REQUIREMENT_ORDER.indexOf(a.type);
  const bIndex = RECRUITING_REQUIREMENT_ORDER.indexOf(b.type);
  return (aIndex === -1 ? 99 : aIndex) - (bIndex === -1 ? 99 : bIndex) ||
    String(a.type).localeCompare(String(b.type));
}

function getRecruitingRequirementFreshness(requirement) {
  const parsed = Date.parse(requirement?.modified || requirement?.completedDate || requirement?.receivedDate || requirement?.requestedDate || requirement?.created || '');
  if (!Number.isNaN(parsed)) return parsed;
  const fallbackId = Number(requirement?.spId || 0);
  return Number.isFinite(fallbackId) ? fallbackId : 0;
}

function dedupeRecruitingRequirements(requirements = []) {
  const latestByCandidateAndType = new Map();

  requirements.forEach((requirement) => {
    const candidateId = cleanRecruitingString(requirement?.candidateId);
    const type = cleanRecruitingString(requirement?.type || requirement?.requirementId || requirement?.spId);
    if (!candidateId || !type) return;

    const key = `${candidateId}::${type}`;
    const current = latestByCandidateAndType.get(key);

    if (!current || getRecruitingRequirementFreshness(requirement) >= getRecruitingRequirementFreshness(current)) {
      latestByCandidateAndType.set(key, requirement);
    }
  });

  return Array.from(latestByCandidateAndType.values()).sort(sortRecruitingRequirements);
}

function sortRecruitingNotes(a, b) {
  return String(b.noteDate || b.created || '').localeCompare(String(a.noteDate || a.created || '')) ||
    String(b.created || '').localeCompare(String(a.created || ''));
}

function getRecruitingCandidateTitle(lastName, firstName, displayName) {
  const last = cleanRecruitingString(lastName);
  const first = cleanRecruitingString(firstName);
  if (last && first) return `${last}, ${first}`;
  return cleanRecruitingString(displayName || [first, last].filter(Boolean).join(' ')) || 'New Candidate';
}

function getRecruitingDisplayName(firstName, lastName, fallback = '') {
  return cleanRecruitingString([firstName, lastName].map(cleanRecruitingString).filter(Boolean).join(' ')) || cleanRecruitingString(fallback);
}

function getRecruitingPayloadValue(body = {}, ...keys) {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(body, key)) {
      const value = cleanRecruitingString(body[key]);
      if (value) return value;
    }
  }

  return '';
}

function getRecruitingCandidateId(applicationDate, itemId) {
  const dateKey = isValidDateInput(applicationDate) ? applicationDate.replace(/-/g, '') : formatEasternDate().replace(/-/g, '');
  return `CAND-${dateKey}-${String(itemId || '').padStart(6, '0')}`;
}

function getRecruitingFolderPath(displayName) {
  const name = cleanRecruitingString(displayName).replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim();
  return name ? `${getRecruitingApplicantsFolderPath()}/${name}/` : '';
}

function buildRecruitingDashboard(candidates, requirements) {
  const today = formatEasternDate();
  const monthPrefix = today.slice(0, 7);
  const openStatuses = new Set([
    RECRUITING_CANDIDATE_STATUS.PROSPECT,
    RECRUITING_CANDIDATE_STATUS.APPLIED,
    RECRUITING_CANDIDATE_STATUS.ACTIVE_QUALIFICATION,
    RECRUITING_CANDIDATE_STATUS.READY_TO_QUALIFY
  ]);

  const readyToQualify = candidates.filter((candidate) => candidate.status === RECRUITING_CANDIDATE_STATUS.READY_TO_QUALIFY);
  const followUpDue = candidates.filter((candidate) =>
    candidate.nextFollowUpDate &&
    candidate.nextFollowUpDate <= today &&
    !RECRUITING_CLOSED_STATUSES.has(candidate.status)
  );
  const candidateIds = new Set(candidates.map((candidate) => candidate.candidateId).filter(Boolean));
  const currentRequirements = dedupeRecruitingRequirements(requirements);
  const activeRequirements = currentRequirements.filter((requirement) =>
    candidateIds.has(requirement.candidateId) && requirement.active && requirement.result !== 'Satisfactory'
  );
  const openCandidates = candidates.filter((candidate) => openStatuses.has(candidate.status));

  const byStatus = candidates.reduce((acc, candidate) => {
    acc[candidate.status || 'Unknown'] = (acc[candidate.status || 'Unknown'] || 0) + 1;
    return acc;
  }, {});

  return {
    totalCandidates: candidates.length,
    openCandidates: openCandidates.length,
    readyToQualify: readyToQualify.length,
    followUpDue: followUpDue.length,
    activeQualification: byStatus[RECRUITING_CANDIDATE_STATUS.ACTIVE_QUALIFICATION] || 0,
    applied: byStatus[RECRUITING_CANDIDATE_STATUS.APPLIED] || 0,
    qualifiedThisMonth: candidates.filter((candidate) => String(candidate.qualifiedDate || '').startsWith(monthPrefix)).length,
    dormantThisMonth: candidates.filter((candidate) => candidate.status === RECRUITING_CANDIDATE_STATUS.DORMANT && String(candidate.modified || '').startsWith(monthPrefix)).length,
    openRequirementLines: activeRequirements.length,
    byStatus
  };
}

async function getRecruitingProfile(token, candidateId) {
  const { lists } = assertRecruitingConfig();
  const candidateItems = await findRecruitingItemsByField(token, lists.candidates, RECRUITING_CANDIDATE_FIELD_SELECT, 'CandidateID', candidateId);

  if (!candidateItems.length) {
    const error = new Error(`No recruiting candidate was found for ${candidateId}.`);
    error.statusCode = 404;
    throw error;
  }

  const candidate = normalizeRecruitingCandidate(candidateItems[0]);
  const [requirementItems, noteItems] = await Promise.all([
    findRecruitingItemsByField(token, lists.requirements, RECRUITING_REQUIREMENT_FIELD_SELECT, 'CandidateID', candidate.candidateId),
    findRecruitingItemsByField(token, lists.notes, RECRUITING_NOTE_FIELD_SELECT, 'CandidateID', candidate.candidateId)
  ]);

  let teamMembers = [];
  if (candidate.teamId) {
    const teamItems = await findRecruitingItemsByField(token, lists.candidates, RECRUITING_CANDIDATE_FIELD_SELECT, 'TeamID', candidate.teamId);
    teamMembers = teamItems
      .map(normalizeRecruitingCandidate)
      .filter((member) => member.candidateId !== candidate.candidateId)
      .sort(sortRecruitingCandidates);
  }

  return {
    candidate,
    requirements: dedupeRecruitingRequirements(requirementItems.map(normalizeRecruitingRequirement)),
    notes: noteItems.map(normalizeRecruitingNote).sort(sortRecruitingNotes),
    teamMembers
  };
}

function buildRecruitingCandidateFieldsFromBody(body = {}) {
  const firstName = cleanRecruitingString(getRecruitingPayloadValue(body, 'firstName', 'FirstName'));
  const lastName = cleanRecruitingString(getRecruitingPayloadValue(body, 'lastName', 'LastName'));
  const displayName = getRecruitingDisplayName(
    firstName,
    lastName,
    getRecruitingPayloadValue(body, 'displayName', 'DisplayName')
  );
  const applicationDate = isValidDateInput(body.applicationDate || body.ApplicationDate)
    ? String(body.applicationDate || body.ApplicationDate)
    : formatEasternDate();
  const fields = {
    Title: getRecruitingCandidateTitle(lastName, firstName, displayName),
    FirstName: firstName,
    LastName: lastName,
    DisplayName: displayName,
    CandidateStatus: RECRUITING_CANDIDATE_STATUS.APPLIED,
    CandidateType: normalizeDriverFunction(body.candidateType || body.CandidateType, 'Solo'),
    PrimaryPhone: cleanRecruitingString(body.primaryPhone || body.PrimaryPhone),
    SecondaryPhone: cleanRecruitingString(body.secondaryPhone || body.SecondaryPhone),
    EmailAddress: cleanRecruitingString(body.email || body.emailAddress || body.EmailAddress),
    HomeStreetAddress: cleanRecruitingString(body.homeStreet || body.homeStreetAddress || body.HomeStreetAddress),
    HomeCity: cleanRecruitingString(body.homeCity || body.HomeCity),
    HomeState: cleanRecruitingString(body.homeState || body.HomeState).toUpperCase(),
    HomeZip: cleanRecruitingString(body.homeZip || body.HomeZip),
    ApplicationDate: applicationDate,
    Source: cleanRecruitingString(body.source || body.Source || 'Referral') || 'Referral',
    RelationshipType: cleanRecruitingString(body.relationshipType || body.RelationshipType || 'Percentage') || 'Percentage',
    OwnsTruck: body.ownsTruck !== false,
    OwnsTrailer: body.ownsTrailer === true,
    ActiveFlag: true,
    QualificationStartedFlag: false
  };

  const teamId = cleanRecruitingString(body.teamId || body.TeamID);
  if (teamId) fields.TeamID = teamId;

  return fields;
}

function buildRecruitingCandidatePatchFromBody(body = {}) {
  const allowedFields = {
    firstName: 'FirstName',
    lastName: 'LastName',
    displayName: 'DisplayName',
    status: 'CandidateStatus',
    candidateType: 'CandidateType',
    teamId: 'TeamID',
    primaryPhone: 'PrimaryPhone',
    secondaryPhone: 'SecondaryPhone',
    email: 'EmailAddress',
    homeStreet: 'HomeStreetAddress',
    homeCity: 'HomeCity',
    homeState: 'HomeState',
    homeZip: 'HomeZip',
    source: 'Source',
    relationshipType: 'RelationshipType',
    disqualifiedReason: 'DisqualifiedReason',
    linkedDriveRosterTruck: 'LinkedDriveRosterTruck',
    rosterHandoffStatus: 'RosterHandoffStatus',
    noteSummary: 'NoteSummary'
  };
  const dateFields = {
    lastContactDate: 'LastContactDate',
    nextFollowUpDate: 'NextFollowUpDate'
  };
  const patch = {};

  Object.entries(allowedFields).forEach(([inputKey, fieldName]) => {
    if (Object.prototype.hasOwnProperty.call(body, inputKey)) {
      patch[fieldName] = cleanRecruitingString(body[inputKey]);
    }
  });

  Object.entries(dateFields).forEach(([inputKey, fieldName]) => {
    if (Object.prototype.hasOwnProperty.call(body, inputKey)) {
      const value = cleanRecruitingString(body[inputKey]);
      patch[fieldName] = value || null;
    }
  });

  if (Object.prototype.hasOwnProperty.call(patch, 'CandidateType')) {
    patch.CandidateType = normalizeDriverFunction(patch.CandidateType);
  }

  if (Object.prototype.hasOwnProperty.call(body, 'ownsTruck')) patch.OwnsTruck = body.ownsTruck === true;
  if (Object.prototype.hasOwnProperty.call(body, 'ownsTrailer')) patch.OwnsTrailer = body.ownsTrailer === true;
  if (Object.prototype.hasOwnProperty.call(body, 'active')) patch.ActiveFlag = body.active === true;

  if (patch.CandidateStatus) {
    if (!RECRUITING_ALLOWED_CANDIDATE_STATUSES.has(patch.CandidateStatus)) {
      const error = new Error('Candidate status is not allowed.');
      error.statusCode = 400;
      throw error;
    }

    if (RECRUITING_CLOSED_STATUSES.has(patch.CandidateStatus)) {
      patch.ActiveFlag = false;
      patch.QualificationStartedFlag = false;
      patch.NextFollowUpDate = null;

      if (patch.CandidateStatus === RECRUITING_CANDIDATE_STATUS.DISQUALIFIED) {
        patch.DisqualifiedDate = patch.DisqualifiedDate || formatEasternDate();
        patch.DisqualifiedReason = patch.DisqualifiedReason || 'Manually disqualified in Kole Connect';
      }
    } else {
      patch.ActiveFlag = true;

      if (patch.CandidateStatus === RECRUITING_CANDIDATE_STATUS.ACTIVE_QUALIFICATION) {
        patch.QualificationStartedFlag = true;

        if (cleanRecruitingString(body.currentStatus) === RECRUITING_CANDIDATE_STATUS.DORMANT) {
          patch.LastContactDate = formatEasternDate();
        }
      }

      if (patch.CandidateStatus !== RECRUITING_CANDIDATE_STATUS.DISQUALIFIED) {
        patch.DisqualifiedDate = null;
        patch.DisqualifiedReason = '';
      }
    }
  }

  if (patch.RosterHandoffStatus && !RECRUITING_ALLOWED_ROSTER_HANDOFF_STATUSES.has(patch.RosterHandoffStatus)) {
    const error = new Error('Roster handoff status is not allowed.');
    error.statusCode = 400;
    throw error;
  }

  if (patch.FirstName || patch.LastName || patch.DisplayName) {
    const firstName = patch.FirstName || cleanRecruitingString(body.currentFirstName);
    const lastName = patch.LastName || cleanRecruitingString(body.currentLastName);
    const displayName = patch.DisplayName || getRecruitingDisplayName(firstName, lastName);
    patch.DisplayName = displayName;
    patch.Title = getRecruitingCandidateTitle(lastName, firstName, displayName);
  }

  return patch;
}


async function inactivateRecruitingRequirementsForCandidate(token, siteId, listId, requirements = []) {
  const activeRequirements = (requirements || []).filter((requirement) => requirement?.spId && requirement.active !== false);

  await Promise.all(activeRequirements.map((requirement) => graphPatch(
    token,
    `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${listId}/items/${encodeURIComponent(requirement.spId)}/fields`,
    { ActiveFlag: false }
  )));

  return activeRequirements.length;
}

function buildCandidateNoteFields(candidate, body = {}) {
  const noteBody = cleanRecruitingString(body.noteBody || body.body || body.NoteBody);
  const noteType = cleanRecruitingString(body.noteType || body.NoteType || 'Internal') || 'Internal';
  const noteDate = isValidDateInput(body.noteDate || body.NoteDate) ? String(body.noteDate || body.NoteDate) : formatEasternDate();

  if (!noteBody) {
    const error = new Error('Enter a candidate note before saving.');
    error.statusCode = 400;
    throw error;
  }

  const candidateName = candidate.title || getRecruitingCandidateTitle(candidate.lastName, candidate.firstName, candidate.displayName);
  const noteId = `CN-KC-${formatEasternTimestampText().replace(/[-: ]/g, '')}-${candidate.candidateId}`;

  return {
    Title: `${candidateName} - ${noteDate} - ${noteType}`,
    NoteID: noteId,
    CandidateID: candidate.candidateId,
    CandidateName: candidateName,
    TeamID: candidate.teamId || '',
    NoteDate: noteDate,
    NoteType: noteType,
    NoteBody: noteBody,
    Source: 'Kole Connect',
    CreatedByText: cleanRecruitingString(body.createdByText || 'Kole Connect') || 'Kole Connect'
  };
}


function hasOwnRecruitingField(body, key) {
  return Object.prototype.hasOwnProperty.call(body || {}, key);
}

function getRequestedRequirementResult(body = {}) {
  if (hasOwnRecruitingField(body, 'result')) {
    return { provided: true, value: cleanRecruitingString(body.result) };
  }
  if (hasOwnRecruitingField(body, 'RequirementResult')) {
    return { provided: true, value: cleanRecruitingString(body.RequirementResult) };
  }
  return { provided: false, value: '' };
}

function isRecruitingTwicRequirementType(value) {
  return cleanRecruitingString(value).toLowerCase() === 'twic';
}

function isRecruitingTwicWaiverRequest(body = {}, currentRequirement = null, patch = {}) {
  if (!isRecruitingTwicRequirementType(currentRequirement?.type)) return false;

  const requestedStatus = cleanRecruitingString(body.status || body.RequirementStatus);

  return (
    body.waived === true ||
    body.isWaived === true ||
    body.waiver === true ||
    requestedStatus === RECRUITING_REQUIREMENT_STATUS.WAIVED ||
    patch.RequirementStatus === RECRUITING_REQUIREMENT_STATUS.WAIVED ||
    patch.RequiredFlag === false
  );
}

function getReopenedRequirementStatus(currentRequirement, patch = {}) {
  if (patch.ReceivedDate || currentRequirement.receivedDate) return RECRUITING_REQUIREMENT_STATUS.RECEIVED;
  if (patch.RequestedDate || currentRequirement.requestedDate) return RECRUITING_REQUIREMENT_STATUS.REQUESTED;
  return RECRUITING_REQUIREMENT_STATUS.NOT_STARTED;
}

function getBigSixDisqualifiedReason(requirementType, body = {}) {
  return cleanRecruitingString(body.disqualifiedReason || body.DisqualifiedReason) || `Unsatisfactory ${requirementType || 'qualification requirement'}`;
}

function getCandidatePatchForRequirementState(candidate, currentRequirement, requestedResult, body = {}) {
  const isCoreRequirement = RECRUITING_CORE_REQUIREMENTS.has(currentRequirement.type);
  if (!isCoreRequirement || !requestedResult.provided) return null;

  if (requestedResult.value === RECRUITING_REQUIREMENT_RESULT.UNSATISFACTORY) {
    return {
      CandidateStatus: RECRUITING_CANDIDATE_STATUS.DISQUALIFIED,
      DisqualifiedDate: formatEasternDate(),
      DisqualifiedReason: getBigSixDisqualifiedReason(currentRequirement.type, body),
      ActiveFlag: false,
      QualificationStartedFlag: false
    };
  }

  if (requestedResult.value === '') {
    const shouldReopen = [
      RECRUITING_CANDIDATE_STATUS.READY_TO_QUALIFY,
      RECRUITING_CANDIDATE_STATUS.DISQUALIFIED
    ].includes(candidate.status);

    if (!shouldReopen) return null;

    const patch = {
      CandidateStatus: RECRUITING_CANDIDATE_STATUS.ACTIVE_QUALIFICATION,
      ActiveFlag: true,
      QualificationStartedFlag: true
    };

    if (candidate.status === RECRUITING_CANDIDATE_STATUS.DISQUALIFIED) {
      patch.DisqualifiedDate = null;
      patch.DisqualifiedReason = '';
    }

    return patch;
  }

  return null;
}

function buildRequirementPatchFromBody(body = {}, currentRequirement = null) {
  const patch = {};
  const status = cleanRecruitingString(body.status || body.RequirementStatus);
  const requestedResult = getRequestedRequirementResult(body);

  if (status) patch.RequirementStatus = status;

  if (requestedResult.provided) {
    const result = requestedResult.value;
    if (result && !RECRUITING_ALLOWED_REQUIREMENT_RESULTS.has(result)) {
      const error = new Error('Requirement result must be blank, Satisfactory, or Unsatisfactory.');
      error.statusCode = 400;
      throw error;
    }
    patch.RequirementResult = result || null;
  }

  if (Object.prototype.hasOwnProperty.call(body, 'required')) patch.RequiredFlag = body.required === true;
  if (Object.prototype.hasOwnProperty.call(body, 'active')) patch.ActiveFlag = body.active === true;
  if (Object.prototype.hasOwnProperty.call(body, 'requestedDate')) patch.RequestedDate = cleanRecruitingString(body.requestedDate) || null;
  if (Object.prototype.hasOwnProperty.call(body, 'receivedDate')) patch.ReceivedDate = cleanRecruitingString(body.receivedDate) || null;
  if (Object.prototype.hasOwnProperty.call(body, 'completedDate')) patch.CompletedDate = cleanRecruitingString(body.completedDate) || null;
  if (Object.prototype.hasOwnProperty.call(body, 'expirationDate')) patch.ExpirationDate = cleanRecruitingString(body.expirationDate) || null;
  if (Object.prototype.hasOwnProperty.call(body, 'documentUrl')) patch.DocumentURL = cleanRecruitingString(body.documentUrl);
  if (Object.prototype.hasOwnProperty.call(body, 'notes')) patch.Notes = cleanRecruitingString(body.notes);

  if (currentRequirement && RECRUITING_CORE_REQUIREMENTS.has(currentRequirement.type) && requestedResult.provided) {
    if (requestedResult.value === '') {
      patch.RequirementResult = null;
      patch.RequirementStatus = getReopenedRequirementStatus(currentRequirement, patch);
      patch.CompletedDate = null;
      patch.ActiveFlag = true;
      if (isRecruitingTwicRequirementType(currentRequirement.type)) patch.RequiredFlag = true;
    } else if (requestedResult.value === RECRUITING_REQUIREMENT_RESULT.UNSATISFACTORY) {
      patch.RequirementStatus = RECRUITING_REQUIREMENT_STATUS.FAILED;
      patch.ActiveFlag = false;
      if (!patch.CompletedDate) patch.CompletedDate = formatEasternDate();
    } else if (requestedResult.value === RECRUITING_REQUIREMENT_RESULT.SATISFACTORY) {
      const isTwicWaiver = isRecruitingTwicWaiverRequest(body, currentRequirement, patch);
      patch.RequirementStatus = isTwicWaiver
        ? RECRUITING_REQUIREMENT_STATUS.WAIVED
        : RECRUITING_REQUIREMENT_STATUS.COMPLETE;
      patch.ActiveFlag = false;
      if (isTwicWaiver) patch.RequiredFlag = false;
      if (!patch.CompletedDate) patch.CompletedDate = formatEasternDate();
    }
  }

  return patch;
}

app.get('/recruiting/dashboard', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const { lists } = assertRecruitingConfig();
    const token = await getGraphToken();
    const [candidateItems, requirementItems] = await Promise.all([
      getAllRecruitingItems(token, lists.candidates, RECRUITING_CANDIDATE_FIELD_SELECT),
      getAllRecruitingItems(token, lists.requirements, RECRUITING_REQUIREMENT_FIELD_SELECT)
    ]);

    const candidates = candidateItems.map(normalizeRecruitingCandidate).sort(sortRecruitingCandidates);
    const requirements = requirementItems.map(normalizeRecruitingRequirement).sort(sortRecruitingRequirements);
    const currentRequirements = dedupeRecruitingRequirements(requirements);
    const candidateIds = new Set(candidates.map((candidate) => candidate.candidateId).filter(Boolean));
    const summary = buildRecruitingDashboard(candidates, currentRequirements);
    const today = formatEasternDate();

    res.json({
      success: true,
      generatedAt: `${formatEasternTimestamp()} Eastern`,
      summary,
      candidates,
      readyToQualify: candidates.filter((candidate) => candidate.status === RECRUITING_CANDIDATE_STATUS.READY_TO_QUALIFY),
      followUpDue: candidates.filter((candidate) =>
        candidate.nextFollowUpDate && candidate.nextFollowUpDate <= today && !RECRUITING_CLOSED_STATUSES.has(candidate.status)
      ),
      openRequirements: currentRequirements.filter((requirement) =>
        candidateIds.has(requirement.candidateId) && requirement.active && requirement.result !== 'Satisfactory'
      )
    });
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to load recruiting dashboard.'
    });
  }
}));


app.get('/recruiting/snapshot', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const report = await getRecruitingSnapshotReportPayload({
      months: req.query.months
    });
    res.json(report);
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to load Recruiting Snapshot.'
    });
  }
}));

app.get('/recruiting/candidates', requireLookupAccess, async (req, res) => {
  try {
    const { lists } = assertRecruitingConfig();
    const token = await getGraphToken();
    const items = await getAllRecruitingItems(token, lists.candidates, RECRUITING_CANDIDATE_FIELD_SELECT);
    let candidates = items.map(normalizeRecruitingCandidate).sort(sortRecruitingCandidates);
    const status = cleanRecruitingString(req.query.status);
    const search = cleanRecruitingString(req.query.search).toLowerCase();

    if (status && status !== 'All') {
      candidates = candidates.filter((candidate) => candidate.status === status);
    }

    if (search) {
      candidates = candidates.filter((candidate) => [
        candidate.candidateId,
        candidate.displayName,
        candidate.title,
        candidate.email,
        candidate.primaryPhone,
        candidate.teamId
      ].some((value) => String(value || '').toLowerCase().includes(search)));
    }

    res.json({ success: true, count: candidates.length, candidates });
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({ success: false, error: error.message || 'Unable to load recruiting candidates.' });
  }
});

app.get('/recruiting/candidates/:candidateId/profile', requireLookupAccess, async (req, res) => {
  try {
    const candidateId = cleanRecruitingString(req.params.candidateId);
    if (!candidateId) return res.status(400).json({ success: false, error: 'CandidateID is required.' });

    const token = await getGraphToken();
    const profile = await getRecruitingProfile(token, candidateId);
    res.json({ success: true, ...profile });
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({ success: false, error: error.message || 'Unable to load candidate profile.' });
  }
});

app.post('/recruiting/candidates', requireLookupAccess, async (req, res) => {
  try {
    const { siteId, lists } = assertRecruitingConfig();
    const token = await getGraphToken();
    const fields = buildRecruitingCandidateFieldsFromBody(req.body);
    const displayName = getRecruitingDisplayName(fields.FirstName, fields.LastName, fields.DisplayName);
    fields.DisplayName = displayName;
    fields.Title = getRecruitingCandidateTitle(fields.LastName, fields.FirstName, displayName);

    if (!fields.FirstName && !fields.LastName && !fields.DisplayName) {
      return res.status(400).json({ success: false, error: 'Enter at least a first name, last name, or display name.' });
    }

    const createdItem = await graphPost(token, `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${lists.candidates}/items`, { fields });
    const itemId = createdItem.id || createdItem?.fields?.id;
    const candidateId = getRecruitingCandidateId(fields.ApplicationDate, itemId);
    const folderPath = getRecruitingFolderPath(displayName);

    await graphPatch(token, `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${lists.candidates}/items/${encodeURIComponent(itemId)}/fields`, {
      CandidateID: candidateId,
      DisplayName: displayName,
      CandidateFolderPath: folderPath
    });

    const refreshed = await graphGetRecruiting(token, getRecruitingListItemUrl(lists.candidates, itemId, RECRUITING_CANDIDATE_FIELD_SELECT));

    res.status(201).json({
      success: true,
      message: `${displayName || fields.Title} added to Recruiting Candidates.`,
      candidate: normalizeRecruitingCandidate(refreshed)
    });
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({ success: false, error: error.message || 'Unable to create recruiting candidate.' });
  }
});

app.patch('/recruiting/candidates/:candidateId', requireLookupAccess, async (req, res) => {
  try {
    const { siteId, lists } = assertRecruitingConfig();
    const candidateId = cleanRecruitingString(req.params.candidateId);
    const token = await getGraphToken();
    const profile = await getRecruitingProfile(token, candidateId);
    const patch = buildRecruitingCandidatePatchFromBody({
      ...req.body,
      currentFirstName: profile.candidate.firstName,
      currentLastName: profile.candidate.lastName,
      currentStatus: profile.candidate.status
    });

    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ success: false, error: 'No candidate fields were provided to update.' });
    }

    await graphPatch(token, `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${lists.candidates}/items/${encodeURIComponent(profile.candidate.spId)}/fields`, patch);

    let closedRequirementCount = 0;
    if (patch.CandidateStatus && RECRUITING_CLOSED_STATUSES.has(patch.CandidateStatus)) {
      closedRequirementCount = await inactivateRecruitingRequirementsForCandidate(token, siteId, lists.requirements, profile.requirements);
    }

    const updatedProfile = await getRecruitingProfile(token, candidateId);
    const message = patch.CandidateStatus
      ? `${updatedProfile.candidate.displayName || updatedProfile.candidate.title || 'Candidate'} moved to ${patch.CandidateStatus}.${closedRequirementCount ? ` ${closedRequirementCount} open qualification row${closedRequirementCount === 1 ? '' : 's'} inactivated.` : ''}`
      : 'Candidate updated.';
    res.json({ success: true, message, ...updatedProfile });
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({ success: false, error: error.message || 'Unable to update recruiting candidate.' });
  }
});

app.post('/recruiting/candidates/:candidateId/start-qualification', requireLookupAccess, async (req, res) => {
  try {
    const { siteId, lists } = assertRecruitingConfig();
    const candidateId = cleanRecruitingString(req.params.candidateId);
    const token = await getGraphToken();
    const profile = await getRecruitingProfile(token, candidateId);

    if (RECRUITING_CLOSED_STATUSES.has(profile.candidate.status)) {
      return res.status(400).json({ success: false, error: 'Closed candidates cannot be moved to Active Qualification.' });
    }

    await graphPatch(token, `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${lists.candidates}/items/${encodeURIComponent(profile.candidate.spId)}/fields`, {
      CandidateStatus: RECRUITING_CANDIDATE_STATUS.ACTIVE_QUALIFICATION,
      ActiveFlag: true,
      LastContactDate: formatEasternDate()
    });

    const updatedProfile = await getRecruitingProfile(token, candidateId);
    res.json({ success: true, message: 'Candidate moved to Active Qualification. Power Automate will seed qualification requirements.', ...updatedProfile });
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({ success: false, error: error.message || 'Unable to start candidate qualification.' });
  }
});

app.post('/recruiting/candidates/:candidateId/mark-qualified', requireLookupAccess, async (req, res) => {
  try {
    const { siteId, lists } = assertRecruitingConfig();
    const candidateId = cleanRecruitingString(req.params.candidateId);
    const token = await getGraphToken();
    const profile = await getRecruitingProfile(token, candidateId);

    if (profile.candidate.status !== RECRUITING_CANDIDATE_STATUS.READY_TO_QUALIFY) {
      return res.status(400).json({ success: false, error: 'Only Ready to Qualify candidates can be marked Qualified from the app.' });
    }

    await graphPatch(token, `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${lists.candidates}/items/${encodeURIComponent(profile.candidate.spId)}/fields`, {
      CandidateStatus: RECRUITING_CANDIDATE_STATUS.QUALIFIED,
      RosterHandoffStatus: RECRUITING_ROSTER_HANDOFF_STATUS.PENDING,
      LastContactDate: formatEasternDate(),
      ActiveFlag: false,
      QualificationStartedFlag: false,
      NextFollowUpDate: null
    });

    const updatedProfile = await getRecruitingProfile(token, candidateId);
    res.json({ success: true, message: 'Candidate marked Qualified. Driver Roster handoff is pending.', ...updatedProfile });
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({ success: false, error: error.message || 'Unable to mark candidate Qualified.' });
  }
});

app.post('/recruiting/candidates/:candidateId/driver-roster', requireLookupAccess, async (req, res) => {
  let lockedCandidate = '';
  let lockedTruck = '';
  let createAttempted = false;
  try {
    const { siteId: recruitingSiteId, lists } = assertRecruitingConfig();
    const { siteId: rosterSiteId, listId: driverRosterListId } = assertDriverRosterConfig();
    const candidateId = cleanRecruitingString(req.params.candidateId);
    const token = await getGraphToken();
    const profile = await getRecruitingProfile(token, candidateId);

    if (profile.candidate.status !== RECRUITING_CANDIDATE_STATUS.QUALIFIED) {
      return res.status(400).json({ success: false, error: 'Only Qualified candidates can be ported to Driver Roster.' });
    }
    if (profile.candidate.linkedDriveRosterTruck || profile.candidate.rosterHandoffStatus === RECRUITING_ROSTER_HANDOFF_STATUS.CREATED) {
      return res.status(409).json({ success: false, error: 'This candidate already has a Driver Roster record. Reload the candidate before continuing.' });
    }
    if (inFlightRecruitingRosterCreates.has(candidateId)) {
      return res.status(409).json({ success: false, error: 'This candidate is already being added to Driver Roster. Wait for that save to finish.' });
    }
    inFlightRecruitingRosterCreates.add(candidateId);
    lockedCandidate = candidateId;

    const fields = buildDriverRosterFieldsFromRecruitingCandidate(profile.candidate, req.body);
    driverKernelService.validate(fields);
    const truckKey = normalizeTruckKey(fields.Trucks);
    if (inFlightDriverRosterTruckEdits.has(truckKey)) {
      return res.status(409).json({ success: false, error: 'That truck assignment is being saved. Try again after it finishes.' });
    }
    inFlightDriverRosterTruckEdits.add(truckKey);
    lockedTruck = truckKey;
    const existingRoster = await findActiveDriverRosterMatchByTruck(token, fields.Trucks);

    if (existingRoster) {
      return res.status(409).json({
        success: false,
        error: `Truck ${fields.Trucks} already has an active Driver Roster record for ${existingRoster.tmsName || existingRoster.operatorTeamName || 'another driver'}.`
      });
    }

    createAttempted = true;
    const createdItem = await graphPost(
      token,
      `https://graph.microsoft.com/v1.0/sites/${rosterSiteId}/lists/${driverRosterListId}/items`,
      { fields }
    );
    clearDriverRosterMutationCaches();
    const createdItemId = String(createdItem.id || createdItem?.fields?.id || '');
    if (!/^\d+$/.test(createdItemId)) {
      throw driverRosterEditError('The create outcome could not be confirmed. Reload Driver Roster before creating another record.', 502);
    }
    let refreshedRosterItem = { ...createdItem, id: createdItemId, fields: { ...fields, ...createdItem.fields } };
    const warnings = [];
    try { refreshedRosterItem = await getDriverRosterItemById(token, createdItemId); }
    catch { warnings.push('The saved roster values are shown; the latest server view could not be reloaded.'); }
    const driverKernel = await driverKernelService.send(token, 'ADD', { id: createdItemId, fields });

    try {
      await graphPatch(token, `https://graph.microsoft.com/v1.0/sites/${recruitingSiteId}/lists/${lists.candidates}/items/${encodeURIComponent(profile.candidate.spId)}/fields`, {
        LinkedDriveRosterTruck: fields.Trucks,
        RosterHandoffStatus: RECRUITING_ROSTER_HANDOFF_STATUS.CREATED,
        ActiveFlag: false,
        QualificationStartedFlag: false,
        NextFollowUpDate: null
      });
    } catch {
      warnings.push('The driver was created, but the Recruiting link could not be confirmed. Check the existing roster record before taking further handoff actions.');
    }

    try {
      await graphPost(token, `https://graph.microsoft.com/v1.0/sites/${recruitingSiteId}/lists/${lists.notes}/items`, {
        fields: buildCandidateNoteFields(profile.candidate, {
          noteType: 'System',
          noteBody: `Created Driver Roster record for truck ${fields.Trucks}. TMS Name: ${fields.TMSName || '-'}; Operator / Team: ${fields.Operator_x002f_TeamName || '-'}.`,
          noteDate: formatEasternDate()
        })
      });
    } catch {
      warnings.push('The driver was created, but the Recruiting system note could not be recorded.');
    }

    let updatedProfile = { ...profile, candidate: { ...profile.candidate,
      linkedDriveRosterTruck: fields.Trucks, rosterHandoffStatus: RECRUITING_ROSTER_HANDOFF_STATUS.CREATED } };
    try { updatedProfile = await getRecruitingProfile(token, candidateId); }
    catch { warnings.push('Recruiting could not be refreshed. The saved driver is shown.'); }

    res.status(201).json({
      success: true,
      created: true,
      message: `Driver Roster record created. ${driverKernel.status === 'queued' ? driverKernel.message : ''}`.trim(),
      warning: warnings.join(' '),
      driverKernel,
      roster: cleanDriverRosterItem(refreshedRosterItem),
      ...updatedProfile
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({
      success: false,
      requiresReload: createAttempted,
      error: createAttempted
        ? 'The create outcome could not be confirmed. Reload Driver Roster and check for the driver before creating another record.'
        : error.safeForClient ? error.message : 'Unable to create Driver Roster record from recruiting candidate.'
    });
  } finally {
    if (lockedCandidate) inFlightRecruitingRosterCreates.delete(lockedCandidate);
    if (lockedTruck) inFlightDriverRosterTruckEdits.delete(lockedTruck);
  }
});

app.post('/recruiting/candidates/:candidateId/notes', requireLookupAccess, async (req, res) => {
  try {
    const { siteId, lists } = assertRecruitingConfig();
    const candidateId = cleanRecruitingString(req.params.candidateId);
    const token = await getGraphToken();
    const profile = await getRecruitingProfile(token, candidateId);
    const fields = buildCandidateNoteFields(profile.candidate, req.body);
    const createdItem = await graphPost(token, `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${lists.notes}/items`, { fields });
    const refreshedProfile = await getRecruitingProfile(token, candidateId);

    res.status(201).json({
      success: true,
      message: 'Candidate note added.',
      note: normalizeRecruitingNote(createdItem),
      ...refreshedProfile
    });
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({ success: false, error: error.message || 'Unable to add candidate note.' });
  }
});

app.patch('/recruiting/requirements/:id', requireLookupAccess, async (req, res) => {
  try {
    const { siteId, lists } = assertRecruitingConfig();
    const itemId = cleanRecruitingString(req.params.id);
    if (!itemId) return res.status(400).json({ success: false, error: 'Requirement item ID is required.' });

    const token = await getGraphToken();
    const currentItem = await graphGetRecruiting(token, getRecruitingListItemUrl(lists.requirements, itemId, RECRUITING_REQUIREMENT_FIELD_SELECT));
    const currentRequirement = normalizeRecruitingRequirement(currentItem);
    const candidateProfile = await getRecruitingProfile(token, currentRequirement.candidateId);

    const ownerOverride = req.body?.ownerOverride === true;
    if (candidateProfile.candidate.status === RECRUITING_CANDIDATE_STATUS.QUALIFIED) {
      return res.status(400).json({ success: false, error: 'Qualified candidates have a closed checklist. Reopen the candidate before changing qualification rows.' });
    }

    if (RECRUITING_CLOSED_STATUSES.has(candidateProfile.candidate.status) && !ownerOverride) {
      return res.status(400).json({ success: false, error: 'Qualification rows are read-only after the candidate is closed unless Owner Override is enabled.' });
    }

    const requestedResult = getRequestedRequirementResult(req.body);
    const patch = buildRequirementPatchFromBody(req.body, currentRequirement);
    const candidatePatch = getCandidatePatchForRequirementState(candidateProfile.candidate, currentRequirement, requestedResult, req.body);

    if (Object.keys(patch).length === 0 && !candidatePatch) {
      return res.status(400).json({ success: false, error: 'No requirement fields were provided to update.' });
    }

    if (Object.keys(patch).length) {
      await graphPatch(token, `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${lists.requirements}/items/${encodeURIComponent(itemId)}/fields`, patch);
    }

    if (candidatePatch) {
      await graphPatch(token, `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${lists.candidates}/items/${encodeURIComponent(candidateProfile.candidate.spId)}/fields`, candidatePatch);
    }

    const updatedProfile = await getRecruitingProfile(token, currentRequirement.candidateId);
    let message = 'Qualification requirement updated.';
    if (candidatePatch?.CandidateStatus === RECRUITING_CANDIDATE_STATUS.ACTIVE_QUALIFICATION) {
      message = 'Requirement result cleared. Candidate moved back to Active Qualification.';
    } else if (candidatePatch?.CandidateStatus === RECRUITING_CANDIDATE_STATUS.DISQUALIFIED) {
      message = `${currentRequirement.type} marked Unsatisfactory. Candidate moved to Disqualified.`;
    }

    res.json({ success: true, message, ...updatedProfile });
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({ success: false, error: error.message || 'Unable to update qualification requirement.' });
  }
});

const photoLibraryService = createPhotoLibraryService({
  graphGet,
  graphPatch,
  graphPost,
  getGraphToken,
  getSiteId: () => process.env.KOLE_SHAREPOINT_SITE_ID || process.env.SITE_ID || '',
  getListId: () => process.env.PHOTO_LIBRARY_LIST_ID || '4f05fa77-918f-4529-93ed-b633ddd7341d',
  getOverridesListId: () => process.env.PHOTO_LIBRARY_OVERRIDES_LIST_ID || 'efbff622-9bd6-4221-b66b-75711f562f27',
  getDriveId: () => process.env.DISPATCH_ONEDRIVE_ID || '',
  getRootFolderId: getLoadPicturesFolderId
});

const favoritesService = createFavoritesService({
  graphGet,
  getGraphToken,
  getSiteId: () => process.env.KOLE_SHAREPOINT_SITE_ID || process.env.SITE_ID || '',
  getListId: () => process.env.PHOTO_LIBRARY_FAVORITES_LIST_ID || '33db6af5-bb7b-48a4-a706-5a54bad6e697',
  normalizeEngineName,
  photoLibraryService
});

function sendPhotoLibraryError(res, error, fallbackMessage) {
  const safeForClient = error?.safeForClient === true;
  const statusCode = safeForClient ? Number(error?.statusCode) : 502;
  return res.status(statusCode >= 400 && statusCode < 600 ? statusCode : 502).json({
    success: false,
    code: safeForClient && error?.code ? error.code : 'PHOTO_LIBRARY_UPSTREAM_ERROR',
    error: safeForClient ? error.message : fallbackMessage
  });
}

function isPhotoLibraryClientDisconnect(req, res, error) {
  return req.aborted || res.destroyed ||
    error?.code === 'ERR_STREAM_PREMATURE_CLOSE' ||
    error?.code === 'ERR_STREAM_UNABLE_TO_PIPE';
}

async function getPhotoLibraryContentResponse(token, reference) {
  return fetchWithTimeoutAndRetry(
    `https://graph.microsoft.com/v1.0/drives/${encodeURIComponent(reference.driveId)}` +
      `/items/${encodeURIComponent(reference.itemId)}/content`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'image/*'
      },
      redirect: 'follow'
    },
    { maxRetries: GRAPH_READ_RETRIES }
  );
}

async function getPhotoLibraryThumbnailResponse(token, reference, preferredSize = 'medium') {
  const thumbnailData = await graphGet(
    token,
    `https://graph.microsoft.com/v1.0/drives/${encodeURIComponent(reference.driveId)}` +
      `/items/${encodeURIComponent(reference.itemId)}/thumbnails?$select=id,medium,large`
  );
  const thumbnailSet = thumbnailData.value?.[0];
  const fallbackSize = preferredSize === 'large' ? 'medium' : 'large';
  const thumbnailUrl = thumbnailSet?.[preferredSize]?.url || thumbnailSet?.[fallbackSize]?.url;
  if (!thumbnailUrl) {
    const error = new Error('A thumbnail is not available for this photograph.');
    error.statusCode = 404;
    error.code = 'PHOTO_THUMBNAIL_NOT_AVAILABLE';
    error.safeForClient = true;
    throw error;
  }
  return fetchWithTimeoutAndRetry(
    thumbnailUrl,
    { headers: { Accept: 'image/*' }, redirect: 'follow' },
    { maxRetries: GRAPH_READ_RETRIES }
  );
}

async function streamPhotoLibraryImage(res, response, reference, cacheSeconds, varyHeader = 'X-Lookup-Token') {
  if (!response.ok || !response.body) {
    await response.arrayBuffer().catch(() => null);
    const error = new Error('The photograph could not be retrieved.');
    error.statusCode = response.status === 404 ? 404 : 502;
    error.code = 'PHOTO_CONTENT_UNAVAILABLE';
    error.safeForClient = true;
    throw error;
  }
  const contentType = response.headers.get('content-type') || reference.mimeType;
  if (!String(contentType).toLowerCase().startsWith('image/')) {
    await response.arrayBuffer().catch(() => null);
    const error = new Error('The requested file is not a supported image.');
    error.statusCode = 415;
    error.code = 'PHOTO_CONTENT_TYPE_UNSUPPORTED';
    error.safeForClient = true;
    throw error;
  }
  res.status(200);
  res.set({
    'Cache-Control': `private, max-age=${cacheSeconds}`,
    'Content-Type': contentType,
    'Content-Disposition': `inline; filename="${String(reference.name || 'photo').replace(/["\\\r\n]/g, '_')}"`,
    'X-Content-Type-Options': 'nosniff',
    Vary: varyHeader
  });
  const contentLength = response.headers.get('content-length');
  if (contentLength) res.set('Content-Length', contentLength);
  await pipeline(Readable.fromWeb(response.body), res);
}

app.get('/api/photo-library/schema', requireLookupAccess, async (req, res) => {
  try {
    const schema = await photoLibraryService.getSchema({
      forceRefresh: String(req.query.refresh || '').toLowerCase() === 'true'
    });
    return res.json({ success: true, schema });
  } catch (error) {
    console.error('Photo Library schema verification failed.', {
      code: error?.code || 'PHOTO_LIBRARY_SCHEMA_FAILED'
    });
    return sendPhotoLibraryError(res, error, 'Unable to verify the Photo Library schema.');
  }
});

app.get('/api/photo-library/models', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const result = await photoLibraryService.listModels();
    return res.json({ success: true, ...result });
  } catch (error) {
    console.error('Photo Library model catalog failed.', {
      code: error?.code || 'PHOTO_LIBRARY_MODELS_FAILED'
    });
    return sendPhotoLibraryError(res, error, 'Unable to load the Photo Library model catalog.');
  }
}));

app.get('/api/photo-library/models/:model/photos', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const result = await photoLibraryService.listPhotoPage({
      model: req.params.model,
      cursor: req.query.cursor,
      stage: req.query.stage,
      search: req.query.search,
      sort: req.query.sort,
      shipmentLimit: req.query.shipmentLimit
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    console.error('Photo Library model photographs failed.', {
      code: error?.code || 'PHOTO_LIBRARY_MODEL_PHOTOS_FAILED'
    });
    return sendPhotoLibraryError(res, error, 'Unable to load model photographs.');
  }
}));

app.get('/api/photo-library/categories/:category/photos', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const category = String(req.params.category || '').trim();
    if (!['aircraft-engines', 'aircraft-parts', 'engine-stands', 'general-freight'].includes(category)) {
      return res.status(400).json({
        success: false,
        code: 'PHOTO_LIBRARY_CATEGORY_INVALID',
        error: 'That Photo Library category is invalid.'
      });
    }
    const result = await photoLibraryService.listPhotoPage({
      category,
      cursor: req.query.cursor,
      stage: req.query.stage,
      search: req.query.search,
      sort: req.query.sort,
      shipmentLimit: req.query.shipmentLimit
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    console.error('Photo Library category photographs failed.', {
      code: error?.code || 'PHOTO_LIBRARY_CATEGORY_PHOTOS_FAILED'
    });
    return sendPhotoLibraryError(res, error, 'Unable to load category photographs.');
  }
}));

app.get('/api/photo-library/diagnostics', requireLookupAccess, async (req, res) => {
  try {
    const schema = await photoLibraryService.getSchema();
    const diagnostics = photoLibraryService.getDiagnostics();
    return res.json({ success: true, schema, diagnostics });
  } catch (error) {
    return sendPhotoLibraryError(res, error, 'Unable to load Photo Library diagnostics.');
  }
});

app.get('/api/photo-library/curator/auth-check', requireLookupAccess, requirePhotoCurator, (req, res) => {
  res.json({ success: true, curator: true });
});

app.get('/api/photo-library/hidden', requireLookupAccess, requirePhotoCurator, withHeavyWorkload(async (req, res) => {
  try {
    const model = String(req.query.model || '').trim();
    const category = String(req.query.category || '').trim();
    if (Boolean(model) === Boolean(category)) {
      return res.status(400).json({
        success: false,
        code: 'PHOTO_LIBRARY_HIDDEN_SCOPE_REQUIRED',
        error: 'Select exactly one engine model or freight category for hidden-photo review.'
      });
    }
    if (category && !['aircraft-engines', 'aircraft-parts', 'engine-stands', 'general-freight'].includes(category)) {
      return res.status(400).json({
        success: false,
        code: 'PHOTO_LIBRARY_CATEGORY_INVALID',
        error: 'That Photo Library category is invalid.'
      });
    }
    const result = await photoLibraryService.listPhotoPage({
      model,
      category,
      visibility: 'hidden',
      cursor: req.query.cursor,
      stage: req.query.stage,
      search: req.query.search,
      sort: req.query.sort,
      shipmentLimit: req.query.shipmentLimit
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    console.error('Hidden Photo Library review failed.', {
      code: error?.code || 'PHOTO_LIBRARY_HIDDEN_FAILED'
    });
    return sendPhotoLibraryError(res, error, 'Unable to load hidden photographs.');
  }
}));

app.post('/api/photo-library/photos/:photoId/hide', requireLookupAccess, requirePhotoCurator, async (req, res) => {
  try {
    const result = await photoLibraryService.setPhotoHidden(req.params.photoId, true);
    return res.json({ success: true, ...result });
  } catch (error) {
    console.error('Photo Library hide failed.', { code: error?.code || 'PHOTO_LIBRARY_HIDE_FAILED' });
    return sendPhotoLibraryError(res, error, 'Unable to hide that photograph.');
  }
});

app.post('/api/photo-library/photos/:photoId/restore', requireLookupAccess, requirePhotoCurator, async (req, res) => {
  try {
    const result = await photoLibraryService.setPhotoHidden(req.params.photoId, false);
    return res.json({ success: true, ...result });
  } catch (error) {
    console.error('Photo Library restore failed.', { code: error?.code || 'PHOTO_LIBRARY_RESTORE_FAILED' });
    return sendPhotoLibraryError(res, error, 'Unable to restore that photograph.');
  }
});

app.get('/api/photo-library/photos/:photoId/thumbnail', requireLookupAccess, async (req, res) => {
  try {
    const reference = photoLibraryService.getPhotoReference(req.params.photoId);
    if (reference.hidden && !hasPhotoCuratorAccess(req)) {
      return res.status(403).json({
        success: false,
        code: 'PHOTO_CURATOR_FORBIDDEN',
        error: 'Curator authorization is required to load a hidden photograph.'
      });
    }
    const token = await getGraphToken();
    const response = await getPhotoLibraryThumbnailResponse(token, reference);
    await streamPhotoLibraryImage(res, response, reference, 15 * 60);
  } catch (error) {
    if (res.headersSent || isPhotoLibraryClientDisconnect(req, res, error)) return;
    console.error('Photo Library thumbnail retrieval failed.', {
      code: error?.code || 'PHOTO_LIBRARY_THUMBNAIL_FAILED'
    });
    return sendPhotoLibraryError(res, error, 'Unable to retrieve the photograph thumbnail.');
  }
});

app.get('/api/photo-library/photos/:photoId/content', requireLookupAccess, async (req, res) => {
  try {
    const reference = photoLibraryService.getPhotoReference(req.params.photoId);
    if (reference.hidden && !hasPhotoCuratorAccess(req)) {
      return res.status(403).json({
        success: false,
        code: 'PHOTO_CURATOR_FORBIDDEN',
        error: 'Curator authorization is required to load a hidden photograph.'
      });
    }
    const token = await getGraphToken();
    const response = await getPhotoLibraryContentResponse(token, reference);
    await streamPhotoLibraryImage(res, response, reference, 5 * 60);
  } catch (error) {
    if (res.headersSent || isPhotoLibraryClientDisconnect(req, res, error)) return;
    console.error('Photo Library content retrieval failed.', {
      code: error?.code || 'PHOTO_LIBRARY_CONTENT_FAILED'
    });
    return sendPhotoLibraryError(res, error, 'Unable to retrieve the photograph.');
  }
});

app.get('/', (req, res) => {
  res.send('Kole Lookup API is running');
});

app.get('/test', (req, res) => {
  res.json({
    success: true,
    message: 'API working',
    time: new Date()
  });
});

app.get('/auth-check', requireLookupAccess, (req, res) => {
  res.json({
    success: true,
    message: 'Lookup access authorized'
  });
});

app.get('/quote-engine/options', requireLookupAccess, async (req, res) => {
  try {
    const token = await getGraphToken();
    const data = await getQuoteEngineOptionsPayload(token, String(req.query.refresh || '').toLowerCase() === 'true');
    res.json(data);
  } catch (error) {
    console.error('Quote Engine options could not be loaded.');
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || undefined,
      error: error.statusCode ? error.message : 'Unable to load Quote Engine options.'
    });
  }
});

app.post('/quote-engine/recommendation', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const draft = normalizeQuoteEngineDraft(req.body || {});
    const token = await getGraphToken();
    const history = await getAllQuoteComparableRecords(token);
    const recommendation = calculateQuoteEngineRecommendation(draft, history.records, history.warnings);
    res.json(recommendation);
  } catch (error) {
    console.error('Quote Engine recommendation failed.');
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || undefined,
      error: error.statusCode ? error.message : 'Unable to calculate a quote recommendation.'
    });
  }
}));

app.post('/quote-engine/publish', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const draft = normalizeQuoteEngineDraft(req.body || {});
    if (!/^[A-Za-z0-9-]{8,100}$/.test(draft.requestId)) {
      throw createQuoteEngineError('A valid publish request ID is required.', 400, 'QUOTE_REQUEST_ID_REQUIRED');
    }
    const requestCacheKey = getQuotePublishRequestCacheKey(draft.requestId);
    const cachedResult = requestCacheKey
      ? getCacheRecord(cachedQuotePublishResults, requestCacheKey, QUOTE_ENGINE_PUBLISH_CACHE_MS)
      : null;

    if (cachedResult) {
      return res.status(cachedResult.pendingBidId ? 202 : 200).json({ ...cachedResult, idempotentReplay: true });
    }

    const inFlightPublish = requestCacheKey ? inFlightQuotePublishRequests.get(requestCacheKey) : null;
    if (inFlightPublish) {
      const result = await inFlightPublish;
      return res.status(result.pendingBidId ? 202 : 200).json({ ...result, idempotentReplay: true });
    }

    const publishOperation = (async () => {
      const token = await getGraphToken();
      const currentList = await getQuoteEngineCurrentList(token);
      const [schema, history] = await Promise.all([
        getQuoteEngineSchema(token, currentList, true),
        getAllQuoteComparableRecords(token, { forceRefresh: true })
      ]);
      if (!history.currentListAvailable) {
        throw createQuoteEngineError(
          'Quote creation is paused because the current Bid Listing could not be checked for duplicates. Try again after the list is available.',
          503,
          'QUOTE_DUPLICATE_CHECK_UNAVAILABLE'
        );
      }
      const recommendation = calculateQuoteEngineRecommendation(draft, history.records, history.warnings);
      return publishQuoteEngineBid(token, draft, recommendation, currentList, schema);
    })();

    if (requestCacheKey) inFlightQuotePublishRequests.set(requestCacheKey, publishOperation);

    let result;
    try {
      result = await publishOperation;
    } finally {
      if (requestCacheKey && inFlightQuotePublishRequests.get(requestCacheKey) === publishOperation) {
        inFlightQuotePublishRequests.delete(requestCacheKey);
      }
    }

    return res.status(result.pendingBidId ? 202 : 201).json(result);
  } catch (error) {
    console.error('Quote Engine publish failed.');
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || undefined,
      error: error.statusCode ? error.message : 'Unable to publish this quote to Bid Listing.',
      duplicates: Array.isArray(error.duplicates) ? error.duplicates : undefined
    });
  }
}));

app.get('/quote-engine/bid-id/:itemId', requireLookupAccess, async (req, res) => {
  try {
    const itemId = String(req.params.itemId || '').trim();
    if (!/^\d+$/.test(itemId)) {
      return res.status(400).json({ success: false, error: 'A valid Bid Listing item ID is required.' });
    }

    const token = await getGraphToken();
    const currentList = await getQuoteEngineCurrentList(token);
    const item = await graphGet(
      token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${currentList.listId}/items/${encodeURIComponent(itemId)}?$select=id,createdDateTime,lastModifiedDateTime,eTag&$expand=fields`
    );
    const record = buildRecordResponse(item, currentList);

    if (!record.BidID) {
      return res.status(202).json({
        success: true,
        created: true,
        pendingBidId: true,
        code: 'QUOTE_BID_ID_PENDING',
        itemId,
        BidID: '',
        message: 'The Bid Listing record exists, but Power Automate has not assigned its Bid ID yet.'
      });
    }

    const audit = await completePendingQuoteAudit(token, itemId, record);
    const result = {
      success: true,
      created: true,
      pendingBidId: false,
      itemId,
      BidID: record.BidID,
      message: `Bid ID ${record.BidID} is ready.`,
      record,
      auditNote: audit.auditNote,
      noteWarning: audit.noteWarning
    };

    if (audit.requestCacheKey) {
      const pendingResult = getCacheRecord(
        cachedQuotePublishResults,
        audit.requestCacheKey,
        QUOTE_ENGINE_PUBLISH_CACHE_MS
      );
      setCacheRecord(cachedQuotePublishResults, audit.requestCacheKey, {
        ...(pendingResult || {}),
        ...result,
        recommendation: audit.recommendation || pendingResult?.recommendation
      }, 40);
    }

    return res.json(result);
  } catch (error) {
    console.error('Quote Engine Bid ID status check failed.');
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || undefined,
      error: error.statusCode ? error.message : 'Unable to check the assigned Bid ID.'
    });
  }
});

app.get('/contract-lanes', requireLookupAccess, async (req, res) => {
  try {
    const token = await getGraphToken();
    const payload = await getContractLanesPayload(token, {
      forceRefresh: normalizeText(req.query.refresh) === 'true'
    });
    res.json(payload);
  } catch (error) {
    console.error('Contract Lanes could not be loaded.');
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || undefined,
      error: error.statusCode ? error.message : 'Unable to load Contract Lanes.'
    });
  }
});

app.get('/contract-lanes/pricing', requireLookupAccess, async (req, res) => {
  try {
    const laneItemId = String(req.query.laneItemId || '').trim();
    const requestedPickupDate = String(req.query.requestedPickupDate || '').trim();
    const teamRequired = getQuoteEngineBoolean(req.query.teamRequired, 'Team Required');

    if (!/^\d+$/.test(laneItemId)) {
      throw getContractLaneError('Choose a valid active Contract Lane.', 400, 'CONTRACT_LANE_REQUIRED');
    }
    if (!isValidDateInput(requestedPickupDate)) {
      throw getContractLaneError('Requested Pickup Date must be a valid date.', 400, 'CONTRACT_INVALID_PICKUP_DATE');
    }

    const token = await getGraphToken();
    const source = await getContractLaneSourceData(token, {
      forceRefresh: normalizeText(req.query.refresh) === 'true'
    });
    const lane = source.lanes.find((candidate) => candidate.id === laneItemId);

    if (!lane) {
      throw getContractLaneError(
        'The selected Contract Lane is no longer active. Refresh before booking.',
        409,
        'CONTRACT_LANE_STALE'
      );
    }

    res.json({
      success: true,
      generatedAt: `${formatEasternTimestamp()} Eastern`,
      lane: {
        id: lane.id,
        laneName: lane.laneName,
        contractLaneId: lane.contractLaneId,
        contractMiles: lane.contractMiles,
        basePrice: lane.basePrice,
        rateVersion: lane.rateVersion
      },
      pricing: resolveContractLanePricing(lane, source.doeRecords, requestedPickupDate, { teamRequired })
    });
  } catch (error) {
    console.error('Contract Lane pricing could not be resolved.');
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || undefined,
      error: error.statusCode ? error.message : 'Unable to resolve the applicable PW fuel rate.'
    });
  }
});

app.post('/contract-lanes/book', requireLookupAccess, async (req, res) => {
  try {
    const booking = normalizeContractLaneBooking(req.body || {});
    if (!/^[A-Za-z0-9-]{8,100}$/.test(booking.requestId)) {
      throw getContractLaneError('A valid booking request ID is required.', 400, 'CONTRACT_REQUEST_ID_REQUIRED');
    }

    const requestCacheKey = getContractLaneRequestCacheKey(booking.requestId);
    const cachedResult = getCacheRecord(
      cachedContractLaneBookingResults,
      requestCacheKey,
      QUOTE_ENGINE_PUBLISH_CACHE_MS
    );
    if (cachedResult) {
      return res.status(cachedResult.pendingBidId ? 202 : 200).json({ ...cachedResult, idempotentReplay: true });
    }

    const inFlightBooking = inFlightContractLaneBookings.get(requestCacheKey);
    if (inFlightBooking) {
      const result = await inFlightBooking;
      return res.status(result.pendingBidId ? 202 : 200).json({ ...result, idempotentReplay: true });
    }

    const bookingOperation = (async () => {
      const token = await getGraphToken();
      const currentList = await getQuoteEngineCurrentList(token);
      const schema = await getQuoteEngineSchema(token, currentList, true);
      assertContractLaneBidSchema(schema);
      return publishContractLaneBooking(token, booking, currentList, schema);
    })();
    inFlightContractLaneBookings.set(requestCacheKey, bookingOperation);

    let result;
    try {
      result = await bookingOperation;
    } finally {
      if (inFlightContractLaneBookings.get(requestCacheKey) === bookingOperation) {
        inFlightContractLaneBookings.delete(requestCacheKey);
      }
    }

    return res.status(result.pendingBidId ? 202 : 201).json(result);
  } catch (error) {
    console.error('Contract Lane booking failed.');
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || undefined,
      error: error.statusCode ? error.message : 'Unable to book this Contract Lane order.',
      duplicates: Array.isArray(error.duplicates) ? error.duplicates : undefined
    });
  }
});

app.get('/contract-lanes/bid-id/:itemId', requireLookupAccess, async (req, res) => {
  try {
    const itemId = String(req.params.itemId || '').trim();
    if (!/^\d+$/.test(itemId)) {
      throw getContractLaneError('A valid Bid Listing item ID is required.', 400, 'CONTRACT_INVALID_ITEM_ID');
    }

    const token = await getGraphToken();
    const currentList = await getQuoteEngineCurrentList(token);
    const item = await graphGet(
      token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${currentList.listId}/items/${encodeURIComponent(itemId)}?$select=id,createdDateTime,lastModifiedDateTime,eTag&$expand=fields`
    );
    const record = buildRecordResponse(item, currentList);

    if (!record.BidID) {
      return res.status(202).json({
        success: true,
        created: true,
        pendingBidId: true,
        code: 'CONTRACT_BID_ID_PENDING',
        itemId,
        BidID: '',
        message: 'The Won order exists, but Power Automate has not assigned its Bid ID yet.'
      });
    }

    const pendingContext = getCacheRecord(
      pendingContractLaneBookings,
      itemId,
      QUOTE_ENGINE_PUBLISH_CACHE_MS
    );
    const result = {
      success: true,
      created: true,
      pendingBidId: false,
      code: 'CONTRACT_ORDER_CREATED',
      itemId,
      BidID: record.BidID,
      message: `Won order ${record.BidID} is ready.`,
      record
    };

    if (pendingContext?.requestCacheKey) {
      const pendingResult = getCacheRecord(
        cachedContractLaneBookingResults,
        pendingContext.requestCacheKey,
        QUOTE_ENGINE_PUBLISH_CACHE_MS
      );
      setCacheRecord(
        cachedContractLaneBookingResults,
        pendingContext.requestCacheKey,
        { ...(pendingResult || {}), ...result },
        40
      );
      pendingContractLaneBookings.delete(itemId);
    }

    res.json(result);
  } catch (error) {
    console.error('Contract Lane Bid ID status check failed.');
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || undefined,
      error: error.statusCode ? error.message : 'Unable to check the Contract Lane order Bid ID.'
    });
  }
});

app.get('/bid-listing/no-bol', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const token = await getGraphToken();
    const lists = await getSearchableBidLists(token);
    const currentList = lists.find((list) => list.label === 'Bid Listing');

    if (!currentList) {
      return res.status(404).json({
        success: false,
        error: 'Bid Listing was not found.'
      });
    }

    const forceRefresh = parseBoolean(req.query.refresh);
    const records = await getAllBidItemsFromList(token, currentList, { forceRefresh });

    res.json(buildNoBolBidListingResponse(records, currentList));
  } catch {
    console.error('No-BOL Bid Listing lookup failed.');
    res.status(500).json({
      success: false,
      error: 'Unable to load current Bid Listing entries without a BOL.'
    });
  }
}));

app.get('/search', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const token = await getGraphToken();
    const q = (req.query.q || '').toString().trim();
    const includeArchives =
      String(req.query.includeArchives || '').toLowerCase() === 'true';

    if (!q) {
      return res.status(400).json({
        success: false,
        message: 'Missing search query. Use /search?q=yourSearchText'
      });
    }

    const allLists = await getSearchableBidLists(token);

    const lists = includeArchives
      ? allLists
      : allLists.filter((list) => list.label === 'Bid Listing');

    const forceRefresh = String(req.query.refresh || '').toLowerCase() === 'true';

    const settled = await mapSequentialSettled(lists, (list) => getAllBidItemsFromList(token, list, { forceRefresh }));

    const successfulGroups = settled
      .filter((result) => result.status === 'fulfilled')
      .flatMap((result) => result.value);

    const failedLists = settled
      .map((result, index) => ({
        result,
        list: lists[index]
      }))
      .filter((entry) => entry.result.status === 'rejected')
      .map((entry) => ({
        SourceList: entry.list.label,
        error: entry.result.reason?.message || 'Unknown list search failure'
      }));

    const results = searchAndRankRecords(successfulGroups, q);

    res.json({
      success: true,
      query: q,
      includeArchives,
      searchedLists: lists.length,
      searchedRecords: successfulGroups.length,
      count: results.length,
      failedLists,
      results
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
}));

app.get('/documents/bol', requireLookupAccess, async (req, res) => {
  try {
    const bol = (req.query.bol || '').toString().trim();
    const bidId = (req.query.bidId || '').toString().trim();

    if (!bol) {
      return res.status(400).json({
        success: false,
        error: 'Missing BOL number.'
      });
    }

    if (!process.env.SHAREPOINT_DOCUMENTS_DRIVE_ID || !process.env.BOLPRINTS_FOLDER_ID) {
      return res.status(500).json({
        success: false,
        error: 'BOL document folder environment variables are not configured.'
      });
    }

    const token = await getGraphToken();

    const items = await getAllChildrenFromFolder(
      token,
      process.env.SHAREPOINT_DOCUMENTS_DRIVE_ID,
      process.env.BOLPRINTS_FOLDER_ID
    );

    const match = findBestBolMatch(items, bol, bidId);

    if (!match) {
      return res.status(404).json({
        success: false,
        error: 'No BOL PDF was found for this record.',
        searchedFor: { bol, bidId }
      });
    }

    res.json({
      success: true,
      documentType: 'BOL',
      name: match.name,
      webUrl: match.webUrl,
      id: match.id,
      lastModifiedDateTime: match.lastModifiedDateTime || ''
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/documents/finalsettle', requireLookupAccess, async (req, res) => {
  try {
    const bol = (req.query.bol || '').toString().trim();

    if (!bol) {
      return res.status(400).json({
        success: false,
        error: 'Missing BOL number.'
      });
    }

    if (!process.env.SHAREPOINT_DOCUMENTS_DRIVE_ID || !process.env.FINALSETTLE_FOLDER_ID) {
      return res.status(500).json({
        success: false,
        error: 'Final Settle document folder environment variables are not configured.'
      });
    }

    const token = await getGraphToken();

    const items = await getAllChildrenFromFolder(
      token,
      process.env.SHAREPOINT_DOCUMENTS_DRIVE_ID,
      process.env.FINALSETTLE_FOLDER_ID
    );

    const match = findBestFinalSettleMatch(items, bol);

    if (!match) {
      return res.status(404).json({
        success: false,
        error: 'No Final Settle PDF was found for this record.',
        searchedFor: { bol }
      });
    }

    res.json({
      success: true,
      documentType: 'Final Settle',
      name: match.name,
      webUrl: match.webUrl,
      id: match.id,
      lastModifiedDateTime: match.lastModifiedDateTime || ''
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/documents/dispatchsheet', requireLookupAccess, async (req, res) => {
  try {
    const bol = (req.query.bol || '').toString().trim();

    if (!bol) {
      return res.status(400).json({
        success: false,
        error: 'Missing BOL number.'
      });
    }

    if (!process.env.SHAREPOINT_DOCUMENTS_DRIVE_ID || !process.env.DISPATCHSHEETS_SP_FOLDER_ID) {
      return res.status(500).json({
        success: false,
        error: 'Dispatch Sheet document folder environment variables are not configured.'
      });
    }

    const token = await getGraphToken();

    const items = await getAllChildrenFromFolder(
      token,
      process.env.SHAREPOINT_DOCUMENTS_DRIVE_ID,
      process.env.DISPATCHSHEETS_SP_FOLDER_ID
    );

    const match = findBestDispatchSheetMatch(items, bol);

    if (!match) {
      return res.status(404).json({
        success: false,
        error: 'No Dispatch Sheet PDF was found for this record.',
        searchedFor: { bol }
      });
    }

    res.json({
      success: true,
      documentType: 'Dispatch Sheet',
      name: match.name,
      webUrl: match.webUrl,
      id: match.id,
      lastModifiedDateTime: match.lastModifiedDateTime || ''
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/documents/load-paperwork', requireLookupAccess, async (req, res) => {
  try {
    const token = await getGraphToken();
    const context = await resolveLoadPaperworkContext(
      token,
      req.query.orderId,
      req.query.sourceListId
    );

    return res.json(buildLoadPaperworkResponse(context));
  } catch (error) {
    const failure = getLoadPaperworkErrorResponse(error);
    console.error('Load Paperwork listing failed.', {
      code: String(error?.code || 'LOAD_PAPERWORK_LIST_FAILED'),
      statusCode: failure.status
    });

    return res.status(failure.status).json({
      success: false,
      error: failure.message
    });
  }
});

app.post('/documents/load-paperwork', requireLookupAccess, async (req, res) => {
  try {
    await parseLoadPaperworkUpload(req, res);

    if (!Array.isArray(req.files) || req.files.length === 0) {
      throw createLoadPaperworkError(
        'Select at least one PDF or supported image to upload.',
        400,
        'LOAD_PAPERWORK_FILES_REQUIRED'
      );
    }

    const preparedFiles = [];

    for (const file of req.files) {
      preparedFiles.push({
        file,
        contentType: await getMobileUploadContentType(file)
      });
    }

    if (preparedFiles.some((entry) => !entry.contentType)) {
      throw createLoadPaperworkError(
        'One or more files are not a valid PDF, JPEG, PNG, or HEIC/HEIF file.',
        415,
        'LOAD_PAPERWORK_INVALID_FILE_CONTENT'
      );
    }

    const token = await getGraphToken();
    const context = await resolveLoadPaperworkContext(
      token,
      req.body?.orderId,
      req.body?.sourceListId
    );
    const existingNames = new Set(
      context.items.map((item) => String(item?.name || '').toLowerCase()).filter(Boolean)
    );
    const uploaded = [];
    const uploadedItems = [];
    const failed = [];

    for (const { file, contentType } of preparedFiles) {
      try {
        const storedFile = await uploadLoadPaperworkFile(
          token,
          context,
          file,
          contentType,
          existingNames
        );

        uploadedItems.push(storedFile);
        uploaded.push({
          originalName: String(file.originalname || ''),
          id: String(storedFile.id || ''),
          name: String(storedFile.name || ''),
          size: Number(storedFile.size || file.size || 0),
          webUrl: String(storedFile.webUrl || '')
        });
      } catch {
        failed.push({
          originalName: String(file.originalname || ''),
          error: 'OneDrive could not store this file.'
        });
      } finally {
        await cleanupLoadPaperworkUploadFiles([file]);
      }
    }

    if (uploaded.length === 0) {
      return res.status(502).json({
        success: false,
        error: 'OneDrive could not store the selected files.',
        uploaded,
        failed
      });
    }

    const response = buildLoadPaperworkResponse({
      ...context,
      items: [...context.items, ...uploadedItems]
    });
    const partial = failed.length > 0;

    return res.status(partial ? 207 : 201).json({
      ...response,
      partial,
      uploaded,
      failed,
      message: partial
        ? `${uploaded.length} file${uploaded.length === 1 ? '' : 's'} uploaded; ${failed.length} failed.`
        : `${uploaded.length} file${uploaded.length === 1 ? '' : 's'} uploaded.`
    });
  } catch (error) {
    const failure = getLoadPaperworkErrorResponse(error);
    console.error('Load Paperwork upload failed.', {
      code: String(error?.code || 'LOAD_PAPERWORK_UPLOAD_FAILED'),
      statusCode: failure.status,
      fileCount: Array.isArray(req.files) ? req.files.length : 0
    });

    if (!res.headersSent) {
      return res.status(failure.status).json({
        success: false,
        error: failure.message
      });
    }
  } finally {
    await cleanupLoadPaperworkUploadFiles(req.files);
  }
});


app.get('/documents/loadphotos/by-bol', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const bol = (req.query.bol || '').toString().trim();
    const driverHint = (req.query.driver || '').toString().trim();
    const compositeKey = (req.query.compositeKey || '').toString().trim();
    const uploadType = (req.query.uploadType || '').toString().trim();

    if (!bol) {
      return res.status(400).json({
        success: false,
        error: 'Missing BOL number.'
      });
    }

    if (!process.env.DISPATCH_ONEDRIVE_ID || !getLoadPicturesFolderId()) {
      return res.status(500).json({
        success: false,
        error: 'Load Pictures folder environment variables are not configured.'
      });
    }

    const token = await getGraphToken();
    const normalizedBol = normalizeBolKey(bol);
    const lists = await getSearchableBidLists(token);
    let matchedOrder = null;

    for (const sourceList of lists) {
      const records = await getAllBidItemsFromList(token, sourceList);
      matchedOrder = records.find((record) => normalizeBolKey(record.BOL) === normalizedBol);

      if (matchedOrder) break;
    }

    const compositeDriverHint = getDriverHintFromCompositeKey(compositeKey, bol);
    const candidateDrivers = uniqueNonEmpty([
      matchedOrder?.TMSName,
      matchedOrder?.Driver,
      driverHint,
      compositeDriverHint
    ]);

    const photoMatch = await findLoadPhotoFolderForBol(token, bol, {
      candidateDrivers,
      operatorInactive: matchedOrder?.OperatorInactive
    });

    if (!photoMatch) {
      return res.status(404).json({
        success: false,
        error: 'No load photo folder was found for this BOL.',
        searchedFor: {
          bol,
          candidateDrivers,
          orderMatched: Boolean(matchedOrder)
        }
      });
    }

    let targetFolder = photoMatch.loadFolder;
    let targetFolderType = 'Load Photos';

    if (uploadType) {
      const loadFolderChildren = await getAllChildrenFromFolder(
        token,
        process.env.DISPATCH_ONEDRIVE_ID,
        photoMatch.loadFolder.id
      );

      const uploadTypeFolder = findUploadTypeFolder(loadFolderChildren, uploadType);

      if (!uploadTypeFolder) {
        return res.status(404).json({
          success: false,
          error: `The ${uploadType} folder was not found inside the load photo folder.`,
          searchedFor: {
            bol,
            uploadType,
            loadFolder: photoMatch.loadFolder.name,
            driverFolder: photoMatch.driverFolder.name
          }
        });
      }

      targetFolder = uploadTypeFolder;
      targetFolderType = `${uploadType} Load Photos`;
    }

    res.json({
      success: true,
      documentType: targetFolderType,
      name: targetFolder.name,
      webUrl: targetFolder.webUrl,
      id: targetFolder.id,
      loadFolder: photoMatch.loadFolder.name,
      driverFolder: photoMatch.driverFolder.name,
      driver: photoMatch.driver,
      uploadType,
      operatorInactive: photoMatch.operatorInactive,
      matchStrategy: photoMatch.matchStrategy,
      orderId: matchedOrder?.id || '',
      sourceListId: matchedOrder?.SourceListId || '',
      sourceYear: matchedOrder?.SourceYear || '',
      lastModifiedDateTime: targetFolder.lastModifiedDateTime || ''
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, error: error.message });
  }
}));

app.get('/documents/loadphotos', requireLookupAccess, async (req, res) => {
  try {
    const bol = (req.query.bol || '').toString().trim();
    const driver = (req.query.driver || '').toString().trim();
    const operatorInactive = parseBoolean(req.query.operatorInactive);

    if (!bol) {
      return res.status(400).json({
        success: false,
        error: 'Missing BOL number.'
      });
    }

    if (!driver) {
      return res.status(400).json({
        success: false,
        error: 'Missing driver/operator name.'
      });
    }

    if (!process.env.DISPATCH_ONEDRIVE_ID || !getLoadPicturesFolderId()) {
      return res.status(500).json({
        success: false,
        error: 'Load Pictures folder environment variables are not configured.'
      });
    }

    const token = await getGraphToken();

    const rootItems = await getAllChildrenFromFolder(
      token,
      process.env.DISPATCH_ONEDRIVE_ID,
      getLoadPicturesFolderId()
    );

    let driverSearchItems = rootItems;
    let inactiveFolder = null;

    if (operatorInactive) {
      inactiveFolder = findFolderByExactName(rootItems, 'Inactive');

      if (!inactiveFolder) {
        return res.status(404).json({
          success: false,
          error: 'Inactive folder was not found inside Load Pictures and BOLs.',
          searchedFor: { bol, driver, operatorInactive }
        });
      }

      driverSearchItems = await getAllChildrenFromFolder(
        token,
        process.env.DISPATCH_ONEDRIVE_ID,
        inactiveFolder.id
      );
    }

    const driverFolder = findFolderByExactName(driverSearchItems, driver);

    if (!driverFolder) {
      return res.status(404).json({
        success: false,
        error: operatorInactive
          ? 'No inactive driver photo folder was found for this operator.'
          : 'No active driver photo folder was found for this operator.',
        searchedFor: { bol, driver, operatorInactive }
      });
    }

    const loadFolders = await getAllChildrenFromFolder(
      token,
      process.env.DISPATCH_ONEDRIVE_ID,
      driverFolder.id
    );

    const loadFolder = findFolderByBolPrefix(loadFolders, bol);

    if (!loadFolder) {
      return res.status(404).json({
        success: false,
        error: 'No load photo folder was found for this BOL under the operator folder.',
        searchedFor: {
          bol,
          driver,
          operatorInactive,
          driverFolder: driverFolder.name
        }
      });
    }

    res.json({
      success: true,
      documentType: 'Load Photos',
      name: loadFolder.name,
      webUrl: loadFolder.webUrl,
      id: loadFolder.id,
      driverFolder: driverFolder.name,
      operatorInactive,
      lastModifiedDateTime: loadFolder.lastModifiedDateTime || ''
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, error: error.message });
  }
});

const DELIVERY_PHOTO_MANIFEST_MS = 60 * 1000;
const DELIVERY_PHOTO_EXTENSIONS = /\.(?:jpe?g|png|webp|gif|bmp|avif|heic|heif|tiff?)$/i;
const DELIVERY_PHOTO_CONVERSION_EXTENSIONS = /\.(?:heic|heif|tiff?)$/i;
const DELIVERY_PHOTO_CONTENT_TYPES = /^image\/(?:jpeg|png|webp|gif|bmp|x-ms-bmp|avif)(?:;|$)/i;
const deliveryPhotoManifests = new Map();

async function getOrderPhotoFolders(token, order) {
  const candidateDrivers = uniqueNonEmpty([order.TMSName, order.Driver]);
  if (!order.BOL || !candidateDrivers.length) return [];

  const driveId = process.env.DISPATCH_ONEDRIVE_ID;
  if (!driveId || !getLoadPicturesFolderId()) {
    throw createLoadPaperworkError('Delivery photo storage is temporarily unavailable.', 503, 'DELIVERY_PHOTO_STORAGE_UNAVAILABLE');
  }

  const match = await findLoadPhotoFolderForBol(token, order.BOL, {
    candidateDrivers,
    matchLoadFolder(items) {
      const { folder, ambiguous } = findLoadPaperworkLoadFolder(items, order);
      if (ambiguous) {
        throw createLoadPaperworkError('More than one photo folder matches this order.', 409, 'DELIVERY_PHOTO_FOLDER_AMBIGUOUS');
      }
      return folder;
    },
    driverFoldersOnly: true
  });
  if (!match) return [];

  const folders = await getAllChildrenFromFolder(token, driveId, match.loadFolder.id);
  return folders;
}

async function getDeliveryPhotoManifest(token, orderId, sourceListId) {
  const order = await getLoadPaperworkOrder(token, orderId, sourceListId);
  const driveId = process.env.DISPATCH_ONEDRIVE_ID;
  const folders = await getOrderPhotoFolders(token, order);
  const deliveryFolder = findUploadTypeFolder(folders.filter((item) => !/\bpick[\s-]*up\b/i.test(item.name)), 'delivery');
  if (!deliveryFolder) return [];

  const items = await getAllChildrenFromFolder(token, driveId, deliveryFolder.id);
  return items.filter((item) => item.id && item.file && DELIVERY_PHOTO_EXTENSIONS.test(item.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
    .map((item) => ({ itemId: item.id, driveId, name: item.name, mimeType: item.file.mimeType }));
}

function getDeliveryPhotoRequest(req) {
  const { orderId, sourceListId } = req.query;
  if (typeof orderId !== 'string' || !/^\d{1,12}$/.test(orderId) ||
      typeof sourceListId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(sourceListId)) {
    throw createLoadPaperworkError('A valid order reference is required.', 400, 'DELIVERY_PHOTO_INVALID_ORDER');
  }
  return { orderId, sourceListId, key: `${sourceListId.toLowerCase()}:${orderId}` };
}

async function handleOperationPhotoLock(req, res) {
  res.set('Cache-Control', 'no-store');
  const { stop, version } = req.query;
  const deleting = req.method === 'DELETE';
  if (!['pickup', 'delivery'].includes(stop) ||
      (deleting && (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)))) {
    return res.status(400).json({ success: false, error: 'Invalid photo lock request.' });
  }

  const unlocked = () => res.json({ success: true, version: null });
  const changed = () => res.status(409).json({ success: false, error: 'Photo lock changed. Check again.' });
  try {
    const { orderId, sourceListId } = getDeliveryPhotoRequest(req);
    const token = await getGraphToken();
    const order = await getLoadPaperworkOrder(token, orderId, sourceListId, stop);
    if (!order) return deleting ? changed() : res.json({ success: true, readOnly: true });
    const folders = await getOrderPhotoFolders(token, order);
    const folder = folders.find(item => item.folder && item.name.toLowerCase() === stop);
    if (!folder) return deleting ? changed() : unlocked();

    const drive = encodeURIComponent(process.env.DISPATCH_ONEDRIVE_ID);
    const base = `https://graph.microsoft.com/v1.0/drives/${drive}/items`;
    // Read only the marker's metadata, even in folders containing hundreds of photos.
    const marker = await graphGet(token,
      `${base}/${encodeURIComponent(folder.id)}:/locked.txt?$select=id,name,file,eTag`
    ).catch(error => {
      if (error.graphStatus === 404) return null;
      throw error;
    });
    if (!marker || !marker.file) return unlocked();
    if (!marker.id || !marker.eTag || marker.name.toLowerCase() !== 'locked.txt') return changed();
    const current = crypto.createHash('sha256')
      .update(JSON.stringify([orderId, order.BOL, stop, folder.id, marker.id, marker.eTag])).digest('hex');
    if (!deleting) return res.json({ success: true, version: current });
    if (version !== current) return changed();

    // A second dispatcher or a new upload may have replaced the marker since the check.
    const response = await fetchWithTimeoutAndRetry(`${base}/${encodeURIComponent(marker.id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}`, 'If-Match': marker.eTag }
    }, { maxRetries: 0 });
    if (response.status === 412) return changed();
    if (response.status === 404) return unlocked();
    if (!response.ok) throw new Error('Photo lock deletion failed.');
    return res.json({ success: true, version: null, deleted: true });
  } catch (error) {
    const status = error.code === 'DELIVERY_PHOTO_INVALID_ORDER' ? 400 : 502;
    return res.status(status).json({ success: false, error: 'Unable to verify the photo lock.' });
  }
}

app.get('/operations/photo-lock', requireLookupAccess, withHeavyWorkload(handleOperationPhotoLock));
app.delete('/operations/photo-lock', requireLookupAccess, withHeavyWorkload(handleOperationPhotoLock));

function sendDeliveryPhotoError(res, error) {
  const status = Number(error?.statusCode);
  const message = String(error?.code || '').startsWith('DELIVERY_PHOTO_') ||
    error?.code === 'LOAD_PAPERWORK_ORDER_SOURCE_NOT_FOUND' ? error.message : 'Unable to load delivery photos for this order.';
  return res.status([400, 404, 409, 415, 503].includes(status) ? status : 502).json({ success: false, error: message });
}

app.get('/documents/delivery-photos', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const { orderId, sourceListId, key } = getDeliveryPhotoRequest(req);
    const photos = await getDeliveryPhotoManifest(await getGraphToken(), orderId, sourceListId);
    setCacheRecord(deliveryPhotoManifests, key, photos);
    return res.set('Cache-Control', 'no-store').json({
      success: true,
      photos: photos.map(({ itemId, name }) => ({ id: itemId, name }))
    });
  } catch (error) {
    return sendDeliveryPhotoError(res, error);
  }
}));

app.get('/documents/delivery-photos/:photoId/:size', requireLookupAccess, async (req, res) => {
  try {
    const { orderId, sourceListId, key } = getDeliveryPhotoRequest(req);
    const { photoId, size } = req.params;
    if (!/^[\w!-]{1,200}$/.test(photoId) || !['thumbnail', 'content'].includes(size)) {
      return res.status(400).json({ success: false, error: 'A valid delivery photo reference is required.' });
    }

    const token = await getGraphToken();
    let photos = getCacheRecord(deliveryPhotoManifests, key, DELIVERY_PHOTO_MANIFEST_MS);
    if (!photos) {
      photos = await getDeliveryPhotoManifest(token, orderId, sourceListId);
      setCacheRecord(deliveryPhotoManifests, key, photos);
    }
    const photo = photos.find((item) => item.itemId === photoId);
    if (!photo) return res.status(404).json({ success: false, error: 'That delivery photo is unavailable for this order.' });

    const needsConversion = DELIVERY_PHOTO_CONVERSION_EXTENSIONS.test(photo.name);
    let response;
    if (size === 'thumbnail' || needsConversion) {
      try {
        response = await getPhotoLibraryThumbnailResponse(token, photo, size === 'content' ? 'large' : 'medium');
      } catch (error) {
        if (needsConversion || error?.code !== 'PHOTO_THUMBNAIL_NOT_AVAILABLE') throw error;
      }
    }
    if (!needsConversion && !response?.ok) {
      await response?.body?.cancel().catch(() => {});
      response = await getPhotoLibraryContentResponse(token, photo);
    }
    const contentType = response.headers.get('content-type') || photo.mimeType || '';
    if (response.ok && !DELIVERY_PHOTO_CONTENT_TYPES.test(contentType)) {
      await response.body?.cancel().catch(() => {});
      return res.status(415).json({ success: false, error: 'The delivery photo could not be converted to a supported image.' });
    }
    await streamPhotoLibraryImage(res, response, { ...photo, name: 'delivery-photo' }, 0);
  } catch (error) {
    if (res.headersSent || isPhotoLibraryClientDisconnect(req, res, error)) return;
    return sendDeliveryPhotoError(res, error);
  }
});


app.get('/documents/permits', requireLookupAccess, async (req, res) => {
  const bol = (req.query.bol || '').toString().trim();
  const operatorTeam = (req.query.operatorTeam || '').toString().trim();
  const officialFolderName = bol && operatorTeam ? `${bol} (${operatorTeam})` : '';
  const bolWithoutPrefix = bol ? bol.replace(/^[A-Za-z]/, '') : '';
  const legacyFolderName = bolWithoutPrefix && operatorTeam ? `${bolWithoutPrefix} (${operatorTeam})` : '';

  try {
    if (!bol) {
      return res.status(400).json({
        success: false,
        error: 'Missing BOL number.'
      });
    }

    if (!operatorTeam) {
      return res.status(400).json({
        success: false,
        error: 'Missing Operator/Team value.'
      });
    }

    if (!process.env.DISPATCH_ONEDRIVE_ID || !process.env.PERMIT_REQUESTS_FOLDER_ID) {
      return res.status(500).json({
        success: false,
        error: 'Permit folder environment variables are not configured.'
      });
    }

    const token = await getGraphToken();

    // List the children under the configured Permits root and check both supported names:
    // 1) Current standard: B195567 (Dottore)
    // 2) Legacy/cloud-side variant: 195567 (Dottore)
    const items = await getAllChildrenFromFolder(
      token,
      process.env.DISPATCH_ONEDRIVE_ID,
      process.env.PERMIT_REQUESTS_FOLDER_ID
    );

    const candidates = [officialFolderName, legacyFolderName]
      .filter(Boolean)
      .filter((value, index, array) => array.indexOf(value) === index);

    const match = candidates
      .map((candidate) => ({
        candidate,
        item: items.find((item) => item.folder && item.name === candidate)
      }))
      .find((entry) => entry.item);

    if (!match?.item) {
      return res.status(404).json({
        success: false,
        error: 'No permit folder was found for this order.',
        searchedFor: {
          bol,
          operatorTeam,
          officialFolderName,
          legacyFolderName,
          candidates
        }
      });
    }

    res.json({
      success: true,
      documentType: 'Permits',
      name: match.item.name,
      webUrl: match.item.webUrl,
      id: match.item.id,
      matchedFolderName: match.candidate,
      lastModifiedDateTime: match.item.lastModifiedDateTime || ''
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, error: error.message });
  }
});



app.get('/reports/order-notes/recent', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const token = await getGraphToken();
    const data = await getRecentOrderNotesReport(token, {
      days: req.query.days
    });
    res.json(data);
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to load recent order notes.'
    });
  }
}));

app.get('/order-notes', requireLookupAccess, async (req, res) => {
  try {
    const token = await getGraphToken();
    const bol = (req.query.bol || '').toString().trim();
    const bidId = (req.query.bidId || '').toString().trim();
    const forceRefresh = String(req.query.refresh || '').toLowerCase() === 'true';

    const data = await getOrderNotesForOrder(token, { bol, bidId, forceRefresh });
    res.json(data);
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to load order notes.'
    });
  }
});

app.get('/operator-rate-confirmations', requireLookupAccess, async (req, res) => {
  try {
    const bidId = String(req.query.bidId || '').trim();
    const token = await getGraphToken();
    const records = await getOperatorRateConfirmationsForBidId(token, bidId);

    res.json({
      success: true,
      bidId,
      records
    });
  } catch (error) {
    const statusCode = error?.statusCode === 400 ? 400 : 502;
    if (statusCode !== 400) console.error('Operator rate confirmation retrieval failed.');
    res.status(statusCode).json({
      success: false,
      error: statusCode === 400
        ? error.message
        : 'Rate confirmation is temporarily unavailable.'
    });
  }
});


app.post('/order-notes', requireLookupAccess, async (req, res) => {
  try {
    const token = await getGraphToken();
    const note = await createOrderNote(token, req.body || {});

    res.status(201).json({
      success: true,
      note
    });
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to add order note.'
    });
  }
});

app.get('/record/:listId/:id', requireLookupAccess, async (req, res) => {
  try {
    const token = await getGraphToken();
    const listId = req.params.listId;
    const id = req.params.id;

    const lists = await getSearchableBidLists(token);
    const sourceList = lists.find((list) => list.listId === listId);

    if (!sourceList) {
      return res.status(404).json({
        success: false,
        error: 'Requested list is not part of the lookup search set.'
      });
    }

    const data = await graphGet(
      token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${listId}/items/${id}?$expand=fields`
    );

    const record = buildRecordResponse(data, sourceList);
    await hydrateOfficeCheckInSummaries(token, [record], sourceList);
    res.json(record);
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/record/:id', requireLookupAccess, async (req, res) => {
  try {
    const token = await getGraphToken();
    const id = req.params.id;

    const lists = await getSearchableBidLists(token);
    const currentList = lists.find((list) => list.label === 'Bid Listing');

    if (!currentList) {
      return res.status(404).json({
        success: false,
        error: 'Bid Listing was not found.'
      });
    }

    const data = await graphGet(
      token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${currentList.listId}/items/${id}?$expand=fields`
    );

    const record = buildRecordResponse(data, currentList);
    await hydrateOfficeCheckInSummaries(token, [record], currentList);
    res.json(record);
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, error: error.message });
  }
});

app.patch('/record/:id', requireLookupAccess, async (req, res) => {
  try {
    const orderId = String(req.params.id || '').trim();
    const requestedChanges = req.body?.changes;
    const expectedModified = String(req.body?.expectedModified || '').trim();

    if (!orderId) {
      return res.status(400).json({ success: false, error: 'A Bid Listing item ID is required.' });
    }

    if (!requestedChanges || typeof requestedChanges !== 'object' || Array.isArray(requestedChanges)) {
      return res.status(400).json({ success: false, error: 'No permitted order changes were supplied.' });
    }

    const requestedKeys = Object.keys(requestedChanges);
    const unknownKeys = requestedKeys.filter((key) => !ORDER_EDIT_FIELD_DEFINITIONS[key]);

    if (unknownKeys.length > 0) {
      return res.status(400).json({
        success: false,
        error: `Kole Connect cannot edit: ${unknownKeys.join(', ')}.`
      });
    }

    const token = await getGraphToken();
    const lists = await getSearchableBidLists(token);
    const currentList = lists.find((list) => list.label === 'Bid Listing');

    if (!currentList) {
      return res.status(404).json({ success: false, error: 'Bid Listing was not found.' });
    }

    const readUrl = `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${currentList.listId}/items/${orderId}?$expand=fields`;
    const currentItem = await graphGet(token, readUrl);
    const currentFields = currentItem.fields || {};
    const currentRecord = buildRecordResponse(currentItem, currentList);

    if (expectedModified && currentItem.lastModifiedDateTime && expectedModified !== currentItem.lastModifiedDateTime) {
      return res.status(409).json({
        success: false,
        code: 'ORDER_CHANGED',
        error: 'This order changed after it was opened. Close and reopen it before saving.'
      });
    }

    if (isOrderEditSettled(currentFields)) {
      return res.status(423).json({
        success: false,
        code: 'ORDER_SETTLED_LOCK',
        error: 'This order has been final settled and is locked from Kole Connect editing.'
      });
    }

    const patch = {};
    const changedRows = [];

    for (const key of requestedKeys) {
      const definition = ORDER_EDIT_FIELD_DEFINITIONS[key];
      const currentValue = currentFields[definition.field];
      const normalizedValue = normalizeOrderEditValue(definition, requestedChanges[key], currentValue);

      if (orderEditValuesMatch(definition, currentValue, normalizedValue)) continue;

      if (key === 'Status' && ORDER_EDIT_TERMINAL_STATUSES.has(normalizeOrderEditStatus(currentFields.Status))) {
        return res.status(423).json({
          success: false,
          code: 'ORDER_TERMINAL_STATUS_LOCK',
          error: `${getFlexibleFieldValue(currentFields.Status) || currentFields.Status} is a deliberate terminal status. Its Status cannot be changed in Kole Connect.`
        });
      }

      patch[definition.field] = normalizedValue;
      changedRows.push({
        key,
        label: definition.label,
        before: currentValue,
        after: normalizedValue
      });
    }

    if (changedRows.length === 0) {
      return res.status(400).json({ success: false, error: 'No order values changed.' });
    }

    const effectivePickupDate = Object.prototype.hasOwnProperty.call(requestedChanges, 'PickupDate')
      ? getOrderEditDateOnly(requestedChanges.PickupDate)
      : getOrderEditDateOnly(currentFields.Pickup_x0020_Offer_x0020_Date);
    const effectiveDeliveryDate = Object.prototype.hasOwnProperty.call(requestedChanges, 'DeliveryDate')
      ? getOrderEditDateOnly(requestedChanges.DeliveryDate)
      : getOrderEditDateOnly(currentFields.Expected_x0020_Delivery_x0020_Da);

    if (effectivePickupDate && effectiveDeliveryDate && effectiveDeliveryDate < effectivePickupDate) {
      return res.status(400).json({
        success: false,
        error: 'Delivery date cannot be earlier than pickup date.'
      });
    }

    const patchUrl = `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${currentList.listId}/items/${orderId}/fields`;
    await graphPatch(token, patchUrl, patch, {
      'If-Match': currentItem.eTag || currentItem['@odata.etag'] || '*'
    });

    clearOrderEditCaches();

    const updatedItem = await graphGet(token, readUrl);
    const updatedRecord = buildRecordResponse(updatedItem, currentList);
    let auditNote = null;
    let noteWarning = '';

    try {
      auditNote = await createOrderNote(token, {
        bidId: updatedRecord.BidID || currentRecord.BidID,
        bol: updatedRecord.BOL || currentRecord.BOL,
        noteType: 'Operations',
        noteBody: [
          'Order edited in Kole Connect:',
          ...changedRows.map((row) => `- ${row.label}: ${formatOrderEditAuditValue(row.before)} → ${formatOrderEditAuditValue(row.after)}`)
        ].join('\n'),
        customerName: updatedRecord.Customer || currentRecord.Customer,
        customerNumber: updatedRecord.CustomerCode || currentRecord.CustomerCode,
        truckNumber: updatedRecord.Truck || currentRecord.Truck,
        operatorTeam: updatedRecord.TMSName || updatedRecord.Driver || currentRecord.TMSName || currentRecord.Driver,
        createdBy: 'Kole Connect Order Editor'
      });
    } catch (noteError) {
      noteWarning = noteError.message || 'The order was saved, but its audit note could not be created.';
      console.error('Order edit audit note failed:', noteError);
    }

    res.json({
      success: true,
      message: `Saved ${changedRows.length} order change${changedRows.length === 1 ? '' : 's'}.`,
      changedFields: changedRows.map((row) => row.key),
      record: updatedRecord,
      auditNote,
      noteWarning
    });
  } catch (error) {
    console.error(error);
    const rawMessage = error.message || 'Unable to update this order.';
    const conflict = /412|precondition/i.test(rawMessage);

    res.status(conflict ? 409 : (error.statusCode || 500)).json({
      success: false,
      code: conflict ? 'ORDER_CHANGED' : undefined,
      error: conflict
        ? 'This order changed while it was being saved. Reopen it and try again.'
        : rawMessage
    });
  }
});

app.get('/record-fields/:listId/:id', requireLookupAccess, async (req, res) => {
  try {
    const token = await getGraphToken();
    const listId = req.params.listId;
    const id = req.params.id;

    const lists = await getSearchableBidLists(token);
    const sourceList = lists.find((list) => list.listId === listId);

    if (!sourceList) {
      return res.status(404).json({
        success: false,
        error: 'Requested list is not part of the lookup search set.'
      });
    }

    const data = await graphGet(
      token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${listId}/items/${id}?$expand=fields`
    );

    res.json({
      success: true,
      id: data.id || '',
      SourceListId: sourceList.listId,
      SourceList: sourceList.label,
      SourceYear: sourceList.year,
      fields: data.fields || {}
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/record-fields/:id', requireLookupAccess, async (req, res) => {
  try {
    const token = await getGraphToken();
    const id = req.params.id;

    const lists = await getSearchableBidLists(token);
    const currentList = lists.find((list) => list.label === 'Bid Listing');

    if (!currentList) {
      return res.status(404).json({
        success: false,
        error: 'Bid Listing was not found.'
      });
    }

    const data = await graphGet(
      token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${currentList.listId}/items/${id}?$expand=fields`
    );

    res.json({
      success: true,
      id: data.id || '',
      SourceListId: currentList.listId,
      SourceList: currentList.label,
      SourceYear: currentList.year,
      fields: data.fields || {}
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

async function getSalesActivityReportPayload(query = {}) {
  const salesLeadsListId = getSalesLeadsListId();

  if (!salesLeadsListId) {
    const configError = new Error('SALES_LEADS_LIST_ID is not configured on the server.');
    configError.statusCode = 500;
    throw configError;
  }

  const token = await getGraphToken();
  const range = getSalesActivityDateRange(query || {});
  const [items, notesBundle] = await Promise.all([
    getAllListItemsWithFields(token, salesLeadsListId, getSalesLeadFieldSelect()),
    getSalesLeadNotesBundle(token)
  ]);

  const records = items.map(cleanSalesLeadItem);
  const report = buildSalesActivitySnapshot(records, notesBundle, range);

  return {
    ...report,
    sourceListId: salesLeadsListId
  };
}

app.get('/reports/sales-activity', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const report = await getSalesActivityReportPayload(req.query || {});
    res.json(report);
  } catch (error) {
    console.error(error);

    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to load Sales Activity Snapshot.'
    });
  }
}));


function normalizeSalesLeadAction(value) {
  return normalizeText(value).replace(/[^a-z0-9]+/g, '');
}

const SALES_LEAD_TRACKING_EMAIL_DEFINITIONS = Object.freeze([
  { key: 'Email1', field: 'TrackingEmail1', label: 'Email 1' },
  { key: 'Email2', field: 'TrackingEmail2', label: 'Email 2' },
  { key: 'Email3', field: 'TrackingEmail3', label: 'Email 3' },
  { key: 'Email4', field: 'TrackingEmail4', label: 'Email 4' },
  { key: 'Email5', field: 'TrackingEmail5', label: 'Email 5' },
  { key: 'Email6', field: 'TrackingEmail6', label: 'Email 6' }
]);

const SALES_LEAD_TRACKING_EMAIL_BY_KEY = new Map(
  SALES_LEAD_TRACKING_EMAIL_DEFINITIONS.map((definition) => [definition.key, definition])
);

const SALES_LEAD_TRACKING_PREFERENCE_KEYS = Object.freeze([
  ...SALES_LEAD_TRACKING_EMAIL_DEFINITIONS.map((definition) => definition.key),
  'UpdateInterval'
]);

const SALES_LEAD_TRACKING_SOURCE_FIELDS = Object.freeze([
  ...SALES_LEAD_TRACKING_EMAIL_DEFINITIONS.map((definition) => definition.field),
  'UpdateInterval'
]);

const SALES_LEAD_TRACKING_INTERVAL_ALLOWED_VALUES = Object.freeze([2, 3, 4]);

function createSalesLeadTrackingPreferencesError(message, statusCode = 400, code = '') {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.safeForClient = true;
  if (code) error.code = code;
  return error;
}

function getCleanSalesLeadId(value) {
  const leadId = String(value || '').trim();

  if (!/^\d+$/.test(leadId)) {
    throw createSalesLeadTrackingPreferencesError('A valid Sales Leads item id is required.');
  }

  return leadId;
}

function cleanSalesLeadTrackingPreferences(fields = {}) {
  const preferences = {};

  SALES_LEAD_TRACKING_EMAIL_DEFINITIONS.forEach((definition) => {
    preferences[definition.key] = String(fields[definition.field] || '').trim();
  });

  const updateInterval = getChoiceValue(fields.UpdateInterval);
  preferences.UpdateInterval = updateInterval === null || updateInterval === undefined
    ? ''
    : String(updateInterval).trim();
  return preferences;
}

function getSalesLeadUpdateIntervalNumberStep(decimalPlaces) {
  const decimalSteps = {
    none: 1,
    one: 0.1,
    two: 0.01,
    three: 0.001,
    four: 0.0001,
    five: 0.00001
  };

  return decimalSteps[normalizeText(decimalPlaces)] || 'any';
}

function getFiniteSalesLeadColumnNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

async function getSalesLeadTrackingPreferencesSchema(token, listId) {
  const columns = await getAllQuoteEngineColumns(token, listId);
  const columnsByName = new Map(
    columns
      .filter((column) => column?.name)
      .map((column) => [column.name, column])
  );
  const unavailableFields = SALES_LEAD_TRACKING_SOURCE_FIELDS.filter((fieldName) => {
    const column = columnsByName.get(fieldName);
    return !column || column.readOnly === true;
  });

  if (unavailableFields.length > 0) {
    throw createSalesLeadTrackingPreferencesError(
      'Customer tracking preferences are unavailable because the Sales Leads field mapping is incomplete or read-only.',
      503,
      'SALES_LEAD_TRACKING_SCHEMA_MISMATCH'
    );
  }

  const updateIntervalColumn = columnsByName.get('UpdateInterval');
  const updateIntervalChoices = Array.isArray(updateIntervalColumn?.choice?.choices)
    ? updateIntervalColumn.choice.choices.map((value) => String(value || '').trim()).filter(Boolean)
    : [];
  let updateInterval;

  if (updateIntervalChoices.length > 0) {
    updateInterval = {
      column: updateIntervalColumn,
      mode: 'choice',
      choices: updateIntervalChoices,
      min: null,
      max: null,
      step: null,
      required: updateIntervalColumn.required === true
    };
  } else if (updateIntervalColumn?.number) {
    updateInterval = {
      column: updateIntervalColumn,
      mode: 'number',
      choices: [],
      min: getFiniteSalesLeadColumnNumber(updateIntervalColumn.number.minimum),
      max: getFiniteSalesLeadColumnNumber(updateIntervalColumn.number.maximum),
      step: getSalesLeadUpdateIntervalNumberStep(updateIntervalColumn.number.decimalPlaces),
      required: updateIntervalColumn.required === true
    };
  } else {
    throw createSalesLeadTrackingPreferencesError(
      'Customer tracking preferences are unavailable because Update Interval is not configured as a number or choice field.',
      503,
      'SALES_LEAD_TRACKING_INTERVAL_SCHEMA_MISMATCH'
    );
  }

  return {
    columnsByName,
    updateInterval
  };
}

function normalizeSalesLeadTrackingEmail(value, definition, column) {
  const email = String(value ?? '').trim();

  if (!email) {
    if (column?.required === true) {
      throw createSalesLeadTrackingPreferencesError(`${definition.label} is required.`);
    }
    return '';
  }

  const maxLength = Number(column?.text?.maxLength || 320);
  if (email.length > maxLength) {
    throw createSalesLeadTrackingPreferencesError(`${definition.label} must be ${maxLength} characters or fewer.`);
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw createSalesLeadTrackingPreferencesError(`${definition.label} must contain one valid email address.`);
  }

  return email;
}

function normalizeSalesLeadUpdateInterval(value, schema) {
  const requestedValue = String(value ?? '').trim();
  const intervalDefinition = schema.updateInterval;

  if (!requestedValue) {
    throw createSalesLeadTrackingPreferencesError('Update Interval must be 2, 3, or 4.');
  }

  const requestedNumber = Number(requestedValue);

  if (!Number.isFinite(requestedNumber) || !SALES_LEAD_TRACKING_INTERVAL_ALLOWED_VALUES.includes(requestedNumber)) {
    throw createSalesLeadTrackingPreferencesError('Update Interval must be 2, 3, or 4.');
  }

  if (intervalDefinition.mode === 'number') {
    const interval = requestedNumber;

    if (intervalDefinition.min !== null && interval < intervalDefinition.min) {
      throw createSalesLeadTrackingPreferencesError(`Update Interval cannot be less than ${intervalDefinition.min}.`);
    }

    if (intervalDefinition.max !== null && interval > intervalDefinition.max) {
      throw createSalesLeadTrackingPreferencesError(`Update Interval cannot be greater than ${intervalDefinition.max}.`);
    }

    if (
      intervalDefinition.step !== 'any' &&
      Math.abs(interval / intervalDefinition.step - Math.round(interval / intervalDefinition.step)) > 1e-8
    ) {
      throw createSalesLeadTrackingPreferencesError(`Update Interval must use increments of ${intervalDefinition.step}.`);
    }

    return interval;
  }

  const normalizedValue = normalizeQuoteChoiceValue(requestedValue);
  const matches = intervalDefinition.choices.filter(
    (choice) => normalizeQuoteChoiceValue(choice) === normalizedValue
  );

  if (matches.length === 0) {
    throw createSalesLeadTrackingPreferencesError(
      `Update Interval "${requestedValue}" is not an approved Sales Leads choice.`
    );
  }

  if (matches.length > 1) {
    throw createSalesLeadTrackingPreferencesError(
      `Update Interval "${requestedValue}" matches more than one configured choice.`,
      409,
      'SALES_LEAD_TRACKING_CHOICE_AMBIGUOUS'
    );
  }

  return matches[0];
}

function buildSalesLeadTrackingPreferencesPatch(input, currentFields, schema) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw createSalesLeadTrackingPreferencesError('Tracking preferences are required.');
  }

  const requestedKeys = Object.keys(input);
  const unknownKeys = requestedKeys.filter(
    (key) => !SALES_LEAD_TRACKING_PREFERENCE_KEYS.includes(key)
  );

  if (unknownKeys.length > 0) {
    throw createSalesLeadTrackingPreferencesError(
      `Kole Connect cannot edit these tracking preference fields: ${unknownKeys.join(', ')}.`
    );
  }

  if (requestedKeys.length === 0) {
    throw createSalesLeadTrackingPreferencesError('No tracking preference changes were supplied.');
  }

  if (!Object.prototype.hasOwnProperty.call(input, 'UpdateInterval')) {
    throw createSalesLeadTrackingPreferencesError('Update Interval must be supplied and must be 2, 3, or 4.');
  }

  const patch = {};

  requestedKeys.forEach((preferenceKey) => {
    const emailDefinition = SALES_LEAD_TRACKING_EMAIL_BY_KEY.get(preferenceKey);
    const sourceField = emailDefinition?.field || 'UpdateInterval';
    const rawCurrentValue = preferenceKey === 'UpdateInterval'
      ? getChoiceValue(currentFields[sourceField])
      : currentFields[sourceField];
    const currentValue = rawCurrentValue === null || rawCurrentValue === undefined
      ? ''
      : String(rawCurrentValue).trim();
    const requestedValue = String(input[preferenceKey] ?? '').trim();

    if (emailDefinition && requestedValue === currentValue) return;

    const normalizedValue = emailDefinition
      ? normalizeSalesLeadTrackingEmail(
          input[preferenceKey],
          emailDefinition,
          schema.columnsByName.get(sourceField)
        )
      : normalizeSalesLeadUpdateInterval(input[preferenceKey], schema);
    const normalizedComparisonValue = normalizedValue === null || normalizedValue === undefined
      ? ''
      : String(normalizedValue).trim();

    if (normalizedComparisonValue !== currentValue) {
      patch[sourceField] = preferenceKey === 'UpdateInterval' && normalizedValue === ''
        ? null
        : normalizedValue;
    }
  });

  return patch;
}

function getSalesLeadTrackingPreferencesReadUrl(listId, leadId) {
  const fieldSelect = SALES_LEAD_TRACKING_SOURCE_FIELDS.join(',');
  return `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${listId}/items/${encodeURIComponent(leadId)}?$expand=fields($select=${fieldSelect})`;
}

function buildSalesLeadTrackingPreferencesResponse(item, schema) {
  const preferences = cleanSalesLeadTrackingPreferences(item?.fields || {});
  const updateInterval = {
    mode: schema.updateInterval.mode,
    choices: SALES_LEAD_TRACKING_INTERVAL_ALLOWED_VALUES.map(String),
    min: schema.updateInterval.min,
    max: schema.updateInterval.max,
    step: schema.updateInterval.step,
    required: true
  };

  return {
    id: String(item?.id || '').trim(),
    lastModifiedDateTime: item?.lastModifiedDateTime || '',
    preferences,
    updateInterval
  };
}

function getSalesLeadTrackingPreferencesClientError(error, fallbackMessage) {
  const rawMessage = String(error?.message || '');
  const conflict = /412|precondition/i.test(rawMessage);

  if (conflict) {
    return {
      statusCode: 409,
      code: 'SALES_LEAD_TRACKING_CHANGED',
      message: 'These customer tracking preferences changed while they were open. Close and reopen the editor before saving.'
    };
  }

  return {
    statusCode: error?.statusCode || 500,
    code: error?.code || '',
    message: error?.safeForClient === true ? error.message : fallbackMessage
  };
}

async function updateSalesLeadSuppression(token, leadId, input = {}) {
  const salesLeadsListId = getSalesLeadsListId();

  if (!salesLeadsListId) {
    const error = new Error('SALES_LEADS_LIST_ID is not configured on the server.');
    error.statusCode = 500;
    throw error;
  }

  const cleanLeadId = String(leadId || '').trim();

  if (!cleanLeadId) {
    const error = new Error('Sales lead id is required.');
    error.statusCode = 400;
    throw error;
  }

  const action = normalizeSalesLeadAction(input.action || '');
  const shouldSuppress = action
    ? action === 'suppress' || action === 'suppressed'
    : parseBoolean(input.suppressed);
  const shouldUnsuppress = action === 'unsuppress' || action === 'restore' || input.suppressed === false;

  if (!shouldSuppress && !shouldUnsuppress) {
    const error = new Error('Use action "suppress" or "unsuppress".');
    error.statusCode = 400;
    throw error;
  }

  const patchUrl = `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${salesLeadsListId}/items/${encodeURIComponent(cleanLeadId)}/fields`;

  if (shouldSuppress) {
    const reason = String(input.reason || input.suppressionReason || '').trim();

    if (!reason) {
      const error = new Error('Enter a suppression reason before suppressing this lead.');
      error.statusCode = 400;
      throw error;
    }

    await graphPatch(token, patchUrl, {
      FollowUpHandling: 'Suppressed',
      SuppressionReason: reason.slice(0, 4000),
      SuppressionDate: formatEasternDate()
    });
  } else {
    const clearPayload = {
      FollowUpHandling: null,
      SuppressionReason: '',
      SuppressionDate: null
    };

    try {
      await graphPatch(token, patchUrl, clearPayload);
    } catch (error) {
      const activeHandlingValue = String(process.env.SALES_LEADS_ACTIVE_HANDLING_VALUE || 'Active').trim();
      await graphPatch(token, patchUrl, {
        ...clearPayload,
        FollowUpHandling: activeHandlingValue
      });
    }
  }

  clearSalesLeadsReportCache();
  const baseReport = await getSalesLeadsBaseReportData(token, true);
  const updatedRecord = (baseReport.records || []).find((record) => String(record.id) === cleanLeadId) || null;

  return {
    success: true,
    action: shouldSuppress ? 'suppress' : 'unsuppress',
    message: shouldSuppress ? 'Lead suppressed.' : 'Lead unsuppressed.',
    record: updatedRecord,
    summary: getSalesLeadSummary(baseReport.records || []),
    generatedAt: baseReport.generatedAt
  };
}

function createSalesLeadSnoozeError(message, statusCode = 400, code = '') {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.safeForClient = true;
  if (code) error.code = code;
  return error;
}

function getSalesLeadSnoozeRequestCacheKey(leadId, requestId) {
  const cleanRequestId = String(requestId || '').trim();

  if (!/^[A-Za-z0-9-]{8,100}$/.test(cleanRequestId)) {
    throw createSalesLeadSnoozeError(
      'A valid snooze request id is required.',
      400,
      'SALES_LEAD_SNOOZE_REQUEST_ID_REQUIRED'
    );
  }

  return `sales-lead-snooze:${leadId}:${cleanRequestId.toLowerCase()}`;
}

function getSalesLeadSnoozeReadUrl(listId, leadId) {
  return `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${listId}/items/${encodeURIComponent(leadId)}?$select=id,eTag&$expand=fields($select=${getSalesLeadFieldSelect()})`;
}

function getSalesLeadSnoozeNoteTitle(customerName, customerCode, touchDate, requestId) {
  const customer = String(customerName || customerCode || 'Customer').trim();
  return `Follow-up snooze ${requestId} - ${customer} - ${touchDate}`.slice(0, 255);
}

async function createSalesLeadSnoozeNote(token, input) {
  const touchDate = formatEasternDate();
  const title = getSalesLeadSnoozeNoteTitle(
    input.customerName,
    input.customerCode,
    touchDate,
    input.requestId
  );
  const noteText = [
    `Follow-up snoozed ${input.days} days to ${formatShortDate(input.targetDate)}.`,
    `Reason: ${input.reason}`
  ].join('\n');

  try {
    return await createSalesLeadNote(token, {
      customerCode: input.customerCode,
      customerName: input.customerName,
      note: noteText,
      title
    });
  } catch (error) {
    // A timed-out POST can still have committed in Graph. Confirm the unique title before
    // treating the note as failed so a retry cannot create a duplicate snooze note.
    try {
      const notesListId = await getSalesLeadsNotesListId(token);
      const items = notesListId
        ? await getAllListItemsWithFields(token, notesListId, 'Title,CustomerCode,CustomerName,TouchDate,Notes')
        : [];
      const existingItem = items.find((item) => String(item?.fields?.Title || '') === title);

      if (existingItem) return cleanSalesLeadNoteItem(existingItem);
    } catch {
      // Preserve the original create failure; the caller will safely restore the due date.
    }

    throw error;
  }
}

async function restoreSalesLeadSnoozeDate(token, readUrl, patchUrl, targetDate, originalValue) {
  const latestItem = await graphGet(token, readUrl);
  const latestDate = normalizeEasternDateOnly(latestItem?.fields?.NextTouchDate);

  if (latestDate !== targetDate) return false;

  await graphPatch(token, patchUrl, {
    NextTouchDate: originalValue || null
  }, {
    'If-Match': latestItem.eTag || latestItem['@odata.etag'] || '*'
  });

  return true;
}

async function snoozeSalesLeadFollowUp(token, leadId, input = {}) {
  const salesLeadsListId = getSalesLeadsListId();

  if (!salesLeadsListId) {
    throw createSalesLeadSnoozeError(
      'Follow-up snoozing is unavailable because Sales Leads is not configured.',
      503,
      'SALES_LEADS_NOT_CONFIGURED'
    );
  }

  const days = Number(input.days);
  const reason = cleanSalesLeadNoteInput(input.note || input.reason || '');
  const requestId = String(input.requestId || '').trim();

  if (!SALES_LEAD_SNOOZE_ALLOWED_DAYS.includes(days)) {
    throw createSalesLeadSnoozeError(
      'Choose a snooze period of 30, 60, or 90 days.',
      400,
      'SALES_LEAD_SNOOZE_DAYS_INVALID'
    );
  }

  if (!reason) {
    throw createSalesLeadSnoozeError(
      'Enter why you are snoozing this follow-up.',
      400,
      'SALES_LEAD_SNOOZE_NOTE_REQUIRED'
    );
  }

  if (reason.length > SALES_LEAD_SNOOZE_NOTE_MAX_LENGTH) {
    throw createSalesLeadSnoozeError(
      `Snooze note is too long. Limit it to ${SALES_LEAD_SNOOZE_NOTE_MAX_LENGTH.toLocaleString('en-US')} characters.`,
      400,
      'SALES_LEAD_SNOOZE_NOTE_TOO_LONG'
    );
  }

  const readUrl = getSalesLeadSnoozeReadUrl(salesLeadsListId, leadId);
  const currentItem = await graphGet(token, readUrl);
  const currentRecord = cleanSalesLeadItem(currentItem);

  if (!isSalesFollowUpDue(currentRecord)) {
    throw createSalesLeadSnoozeError(
      'This follow-up is no longer due. Refresh the customer cards before trying again.',
      409,
      'SALES_LEAD_FOLLOW_UP_NOT_DUE'
    );
  }

  if (!currentRecord.CustomerCode) {
    throw createSalesLeadSnoozeError(
      'This customer card does not have a Customer Code, so the required snooze note cannot be recorded.',
      409,
      'SALES_LEAD_SNOOZE_CUSTOMER_CODE_REQUIRED'
    );
  }

  const targetDate = addDaysToDateKey(formatEasternDate(), days);
  const originalNextTouchValue = currentItem?.fields?.NextTouchDate || null;
  const patchUrl = `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${salesLeadsListId}/items/${encodeURIComponent(leadId)}/fields`;

  await graphPatch(token, patchUrl, {
    NextTouchDate: targetDate
  }, {
    'If-Match': currentItem.eTag || currentItem['@odata.etag'] || '*'
  });

  let note;

  try {
    note = await createSalesLeadSnoozeNote(token, {
      customerCode: currentRecord.CustomerCode,
      customerName: currentRecord.CompanyName,
      days,
      targetDate,
      reason,
      requestId
    });
  } catch {
    let restored = false;

    try {
      restored = await restoreSalesLeadSnoozeDate(
        token,
        readUrl,
        patchUrl,
        targetDate,
        originalNextTouchValue
      );
    } catch {
      restored = false;
    }

    clearSalesLeadsReportCache();

    const error = createSalesLeadSnoozeError(
      restored
        ? 'The follow-up was not snoozed because its note could not be recorded. The original due date was restored.'
        : 'The follow-up date changed, but the snooze note could not be confirmed. Refresh the customer cards before taking another action.',
      502,
      restored ? 'SALES_LEAD_SNOOZE_NOTE_FAILED' : 'SALES_LEAD_SNOOZE_PARTIAL'
    );
    error.snoozed = !restored;
    error.targetDate = !restored ? targetDate : '';
    throw error;
  }

  clearSalesLeadsReportCache();

  let updatedRecord = {
    ...currentRecord,
    NextTouchDate: targetDate,
    NextTouchDisplay: targetDate,
    FollowUpDue: false
  };
  let summary = null;
  let generatedAt = `${formatEasternTimestamp()} Eastern`;

  try {
    const baseReport = await getSalesLeadsBaseReportData(token, true);
    updatedRecord = (baseReport.records || []).find((record) => String(record.id) === leadId) || updatedRecord;
    summary = getSalesLeadSummary(baseReport.records || []);
    generatedAt = baseReport.generatedAt || generatedAt;
  } catch {
    // The two requested writes succeeded. Leave the cache empty and return the normalized
    // changed card instead of inviting a duplicate retry because report enrichment failed.
    clearSalesLeadsReportCache();
  }

  return {
    success: true,
    message: `Follow-up snoozed ${days} days to ${formatShortDate(targetDate)}. The reason was added to the Sales Notes Log.`,
    days,
    targetDate,
    note,
    record: updatedRecord,
    summary,
    generatedAt
  };
}

app.get('/sales-leads/:id/tracking-preferences', requireLookupAccess, async (req, res) => {
  try {
    const salesLeadsListId = getSalesLeadsListId();

    if (!salesLeadsListId) {
      throw createSalesLeadTrackingPreferencesError(
        'Customer tracking preferences are unavailable because Sales Leads is not configured.',
        503,
        'SALES_LEADS_NOT_CONFIGURED'
      );
    }

    const leadId = getCleanSalesLeadId(req.params.id);
    const token = await getGraphToken();
    const schema = await getSalesLeadTrackingPreferencesSchema(token, salesLeadsListId);
    const item = await graphGet(
      token,
      getSalesLeadTrackingPreferencesReadUrl(salesLeadsListId, leadId)
    );

    res.json({
      success: true,
      ...buildSalesLeadTrackingPreferencesResponse(item, schema)
    });
  } catch (error) {
    console.error(
      'Customer tracking preferences load failed:',
      error?.safeForClient === true ? error.message : 'Upstream request failed.'
    );
    const clientError = getSalesLeadTrackingPreferencesClientError(
      error,
      'Unable to load customer tracking preferences.'
    );

    res.status(clientError.statusCode).json({
      success: false,
      code: clientError.code || undefined,
      error: clientError.message
    });
  }
});

app.patch('/sales-leads/:id/tracking-preferences', requireLookupAccess, async (req, res) => {
  try {
    const salesLeadsListId = getSalesLeadsListId();

    if (!salesLeadsListId) {
      throw createSalesLeadTrackingPreferencesError(
        'Customer tracking preferences are unavailable because Sales Leads is not configured.',
        503,
        'SALES_LEADS_NOT_CONFIGURED'
      );
    }

    const leadId = getCleanSalesLeadId(req.params.id);
    const expectedModified = String(req.body?.expectedModified || '').trim();
    const token = await getGraphToken();
    const schema = await getSalesLeadTrackingPreferencesSchema(token, salesLeadsListId);
    const readUrl = getSalesLeadTrackingPreferencesReadUrl(salesLeadsListId, leadId);
    const currentItem = await graphGet(token, readUrl);

    if (
      expectedModified &&
      currentItem.lastModifiedDateTime &&
      expectedModified !== currentItem.lastModifiedDateTime
    ) {
      throw createSalesLeadTrackingPreferencesError(
        'These customer tracking preferences changed after the editor opened. Close and reopen it before saving.',
        409,
        'SALES_LEAD_TRACKING_CHANGED'
      );
    }

    const patch = buildSalesLeadTrackingPreferencesPatch(
      req.body?.preferences,
      currentItem.fields || {},
      schema
    );
    let updatedItem = currentItem;

    if (Object.keys(patch).length > 0) {
      const patchUrl = `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${salesLeadsListId}/items/${encodeURIComponent(leadId)}/fields`;
      await graphPatch(token, patchUrl, patch, {
        'If-Match': currentItem.eTag || currentItem['@odata.etag'] || '*'
      });
      clearSalesLeadsReportCache();
      updatedItem = await graphGet(token, readUrl);
    }

    const trackingPreferences = buildSalesLeadTrackingPreferencesResponse(updatedItem, schema);

    res.json({
      success: true,
      message: Object.keys(patch).length > 0
        ? 'Customer tracking preferences saved.'
        : 'Customer tracking preferences are already up to date.',
      ...trackingPreferences,
      record: {
        id: trackingPreferences.id,
        ...trackingPreferences.preferences
      }
    });
  } catch (error) {
    console.error(
      'Customer tracking preferences save failed:',
      error?.safeForClient === true ? error.message : 'Upstream request failed.'
    );
    const clientError = getSalesLeadTrackingPreferencesClientError(
      error,
      'Unable to save customer tracking preferences.'
    );

    res.status(clientError.statusCode).json({
      success: false,
      code: clientError.code || undefined,
      error: clientError.message
    });
  }
});

app.patch('/sales-leads/:id/snooze', requireLookupAccess, async (req, res) => {
  let requestCacheKey = '';

  try {
    const leadId = getCleanSalesLeadId(req.params.id);
    requestCacheKey = getSalesLeadSnoozeRequestCacheKey(leadId, req.body?.requestId);
    const cachedResult = getCacheRecord(
      cachedSalesLeadSnoozeResults,
      requestCacheKey,
      SALES_LEAD_SNOOZE_CACHE_MS
    );

    if (cachedResult) {
      return res.json({ ...cachedResult, idempotentReplay: true });
    }

    const inFlightSnooze = inFlightSalesLeadSnoozes.get(requestCacheKey);

    if (inFlightSnooze) {
      const result = await inFlightSnooze;
      return res.json({ ...result, idempotentReplay: true });
    }

    const snoozeOperation = (async () => {
      const token = await getGraphToken();
      return snoozeSalesLeadFollowUp(token, leadId, req.body || {});
    })();

    inFlightSalesLeadSnoozes.set(requestCacheKey, snoozeOperation);

    let result;

    try {
      result = await snoozeOperation;
    } finally {
      if (inFlightSalesLeadSnoozes.get(requestCacheKey) === snoozeOperation) {
        inFlightSalesLeadSnoozes.delete(requestCacheKey);
      }
    }

    setCacheRecord(cachedSalesLeadSnoozeResults, requestCacheKey, result, 80);
    return res.json(result);
  } catch (error) {
    const conflict = /412|precondition/i.test(String(error?.message || ''));
    const statusCode = conflict ? 409 : (error?.safeForClient === true ? error.statusCode : 500);
    const message = conflict
      ? 'This follow-up changed while the snooze window was open. Refresh the customer cards before trying again.'
      : (error?.safeForClient === true
          ? error.message
          : 'Unable to snooze this follow-up.');

    console.error(
      'Sales lead follow-up snooze failed:',
      error?.safeForClient === true || conflict ? message : 'Upstream request failed.'
    );

    return res.status(statusCode).json({
      success: false,
      code: conflict ? 'SALES_LEAD_SNOOZE_CHANGED' : (error?.code || undefined),
      error: message,
      snoozed: error?.snoozed === true,
      targetDate: error?.targetDate || undefined
    });
  }
});

app.patch('/sales-leads/:id/suppression', requireLookupAccess, async (req, res) => {
  try {
    const token = await getGraphToken();
    const payload = await updateSalesLeadSuppression(token, req.params.id, req.body || {});
    res.json(payload);
  } catch (error) {
    console.error(error);

    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to update sales lead suppression status.'
    });
  }
});

app.get('/reports/sales-leads', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const view = String(req.query.view || 'all').trim() || 'all';
    const sort = String(req.query.sort || '').trim();
    const forceRefresh = parseBoolean(req.query.forceRefresh || req.query.refresh);
    const token = await getGraphToken();
    const report = await getSalesLeadsReportData(token, view, sort, forceRefresh);

    res.json(report);
  } catch (error) {
    console.error(error);

    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to load Sales Leads.'
    });
  }
}));


app.get('/reports/sales-leads/orders', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const customerCode = String(req.query.customerCode || '').trim();
    const year = Number(req.query.year || 0);

    if (!customerCode) {
      return res.status(400).json({
        success: false,
        error: 'Provide a customerCode query value.'
      });
    }

    if (!year) {
      return res.status(400).json({
        success: false,
        error: 'Provide a valid year query value.'
      });
    }

    const token = await getGraphToken();
    const results = await getCustomerOrdersByCodeAndYear(token, customerCode, year);

    res.json({
      success: true,
      reportType: 'salesLeadYearOrders',
      customerCode,
      year,
      searchedRecords: results.length,
      results
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      error: error.message || 'Unable to load customer orders for that year.'
    });
  }
}));


app.post('/sales-leads/notes', requireLookupAccess, async (req, res) => {
  try {
    const token = await getGraphToken();
    const note = await createSalesLeadNote(token, req.body || {});
    clearSalesLeadsReportCache();

    res.status(201).json({
      success: true,
      message: 'Sales note added. Refresh the Sales Leads customer cards to see the new note in the log.',
      maxLength: SALES_LEAD_NOTE_MAX_LENGTH,
      note
    });
  } catch (error) {
    console.error(error);

    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to add sales note.'
    });
  }
});

app.get('/sales-leads/by-customer', requireLookupAccess, async (req, res) => {
  try {
    const salesLeadsListId = getSalesLeadsListId();
    const customer = String(req.query.customer || '').trim();
    const customerCode = String(req.query.customerCode || '').trim();

    if (!salesLeadsListId) {
      return res.status(500).json({
        success: false,
        error: 'SALES_LEADS_LIST_ID is not configured on the server.'
      });
    }

    if (!customer && !customerCode) {
      return res.status(400).json({
        success: false,
        error: 'Provide a customer or customerCode query value.'
      });
    }

    const token = await getGraphToken();
    const baseReport = await getSalesLeadsBaseReportData(token);
    const records = baseReport.records || [];
    const customerKey = normalizeCustomerName(customer);
    const codeKey = normalizeText(customerCode);

    const matches = records
      .map((record) => {
        const recordName = normalizeCustomerName(record.CompanyName);
        const recordNormalizedName = normalizeCustomerName(record.NormalizedName);
        const recordCode = normalizeText(record.CustomerCode);
        let score = 0;

        if (codeKey && recordCode === codeKey) score += 1000;
        if (customerKey && recordNormalizedName === customerKey) score += 850;
        if (customerKey && recordName === customerKey) score += 800;
        if (customerKey && recordNormalizedName.startsWith(customerKey)) score += 550;
        if (customerKey && recordName.includes(customerKey)) score += 350;
        if (customerKey && customerKey.includes(recordNormalizedName) && recordNormalizedName) score += 250;

        return { ...record, MatchScore: score };
      })
      .filter((record) => record.MatchScore > 0)
      .sort((a, b) => b.MatchScore - a.MatchScore || String(a.CompanyName || '').localeCompare(String(b.CompanyName || '')));

    res.json({
      success: true,
      generatedAt: baseReport.generatedAt,
      sourceListId: baseReport.sourceListId,
      notesSourceListId: baseReport.notesSourceListId,
      notesStatus: baseReport.notesStatus,
      notesError: baseReport.notesError,
      notesScanned: baseReport.notesScanned,
      recordsScanned: baseReport.recordsScanned,
      query: { customer, customerCode },
      count: matches.length,
      matches
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      error: error.message || 'Unable to lookup customer sales lead.'
    });
  }
});

app.get('/reports/action-alerts', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const forceRefresh = String(req.query.refresh || '').toLowerCase() === 'true';
    const token = await getGraphToken();
    const lists = await getSearchableBidLists(token);
    const currentList = lists.find((list) => list.label === 'Bid Listing');

    if (!currentList) {
      return res.status(404).json({
        success: false,
        error: 'Bid Listing was not found.'
      });
    }

    const [items, uploadEvidenceSets] = await Promise.all([
      getDashboardBidSource(token, currentList, { forceRefresh, waitForRefresh: true }),
      getUploadEvidenceSets(token)
    ]);

    res.json(await buildReportActionAlertsResponse(items, currentList, { token, uploadEvidenceSets }));
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      error: error.message || 'Unable to load report action alerts.'
    });
  }
}));


app.get('/reports/won-not-registered', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const token = await getGraphToken();
    const lists = await getSearchableBidLists(token);
    const currentList = lists.find((list) => list.label === 'Bid Listing');

    if (!currentList) {
      return res.status(404).json({
        success: false,
        error: 'Bid Listing was not found.'
      });
    }

    const items = await getAllListItemsWithFields(
      token,
      currentList.listId,
      getWonNotRegisteredFieldSelect()
    );

    const report = buildWonNotRegisteredResponse(items, currentList);
    res.json(report);
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      error: error.message
    });
  }
}));


app.get('/reports/yearly-revenue-projection', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const year = parseReportInteger(req.query.year || getEasternParts().year, 'year', ARCHIVE_YEAR_MIN, getMaximumReportYear());
    const token = await getGraphToken();
    const sourceLists = await getBidReportSourceLists(token, [year]);

    if (sourceLists.length === 0) {
      return res.status(404).json({
        success: false,
        error: `No Bid Listing source list was found for ${year}.`
      });
    }
    const sourceList = buildBidReportSourceSummary(sourceLists, year);

    const [bidBundle, rosterItems, driverTimeOffResult] = await Promise.all([
      getBidReportItemsFromSources(token, sourceLists, getGrossRevenueFieldSelect()),
      getDriverRosterItems(token),
      getDriverTimeOffListId()
        ? getDriverTimeOffRows(token).catch((error) => ({ rows: [], warning: error.message || 'Driver Time Off could not be loaded.' }))
        : Promise.resolve({ rows: [], warning: 'DRIVER_TIME_OFF_LOG_LIST_ID is not configured.' })
    ]);

    res.json({
      ...buildYearlyRevenueProjectionResponse(bidBundle.items, sourceList, year, rosterItems, driverTimeOffResult),
      sourceLists: sourceList.sources,
      sourceRecordsScanned: bidBundle.scannedRecords,
      duplicateRecordsRemoved: bidBundle.duplicateRecordsRemoved,
      sourceWarnings: bidBundle.sourceWarnings,
      failedLists: bidBundle.failedLists
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      error: error.message || 'Unable to load Yearly Revenue Projection.'
    });
  }
}));


app.get('/reports/gross-revenue-totals', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const year = parseReportInteger(req.query.year || getEasternParts().year, 'year', ARCHIVE_YEAR_MIN, getMaximumReportYear());
    const token = await getGraphToken();
    const sourceLists = await getBidReportSourceLists(token, [year]);

    if (sourceLists.length === 0) {
      return res.status(404).json({
        success: false,
        error: `No Bid Listing source list was found for ${year}.`
      });
    }
    const sourceList = buildBidReportSourceSummary(sourceLists, year);

    const bidBundle = await getBidReportItemsFromSources(token, sourceLists, getGrossRevenueLoadFieldSelect);

    const rosterByTruck = await getDriverRosterByTruck(token);

    res.json({
      ...buildGrossRevenueTotalsResponse(bidBundle.items, sourceList, year, rosterByTruck),
      sourceLists: sourceList.sources,
      sourceRecordsScanned: bidBundle.scannedRecords,
      duplicateRecordsRemoved: bidBundle.duplicateRecordsRemoved,
      sourceWarnings: bidBundle.sourceWarnings.map(({ SourceList, warning }) => ({ SourceList, warning })),
      failedLists: bidBundle.failedLists.map(({ SourceList }) => ({ SourceList, error: 'Could not load this source.' }))
    });
  } catch {
    res.status(500).json({
      success: false,
      error: 'Unable to load Gross Revenue Totals.'
    });
  }
}));



app.get('/reports/permit-governance', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const token = await getGraphToken();
    const lists = await getSearchableBidLists(token);
    const currentList = lists.find((list) => list.label === 'Bid Listing');

    if (!currentList) {
      return res.status(404).json({
        success: false,
        error: 'Bid Listing not found.'
      });
    }

    // Discover the live actual-cost alias, then request only the fields used by
    // this report. Full Bid Listing rows can exceed the host's memory budget.
    const items = await getPermitReportItems(token, currentList.listId);

    res.json(await buildPermitGovernanceResponse(items, currentList, { token }));
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      error: error.message || 'Unable to load Permit Governance report.'
    });
  }
}));

app.get('/reports/permit-cost-variance', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const token = await getGraphToken();
    const lists = await getSearchableBidLists(token);
    const currentList = lists.find((list) => list.label === 'Bid Listing');

    if (!currentList) {
      return res.status(404).json({
        success: false,
        error: 'Bid Listing not found.'
      });
    }

    const items = await getPermitReportItems(token, currentList.listId);
    res.json(buildPermitCostVarianceResponse(items, currentList));
  } catch (error) {
    console.error(error);
    res.status(500).json({
      success: false,
      error: error.message || 'Unable to load Permit Cost Variance report.'
    });
  }
}));

app.get('/reports/orders-due-for-settlement', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const token = await getGraphToken();
    const lists = await getSearchableBidLists(token);
    const currentList = lists.find((list) => list.label === 'Bid Listing');

    if (!currentList) {
      return res.status(404).json({
        success: false,
        error: 'Bid Listing not found.'
      });
    }

    const [items, uploadEvidenceSets] = await Promise.all([
      getAllListItemsWithFields(
        token,
        currentList.listId,
        getOrdersDueForSettlementFieldSelect()
      ),
      getUploadEvidenceSets(token)
    ]);

    res.json(buildOrdersDueForSettlementResponse(items, currentList, uploadEvidenceSets));
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      error: error.message || 'Unable to load Orders Due for Settlement.'
    });
  }
}));



function sanitizePdfText(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/\u00a0/g, ' ')
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[–—−]/g, '-')
    .replace(/[→⇒⟶⟹]/g, ' to ')
    .replace(/[←⇐⟵⟸]/g, ' from ')
    .replace(/[•·]/g, '-')
    .replace(/×/g, 'x')
    .replace(/[^\x09\x0A\x0D\x20-\x7E]/g, '');
}

function escapePdfText(value) {
  return sanitizePdfText(value)
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .trim();
}

function getPdfTextWidthApprox(value, fontSize = 8) {
  return sanitizePdfText(value).length * fontSize * 0.52;
}

function truncatePdfText(value, maxWidth, fontSize = 8) {
  const text = sanitizePdfText(value).replace(/[\r\n]+/g, ' ').trim();
  if (!text) return '-';
  if (getPdfTextWidthApprox(text, fontSize) <= maxWidth) return text;

  const maxChars = Math.max(4, Math.floor(maxWidth / (fontSize * 0.52)) - 1);
  return `${text.slice(0, maxChars).trim()}...`;
}

function pdfText(x, y, text, options = {}) {
  const font = options.font || 'F1';
  const size = Number(options.size || 8);
  const color = options.color || '0.08 0.10 0.14';

  return `q ${color} rg BT /${font} ${size} Tf ${Number(x).toFixed(2)} ${Number(y).toFixed(2)} Td (${escapePdfText(text)}) Tj ET Q\n`;
}

function pdfRect(x, y, width, height, color = '0.95 0.97 1') {
  return `q ${color} rg ${Number(x).toFixed(2)} ${Number(y).toFixed(2)} ${Number(width).toFixed(2)} ${Number(height).toFixed(2)} re f Q\n`;
}

function pdfLine(x1, y1, x2, y2, color = '0.78 0.82 0.89', width = 0.5) {
  return `q ${color} RG ${Number(width).toFixed(2)} w ${Number(x1).toFixed(2)} ${Number(y1).toFixed(2)} m ${Number(x2).toFixed(2)} ${Number(y2).toFixed(2)} l S Q\n`;
}

function formatPdfMoney(value) {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(getNumberValue(value));
}

function formatPdfNumber(value) {
  return new Intl.NumberFormat('en-US', {
    maximumFractionDigits: 0
  }).format(Number(value) || 0);
}

function formatPdfRosterDate(value) {
  if (!value) return '-';
  return formatShortDate(value) || String(value || '-');
}

function buildPdfDocument(pageContents, options = {}) {
  const width = options.width || 792;
  const height = options.height || 612;
  const objects = [];

  function addObject(body) {
    objects.push(body);
    return objects.length;
  }

  addObject('<< /Type /Catalog /Pages 2 0 R >>');
  addObject('');
  addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>');

  const pageObjectIds = [];

  pageContents.forEach((content) => {
    const contentObjectId = addObject(`<< /Length ${Buffer.byteLength(content, 'utf8')} >>\nstream\n${content}endstream`);
    const pageObjectId = addObject(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${contentObjectId} 0 R >>`
    );

    pageObjectIds.push(pageObjectId);
  });

  objects[1] = `<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjectIds.length} >>`;

  const chunks = ['%PDF-1.4\n'];
  const offsets = [0];

  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(chunks.join(''), 'utf8'));
    chunks.push(`${index + 1} 0 obj\n${body}\nendobj\n`);
  });

  const xrefOffset = Buffer.byteLength(chunks.join(''), 'utf8');
  chunks.push(`xref\n0 ${objects.length + 1}\n`);
  chunks.push('0000000000 65535 f \n');

  for (let i = 1; i <= objects.length; i += 1) {
    chunks.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }

  chunks.push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`);

  return Buffer.from(chunks.join(''), 'utf8');
}


function createPdfReportWriter(options = {}) {
  const pageWidth = options.pageWidth || 792;
  const pageHeight = options.pageHeight || 612;
  const margin = options.margin || 36;
  const contentWidth = pageWidth - (margin * 2);
  const pages = [];
  let page = '';
  let y = pageHeight - margin;
  let pageNumber = 0;

  function add(content) {
    page += content;
  }

  function startPage() {
    if (page) pages.push(page);

    pageNumber += 1;
    page = '';
    y = pageHeight - margin;

    add(pdfText(margin, y, 'KOLE TRUCKING', { font: 'F2', size: 11, color: '0.08 0.12 0.22' }));
    add(pdfText(pageWidth - margin - 58, y, `Page ${pageNumber}`, { font: 'F1', size: 8, color: '0.35 0.42 0.52' }));
    y -= 19;
    add(pdfText(margin, y, options.title || 'Kole Report', { font: 'F2', size: 18, color: '0.06 0.09 0.16' }));
    y -= 14;
    if (options.subtitle) {
      add(pdfText(margin, y, truncatePdfText(options.subtitle, contentWidth, 8.5), { font: 'F1', size: 8.5, color: '0.35 0.42 0.52' }));
      y -= 9;
    }
    add(pdfLine(margin, y, pageWidth - margin, y, '0.70 0.76 0.86', 0.75));
    y -= 18;
  }

  function finish() {
    if (page) pages.push(page);
    return buildPdfDocument(pages, { width: pageWidth, height: pageHeight });
  }

  function ensureSpace(heightNeeded = 24) {
    if (y - heightNeeded < margin) startPage();
  }

  function addParagraph(label, value) {
    ensureSpace(15);
    add(pdfText(margin, y, `${label}:`, { font: 'F2', size: 8.5, color: '0.13 0.18 0.28' }));
    add(pdfText(margin + 128, y, truncatePdfText(value || '-', contentWidth - 128, 8.5), { font: 'F1', size: 8.5, color: '0.18 0.23 0.32' }));
    y -= 13;
  }

  function addSectionTitle(title, subtitle = '') {
    ensureSpace(34);
    add(pdfRect(margin, y - 15, contentWidth, 20, '0.89 0.93 1'));
    add(pdfText(margin + 8, y - 9, title, { font: 'F2', size: 10.5, color: '0.08 0.13 0.24' }));
    if (subtitle) {
      add(pdfText(pageWidth - margin - 128, y - 9, truncatePdfText(subtitle, 120, 8), { font: 'F1', size: 8, color: '0.35 0.42 0.52' }));
    }
    y -= 29;
  }

  function addTextLine(text, options = {}) {
    ensureSpace(15);
    add(pdfText(margin, y, truncatePdfText(text || '-', contentWidth, options.size || 8.5), {
      font: options.font || 'F1',
      size: options.size || 8.5,
      color: options.color || '0.13 0.18 0.28'
    }));
    y -= options.lineHeight || 14;
  }

  function addTable(columns, rows, emptyMessage) {
    const headerHeight = 15;
    const rowHeight = 14;

    if (!rows || rows.length === 0) {
      ensureSpace(20);
      add(pdfText(margin, y, emptyMessage || 'No rows found.', { font: 'F1', size: 8.5, color: '0.35 0.42 0.52' }));
      y -= 17;
      return;
    }

    function drawHeader() {
      ensureSpace(headerHeight + rowHeight);
      let x = margin;
      add(pdfRect(margin, y - 11, contentWidth, headerHeight, '0.17 0.21 0.31'));

      columns.forEach((column) => {
        add(pdfText(x + 3, y - 7, truncatePdfText(column.label, column.width - 6, 7.25), { font: 'F2', size: 7.25, color: '1 1 1' }));
        x += column.width;
      });

      y -= headerHeight;
    }

    drawHeader();

    rows.forEach((row, rowIndex) => {
      if (y - rowHeight < margin) {
        startPage();
        drawHeader();
      }

      if (rowIndex % 2 === 0) {
        add(pdfRect(margin, y - 10.5, contentWidth, rowHeight, '0.97 0.98 1'));
      }

      let x = margin;
      columns.forEach((column) => {
        const rawValue = typeof column.value === 'function' ? column.value(row) : row[column.value];
        const displayValue = truncatePdfText(rawValue || '-', column.width - 6, 7.4);
        add(pdfText(x + 3, y - 7, displayValue, { font: column.mono ? 'F3' : 'F1', size: 7.4, color: '0.08 0.10 0.14' }));
        x += column.width;
      });

      add(pdfLine(margin, y - 12, pageWidth - margin, y - 12, '0.88 0.91 0.96', 0.35));
      y -= rowHeight;
    });

    y -= 8;
  }

  startPage();

  return {
    addParagraph,
    addSectionTitle,
    addTextLine,
    addTable,
    finish,
    ensureSpace,
    getContentWidth: () => contentWidth
  };
}



function createNoAvailabilityPdfBuffer(report) {
  const summary = report.summary || {};
  const analytics = report.analytics || {};
  const insights = report.insights || [];
  const yearBreakdown = report.yearBreakdown || [];

  const formatPercent = (value) => `${(Number(value || 0) * 100).toLocaleString('en-US', { maximumFractionDigits: 1 })}%`;
  const selectedYearLabel = report.selectedYear === 'all' ? 'All Years' : String(report.selectedYear || '-');

  const writer = createPdfReportWriter({
    title: report.reportLabel || 'No Availability Report',
    subtitle: [
      `Generated: ${report.generatedAt || '-'}`,
      `Window: ${selectedYearLabel}`,
      'Top section only - raw log excluded'
    ].join('    ')
  });

  writer.addSectionTitle('Report Summary');
  writer.addParagraph('Report window', selectedYearLabel);
  writer.addParagraph('Anchor date', report.anchorDate || 'Solicit Date');
  writer.addParagraph('No availability records', `${formatPdfNumber(summary.totalNoAvailability)} record(s)`);
  writer.addParagraph('Unique customers', formatPdfNumber(summary.uniqueCustomers));
  writer.addParagraph('Unique city/states', formatPdfNumber(summary.uniqueCityStates));
  writer.addParagraph('Missed miles', `${formatPdfNumber(summary.totalMissedMiles)} total / ${Number(summary.averageMissedMiles || 0).toLocaleString('en-US', { maximumFractionDigits: 1 })} avg`);
  writer.addParagraph('Most recent solicit date', formatPdfRosterDate(summary.mostRecentSolicitDate));
  writer.addTextLine('This PDF mirrors the top No Availability analysis section. It intentionally excludes the full raw log.', { font: 'F2', color: '0.13 0.18 0.28' });

  writer.addSectionTitle('Headline Patterns');
  if (insights.length === 0) {
    writer.addTextLine('No headline pattern data available.');
  } else {
    writer.addTable(
      [
        { label: 'Pattern', width: 120, value: 'title' },
        { label: 'Value', width: 170, value: 'value' },
        { label: 'Detail', width: 380, value: 'detail' },
        { label: 'Tone', width: 50, value: 'tone' }
      ],
      insights,
      'No headline pattern data available.'
    );
  }

  writer.addSectionTitle('Top 5 City/States');
  writer.addTable(
    [
      { label: 'City/State', width: 180, value: 'cityState' },
      { label: 'Hits', width: 55, value: (row) => formatPdfNumber(row.count) },
      { label: 'Share', width: 60, value: (row) => formatPercent(row.percentage) },
      { label: 'Pickup', width: 60, value: (row) => formatPdfNumber(row.pickupCount) },
      { label: 'Delivery', width: 65, value: (row) => formatPdfNumber(row.deliveryCount) },
      { label: 'Customers', width: 80, value: (row) => formatPdfNumber(row.uniqueCustomers) },
      { label: 'Miles', width: 80, value: (row) => formatPdfNumber(row.miles) }
    ],
    analytics.topCityStates || [],
    'No city/state pattern data available.'
  );

  writer.addSectionTitle('Top 5 Customers');
  writer.addTable(
    [
      { label: 'Customer', width: 260, value: 'customer' },
      { label: 'Requests', width: 75, value: (row) => formatPdfNumber(row.count) },
      { label: 'Share', width: 75, value: (row) => formatPercent(row.percentage) },
      { label: 'Missed Miles', width: 110, value: (row) => formatPdfNumber(row.miles) }
    ],
    analytics.topCustomers || [],
    'No customer pattern data available.'
  );

  writer.addSectionTitle('Highest Months');
  writer.addTable(
    [
      { label: 'Month', width: 180, value: 'monthLabel' },
      { label: 'Requests', width: 75, value: (row) => formatPdfNumber(row.count) },
      { label: 'Share', width: 75, value: (row) => formatPercent(row.percentage) },
      { label: 'Customers', width: 85, value: (row) => formatPdfNumber(row.uniqueCustomers) },
      { label: 'City/States', width: 85, value: (row) => formatPdfNumber(row.uniqueCityStates) },
      { label: 'Miles', width: 90, value: (row) => formatPdfNumber(row.miles) }
    ],
    analytics.topMonths || [],
    'No monthly pattern data available.'
  );

  writer.addSectionTitle('Repeating Lanes');
  writer.addTable(
    [
      { label: 'Lane', width: 330, value: 'lane' },
      { label: 'Requests', width: 75, value: (row) => formatPdfNumber(row.count) },
      { label: 'Share', width: 75, value: (row) => formatPercent(row.percentage) },
      { label: 'Customers', width: 85, value: (row) => formatPdfNumber(row.uniqueCustomers) },
      { label: 'Miles', width: 90, value: (row) => formatPdfNumber(row.miles) }
    ],
    analytics.topLanes || [],
    'No repeating lane pattern data available.'
  );

  writer.addSectionTitle('Requestors');
  writer.addTable(
    [
      { label: 'Requestor', width: 260, value: 'requestor' },
      { label: 'Requests', width: 75, value: (row) => formatPdfNumber(row.count) },
      { label: 'Share', width: 75, value: (row) => formatPercent(row.percentage) },
      { label: 'Customers', width: 85, value: (row) => formatPdfNumber(row.uniqueCustomers) }
    ],
    analytics.topRequestors || [],
    'No requestor pattern data available.'
  );

  writer.addSectionTitle('Shipment Types');
  writer.addTable(
    [
      { label: 'Shipment Type', width: 260, value: 'shipmentType' },
      { label: 'Requests', width: 75, value: (row) => formatPdfNumber(row.count) },
      { label: 'Share', width: 75, value: (row) => formatPercent(row.percentage) },
      { label: 'Missed Miles', width: 110, value: (row) => formatPdfNumber(row.miles) }
    ],
    analytics.shipmentTypes || [],
    'No shipment type pattern data available.'
  );

  if (yearBreakdown.length > 0) {
    writer.addSectionTitle('Year Context');
    writer.addTable(
      [
        { label: 'Year', width: 80, value: 'year' },
        { label: 'Requests', width: 90, value: (row) => formatPdfNumber(row.count) },
        { label: 'Missed Miles', width: 120, value: (row) => formatPdfNumber(row.miles) },
        { label: 'Customers', width: 95, value: (row) => formatPdfNumber(row.uniqueCustomers) },
        { label: 'City/States', width: 95, value: (row) => formatPdfNumber(row.uniqueCityStates) }
      ],
      yearBreakdown,
      'No year breakdown data available.'
    );
  }

  return writer.finish();
}

function createDriverTimeOffPdfBuffer(report) {
  const summary = report.summary || {};
  const analytics = report.analytics || {};
  const subtitleParts = [
    `Generated: ${report.generatedAt || '-'}`,
    report.filter?.label ? `Filtered: ${report.filter.label}` : 'Full year summary',
    'Raw log excluded'
  ];

  const writer = createPdfReportWriter({
    title: report.reportLabel || 'Driver Time Off Report',
    subtitle: subtitleParts.filter(Boolean).join('    ')
  });

  writer.addSectionTitle('Report Summary');
  writer.addParagraph('Report year', String(report.year || '-'));
  if (report.filter?.label) {
    writer.addParagraph('Filter', report.filter.label);
  }
  writer.addParagraph('Export note', 'This PDF includes summary cards and analysis sections only. The full Time Off Log is intentionally excluded.');
  writer.addTextLine([
    `Events ${formatPdfNumber(summary.totalEvents)}`,
    `Total Days ${formatPdfNumber(summary.totalDays)}`,
    `Drivers ${formatPdfNumber(summary.uniqueDrivers)}`,
    `Current Off ${formatPdfNumber(summary.currentDriversOff)}`,
    `Avg Days/Event ${Number(summary.averageDaysPerEvent || 0).toLocaleString('en-US', { maximumFractionDigits: 1 })}`,
    `Longest ${formatPdfNumber(summary.longestEventDays)} day(s)${summary.longestEventDriver ? ` - ${summary.longestEventDriver}` : ''}`
  ].join('   |   '), { font: 'F2' });

  writer.addSectionTitle('By Driver', `${formatPdfNumber((analytics.byDriver || []).length)} driver(s)`);
  writer.addTable([
    { label: 'Driver / Truck', width: 360, value: (row) => row.label || row.key || '-' },
    { label: 'Events', width: 80, value: (row) => formatPdfNumber(row.events) },
    { label: 'Days', width: 90, value: (row) => formatPdfNumber(row.days) }
  ], analytics.byDriver || [], 'No driver summary rows found.');

  writer.addSectionTitle('By Month', `${formatPdfNumber((analytics.byMonth || []).length)} month(s)`);
  writer.addTable([
    { label: 'Month', width: 360, value: (row) => row.label || row.key || '-' },
    { label: 'Events', width: 80, value: (row) => formatPdfNumber(row.events) },
    { label: 'Days', width: 90, value: (row) => formatPdfNumber(row.days) }
  ], analytics.byMonth || [], 'No monthly summary rows found.');

  writer.addSectionTitle('By Reason', `${formatPdfNumber((analytics.byReason || []).length)} reason(s)`);
  writer.addTable([
    { label: 'Reason', width: 360, value: (row) => row.label || row.key || '-' },
    { label: 'Events', width: 80, value: (row) => formatPdfNumber(row.events) },
    { label: 'Days', width: 90, value: (row) => formatPdfNumber(row.days) }
  ], analytics.byReason || [], 'No reason summary rows found.');

  return writer.finish();
}

function createDriverSummaryPdfBuffer(report) {
  const writer = createPdfReportWriter({
    title: `${report.reportLabel || ''} Driver Summary Report`.trim(),
    subtitle: `Generated: ${report.generatedAt || '-'}    Data source: ${report.dataSource || '-'}`
  });
  const totals = report.totals || {};

  writer.addSectionTitle('Report Summary');
  writer.addParagraph('Anchor date', report.anchorDate || 'Pickup Offer Date');
  writer.addParagraph('Included statuses', (report.includedStatuses || []).join(', ') || 'Won, TONU');
  writer.addTextLine([
    `Loads ${formatPdfNumber(totals.loadCount)}`,
    `Gross ${formatPdfMoney(totals.quotedTotal)}`,
    `Loaded Miles ${formatPdfNumber(totals.loadedMiles)}`,
    `Empty Miles ${formatPdfNumber(totals.emptyMiles)}`,
    `$/Load Mile ${formatPdfMoney(totals.revenuePerLoadedMile)}`,
    `$/All Miles ${formatPdfMoney(totals.revenuePerTotalMile)}`,
    `Driver Pay ${formatPdfMoney(totals.driverPay)}`
  ].join('   |   '), { font: 'F2' });

  writer.addSectionTitle('Driver Totals', `${formatPdfNumber((report.drivers || []).length)} driver(s)`);
  writer.addTable([
    { label: 'Truck', width: 48, mono: true, value: (row) => row.truck || '-' },
    { label: 'Operator', width: 135, value: (row) => row.operator || '-' },
    { label: 'Loads', width: 42, mono: true, value: (row) => formatPdfNumber(row.loadCount) },
    { label: 'Empty', width: 55, value: (row) => formatPdfNumber(row.emptyMiles) },
    { label: 'Loaded', width: 55, value: (row) => formatPdfNumber(row.loadedMiles) },
    { label: 'All Miles', width: 55, value: (row) => formatPdfNumber(row.totalMiles) },
    { label: 'Gross', width: 82, value: (row) => formatPdfMoney(row.quotedTotal) },
    { label: '$/Load', width: 70, value: (row) => formatPdfMoney(row.revenuePerLoadedMile) },
    { label: '$/All', width: 70, value: (row) => formatPdfMoney(row.revenuePerTotalMile) },
    { label: 'Driver Pay', width: 108, value: (row) => formatPdfMoney(row.driverPay) }
  ], report.drivers || [], 'No Won or TONU loads were found for this report month.');

  (report.drivers || []).forEach((driver) => {
    writer.addSectionTitle(`Truck ${driver.truck || '-'}`, `${driver.operator || 'Unknown Operator'} | ${formatPdfNumber(driver.loadCount)} load(s)`);
    writer.addTextLine([
      `Gross ${formatPdfMoney(driver.quotedTotal)}`,
      `Driver Pay ${formatPdfMoney(driver.driverPay)}`,
      `Loaded ${formatPdfNumber(driver.loadedMiles)}`,
      `Empty ${formatPdfNumber(driver.emptyMiles)}`,
      `$/All ${formatPdfMoney(driver.revenuePerTotalMile)}`
    ].join('   |   '), { font: 'F2' });

    writer.addTable([
      { label: 'BOL', width: 53, mono: true, value: (row) => row.BOL || '-' },
      { label: 'Company', width: 112, value: (row) => row.Customer || '-' },
      { label: 'Pickup', width: 55, value: (row) => row.PickupDateDisplay || '-' },
      { label: 'Route', width: 168, value: (row) => row.Route || '-' },
      { label: 'DH', width: 42, value: (row) => formatPdfNumber(row.EmptyMiles) },
      { label: 'Loaded', width: 46, value: (row) => formatPdfNumber(row.LoadedMiles) },
      { label: 'Quoted', width: 70, value: (row) => formatPdfMoney(row.QuotedTotal) },
      { label: '$/Ld', width: 54, value: (row) => formatPdfMoney(row.RatePerLoadedMile ?? row.RatePerMile) },
      { label: '$/All', width: 54, value: (row) => formatPdfMoney(row.RatePerAllMiles) },
      { label: 'Pay', width: 66, value: (row) => formatPdfMoney(row.DriverPay) }
    ], driver.loads || [], 'No loads found for this driver.');
  });

  return writer.finish();
}

function createSalesActivityPdfBuffer(report) {
  const writer = createPdfReportWriter({
    title: report.reportLabel || 'Sales Activity Snapshot',
    subtitle: `Activity: ${report.activityPeriodLabel || '-'}    Due window: ${report.duePeriodLabel || '-'}    Generated: ${report.generatedAt || '-'}`
  });
  const summary = report.summary || {};
  const sections = report.sections || {};

  writer.addSectionTitle('Snapshot Summary');
  writer.addTextLine([
    `Overdue ${formatPdfNumber(summary.overdueFollowUps)}`,
    `Due Window ${formatPdfNumber(summary.dueFollowUps)}`,
    `Notes Added ${formatPdfNumber(summary.notesAdded)}`,
    `Completed Touches ${formatPdfNumber(summary.completedFollowUps)}`,
    `Touched Customers ${formatPdfNumber(summary.touchedCustomers)}`
  ].join('   |   '), { font: 'F2' });

  if (report.notesStatus && report.notesStatus !== 'available') {
    writer.addParagraph('Notes warning', report.notesError || 'Sales notes are not connected yet.');
  }

  function addLeadSection(title, description, rows = []) {
    writer.addSectionTitle(title, `${formatPdfNumber(rows.length)} item(s)`);
    if (description) writer.addTextLine(description, { size: 8.25, color: '0.35 0.42 0.52' });
    writer.addTable([
      { label: 'Company', width: 180, value: (row) => row.CompanyName || '-' },
      { label: 'Code', width: 70, mono: true, value: (row) => row.CustomerCode || '-' },
      { label: 'Next Touch', width: 70, value: (row) => row.NextTouchDateDisplay || formatShortDate(row.NextTouchDate) || '-' },
      { label: 'Quotes', width: 50, value: (row) => formatPdfNumber(row.QuoteCount) },
      { label: 'First Quote', width: 70, value: (row) => row.FirstQuoteDateDisplay || formatShortDate(row.FirstQuoteDate) || '-' },
      { label: 'Last Quote', width: 70, value: (row) => row.LastQuoteDateDisplay || formatShortDate(row.LastQuoteDate) || '-' },
      { label: 'Status', width: 90, value: (row) => row.Status || '-' }
    ], rows, 'Nothing to show here.');
  }

  function addNoteSection(title, description, rows = [], dateField = 'ActivityDate') {
    writer.addSectionTitle(title, `${formatPdfNumber(rows.length)} item(s)`);
    if (description) writer.addTextLine(description, { size: 8.25, color: '0.35 0.42 0.52' });
    writer.addTable([
      { label: 'Company', width: 155, value: (row) => row.CompanyName || '-' },
      { label: 'Code', width: 70, mono: true, value: (row) => row.CustomerCode || '-' },
      { label: 'Date', width: 62, value: (row) => row[`${dateField}Display`] || formatShortDate(row[dateField]) || '-' },
      { label: 'Author', width: 80, value: (row) => row.Author || '-' },
      { label: 'Type', width: 70, value: (row) => row.NoteType || '-' },
      { label: 'Note', width: 283, value: (row) => row.Note || row.Title || '-' }
    ], rows, 'Nothing to show here.');
  }

  addLeadSection('Overdue Follow-Ups', 'Follow-up pending and Next Touch before today.', sections.overdueFollowUps || []);
  addLeadSection('Follow-Ups Due in Window', `Follow-up pending from ${report.duePeriodLabel || 'the selected due window'}.`, sections.dueFollowUps || []);
  addNoteSection('Notes Added', `Notes created from ${report.activityPeriodLabel || 'the selected activity window'}.`, sections.notesAdded || [], 'ActivityDate');
  addNoteSection('Follow-Ups Completed', `Touch dates recorded from ${report.activityPeriodLabel || 'the selected activity window'}.`, sections.completedFollowUps || [], 'TouchDate');

  return writer.finish();
}

function createWeeklySettlementPdfBuffer(report) {
  const pageWidth = 792;
  const pageHeight = 612;
  const margin = 36;
  const contentWidth = pageWidth - (margin * 2);
  const pages = [];
  let page = '';
  let y = pageHeight - margin;
  let pageNumber = 0;

  function add(content) {
    page += content;
  }

  function startPage() {
    if (page) pages.push(page);

    pageNumber += 1;
    page = '';
    y = pageHeight - margin;

    add(pdfText(margin, y, 'KOLE TRUCKING', { font: 'F2', size: 11, color: '0.08 0.12 0.22' }));
    add(pdfText(pageWidth - margin - 58, y, `Page ${pageNumber}`, { font: 'F1', size: 8, color: '0.35 0.42 0.52' }));
    y -= 19;
    add(pdfText(margin, y, report.reportLabel || 'Weekly Settlement Report', { font: 'F2', size: 18, color: '0.06 0.09 0.16' }));
    y -= 14;
    add(pdfText(margin, y, `Cutoff: ${report.cutoffLabel || '-'}    Generated: ${report.generatedAt || '-'}`, { font: 'F1', size: 8.5, color: '0.35 0.42 0.52' }));
    y -= 9;
    add(pdfLine(margin, y, pageWidth - margin, y, '0.70 0.76 0.86', 0.75));
    y -= 18;
  }

  function finish() {
    if (page) pages.push(page);
    return buildPdfDocument(pages, { width: pageWidth, height: pageHeight });
  }

  function ensureSpace(heightNeeded = 24) {
    if (y - heightNeeded < margin) startPage();
  }

  function addParagraph(label, value) {
    ensureSpace(15);
    add(pdfText(margin, y, `${label}:`, { font: 'F2', size: 8.5, color: '0.13 0.18 0.28' }));
    add(pdfText(margin + 128, y, truncatePdfText(value || '-', contentWidth - 128, 8.5), { font: 'F1', size: 8.5, color: '0.18 0.23 0.32' }));
    y -= 13;
  }

  function addSectionTitle(title, subtitle = '') {
    ensureSpace(34);
    add(pdfRect(margin, y - 15, contentWidth, 20, '0.89 0.93 1'));
    add(pdfText(margin + 8, y - 9, title, { font: 'F2', size: 10.5, color: '0.08 0.13 0.24' }));
    if (subtitle) {
      add(pdfText(pageWidth - margin - 128, y - 9, truncatePdfText(subtitle, 120, 8), { font: 'F1', size: 8, color: '0.35 0.42 0.52' }));
    }
    y -= 29;
  }

  function addTotalsLine(label, totals = {}) {
    ensureSpace(18);
    const text = [
      `${label}`,
      `Orders ${formatPdfNumber(totals.orderCount)}`,
      `Drivers ${formatPdfNumber(totals.driverCount)}`,
      `Customers ${formatPdfNumber(totals.customerCount)}`,
      `Gross ${formatPdfMoney(totals.bidTotal)}`,
      `Driver Pay ${formatPdfMoney(totals.driverPayTotal)}`,
      `Margin ${formatPdfMoney(totals.margin)}`
    ].join('   |   ');

    add(pdfText(margin, y, truncatePdfText(text, contentWidth, 8.5), { font: 'F2', size: 8.5, color: '0.13 0.18 0.28' }));
    y -= 15;
  }

  function addTable(columns, rows, emptyMessage) {
    const headerHeight = 15;
    const rowHeight = 14;

    if (!rows || rows.length === 0) {
      ensureSpace(20);
      add(pdfText(margin, y, emptyMessage || 'No rows found.', { font: 'F1', size: 8.5, color: '0.35 0.42 0.52' }));
      y -= 17;
      return;
    }

    function drawHeader() {
      ensureSpace(headerHeight + rowHeight);
      let x = margin;
      add(pdfRect(margin, y - 11, contentWidth, headerHeight, '0.17 0.21 0.31'));

      columns.forEach((column) => {
        add(pdfText(x + 3, y - 7, truncatePdfText(column.label, column.width - 6, 7.25), { font: 'F2', size: 7.25, color: '1 1 1' }));
        x += column.width;
      });

      y -= headerHeight;
    }

    drawHeader();

    rows.forEach((row, rowIndex) => {
      if (y - rowHeight < margin) {
        startPage();
        drawHeader();
      }

      if (rowIndex % 2 === 0) {
        add(pdfRect(margin, y - 10.5, contentWidth, rowHeight, '0.97 0.98 1'));
      }

      let x = margin;
      columns.forEach((column) => {
        const rawValue = column.value(row);
        const displayValue = truncatePdfText(rawValue || '-', column.width - 6, 7.4);
        add(pdfText(x + 3, y - 7, displayValue, { font: column.mono ? 'F3' : 'F1', size: 7.4, color: '0.08 0.10 0.14' }));
        x += column.width;
      });

      add(pdfLine(margin, y - 12, pageWidth - margin, y - 12, '0.88 0.91 0.96', 0.35));
      y -= rowHeight;
    });

    y -= 8;
  }

  function addSettlementTable(title, totals, rows, emptyMessage) {
    addSectionTitle(title, `${formatPdfNumber(rows?.length || 0)} order(s)`);
    addTotalsLine('Totals', totals || {});
    addTable([
      { label: 'BOL', width: 53, mono: true, value: (row) => `${row.Starred ? '* ' : ''}${row.BOL || '-'}` },
      { label: 'Operator', width: 84, value: (row) => row.Operator || '-' },
      { label: 'Truck', width: 38, mono: true, value: (row) => row.Truck || '-' },
      { label: 'Customer', width: 100, value: (row) => row.Customer || '-' },
      { label: 'Pickup', width: 54, value: (row) => row.PUDateDisplay || '-' },
      { label: 'Route', width: 158, value: (row) => row.Route || [row.OriginST, row.DestST].filter(Boolean).join(' to ') || '-' },
      { label: 'Submitted', width: 82, value: (row) => [row.SubmitDateDisplay, row.SubmitTimeDisplay].filter(Boolean).join(' ') || '-' },
      { label: 'Gross', width: 74, value: (row) => formatPdfMoney(row.BidAmount) },
      { label: 'Driver Pay', width: 77, value: (row) => formatPdfMoney(row.DriverPay) }
    ], rows, emptyMessage);
  }

  function addDriverPaySummary(rows = []) {
    addSectionTitle('Gross / Driver Pay by Driver', `${formatPdfNumber(rows.length)} driver(s)`);
    addTable([
      { label: 'Driver', width: 128, value: (row) => row.driver || 'Unknown Operator' },
      { label: 'Truck(s)', width: 62, mono: true, value: (row) => row.trucks || '-' },
      { label: 'Orders', width: 45, mono: true, value: (row) => formatPdfNumber(row.orderCount) },
      { label: 'BOLs', width: 210, mono: true, value: (row) => (row.bols || []).join(', ') || '-' },
      { label: 'Gross', width: 92, value: (row) => formatPdfMoney(row.bidTotal) },
      { label: 'Driver Pay', width: 92, value: (row) => formatPdfMoney(row.driverPayTotal) },
      { label: 'Margin', width: 91, value: (row) => formatPdfMoney(row.margin) }
    ], rows, 'No driver pay summary is available for this settlement window.');
  }

  function addNoRevenueCheck(data = {}) {
    const rows = data.main || [];
    addSectionTitle('Active Drivers With No Main-Window Revenue', `${formatPdfNumber(rows.length)} flagged`);

    if (!data.sourceAvailable && data.warning) {
      addParagraph('Warning', data.warning);
      return;
    }

    if (data.warning) addParagraph('Warning', data.warning);

    addTable([
      { label: 'Operator / Team', width: 132, value: (row) => row.operatorTeamName || '-' },
      { label: 'TMS Name', width: 112, value: (row) => row.tmsName || '-' },
      { label: 'Truck', width: 48, mono: true, value: (row) => row.truck || '-' },
      { label: 'Driver Type', width: 82, value: (row) => row.driverType || '-' },
      { label: 'Trailer', width: 90, value: (row) => row.trailerType || '-' },
      { label: 'Start Date', width: 74, value: (row) => formatPdfRosterDate(row.startDate) },
      { label: 'Check', width: 182, value: (row) => row.hasLikelyNextWeekRevenue ? 'No main-window revenue; appears in likely next week.' : 'No main-window revenue found.' }
    ], rows, 'Every active roster driver matched main-window settlement revenue.');
  }

  startPage();

  addSectionTitle('Report Summary');
  addParagraph('Main settlement window', report.mainWindowLabel);
  addParagraph('Likely next week', report.suggestWindowLabel);
  addParagraph('Data source', report.dataSource);
  if (report.failedLists?.length) {
    addParagraph('Source warnings', `${report.failedLists.length} list(s) could not be loaded; see app preview for details.`);
  }
  y -= 4;

  addSettlementTable('Main Settlement', report.totals?.main, report.main || [], 'No orders were found for the main settlement window.');
  addDriverPaySummary(report.driverPaySummary?.main || []);
  addNoRevenueCheck(report.activeDriversWithNoRevenue || {});
  addSectionTitle('Settlement Note');
  addParagraph('* Starred BOLs', 'Submitted after the prior cutoff but before the end of that prior cutoff date.');

  addSettlementTable('Likely for Next Week', report.totals?.suggest, report.suggest || [], 'No orders were found for the likely next-week bucket.');

  if (report.counts?.excludedProcessedRecordsMissingSubmissionTimestamp > 0) {
    addSectionTitle('Skipped Processed Orders');
    addParagraph('Skipped', `${report.counts.excludedProcessedRecordsMissingSubmissionTimestamp} processed order(s) did not have a usable paperwork submitted date/time.`);
  }

  return finish();
}

async function getWeeklySettlementReportPayload(cutoffDateValue) {
  const cutoffDate = String(cutoffDateValue || '').trim();
  const cutoff = parseCutoffDateValue(cutoffDate);

  const token = await getGraphToken();
  const allLists = await getSearchableBidLists(token);

  // Settlement is anchored to paperwork submission date/time, not pickup/delivery year.
  // Because older orders can be submitted/processed later, accounting reports must scan
  // every available archive from the first archive year through the selected cutoff year,
  // plus the live Bid Listing.
  // Example: a December 2025 cutoff scans Archive 2024, Archive 2025, and Bid Listing.
  const sourceLists = allLists
    .filter((list) => {
      if (list.label === 'Bid Listing') return true;

      const sourceYear = Number(list.year);
      if (!Number.isInteger(sourceYear)) return false;

      return sourceYear >= ARCHIVE_YEAR_MIN && sourceYear <= cutoff.year;
    })
    .sort((a, b) => {
      if (a.label === 'Bid Listing') return 1;
      if (b.label === 'Bid Listing') return -1;

      return Number(a.year || 0) - Number(b.year || 0);
    });

  if (sourceLists.length === 0) {
    const notFoundError = new Error(`No Bid Listing source list was found for settlement cutoff ${cutoffDate}.`);
    notFoundError.statusCode = 404;
    throw notFoundError;
  }

  const settled = await mapSequentialSettled(sourceLists, async (sourceList) => {
    const listItems = await getAllListItemsWithFields(
      token,
      sourceList.listId,
      getSettlementFieldSelect()
    );

    return listItems.map((item) => ({
      item,
      sourceList,
      sourceListId: sourceList.listId
    }));
  });

  const successfulItems = settled
    .filter((result) => result.status === 'fulfilled')
    .flatMap((result) => result.value);

  const failedLists = settled
    .map((result, index) => ({ result, list: sourceLists[index] }))
    .filter((entry) => entry.result.status === 'rejected')
    .map((entry) => ({
      SourceList: entry.list.label,
      error: entry.result.reason?.message || 'Unknown settlement report list failure'
    }));

  let activeRosterItems = [];
  let activeRosterWarning = '';

  if (process.env.DRIVER_ROSTER_LIST_ID) {
    try {
      activeRosterItems = await getDriverRosterItems(token);
    } catch (rosterError) {
      activeRosterWarning = rosterError.message || 'Driver Roster could not be loaded for the active-driver revenue check.';
    }
  } else {
    activeRosterWarning = 'DRIVER_ROSTER_LIST_ID is not configured, so active drivers with no settlement revenue could not be checked.';
  }

  const report = buildWeeklySettlementResponse(successfulItems, sourceLists, cutoffDate, activeRosterItems, activeRosterWarning);

  return {
    ...report,
    failedLists
  };
}

app.get('/reports/weekly-settlement', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const report = await getWeeklySettlementReportPayload(req.query.cutoffDate);
    res.json(report);
  } catch (error) {
    console.error(error);

    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message
    });
  }
}));

app.get('/reports/weekly-settlement/pdf', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const report = await getWeeklySettlementReportPayload(req.query.cutoffDate);
    const pdfBuffer = createWeeklySettlementPdfBuffer(report);
    const safePayrollDate = String(report.payrollDate || report.cutoffDate || 'weekly-settlement').replace(/[^0-9A-Za-z_-]+/g, '-');
    const fileName = `Kole_Weekly_Settlement_${safePayrollDate}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.end(pdfBuffer);
  } catch (error) {
    console.error(error);

    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to export Weekly Settlement Report PDF.'
    });
  }
}));

app.get('/reports/driver-summary/pdf', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const report = await getDriverSummaryReportPayload(req.query.month, req.query.year);
    const pdfBuffer = createDriverSummaryPdfBuffer(report);
    const safeLabel = `${report.year || 'year'}-${String(report.month || '').padStart(2, '0')}`.replace(/[^0-9A-Za-z_-]+/g, '-');
    const fileName = `Kole_Driver_Summary_${safeLabel}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.end(pdfBuffer);
  } catch (error) {
    console.error(error);

    res.status(error.statusCode || 500).json(error.payload || {
      success: false,
      error: error.message || 'Unable to export Monthly Driver Summary Report PDF.'
    });
  }
}));

app.get('/reports/sales-activity/pdf', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const report = await getSalesActivityReportPayload(req.query || {});
    const pdfBuffer = createSalesActivityPdfBuffer(report);
    const safeWindow = `${report.lookbackDays || 'activity'}-days-${report.activityEndDate || ''}`.replace(/[^0-9A-Za-z_-]+/g, '-');
    const fileName = `Kole_Sales_Activity_${safeWindow}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.end(pdfBuffer);
  } catch (error) {
    console.error(error);

    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to export Sales Activity Snapshot PDF.'
    });
  }
}));

async function getDriverSummaryReportPayload(monthValue, yearValue) {
  const month = parseReportInteger(monthValue, 'month', 1, 12);
  const year = parseReportInteger(yearValue, 'year', ARCHIVE_YEAR_MIN, getMaximumReportYear());
  const lockStatus = getDriverSummaryLockStatus(year, month);

  if (!lockStatus.isUnlocked) {
    const lockedError = new Error(`${lockStatus.reportLabel} Driver Summary Report is not available yet.`);
    lockedError.statusCode = 423;
    lockedError.payload = {
      success: false,
      error: 'REPORT_LOCKED',
      message: `${lockStatus.reportLabel} Driver Summary Report is not available yet.`,
      reportLabel: lockStatus.reportLabel,
      unlockLabel: lockStatus.unlockLabel,
      lockReason:
        'Monthly Driver Summary Reports unlock at 8:00 AM Eastern on the 5th day of the following month. This allows time for completed settlements, paperwork review, and final corrections before driver performance data is published.'
    };
    throw lockedError;
  }

  const token = await getGraphToken();
  const sourceLists = await getBidReportSourceLists(token, [year]);

  if (sourceLists.length === 0) {
    const notFoundError = new Error(`No Bid Listing source list was found for ${year}.`);
    notFoundError.statusCode = 404;
    throw notFoundError;
  }
  const sourceList = buildBidReportSourceSummary(sourceLists, year);
  const bidBundle = await getBidReportItemsFromSources(
    token,
    sourceLists,
    getDriverSummaryFieldSelect()
  );

  return {
    ...buildDriverSummaryResponse(bidBundle.items, sourceList, year, month),
    sourceLists: sourceList.sources,
    sourceRecordsScanned: bidBundle.scannedRecords,
    duplicateRecordsRemoved: bidBundle.duplicateRecordsRemoved,
    sourceWarnings: bidBundle.sourceWarnings,
    failedLists: bidBundle.failedLists
  };
}

app.get('/reports/driver-summary', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const report = await getDriverSummaryReportPayload(req.query.month, req.query.year);
    res.json(report);
  } catch (error) {
    console.error(error);

    res.status(error.statusCode || 500).json(error.payload || {
      success: false,
      error: error.message
    });
  }
}));

app.get('/reports/monthly-operations-summary', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const report = await getMonthlyOperationsSummaryPayload(req.query.month, req.query.year);
    res.json(report);
  } catch (error) {
    console.error(error);

    res.status(error.statusCode || 500).json(error.payload || {
      success: false,
      error: error.message || 'Unable to load Monthly Operations Summary.'
    });
  }
}));

app.get('/reports/monthly-operations-summary/pdf', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const report = await getMonthlyOperationsSummaryPayload(req.query.month, req.query.year);
    const pdfBuffer = createMonthlyOperationsSummaryPdfBuffer(report);
    const safeLabel = `${report.year || 'year'}-${String(report.month || '').padStart(2, '0')}`.replace(/[^0-9A-Za-z_-]+/g, '-');
    const fileName = `Kole_Monthly_Operations_Summary_${safeLabel}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.end(pdfBuffer);
  } catch (error) {
    console.error(error);

    res.status(error.statusCode || 500).json(error.payload || {
      success: false,
      error: error.message || 'Unable to export Monthly Operations Summary PDF.'
    });
  }
}));




function getAvailableTrucksSingleLineListId() {
  return (
    process.env.AVAILABLE_TRUCKS_SINGLE_LINE_LIST_ID ||
    process.env.AVAILABLE_EQUIPMENT_SINGLE_LINE_LIST_ID ||
    DEFAULT_AVAILABLE_TRUCKS_SINGLE_LINE_LIST_ID
  );
}

function getAvailableEquipmentSourceListId() {
  return (
    process.env.AVAILABLE_EQUIPMENT_SOURCE_LIST_ID ||
    process.env.AVAILABLE_TRUCKS_SOURCE_LIST_ID ||
    DEFAULT_AVAILABLE_EQUIPMENT_SOURCE_LIST_ID
  );
}

function getAvailableTrucksEmailListId() {
  return (
    process.env.AVAILABLE_TRUCKS_EMAIL_LIST_ID ||
    process.env.AVAILABLE_EQUIPMENT_DISTRIBUTION_LIST_ID ||
    process.env.AVAILABLE_TRUCKS_DISTRIBUTION_LIST_ID ||
    DEFAULT_AVAILABLE_TRUCKS_EMAIL_LIST_ID
  );
}

function cleanAvailableTrucksDistributionText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function normalizeDistributionEmail(value) {
  return cleanAvailableTrucksDistributionText(value).toLowerCase();
}

function isLikelyEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

function getAvailableTrucksDistributionFieldSelect() {
  return [
    'Title',
    'Email',
    'Active'
  ].join(',');
}

function cleanAvailableTrucksDistributionItem(item) {
  const fields = item.fields || {};
  const company = cleanAvailableTrucksDistributionText(fields.Title);
  const email = cleanAvailableTrucksDistributionText(fields.Email);
  const active = parseBoolean(fields.Active);

  return {
    id: item.id || '',
    webUrl: item.webUrl || '',
    company,
    email,
    emailKey: normalizeDistributionEmail(email),
    active,
    createdAt: item.createdDateTime || fields.Created || '',
    modifiedAt: item.lastModifiedDateTime || fields.Modified || ''
  };
}

function sortAvailableTrucksDistributionRows(a, b) {
  const companyCompare = String(a.company || '').localeCompare(String(b.company || ''));
  if (companyCompare !== 0) return companyCompare;

  return String(a.email || '').localeCompare(String(b.email || ''));
}

async function getAvailableTrucksDistributionRows(token, listId) {
  const bundle = await getAllListItemsWithFieldsResilient(
    token,
    listId,
    getAvailableTrucksDistributionFieldSelect()
  );

  const rows = (bundle.items || [])
    .map(cleanAvailableTrucksDistributionItem)
    .filter((row) => row.company || row.email)
    .sort(sortAvailableTrucksDistributionRows);

  return {
    rows,
    warning: bundle.usedFallback ? bundle.warning : ''
  };
}

function buildAvailableTrucksDistributionFields(columnLookup, input) {
  const company = cleanAvailableTrucksDistributionText(input.company || input.Company || input.title || '');
  const email = normalizeDistributionEmail(input.email || input.Email || '');

  if (!company) {
    const error = new Error('Company is required before adding a distribution-list contact.');
    error.statusCode = 400;
    throw error;
  }

  if (!email) {
    const error = new Error('Email address is required before adding a distribution-list contact.');
    error.statusCode = 400;
    throw error;
  }

  if (!isLikelyEmail(email)) {
    const error = new Error('Enter a valid email address.');
    error.statusCode = 400;
    throw error;
  }

  const fields = {
    Title: company
  };

  const emailColumn = resolveListColumnName(columnLookup, ['Email', 'Email Address', 'EmailAddress']);
  if (!emailColumn) {
    const error = new Error('Email field was not found on the Available Trucks distribution list.');
    error.statusCode = 500;
    throw error;
  }

  fields[emailColumn] = email;

  const activeColumn = resolveListColumnName(columnLookup, ['Active']);
  if (!activeColumn) {
    const error = new Error('Active field was not found on the Available Trucks distribution list.');
    error.statusCode = 500;
    throw error;
  }

  fields[activeColumn] = true;

  return fields;
}

async function getListColumnLookup(token, listId) {
  const data = await graphGet(
    token,
    `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${listId}/columns?$select=name,displayName,hidden,readOnly&$top=999`
  );

  const lookup = new Map();

  (data.value || [])
    .filter((column) => column?.hidden !== true && column?.readOnly !== true)
    .forEach((column) => {
      const internalName = column.name || '';
      const displayName = column.displayName || '';

      if (!internalName) return;

      [internalName, displayName]
        .filter(Boolean)
        .forEach((name) => {
          const normalized = normalizeGraphName(name);

          if (!lookup.has(normalized)) {
            lookup.set(normalized, internalName);
          }
        });
    });

  return lookup;
}

function resolveListColumnName(columnLookup, aliases = []) {
  for (const alias of aliases) {
    const normalized = normalizeGraphName(alias);
    if (columnLookup.has(normalized)) {
      return columnLookup.get(normalized);
    }
  }

  return '';
}

function addResolvedListField(fields, columnLookup, aliases, value, options = {}) {
  const clean = String(value ?? '').trim();

  if (!clean && options.includeEmpty !== true) {
    return '';
  }

  const columnName = resolveListColumnName(columnLookup, aliases);

  if (!columnName) {
    if (options.required) {
      throw new Error(`${options.label || aliases[0] || 'Required field'} was not found on the Available Equipment source list.`);
    }

    return '';
  }

  if (['LinkTitle', 'LinkTitleNoMenu'].includes(columnName)) {
    if (options.required) {
      throw new Error(`${options.label || aliases[0] || 'Required field'} resolved to SharePoint's read-only ${columnName} field.`);
    }

    return '';
  }

  fields[columnName] = clean;
  return columnName;
}

function normalizeAvailableTruckTimeOfDay(value) {
  const raw = String(value || '').trim();
  const normalized = normalizeText(raw);

  if (normalized === 'am' || normalized === 'morning') return 'AM';
  if (normalized === 'pm' || normalized === 'afternoon') return 'PM';
  if (normalized === 'evening') return 'Evening';

  return raw;
}

function cleanAvailableTruckFormValue(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function getAvailableTruckDriverColumnAliases(slot, fieldName, cityRank = null) {
  const slotText = String(slot);

  if (fieldName === 'driverName') {
    return [
      `Driver${slotText}`,
      `Driver${slotText}Name`,
      `DriverName${slotText}`,
      `Driver ${slotText}`,
      `Driver ${slotText} Name`,
      `Driver Name ${slotText}`,
      `Driver ${slotText} Driver Name`
    ];
  }

  if (fieldName === 'unitNo') {
    return [
      `Driver${slotText}Unit`,
      `Driver${slotText}UnitNo`,
      `Driver${slotText}UnitNumber`,
      `Driver${slotText}UnitNumbers`,
      `DriverUnit${slotText}`,
      `DriverUnitNo${slotText}`,
      `DriverUnitNumber${slotText}`,
      `DriverUnitNumbers${slotText}`,
      `Unit${slotText}`,
      `UnitNo${slotText}`,
      `UnitNumber${slotText}`,
      `UnitNumbers${slotText}`,
      `Driver ${slotText} Unit`,
      `Driver ${slotText} Unit No`,
      `Driver Unit No ${slotText}`,
      `Driver ${slotText} Unit Number`,
      `Driver Unit Number ${slotText}`,
      `Driver ${slotText} Unit Numbers`,
      `Driver Unit Numbers ${slotText}`
    ];
  }

  if (fieldName === 'equipmentType') {
    return [
      `Driver${slotText}EquipmentType`,
      `DriverEquipmentType${slotText}`,
      `EquipmentType${slotText}`,
      `Driver ${slotText} Equipment Type`,
      `Driver Equipment Type ${slotText}`
    ];
  }

  if (fieldName === 'currentLocation') {
    return [
      `Driver${slotText}CurrentLocation`,
      `DriverCurrentLocation${slotText}`,
      `CurrentLocation${slotText}`,
      `Driver ${slotText} Current Location`,
      `Driver Current Location ${slotText}`
    ];
  }

  if (fieldName === 'proximityLocation') {
    return [
      `Driver${slotText}City${cityRank}`,
      `Driver${slotText}Proximity${cityRank}`,
      `Driver${slotText}ProximityCity${cityRank}`,
      `DriverCity${cityRank}_${slotText}`,
      `DriverCity${cityRank}${slotText}`,
      `DriverProximity${cityRank}${slotText}`,
      `Proximity${cityRank}Driver${slotText}`,
      `Proximity${cityRank}_${slotText}`,
      `Driver ${slotText} City ${cityRank}`,
      `Driver ${slotText} Proximity ${cityRank}`,
      `Driver City ${cityRank} ${slotText}`,
      `Driver ${slotText} Proximity City ${cityRank}`
    ];
  }

  if (fieldName === 'proximityTime') {
    return [
      `Driver${slotText}City${cityRank}Time`,
      `Driver${slotText}CityTime${cityRank}`,
      `Driver${slotText}Proximity${cityRank}Time`,
      `Driver${slotText}ProximityTime${cityRank}`,
      `DriverCity${cityRank}Time${slotText}`,
      `DriverProximity${cityRank}Time${slotText}`,
      `Proximity${cityRank}TimeDriver${slotText}`,
      `Proximity${cityRank}Time_${slotText}`,
      `Driver ${slotText} City ${cityRank} Time`,
      `Driver ${slotText} Proximity ${cityRank} Time`,
      `Driver City ${cityRank} Time ${slotText}`,
      `Driver ${slotText} Proximity Time ${cityRank}`
    ];
  }

  return [];
}

function cleanAvailableTruckSubmissionDriver(row) {
  const proximityStops = Array.isArray(row?.proximityStops) ? row.proximityStops : [];

  return {
    rosterDriverKey: cleanAvailableTruckFormValue(row?.rosterDriverKey),
    driverName: cleanAvailableTruckFormValue(row?.driverName),
    unitNo: cleanAvailableTruckFormValue(row?.unitNo),
    equipmentType: cleanAvailableTruckFormValue(row?.equipmentType),
    currentLocation: cleanAvailableTruckFormValue(row?.currentLocation),
    proximityStops: [0, 1, 2, 3].map((index) => ({
      location: cleanAvailableTruckFormValue(proximityStops[index]?.location),
      timeLabel: cleanAvailableTruckFormValue(proximityStops[index]?.timeLabel)
    }))
  };
}

function hasAvailableTruckSubmissionDriver(row) {
  return Boolean(
    row.rosterDriverKey ||
    row.driverName ||
    row.unitNo ||
    row.equipmentType ||
    row.currentLocation ||
    row.proximityStops.some((stop) => stop.location || stop.timeLabel)
  );
}

function validateAvailableTruckSubmissionDriver(row, slot) {
  const missing = [];

  if (!row.driverName) missing.push('driver name');
  if (!row.unitNo) missing.push('unit number');
  if (!row.equipmentType) missing.push('equipment type');
  if (!row.currentLocation) missing.push('current location');

  if (missing.length > 0) {
    throw new Error(`Truck ${slot} is missing ${missing.join(', ')}.`);
  }
}

function validateAvailableTruckSubmissionDuplicates(drivers = []) {
  const seenRosterDrivers = new Map();
  const seenUnits = new Map();
  const seenDriverNames = new Map();

  drivers.forEach((driver, index) => {
    const rowLabel = `Truck ${index + 1}`;
    const rosterKey = cleanAvailableTruckFormValue(driver.rosterDriverKey);
    const unitKey = normalizeTruckKey(driver.unitNo);
    const driverKey = normalizeSearchValue(driver.driverName);

    if (rosterKey) {
      if (seenRosterDrivers.has(rosterKey)) {
        throw new Error(`${rowLabel} duplicates ${seenRosterDrivers.get(rosterKey)}. Each active roster driver can only be posted once.`);
      }
      seenRosterDrivers.set(rosterKey, rowLabel);
    }

    if (unitKey) {
      if (seenUnits.has(unitKey)) {
        throw new Error(`${rowLabel} duplicates unit ${driver.unitNo} from ${seenUnits.get(unitKey)}.`);
      }
      seenUnits.set(unitKey, rowLabel);
    }

    if (driverKey) {
      if (seenDriverNames.has(driverKey)) {
        throw new Error(`${rowLabel} duplicates driver ${driver.driverName} from ${seenDriverNames.get(driverKey)}.`);
      }
      seenDriverNames.set(driverKey, rowLabel);
    }
  });
}

function getAvailableTruckRosterOptionKey(roster) {
  if (roster?.id) return `roster-${roster.id}`;

  return [roster?.operatorTeamName || roster?.tmsName, roster?.truck]
    .map((value) => normalizeSearchValue(value))
    .filter(Boolean)
    .join('-');
}

function getAvailableTruckRosterEquipmentType(roster) {
  return uniqueNonEmpty([roster?.soloOrTeam, roster?.trailerType]).join(' ');
}

function buildAvailableTruckRosterOptions(rosterItems = []) {
  const seen = new Set();

  return rosterItems
    .filter((roster) => normalizeText(roster.status) === 'active')
    .map((roster) => {
      const driverName = cleanAvailableTruckFormValue(roster.operatorTeamName || roster.tmsName);
      const unitNo = cleanAvailableTruckFormValue(roster.truck);
      const equipmentType = cleanAvailableTruckFormValue(getAvailableTruckRosterEquipmentType(roster));
      const key = getAvailableTruckRosterOptionKey(roster);

      return {
        key,
        id: roster.id || '',
        driverName,
        unitNo,
        equipmentType,
        status: roster.status || '',
        trailerType: roster.trailerType || '',
        soloOrTeam: roster.soloOrTeam || '',
        tmsName: roster.tmsName || ''
      };
    })
    .filter((option) => option.key && (option.driverName || option.unitNo))
    .filter((option) => {
      const duplicateKey = `${normalizeSearchValue(option.driverName)}|${normalizeTruckKey(option.unitNo)}`;
      if (seen.has(duplicateKey)) return false;
      seen.add(duplicateKey);
      return true;
    })
    .sort((a, b) => {
      const nameCompare = String(a.driverName || '').localeCompare(String(b.driverName || ''));
      if (nameCompare !== 0) return nameCompare;
      return String(a.unitNo || '').localeCompare(String(b.unitNo || ''));
    });
}

async function getAvailableTruckRosterOptions(token) {
  if (!process.env.DRIVER_ROSTER_LIST_ID) {
    return [];
  }

  const rosterItems = await getDriverRosterItems(token);
  return buildAvailableTruckRosterOptions(rosterItems);
}

async function getAvailableTruckItems(token, listId) {
  return getAllListItemsWithFields(token, listId, getAvailableTruckFieldSelect());
}

async function resolveAvailableTruckDriversFromRoster(token, drivers = []) {
  if (!drivers.some((driver) => driver.rosterDriverKey)) {
    return drivers;
  }

  const rosterOptions = await getAvailableTruckRosterOptions(token);
  const rosterOptionMap = new Map(rosterOptions.map((option) => [option.key, option]));

  return drivers.map((driver, index) => {
    if (!driver.rosterDriverKey) return driver;

    const rosterOption = rosterOptionMap.get(driver.rosterDriverKey);

    if (!rosterOption) {
      throw new Error(`Truck ${index + 1} selected a driver that is not currently active in Driver Roster. Refresh Available Trucks and choose the driver again.`);
    }

    return {
      ...driver,
      driverName: rosterOption.driverName,
      unitNo: rosterOption.unitNo,
      equipmentType: rosterOption.equipmentType
    };
  });
}

function buildAvailableTruckSourceFields(columnLookup, submission) {
  const fields = {};
  const dateSent = normalizeEasternDateOnly(submission.dateSent) || formatEasternDate();
  const timeOfDay = normalizeAvailableTruckTimeOfDay(submission.timeOfDay) || 'AM';

  fields.Title = `Available Trucks ${dateSent} ${timeOfDay}`;

  addResolvedListField(
    fields,
    columnLookup,
    ['DateSent', 'Date Sent'],
    dateSent,
    { required: true, label: 'Date Sent' }
  );

  addResolvedListField(
    fields,
    columnLookup,
    ['TimeofDay', 'Time Of Day', 'Time of Day'],
    timeOfDay,
    { required: true, label: 'Time of Day' }
  );

  addResolvedListField(
    fields,
    columnLookup,
    ['EmailSent', 'Email Sent'],
    'No'
  );

  submission.drivers.forEach((driver, index) => {
    const slot = index + 1;

    addResolvedListField(fields, columnLookup, getAvailableTruckDriverColumnAliases(slot, 'driverName'), driver.driverName);
    addResolvedListField(fields, columnLookup, getAvailableTruckDriverColumnAliases(slot, 'unitNo'), driver.unitNo);
    addResolvedListField(fields, columnLookup, getAvailableTruckDriverColumnAliases(slot, 'equipmentType'), driver.equipmentType);
    addResolvedListField(fields, columnLookup, getAvailableTruckDriverColumnAliases(slot, 'currentLocation'), driver.currentLocation);

    driver.proximityStops.forEach((stop, stopIndex) => {
      const rank = stopIndex + 1;
      addResolvedListField(fields, columnLookup, getAvailableTruckDriverColumnAliases(slot, 'proximityLocation', rank), stop.location);
      addResolvedListField(fields, columnLookup, getAvailableTruckDriverColumnAliases(slot, 'proximityTime', rank), stop.timeLabel);
    });
  });

  return fields;
}

function getAvailableTruckFieldSelect() {
  return [
    'DateSent',
    'TimeofDay',
    'DriverName',
    'UnitNo',
    'EquipmentType',
    'CurrentLocation',
    'Proximity1',
    'Proximity1Time',
    'Proximity2',
    'Proximity2Time',
    'Proximity3',
    'Proximity3Time',
    'Proximity4',
    'Proximity4Time'
  ].join(',');
}

function cleanAvailableTruckText(value) {
  return stripHtml(value)
    .replace(/\s+/g, ' ')
    .replace(/\s+,/g, ',')
    .trim();
}

function normalizeStateAbbreviation(value) {
  const state = String(value || '').trim();
  return /^[A-Za-z]{2}$/.test(state) ? state.toUpperCase() : state;
}

function parseCityState(value) {
  const clean = cleanAvailableTruckText(value);

  if (!clean) {
    return {
      location: '',
      city: '',
      state: '',
      stateKey: ''
    };
  }

  const parts = clean.split(',');

  if (parts.length < 2) {
    return {
      location: clean,
      city: clean,
      state: '',
      stateKey: ''
    };
  }

  const state = normalizeStateAbbreviation(parts.pop());
  const city = parts.join(',').trim();

  return {
    location: [city, state].filter(Boolean).join(', '),
    city,
    state,
    stateKey: state.toUpperCase()
  };
}

function getAvailableEquipmentFamily(value) {
  const raw = cleanAvailableTruckText(value);
  const normalized = raw.toLowerCase();

  if (!normalized) return 'Not listed';
  if (normalized.includes('rgn')) return 'RGN';
  if (normalized.includes('conestoga')) return 'Conestoga';
  if (normalized.includes('stepdeck')) return 'Stepdeck';
  if (normalized.includes('flatbed')) return 'Flatbed';
  if (normalized.includes('dry van') || normalized.includes('van')) return 'Van';

  return raw;
}

function getAvailableTeamType(value) {
  const normalized = cleanAvailableTruckText(value).toLowerCase();

  if (normalized.includes('team')) return 'Team';
  if (normalized.includes('solo')) return 'Solo';

  return 'Unlisted';
}

function getTimeOfDaySortValue(value) {
  const normalized = normalizeText(value);

  if (normalized === 'am' || normalized.includes('morning')) return 1;
  if (normalized === 'pm' || normalized.includes('afternoon')) return 2;
  if (normalized.includes('evening')) return 3;

  return 0;
}

function getEasternClockParts(date = new Date()) {
  const parts = getCachedDateFormatter('en-US', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(date);

  const hour = Number(parts.find((part) => part.type === 'hour')?.value || 0);
  const minute = Number(parts.find((part) => part.type === 'minute')?.value || 0);

  return {
    hour: hour === 24 ? 0 : hour,
    minute
  };
}

function getAvailableTruckRepublishSlot(now = new Date()) {
  const { hour, minute } = getEasternClockParts(now);
  const minutesAfterMidnight = (hour * 60) + minute;
  const dateSent = formatEasternDate(now);

  if (minutesAfterMidnight <= (11 * 60 + 30)) {
    return {
      dateSent,
      timeOfDay: 'AM',
      duplicateMessage: 'AM availability has already been posted for this driver today. PM republish opens at 11:31 AM Eastern.'
    };
  }

  if (minutesAfterMidnight <= (17 * 60 + 30)) {
    return {
      dateSent,
      timeOfDay: 'PM',
      duplicateMessage: 'PM availability has already been posted for this driver today. Evening republish opens at 5:31 PM Eastern.'
    };
  }

  return {
    dateSent,
    timeOfDay: 'Evening',
    duplicateMessage: 'Evening availability has already been posted for this driver today. Republish opens again tomorrow for the next AM posting.'
  };
}

function isSameAvailableTruckIdentity(a, b) {
  const aTruckKey = normalizeTruckKey(a?.unitNo);
  const bTruckKey = normalizeTruckKey(b?.unitNo);

  if (aTruckKey && bTruckKey) return aTruckKey === bTruckKey;

  const aDriverKey = normalizeSearchValue(a?.driverName);
  const bDriverKey = normalizeSearchValue(b?.driverName);

  return Boolean(aDriverKey && bDriverKey && aDriverKey === bDriverKey);
}

function formatAvailableTruckIdentityLabel(record) {
  const driverName = cleanAvailableTruckText(record?.driverName);
  const unitNo = cleanAvailableTruckText(record?.unitNo);

  if (driverName && unitNo) return `${driverName} / ${unitNo}`;
  return driverName || unitNo || 'This driver';
}

function getAvailableTruckRepublishDriver(record) {
  const stops = Array.isArray(record?.proximityStops) ? record.proximityStops : [];

  return {
    driverName: cleanAvailableTruckText(record?.driverName),
    unitNo: cleanAvailableTruckText(record?.unitNo),
    equipmentType: cleanAvailableTruckText(record?.equipmentType),
    currentLocation: cleanAvailableTruckText(record?.currentLocation),
    proximityStops: [0, 1, 2, 3].map((index) => ({
      location: cleanAvailableTruckText(stops[index]?.location),
      timeLabel: cleanAvailableTruckText(stops[index]?.timeLabel)
    }))
  };
}

function getAvailableTruckDateSortValue(value) {
  const normalized = normalizeEasternDateOnly(value) || String(value || '').trim();
  const parsed = new Date(`${normalized}T00:00:00Z`);
  const time = parsed.getTime();
  return Number.isNaN(time) ? 0 : time;
}

function cleanAvailableTruckRecord(item) {
  const fields = item.fields || {};
  const currentLocation = parseCityState(fields.CurrentLocation);
  const dateSent = normalizeEasternDateOnly(fields.DateSent) || cleanAvailableTruckText(fields.DateSent);
  const equipmentType = cleanAvailableTruckText(fields.EquipmentType);

  const proximityStops = [1, 2, 3, 4]
    .map((rank) => {
      const parsedLocation = parseCityState(fields[`Proximity${rank}`]);
      const timeLabel = cleanAvailableTruckText(fields[`Proximity${rank}Time`]);

      return {
        rank,
        location: parsedLocation.location,
        city: parsedLocation.city,
        state: parsedLocation.state,
        stateKey: parsedLocation.stateKey,
        timeLabel
      };
    })
    .filter((stop) => stop.location || stop.timeLabel);

  return {
    id: item.id || '',
    webUrl: item.webUrl || '',
    createdAt: item.createdDateTime || fields.Created || '',
    modifiedAt: item.lastModifiedDateTime || fields.Modified || '',
    dateSent,
    timeOfDay: cleanAvailableTruckText(fields.TimeofDay),
    driverName: cleanAvailableTruckText(fields.DriverName),
    unitNo: cleanAvailableTruckText(fields.UnitNo),
    equipmentType,
    equipmentFamily: getAvailableEquipmentFamily(equipmentType),
    teamType: getAvailableTeamType(equipmentType),
    currentLocation: currentLocation.location,
    currentCity: currentLocation.city,
    currentState: currentLocation.state,
    currentStateKey: currentLocation.stateKey,
    proximityStops
  };
}

function compareAvailableTruckRecords(a, b) {
  const dateDiff = getAvailableTruckDateSortValue(b.dateSent) - getAvailableTruckDateSortValue(a.dateSent);
  if (dateDiff !== 0) return dateDiff;

  const timeDiff = getTimeOfDaySortValue(b.timeOfDay) - getTimeOfDaySortValue(a.timeOfDay);
  if (timeDiff !== 0) return timeDiff;

  return String(a.driverName || '').localeCompare(String(b.driverName || ''));
}

function incrementBucket(map, key, label = key) {
  const cleanKey = String(key || '').trim();
  const cleanLabel = String(label || cleanKey).trim();
  if (!cleanKey) return;

  const existing = map.get(cleanKey) || { key: cleanKey, label: cleanLabel, count: 0 };
  existing.count += 1;
  map.set(cleanKey, existing);
}

function getTopBuckets(map, limit = 5) {
  return Array.from(map.values())
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return String(a.label || '').localeCompare(String(b.label || ''));
    })
    .slice(0, limit);
}

function getAvailableTruckDateTimeSortValue(dateValue, timeOfDay) {
  const dateOnly = normalizeEasternDateOnly(dateValue) || String(dateValue || '').trim().slice(0, 10);

  if (!dateOnly) return 0;

  const normalizedTime = normalizeText(timeOfDay);
  let hour = 12;

  if (normalizedTime === 'am' || normalizedTime.includes('morning')) hour = 8;
  else if (normalizedTime === 'pm' || normalizedTime.includes('afternoon')) hour = 15;
  else if (normalizedTime.includes('evening')) hour = 19;

  const parsed = new Date(`${dateOnly}T${String(hour).padStart(2, '0')}:00:00-04:00`);
  const time = parsed.getTime();
  return Number.isNaN(time) ? getAvailableTruckDateSortValue(dateOnly) : time;
}

function normalizeAvailableTruckSuggestionKey(value) {
  return normalizeSearchValue(parseCityState(value).location || value);
}

function buildAvailableTruckProximitySuggestionIndex(records = [], options = {}) {
  const limitPerLocation = Math.max(1, Math.min(Number(options.limitPerLocation) || 8, 12));
  const locationGroups = new Map();

  records.forEach((record) => {
    const currentLocationKey = normalizeAvailableTruckSuggestionKey(record.currentLocation);
    if (!currentLocationKey) return;

    if (!locationGroups.has(currentLocationKey)) {
      locationGroups.set(currentLocationKey, {
        key: currentLocationKey,
        currentLocation: record.currentLocation,
        sourceRecordCount: 0,
        suggestionMap: new Map()
      });
    }

    const group = locationGroups.get(currentLocationKey);
    group.sourceRecordCount += 1;

    const sentTime = getAvailableTruckSentTime(record);

    (record.proximityStops || []).forEach((stop) => {
      const location = cleanAvailableTruckText(stop.location);
      const suggestionKey = normalizeAvailableTruckSuggestionKey(location);

      if (!suggestionKey || suggestionKey === currentLocationKey) return;

      if (!group.suggestionMap.has(suggestionKey)) {
        group.suggestionMap.set(suggestionKey, {
          key: suggestionKey,
          location,
          count: 0,
          lastUsedTime: 0,
          lastUsedDate: '',
          timeMap: new Map()
        });
      }

      const suggestion = group.suggestionMap.get(suggestionKey);
      suggestion.count += 1;

      if (sentTime > suggestion.lastUsedTime) {
        suggestion.lastUsedTime = sentTime;
        suggestion.lastUsedDate = record.dateSent || '';
        suggestion.location = location || suggestion.location;
      }

      const timeLabel = cleanAvailableTruckText(stop.timeLabel);
      const timeKey = normalizeSearchValue(timeLabel || 'time varies');

      if (!suggestion.timeMap.has(timeKey)) {
        suggestion.timeMap.set(timeKey, {
          key: timeKey,
          label: timeLabel,
          count: 0,
          lastUsedTime: 0
        });
      }

      const timeBucket = suggestion.timeMap.get(timeKey);
      timeBucket.count += 1;
      timeBucket.lastUsedTime = Math.max(timeBucket.lastUsedTime, sentTime);
    });
  });

  const output = {};

  Array.from(locationGroups.values()).forEach((group) => {
    const suggestions = Array.from(group.suggestionMap.values())
      .map((suggestion) => {
        const topTime = Array.from(suggestion.timeMap.values())
          .sort((a, b) => {
            const countDiff = b.count - a.count;
            if (countDiff !== 0) return countDiff;
            return b.lastUsedTime - a.lastUsedTime;
          })[0] || null;

        return {
          key: suggestion.key,
          location: suggestion.location,
          timeLabel: topTime?.label || '',
          count: suggestion.count,
          lastUsedDate: suggestion.lastUsedDate,
          timeOptions: Array.from(suggestion.timeMap.values())
            .filter((time) => time.label)
            .sort((a, b) => b.count - a.count || b.lastUsedTime - a.lastUsedTime)
            .slice(0, 3)
            .map((time) => ({
              label: time.label,
              count: time.count
            }))
        };
      })
      .sort((a, b) => {
        const countDiff = b.count - a.count;
        if (countDiff !== 0) return countDiff;
        return getAvailableTruckDateSortValue(b.lastUsedDate) - getAvailableTruckDateSortValue(a.lastUsedDate);
      })
      .slice(0, limitPerLocation);

    if (suggestions.length > 0) {
      output[group.key] = {
        key: group.key,
        currentLocation: group.currentLocation,
        sourceRecordCount: group.sourceRecordCount,
        suggestions
      };
    }
  });

  return output;
}

function getAvailableTruckSentTime(record) {
  const created = new Date(record.createdAt || '').getTime();

  if (!Number.isNaN(created) && created > 0) {
    return created;
  }

  const modified = new Date(record.modifiedAt || '').getTime();

  if (!Number.isNaN(modified) && modified > 0) {
    return modified;
  }

  return getAvailableTruckDateTimeSortValue(record.dateSent, record.timeOfDay);
}

function getAvailableTruckAgeHours(record, now = new Date()) {
  const sentTime = getAvailableTruckSentTime(record);

  if (!sentTime) return null;

  return Math.max(0, (now.getTime() - sentTime) / (60 * 60 * 1000));
}

function isAvailableTruckRecordInLast24Hours(record, now = new Date()) {
  const ageHours = getAvailableTruckAgeHours(record, now);
  return ageHours !== null && ageHours <= 24;
}

function getAvailableTruckAssignmentFieldSelect() {
  return [
    'BOLNumber_x0028_Won_x0029_',
    'Company',
    'Status',
    'Processed',
    'FinalSettleSent',
    'Operator_x002f_Team',
    'TMSName',
    'Truck_x0020_Number',
    'Pickup_x0020_Offer_x0020_Date',
    'Pickup1PickupTime',
    'Pickup1AMorPM',
    'Expected_x0020_Delivery_x0020_Da',
    'Shipment_x0020_Origin',
    'Shipment_x0020_Destination'
  ].join(',');
}

function normalizeSharePointBusinessDate(value) {
  if (!value) return '';

  const raw = String(value || '').trim();
  const dateOnlyMatch = raw.match(/^(\d{4}-\d{2}-\d{2})/);

  // SharePoint date-only fields often arrive as YYYY-MM-DDT00:00:00Z.
  // Converting that midnight UTC timestamp to Eastern shifts the business date
  // back one day, which is wrong for pickup/delivery schedule fields.
  if (dateOnlyMatch) return dateOnlyMatch[1];

  return normalizeEasternDateOnly(raw);
}

function isCancelledAvailabilityAssignment(assignment) {
  const status = normalizeText(assignment?.status || '');
  const bol = normalizeText(assignment?.bol || '');

  return (
    status === 'can' ||
    status === 'cancelled' ||
    status === 'canceled' ||
    bol.endsWith('-can') ||
    bol.includes('-can-')
  );
}

function cleanAvailableTruckAssignment(item, sourceList) {
  const fields = item.fields || {};
  const pickupRaw = fields.Pickup_x0020_Offer_x0020_Date || '';
  const pickupDate = normalizeSharePointBusinessDate(pickupRaw);

  return {
    id: item.id || '',
    sourceListId: sourceList?.listId || '',
    sourceList: sourceList?.label || '',
    sourceYear: sourceList?.year || '',
    bol: fields.BOLNumber_x0028_Won_x0029_ || '',
    customer: getChoiceValue(fields.Company || fields['Company/Value'] || ''),
    status: getChoiceValue(fields.Status || fields['Status/Value'] || ''),
    processed: parseBoolean(fields.Processed),
    finalSettleSent: parseBoolean(fields.FinalSettleSent),
    driver: getChoiceValue(fields.Operator_x002f_Team || fields['Operator_x002f_Team/Value'] || ''),
    tmsName: fields.TMSName || '',
    truck: getChoiceValue(fields.Truck_x0020_Number || fields['Truck_x0020_Number/Value'] || ''),
    origin: fields.Shipment_x0020_Origin || '',
    destination: fields.Shipment_x0020_Destination || '',
    pickupDate,
    pickupRaw,
    pickupTime: fields.Pickup1PickupTime || '',
    pickupAMPM: fields.Pickup1AMorPM || '',
    deliveryDate: normalizeSharePointBusinessDate(fields.Expected_x0020_Delivery_x0020_Da)
  };
}

function isActiveOrFutureAssignment(assignment, targetDate = formatEasternDate(), lookaheadDays = AVAILABLE_TRUCKS_DEFAULT_ASSIGNMENT_LOOKAHEAD_DAYS) {
  if (normalizeText(assignment.status) !== 'won') return false;
  if (assignment.processed || assignment.finalSettleSent) return false;

  const pickup = assignment.pickupDate || '';
  const delivery = assignment.deliveryDate || '';
  const safeLookaheadDays = Math.max(0, Math.min(Number(lookaheadDays) || 0, 14));
  const futureCutoffDate = addDaysToDateInput(targetDate, safeLookaheadDays);

  // Active right now: already picked up, and not delivered/settled yet.
  if (pickup && pickup <= targetDate && (!delivery || delivery >= targetDate)) return true;

  // If pickup is missing, only suppress when the delivery date itself is near-term.
  if (!pickup && delivery && delivery >= targetDate && delivery <= futureCutoffDate) return true;

  // Near-future booking: only suppress availability when the next pickup is close enough to matter.
  if (pickup && pickup > targetDate && pickup <= futureCutoffDate) return true;

  return false;
}

function getAssignmentLabel(assignment) {
  const pieces = [
    assignment.bol,
    assignment.customer,
    assignment.pickupDate ? `Pickup ${formatShortDate(assignment.pickupDate)}` : '',
    assignment.deliveryDate ? `Delivery ${formatShortDate(assignment.deliveryDate)}` : ''
  ].filter(Boolean);

  return pieces.join(' · ');
}

function parseAssignmentPickupClock(pickupTime, pickupAMPM) {
  const text = normalizeText(`${pickupTime || ''} ${pickupAMPM || ''}`);
  let hour = null;
  let minute = 0;

  const match = text.match(/(\d{1,2})(?::(\d{2}))?/);

  if (match) {
    hour = Number(match[1]);
    minute = Number(match[2] || 0);

    if (text.includes('pm') && hour < 12) hour += 12;
    if (text.includes('am') && hour === 12) hour = 0;
  }

  if (hour === null || Number.isNaN(hour)) {
    if (text.includes('morning') || text === 'am') hour = 8;
    else if (text.includes('afternoon') || text === 'pm') hour = 15;
    else if (text.includes('evening')) hour = 19;
    else hour = 12;
  }

  hour = Math.max(0, Math.min(23, hour));
  minute = Math.max(0, Math.min(59, Number.isNaN(minute) ? 0 : minute));

  return { hour, minute };
}

function getAssignmentPickupSortTime(assignment) {
  if (!assignment?.pickupDate) return 0;

  const { hour, minute } = parseAssignmentPickupClock(assignment.pickupTime, assignment.pickupAMPM);
  const parsed = new Date(`${assignment.pickupDate}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00-04:00`);
  const time = parsed.getTime();

  return Number.isNaN(time) ? getAvailableTruckDateSortValue(assignment.pickupDate) : time;
}

function pushAssignmentToMapArray(map, key, assignment) {
  if (!key) return;
  const existing = map.get(key) || [];
  existing.push(assignment);
  map.set(key, existing);
}

function sortAssignmentsByPickup(assignments = []) {
  return assignments.sort((a, b) => {
    const aTime = getAssignmentPickupSortTime(a) || 0;
    const bTime = getAssignmentPickupSortTime(b) || 0;
    if (aTime !== bTime) return aTime - bTime;
    return String(a.bol || '').localeCompare(String(b.bol || ''));
  });
}

function buildActiveFutureAssignmentIndex(items = [], sourceList = null, options = {}) {
  const targetDate = options.targetDate || formatEasternDate();
  const assignmentLookaheadDays = Math.max(0, Math.min(Number(options.lookaheadDays ?? AVAILABLE_TRUCKS_DEFAULT_ASSIGNMENT_LOOKAHEAD_DAYS) || 0, 14));
  const truckMap = new Map();
  const driverMap = new Map();
  const truckAssignmentMap = new Map();
  const driverAssignmentMap = new Map();
  const allTruckAssignmentMap = new Map();
  const allDriverAssignmentMap = new Map();
  const tonuTruckAssignmentMap = new Map();
  const tonuDriverAssignmentMap = new Map();

  const allStatusAssignments = items
    .map((item) => cleanAvailableTruckAssignment(item, sourceList))
    .filter((assignment) => {
      const status = normalizeText(assignment.status);
      return (status === 'won' || status === 'tonu') && !isCancelledAvailabilityAssignment(assignment);
    })
    .map((assignment) => ({
      ...assignment,
      pickupSortTime: getAssignmentPickupSortTime(assignment)
    }))
    .filter((assignment) => assignment.pickupSortTime)
    .sort((a, b) => (a.pickupSortTime || 0) - (b.pickupSortTime || 0));

  const allAssignments = allStatusAssignments.filter((assignment) => normalizeText(assignment.status) === 'won');
  const tonuAssignments = allStatusAssignments.filter((assignment) => normalizeText(assignment.status) === 'tonu');
  const assignments = allAssignments.filter((assignment) => isActiveOrFutureAssignment(assignment, targetDate, assignmentLookaheadDays));

  function indexAssignment(assignment, options = {}) {
    const { active = false } = options;
    const truckKey = normalizeTruckKey(assignment.truck);
    const driverKeys = uniqueNonEmpty([assignment.tmsName, assignment.driver])
      .map((value) => normalizeSearchValue(value))
      .filter(Boolean);

    if (truckKey) {
      pushAssignmentToMapArray(allTruckAssignmentMap, truckKey, assignment);

      if (active) {
        if (!truckMap.has(truckKey)) truckMap.set(truckKey, assignment);
        pushAssignmentToMapArray(truckAssignmentMap, truckKey, assignment);
      }
    }

    driverKeys.forEach((driverKey) => {
      if (!driverKey) return;
      pushAssignmentToMapArray(allDriverAssignmentMap, driverKey, assignment);

      if (active) {
        if (!driverMap.has(driverKey)) driverMap.set(driverKey, assignment);
        pushAssignmentToMapArray(driverAssignmentMap, driverKey, assignment);
      }
    });
  }

  allAssignments.forEach((assignment) => indexAssignment(assignment, { active: false }));
  assignments.forEach((assignment) => indexAssignment(assignment, { active: true }));

  tonuAssignments.forEach((assignment) => {
    const truckKey = normalizeTruckKey(assignment.truck);
    const driverKeys = uniqueNonEmpty([assignment.tmsName, assignment.driver])
      .map((value) => normalizeSearchValue(value))
      .filter(Boolean);

    if (truckKey) {
      pushAssignmentToMapArray(tonuTruckAssignmentMap, truckKey, assignment);
    }

    driverKeys.forEach((driverKey) => {
      if (driverKey) {
        pushAssignmentToMapArray(tonuDriverAssignmentMap, driverKey, assignment);
      }
    });
  });

  [truckAssignmentMap, driverAssignmentMap, allTruckAssignmentMap, allDriverAssignmentMap, tonuTruckAssignmentMap, tonuDriverAssignmentMap].forEach((map) => {
    map.forEach((assignmentsForKey, key) => {
      map.set(key, sortAssignmentsByPickup(assignmentsForKey));
    });
  });

  return {
    truckMap,
    driverMap,
    truckAssignmentMap,
    driverAssignmentMap,
    allTruckAssignmentMap,
    allDriverAssignmentMap,
    tonuTruckAssignmentMap,
    tonuDriverAssignmentMap,
    assignments,
    allAssignments,
    assignmentLookaheadDays,
    tonuAssignments
  };
}

function serializeAvailableTruckAssignment(assignment, matchType = '') {
  if (!assignment) return null;

  return {
    id: assignment.id,
    sourceListId: assignment.sourceListId,
    sourceList: assignment.sourceList,
    sourceYear: assignment.sourceYear,
    bol: assignment.bol,
    customer: assignment.customer,
    driver: assignment.driver,
    tmsName: assignment.tmsName,
    truck: assignment.truck,
    origin: assignment.origin,
    destination: assignment.destination,
    pickupDate: assignment.pickupDate,
    pickupTime: assignment.pickupTime,
    pickupAMPM: assignment.pickupAMPM,
    deliveryDate: assignment.deliveryDate,
    matchType,
    label: getAssignmentLabel(assignment)
  };
}

function getHoursBetweenAvailabilityAndPickup(record, assignment) {
  if (!record || !assignment) return null;

  const postedTime = getAvailableTruckSentTime(record);
  const pickupTime = getAssignmentPickupSortTime(assignment);

  if (!postedTime || !pickupTime) return null;

  return Math.round(((pickupTime - postedTime) / (60 * 60 * 1000)) * 10) / 10;
}

function formatAvailabilityPickupGapLabel(hours) {
  if (hours === null || hours === undefined || Number.isNaN(Number(hours))) return '';

  if (hours < 0) return 'Pickup already passed';
  if (hours < 1) return 'Less than 1 hour';

  const roundedHours = Math.round(Number(hours));
  const days = Math.floor(roundedHours / 24);
  const remainderHours = roundedHours % 24;

  if (days <= 0) return `${roundedHours} hr${roundedHours === 1 ? '' : 's'}`;
  if (remainderHours <= 0) return `${days} day${days === 1 ? '' : 's'}`;

  return `${days} day${days === 1 ? '' : 's'} ${remainderHours} hr${remainderHours === 1 ? '' : 's'}`;
}

function findNextAvailableTruckAssignment(record, assignmentIndex) {
  const postedTime = getAvailableTruckSentTime(record);
  const truckKey = normalizeTruckKey(record.unitNo);
  const driverKey = normalizeSearchValue(record.driverName);

  // This is intentionally historical follow-through logic, not current-status logic.
  // Active/future filtering is handled separately by truckMap/driverMap. For this
  // modal detail, look for the first Won pickup after the availability row was posted,
  // even if that pickup has already happened by the time the user opens Kole Connect.
  const candidateGroups = [
    { matchType: 'truck', assignments: truckKey ? assignmentIndex?.allTruckAssignmentMap?.get(truckKey) : [] },
    { matchType: 'driver', assignments: driverKey ? assignmentIndex?.allDriverAssignmentMap?.get(driverKey) : [] }
  ];

  for (const group of candidateGroups) {
    const assignments = group.assignments || [];
    const assignment = assignments.find((candidate) => {
      const pickupTime = getAssignmentPickupSortTime(candidate);
      return pickupTime && (!postedTime || pickupTime >= postedTime);
    });

    if (assignment) {
      return { assignment, matchType: group.matchType };
    }
  }

  return { assignment: null, matchType: '' };
}

function getTonuAssignmentsInAvailabilitySpan(record, assignmentIndex, nextAssignment = null) {
  const postedTime = getAvailableTruckSentTime(record);
  const nextPickupTime = getAssignmentPickupSortTime(nextAssignment);
  const truckKey = normalizeTruckKey(record.unitNo);
  const driverKey = normalizeSearchValue(record.driverName);
  const seen = new Set();
  const matches = [];

  const candidateGroups = [
    { matchType: 'truck', assignments: truckKey ? assignmentIndex?.tonuTruckAssignmentMap?.get(truckKey) : [] },
    { matchType: 'driver', assignments: driverKey ? assignmentIndex?.tonuDriverAssignmentMap?.get(driverKey) : [] }
  ];

  candidateGroups.forEach((group) => {
    (group.assignments || []).forEach((candidate) => {
      const pickupTime = getAssignmentPickupSortTime(candidate);

      if (!pickupTime) return;
      if (postedTime && pickupTime < postedTime) return;
      if (nextPickupTime && pickupTime >= nextPickupTime) return;

      const key = candidate.id || `${candidate.bol || ''}-${candidate.pickupDate || ''}-${candidate.truck || ''}`;
      if (seen.has(key)) return;

      seen.add(key);
      matches.push({
        ...candidate,
        matchType: group.matchType
      });
    });
  });

  return sortAssignmentsByPickup(matches);
}

function addAvailableTruckAssignmentStatus(record, assignmentIndex) {
  const truckKey = normalizeTruckKey(record.unitNo);
  const driverKey = normalizeSearchValue(record.driverName);
  const activeFutureMatch =
    (truckKey && assignmentIndex?.truckMap?.get(truckKey))
      ? { assignment: assignmentIndex.truckMap.get(truckKey), matchType: 'truck' }
      : (driverKey && assignmentIndex?.driverMap?.get(driverKey))
        ? { assignment: assignmentIndex.driverMap.get(driverKey), matchType: 'driver' }
        : { assignment: null, matchType: '' };

  const nextMatch = findNextAvailableTruckAssignment(record, assignmentIndex);
  const hoursUntilNextPickup = getHoursBetweenAvailabilityAndPickup(record, nextMatch.assignment);
  const tonuAssignmentsInSpan = getTonuAssignmentsInAvailabilitySpan(record, assignmentIndex, nextMatch.assignment);

  return {
    ...record,
    postedAt: record.createdAt || record.modifiedAt || '',
    hasActiveOrFutureAssignment: Boolean(activeFutureMatch.assignment),
    activeFutureAssignment: serializeAvailableTruckAssignment(activeFutureMatch.assignment, activeFutureMatch.matchType),
    nextAssignment: serializeAvailableTruckAssignment(nextMatch.assignment, nextMatch.matchType),
    hoursUntilNextPickup,
    nextPickupGapLabel: formatAvailabilityPickupGapLabel(hoursUntilNextPickup),
    hasTonuInPickupSpan: tonuAssignmentsInSpan.length > 0,
    tonuInPickupSpanCount: tonuAssignmentsInSpan.length,
    tonuAssignmentsInPickupSpan: tonuAssignmentsInSpan.slice(0, 3).map((assignment) =>
      serializeAvailableTruckAssignment(assignment, assignment.matchType || '')
    )
  };
}

function isAvailableTruckRecordInWindow(record, cutoffTime) {
  if (!cutoffTime) return true;
  const time = getAvailableTruckDateSortValue(record.dateSent);
  return time >= cutoffTime;
}

function getAvailableTruckCurrentIdentityKey(record) {
  const truckKey = normalizeTruckKey(record?.unitNo);
  if (truckKey) return `truck:${truckKey}`;

  const driverKey = normalizeSearchValue(record?.driverName);
  if (driverKey) return `driver:${driverKey}`;

  return `record:${record?.id || Math.random().toString(36).slice(2)}`;
}

function getAvailableTruckCurrentIdentityLabel(record) {
  const unitNo = cleanAvailableTruckText(record?.unitNo);
  if (unitNo) return `unit ${unitNo}`;

  const driverName = cleanAvailableTruckText(record?.driverName);
  if (driverName) return driverName;

  return 'this truck';
}

function compareAvailableTruckCurrentRecency(a, b) {
  const sentDiff = getAvailableTruckSentTime(b) - getAvailableTruckSentTime(a);
  if (sentDiff !== 0) return sentDiff;

  return compareAvailableTruckRecords(a, b);
}

function splitCurrentAvailableTruckRecords(records = []) {
  const seen = new Map();
  const currentRecords = [];
  const supersededRecords = [];

  [...records]
    .sort(compareAvailableTruckCurrentRecency)
    .forEach((record) => {
      const key = getAvailableTruckCurrentIdentityKey(record);
      const newerRecord = seen.get(key);

      if (!newerRecord) {
        seen.set(key, record);
        currentRecords.push(record);
        return;
      }

      supersededRecords.push({
        ...record,
        supersededByCurrentPosting: true,
        supersededBy: {
          id: newerRecord.id || '',
          matchKey: key,
          label: getAvailableTruckCurrentIdentityLabel(newerRecord),
          dateSent: newerRecord.dateSent || '',
          timeOfDay: newerRecord.timeOfDay || '',
          postedAt: newerRecord.postedAt || newerRecord.createdAt || newerRecord.modifiedAt || ''
        }
      });
    });

  return {
    currentRecords: currentRecords.sort(compareAvailableTruckRecords),
    supersededRecords: supersededRecords.sort(compareAvailableTruckRecords)
  };
}

function buildAvailableTrucksResponse(items, options = {}) {
  const lookbackDays = Math.max(1, Math.min(Number(options.lookbackDays) || AVAILABLE_TRUCKS_DEFAULT_LOOKBACK_DAYS, 365));
  const now = options.now instanceof Date ? options.now : new Date();
  const assignmentIndex = options.assignmentIndex || buildActiveFutureAssignmentIndex([], null);
  const assignmentLookaheadDays = Number(assignmentIndex.assignmentLookaheadDays ?? AVAILABLE_TRUCKS_DEFAULT_ASSIGNMENT_LOOKAHEAD_DAYS);
  const sortedRecords = items
    .map(cleanAvailableTruckRecord)
    .filter((record) => record.driverName || record.unitNo || record.currentLocation)
    .map((record) => {
      const recordWithAssignment = addAvailableTruckAssignmentStatus(record, assignmentIndex);
      const ageHours = getAvailableTruckAgeHours(recordWithAssignment, now);

      return {
        ...recordWithAssignment,
        ageHours: ageHours === null ? null : Math.round(ageHours * 10) / 10,
        isWithin24Hours: isAvailableTruckRecordInLast24Hours(recordWithAssignment, now)
      };
    })
    .sort(compareAvailableTruckRecords);

  const latestRecord = sortedRecords[0] || null;
  const latestDate = latestRecord?.dateSent || '';
  const latestTimeOfDay = latestRecord?.timeOfDay || '';
  const latestTimeSort = getTimeOfDaySortValue(latestTimeOfDay);

  const latestBatchRecords = sortedRecords.filter((record) => {
    if (!latestDate || record.dateSent !== latestDate) return false;
    if (!latestTimeOfDay) return true;
    return getTimeOfDaySortValue(record.timeOfDay) === latestTimeSort;
  });

  const recordsWithin24Hours = sortedRecords.filter((record) => record.isWithin24Hours);
  const currentCandidateRecords = recordsWithin24Hours.filter((record) => !record.hasActiveOrFutureAssignment);
  const {
    currentRecords,
    supersededRecords: currentDuplicateExcludedRecords
  } = splitCurrentAvailableTruckRecords(currentCandidateRecords);
  const assignmentExcludedRecords = recordsWithin24Hours.filter((record) => record.hasActiveOrFutureAssignment);
  const staleRecords = sortedRecords.filter((record) => !record.isWithin24Hours);

  const today = new Date(`${formatEasternDate()}T00:00:00Z`);
  const cutoff = new Date(today);
  cutoff.setUTCDate(cutoff.getUTCDate() - (lookbackDays - 1));
  const cutoffTime = cutoff.getTime();
  const recentRecords = sortedRecords.filter((record) => isAvailableTruckRecordInWindow(record, cutoffTime));

  const currentStateBuckets = new Map();
  const currentCityBuckets = new Map();
  const proximityStateBuckets = new Map();
  const proximityLocationBuckets = new Map();
  const equipmentBuckets = new Map();
  const teamBuckets = new Map();
  const driverBuckets = new Map();
  const truckBuckets = new Map();
  let missingProximityTimes = 0;
  let missingCurrentLocation = 0;

  recentRecords.forEach((record) => {
    if (record.currentStateKey) incrementBucket(currentStateBuckets, record.currentStateKey, record.currentState);
    if (record.currentLocation) incrementBucket(currentCityBuckets, record.currentLocation, record.currentLocation);
    if (record.equipmentFamily) incrementBucket(equipmentBuckets, record.equipmentFamily, record.equipmentFamily);
    if (record.teamType) incrementBucket(teamBuckets, record.teamType, record.teamType);
    if (record.driverName) incrementBucket(driverBuckets, normalizeSearchValue(record.driverName), record.driverName);
    if (record.unitNo) incrementBucket(truckBuckets, normalizeSearchValue(record.unitNo), record.unitNo);
    if (!record.currentLocation) missingCurrentLocation += 1;

    record.proximityStops.forEach((stop) => {
      if (stop.stateKey) incrementBucket(proximityStateBuckets, stop.stateKey, stop.state);
      if (stop.location) incrementBucket(proximityLocationBuckets, stop.location, stop.location);
      if (stop.location && !stop.timeLabel) missingProximityTimes += 1;
    });
  });

  const repeatTrucks = getTopBuckets(truckBuckets, 8).filter((bucket) => bucket.count > 1);
  const attention = [];

  if (!currentRecords.length) {
    attention.push({
      level: recordsWithin24Hours.length ? 'info' : 'warning',
      label: recordsWithin24Hours.length ? 'No current unassigned trucks' : 'No availability from the last 24 hours',
      detail: recordsWithin24Hours.length
        ? 'Recent availability exists, but every recent row is tied to a truck/driver with an active or near-term assignment.'
        : 'The latest available-trucks data is older than 24 hours, so it is not shown as current.'
    });
  }

  if (assignmentExcludedRecords.length > 0) {
    attention.push({
      level: 'info',
      label: 'Removed from current availability',
      detail: `${assignmentExcludedRecords.length} recent row${assignmentExcludedRecords.length === 1 ? ' was' : 's were'} hidden because the driver/truck now has an active or near-term assignment.`
    });
  }

  if (missingCurrentLocation > 0) {
    attention.push({
      level: 'warning',
      label: 'Missing current locations',
      detail: `${missingCurrentLocation} recent record${missingCurrentLocation === 1 ? ' is' : 's are'} missing a current location.`
    });
  }

  const latestAgeHours = latestRecord ? getAvailableTruckAgeHours(latestRecord, now) : null;
  const proximitySuggestionIndex = buildAvailableTruckProximitySuggestionIndex(sortedRecords);

  return {
    success: true,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    sourceListId: getAvailableTrucksSingleLineListId(),
    sourceListName: 'Available Trucks Single Line',
    sourceWideListId: getAvailableEquipmentSourceListId(),
    activeDriverOptions: options.activeDriverOptions || [],
    activeDriverOptionsWarning: options.activeDriverOptionsWarning || '',
    lookbackDays,
    currentWindowHours: 24,
    assignmentLookaheadDays,
    count: currentRecords.length,
    totalRecords: sortedRecords.length,
    summary: {
      latestBatchDate: latestDate,
      latestBatchTimeOfDay: latestTimeOfDay,
      latestBatchCount: latestBatchRecords.length,
      latestBatchAgeHours: latestAgeHours === null ? null : Math.round(latestAgeHours * 10) / 10,
      recordsWithin24Hours: recordsWithin24Hours.length,
      currentRecordCount: currentRecords.length,
      activeFutureAssignmentExclusions: assignmentExcludedRecords.length,
      staleRecordCount: staleRecords.length,
      activeFutureAssignmentsScanned: assignmentIndex.assignments?.length || 0,
      assignmentLookaheadDays,
      wonAssignmentsScanned: assignmentIndex.allAssignments?.length || 0,
      recentRecordCount: recentRecords.length,
      proximitySuggestionLocationCount: Object.keys(proximitySuggestionIndex).length,
      proximitySuggestionSourceRecordCount: sortedRecords.length,
      uniqueRecentDrivers: new Set(recentRecords.map((record) => normalizeSearchValue(record.driverName)).filter(Boolean)).size,
      uniqueRecentTrucks: new Set(recentRecords.map((record) => normalizeSearchValue(record.unitNo)).filter(Boolean)).size,
      uniqueRecentCurrentLocations: currentCityBuckets.size,
      missingProximityTimes,
      missingCurrentLocation
    },
    insights: {
      topCurrentStates: getTopBuckets(currentStateBuckets),
      topCurrentLocations: getTopBuckets(currentCityBuckets),
      topProximityStates: getTopBuckets(proximityStateBuckets),
      topProximityLocations: getTopBuckets(proximityLocationBuckets),
      equipmentMix: getTopBuckets(equipmentBuckets, 8),
      teamMix: getTopBuckets(teamBuckets, 4),
      repeatTrucks,
      attention
    },
    proximitySuggestionIndex,
    records: currentRecords,
    latestBatchRecords,
    recordsWithin24Hours,
    assignmentExcludedRecords,
    recentRecords: recentRecords.slice(0, 250)
  };
}
function getKoleAutoUpdaterListId() {
  return process.env.KOLE_AUTO_UPDATER_LIST_ID || DEFAULT_KOLE_AUTO_UPDATER_LIST_ID;
}

async function getIntelliTrackItems(token, listId) {
  return getAllListItemsWithFields(token, listId, getIntelliTrackFieldSelect());
}

function escapeODataString(value) {
  return String(value || '').replace(/'/g, "''");
}

function getOperatorRateTextsListId() {
  return process.env.OPERATOR_RATE_TEXTS_LIST_ID || DEFAULT_OPERATOR_RATE_TEXTS_LIST_ID;
}

function cleanOperatorRateTextValue(value) {
  return value === null || value === undefined ? '' : String(value);
}

function cleanOperatorRateTextRecord(item) {
  const fields = item?.fields || {};

  return {
    id: cleanOperatorRateTextValue(item?.id),
    bidId: cleanOperatorRateTextValue(fields.BidID),
    driverName: cleanOperatorRateTextValue(fields.DriverName),
    rateText: cleanOperatorRateTextValue(fields.RateText),
    phone1: cleanOperatorRateTextValue(fields.Phone1),
    phone2: cleanOperatorRateTextValue(fields.Phone2),
    dateSent: cleanOperatorRateTextValue(fields.DateSent),
    sendStatus: cleanOperatorRateTextValue(fields.SendStatus)
  };
}

function compareOperatorRateTextsNewestFirst(left, right) {
  const leftDate = Date.parse(left.dateSent);
  const rightDate = Date.parse(right.dateSent);
  const safeLeftDate = Number.isFinite(leftDate) ? leftDate : 0;
  const safeRightDate = Number.isFinite(rightDate) ? rightDate : 0;

  if (safeLeftDate !== safeRightDate) return safeRightDate - safeLeftDate;

  return String(right.id || '').localeCompare(String(left.id || ''), 'en-US', {
    numeric: true,
    sensitivity: 'base'
  });
}

async function getOperatorRateConfirmationsForBidId(token, bidId) {
  const requestedBidId = String(bidId || '').trim();
  if (!requestedBidId) {
    const error = new Error('A Bid ID is required.');
    error.statusCode = 400;
    throw error;
  }
  if (requestedBidId.length > 128 || /[\u0000-\u001f\u007f]/.test(requestedBidId)) {
    const error = new Error('The Bid ID is invalid.');
    error.statusCode = 400;
    throw error;
  }

  const listId = getOperatorRateTextsListId();
  const fieldSelect = 'BidID,DriverName,RateText,Phone1,Phone2,DateSent,SendStatus';
  const filter = `fields/BidID eq '${escapeODataString(requestedBidId)}'`;
  const query = new URLSearchParams({
    '$select': 'id',
    '$expand': `fields($select=${fieldSelect})`,
    '$filter': filter,
    '$top': String(LIST_READ_PAGE_SIZE)
  });
  let url = `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${encodeURIComponent(listId)}/items?${query.toString()}`;
  const items = [];

  while (url) {
    const data = await graphGet(token, url, {
      Prefer: 'HonorNonIndexedQueriesWarningMayFailRandomly'
    });
    items.push(...(data.value || []));
    url = data['@odata.nextLink'] || null;
  }

  const requestedBidIdKey = normalizeText(requestedBidId);
  return items
    .map(cleanOperatorRateTextRecord)
    .filter((record) => normalizeText(record.bidId) === requestedBidIdKey)
    .sort(compareOperatorRateTextsNewestFirst);
}

function getChoiceValue(value) {
  if (value && typeof value === 'object') {
    return value.Value || value.value || value.Label || value.label || '';
  }

  return value || '';
}

async function getCurrentBidListingSource(token) {
  const lists = await getSearchableBidLists(token);
  return lists.find((list) => list.label === 'Bid Listing') || null;
}

function getDashboardBidFieldSelect() {
  return Array.from(new Set([
    'ProximityNoticeKey',
    'BOLNumber_x0028_Won_x0029_',
    'BidID',
    'Company',
    'Shipment_x0020_Origin',
    'Shipment_x0020_Destination',
    'Operator_x002f_Team',
    'TMSName',
    'Truck_x0020_Number',
    'Pickup_x0020_Offer_x0020_Date',
    'Pickup1PickupTime',
    'Pickup1AMorPM',
    'Pickup1Name',
    'Pickup1Address1',
    'Pickup1City',
    'Pickup2State',
    'Pickup2Zip',
    'Pickup1ContactName',
    'Pickup1ContactNumber',
    'OriginLocationKey',
    'Expected_x0020_Delivery_x0020_Da',
    'Delivery1Time',
    'Delivery1AMorPM',
    'Delivery1Name',
    'Deliver1Address1',
    'Delivery1City',
    'Delivery1State',
    'Delivery1Zip',
    'Delivery1ContactName',
    'Delivery1ContactNumber',
    'DestLocationKey',
    'OrderNotes',
    'Freight_x0020_Description',
    'Item1QTY',
    'Item1Description',
    'Item1Serial',
    'Item1Dimensions',
    'EstimatedWeight',
    'TotalPieces',
    'ShipperNumber',
    'No_x002e_ofTarpsNeeded',
    'Route',
    'Aircraft_x0020_Related_x003f_',
    'Team_x0020_Required',
    'PermitsRequested',
    'Permits_x002f_Escort_x0020_Fees_',
    'PpwrkSubmitted',
    'Status',
    'Processed',
    ...getReportActionAlertFieldSelect().split(','),
    ...getAvailableTruckAssignmentFieldSelect().split(',')
  ].filter(Boolean))).join(',');
}

async function refreshDashboardBidSource(token, currentList, revision = cachedLargeReports.revision) {
  const items = await getAllListItemsWithFields(
    token,
    currentList.listId,
    getDashboardBidFieldSelect()
  );
  if (revision === cachedLargeReports.revision) cachedLargeReports.set('cachedDashboardBidSource', {
    listId: currentList.listId,
    items,
    cachedAt: Date.now()
  });
  return items;
}

async function getDashboardBidSource(token, currentList, options = {}) {
  const forceRefresh = options.forceRefresh === true;
  const cached = cachedLargeReports.get('cachedDashboardBidSource');
  const matchesList = cached?.listId === currentList?.listId;
  const ageMs = matchesList ? Date.now() - cached.cachedAt : Infinity;

  if (!forceRefresh && matchesList && ageMs < DASHBOARD_BID_SOURCE_CACHE_MS) {
    return cached.items;
  }

  const revision = cachedLargeReports.revision;
  const requestKey = `dashboard-bid-source:${revision}:${currentList?.listId || 'missing'}`;
  if (!forceRefresh && matchesList && ageMs < DASHBOARD_BID_SOURCE_MAX_STALE_MS) {
    // Keep refresh work inside the caller's workload slot. A detached refresh
    // can otherwise overlap the next report after this response finishes.
    try {
      return await coalesceRequest(requestKey, () => refreshDashboardBidSource(token, currentList, revision));
    } catch (error) {
      if (options.waitForRefresh === true) throw error;
      console.warn('Dashboard Bid Listing refresh failed; using the recent cached snapshot.');
      return cached.items;
    }
  }

  return coalesceRequest(requestKey, () => refreshDashboardBidSource(token, currentList, revision));
}

function getIntelliTrackFieldSelect() {
  return [
    'BOLNumber',
    'TruckNumber',
    'Company',
    'Operator',
    'Origin',
    'Destination',
    'PickupDate',
    'PickupTime',
    'DeliveryDate',
    'DeliveryTime',
    'Email1',
    'Email2',
    'Email3',
    'Email4',
    'Email5',
    'Email6',
    'UpdateInterval',
    'OverrideStartDate',
    'OverrideStartTime',
    'OverrideEndDate',
    'OverrideEndTime',
    'LastUpdateSent',
    'NextUpdateScheduled',
    'DisableTracking',
    'CurrentLocation',
    'BidListingID'
  ].join(',');
}

function createCustomerTrackingError(message, statusCode = 500, code = 'tracking_unavailable') {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function getCustomerTrackingPasskeyFieldName() {
  const fieldName = String(process.env.KOLE_TRACK_PASSKEY_FIELD || 'Passkey').trim();

  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(fieldName)) {
    throw createCustomerTrackingError(
      'KOLE Track passkey field configuration is invalid.',
      503,
      'tracking_configuration_error'
    );
  }

  return fieldName;
}

function getCustomerTrackingSessionSecret() {
  const secret = String(
    process.env.KOLE_TRACK_SESSION_SECRET || process.env.MOBILE_SESSION_SECRET || ''
  ).trim();

  if (!secret) {
    throw createCustomerTrackingError(
      'KOLE Track session signing is not configured.',
      503,
      'tracking_configuration_error'
    );
  }

  return secret;
}

function getCustomerTrackingFieldSelect() {
  return [
    'BOLNumber',
    'TruckNumber',
    'Origin',
    'Destination',
    'DisableTracking',
    'CurrentLocation',
    'BidListingID',
    getCustomerTrackingPasskeyFieldName()
  ].join(',');
}

function cleanCustomerTrackingRecord(item) {
  const fields = item?.fields || {};

  return {
    id: String(item?.id || ''),
    passkey: String(fields[getCustomerTrackingPasskeyFieldName()] || '').trim(),
    bolNumber: String(fields.BOLNumber || '').trim(),
    truckNumber: String(fields.TruckNumber || '').trim(),
    origin: String(fields.Origin || '').trim(),
    destination: String(fields.Destination || '').trim(),
    currentLocation: String(fields.CurrentLocation || '').trim(),
    bidListingId: String(fields.BidListingID || '').trim(),
    disableTracking: parseBoolean(fields.DisableTracking)
  };
}

async function getCustomerTrackingRecords(token) {
  const listId = getKoleAutoUpdaterListId();
  if (!listId) {
    throw createCustomerTrackingError(
      'KOLE Track records are not configured.',
      503,
      'tracking_configuration_error'
    );
  }

  const result = await getAllListItemsWithFieldsResilient(
    token,
    listId,
    getCustomerTrackingFieldSelect()
  );

  return result.items.map(cleanCustomerTrackingRecord);
}

async function findCustomerTrackingRecordByPasskey(token, passkey) {
  const normalizedPasskey = normalizeTrackingPasskey(passkey);
  if (!normalizedPasskey) return null;

  const records = await getCustomerTrackingRecords(token);
  return records.find((record) => trackingPasskeysMatch(record.passkey, normalizedPasskey)) || null;
}

async function getCustomerTrackingRecordById(token, recordId) {
  const listId = getKoleAutoUpdaterListId();
  const cleanRecordId = String(recordId || '').trim();
  if (!listId || !cleanRecordId) return null;

  const url =
    `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}` +
    `/lists/${encodeURIComponent(listId)}/items/${encodeURIComponent(cleanRecordId)}` +
    `?$select=id,lastModifiedDateTime&$expand=fields($select=${getCustomerTrackingFieldSelect()})`;

  try {
    return cleanCustomerTrackingRecord(await graphGet(token, url));
  } catch (error) {
    if (/itemNotFound|not found|does not exist/i.test(String(error?.message || ''))) return null;
    throw error;
  }
}

async function getCustomerTrackingPosition(token, truckNumber) {
  const listId = String(process.env.DRIVER_POSITIONS_LIST_ID || '').trim();
  const truckKey = normalizeTruckKey(truckNumber);
  if (!listId || !truckKey) return null;

  const positionItems = await getDriverPositionItems(token, listId);
  return positionItems
    .map(cleanDriverPositionItem)
    .filter((position) => normalizeTruckKey(position.equipmentId) === truckKey)
    .sort(sortDriverPositions)[0] || null;
}

async function buildCustomerTrackingSnapshot(token, record) {
  const bolKey = normalizeBolKey(record?.bolNumber);
  const [position, evidenceSets] = await Promise.all([
    getCustomerTrackingPosition(token, record?.truckNumber),
    getUploadEvidenceSets(token)
  ]);

  return buildCustomerTrackingPayload({
    record,
    position,
    hasPickupEvidence: Boolean(bolKey && evidenceSets.pickupEvidenceBols.has(bolKey)),
    hasDeliveryEvidence: Boolean(bolKey && evidenceSets.deliveryEvidenceBols.has(bolKey)),
    refreshAfterSeconds: Number(process.env.KOLE_TRACK_REFRESH_SECONDS || 60)
  });
}

function isCustomerTrackingCookieSecure(req) {
  return process.env.NODE_ENV === 'production' ||
    String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
}

function setCustomerTrackingSessionCookie(req, res, token) {
  res.setHeader('Set-Cookie', serializeCustomerTrackingSessionCookie(token, {
    secure: isCustomerTrackingCookieSecure(req),
    maxAgeSeconds: CUSTOMER_TRACKING_SESSION_MAX_AGE_SECONDS
  }));
}

function clearCustomerTrackingSessionCookie(req, res) {
  res.setHeader('Set-Cookie', serializeCustomerTrackingSessionClearCookie({
    secure: isCustomerTrackingCookieSecure(req)
  }));
}

async function requireCustomerTrackingSession(req, res, next) {
  try {
    const sessionToken = getCustomerTrackingSessionCookie(req.headers.cookie);
    if (!sessionToken) {
      return res.status(401).json({
        success: false,
        code: 'tracking_session_required',
        error: 'A valid shipment tracking link is required.'
      });
    }

    let session;
    try {
      session = verifyCustomerTrackingSessionToken(
        sessionToken,
        getCustomerTrackingSessionSecret()
      );
    } catch {
      clearCustomerTrackingSessionCookie(req, res);
      return res.status(401).json({
        success: false,
        code: 'tracking_session_invalid',
        error: 'This shipment tracking session is no longer valid.'
      });
    }

    const graphToken = await getGraphToken();
    const record = await getCustomerTrackingRecordById(graphToken, session.recordId);
    const currentFingerprint = getTrackingPasskeyFingerprint(record?.passkey);

    if (
      !record ||
      record.disableTracking ||
      !currentFingerprint ||
      currentFingerprint !== String(session.passkeyFingerprint || '')
    ) {
      clearCustomerTrackingSessionCookie(req, res);
      return res.status(410).json({
        success: false,
        code: 'tracking_ended',
        error: 'Tracking for this shipment has ended.'
      });
    }

    req.customerTracking = { graphToken, record };
    next();
  } catch (error) {
    console.error('Customer tracking session validation failed.');
    res.status(error.statusCode || 503).json({
      success: false,
      code: error.code || 'tracking_unavailable',
      error: 'KOLE Track is temporarily unavailable.'
    });
  }
}

function getIntelliTrackBidFieldSelect() {
  return [
    'BOLNumber_x0028_Won_x0029_',
    'Company',
    'Status',
    'Operator_x002f_Team',
    'Truck_x0020_Number',
    'Shipment_x0020_Origin',
    'Shipment_x0020_Destination',
    'Pickup_x0020_Offer_x0020_Date',
    'Pickup1PickupTime',
    'Pickup1AMorPM',
    'Expected_x0020_Delivery_x0020_Da',
    'Delivery1Time',
    'Delivery1AMorPM',
    'EnableTracking',
    'TrackingActive',
    'FinalSettleSent'
  ].join(',');
}

function cleanIntelliTrackRecord(item) {
  const fields = item.fields || {};
  const recipients = [
    fields.Email1,
    fields.Email2,
    fields.Email3,
    fields.Email4,
    fields.Email5,
    fields.Email6
  ]
    .map((value) => String(value || '').trim())
    .filter(Boolean);

  return {
    id: item.id || '',
    BOLNumber: fields.BOLNumber || '',
    TruckNumber: fields.TruckNumber || '',
    Company: fields.Company || '',
    Operator: fields.Operator || '',
    Origin: fields.Origin || '',
    Destination: fields.Destination || '',
    PickupDate: fields.PickupDate || '',
    PickupTime: fields.PickupTime || '',
    DeliveryDate: fields.DeliveryDate || '',
    DeliveryTime: fields.DeliveryTime || '',
    Email1: fields.Email1 || '',
    Email2: fields.Email2 || '',
    Email3: fields.Email3 || '',
    Email4: fields.Email4 || '',
    Email5: fields.Email5 || '',
    Email6: fields.Email6 || '',
    Recipients: recipients,
    UpdateInterval: getChoiceValue(fields.UpdateInterval),
    OverrideStartDate: fields.OverrideStartDate || '',
    OverrideStartTime: fields.OverrideStartTime || '',
    OverrideEndDate: fields.OverrideEndDate || '',
    OverrideEndTime: fields.OverrideEndTime || '',
    LastUpdateSent: fields.LastUpdateSent || '',
    NextUpdateScheduled: fields.NextUpdateScheduled || '',
    DisableTracking: parseBoolean(fields.DisableTracking),
    CurrentLocation: fields.CurrentLocation || '',
    BidListingID: fields.BidListingID || ''
  };
}

function sortIntelliTrackRecords(a, b) {
  const aNext = new Date(a.NextUpdateScheduled || a.PickupDate || 0).getTime();
  const bNext = new Date(b.NextUpdateScheduled || b.PickupDate || 0).getTime();

  if (!Number.isNaN(aNext) && !Number.isNaN(bNext) && aNext !== bNext) {
    return aNext - bNext;
  }

  return String(a.BOLNumber || '').localeCompare(String(b.BOLNumber || ''));
}

function cleanIntelliTrackBidOrder(item, sourceList) {
  const fields = item.fields || {};
  const status = String(getChoiceValue(fields.Status) || '').trim();
  const bol = fields.BOLNumber_x0028_Won_x0029_ || '';
  const enableTracking = parseBoolean(fields.EnableTracking);
  const trackingActive = parseBoolean(fields.TrackingActive);
  const finalSettleSent = parseBoolean(fields.FinalSettleSent);

  let startBlockedReason = '';

  if (!bol) {
    startBlockedReason = 'Missing BOL — tracking cannot be started.';
  } else if (status !== 'Won') {
    startBlockedReason = 'Not a won order — tracking cannot be started.';
  } else if (finalSettleSent) {
    startBlockedReason = 'Settled order — tracking cannot be started.';
  }

  return {
    id: item.id || '',
    SourceListId: sourceList?.listId || '',
    SourceList: sourceList?.label || '',
    BOL: bol,
    Customer: fields.Company || '',
    Status: status,
    Driver: getChoiceValue(fields.Operator_x002f_Team) || '',
    Truck: getChoiceValue(fields.Truck_x0020_Number) || '',
    Origin: fields.Shipment_x0020_Origin || '',
    Destination: fields.Shipment_x0020_Destination || '',
    PickupDate: fields.Pickup_x0020_Offer_x0020_Date || '',
    PickupTime: fields.Pickup1PickupTime || '',
    PickupAMPM: fields.Pickup1AMorPM || '',
    DeliveryDate: fields.Expected_x0020_Delivery_x0020_Da || '',
    DeliveryTime: fields.Delivery1Time || '',
    DeliveryAMPM: fields.Delivery1AMorPM || '',
    EnableTracking: enableTracking,
    TrackingActive: trackingActive,
    FinalSettleSent: finalSettleSent,
    CanStartTracking: !startBlockedReason,
    StartBlockedReason: startBlockedReason
  };
}

async function findCurrentBidOrderByBol(token, currentList, bol) {
  const fieldSelect = getIntelliTrackBidFieldSelect();
  const safeBol = escapeODataString(normalizeBolKey(bol));
  const url = `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${currentList.listId}/items?$select=id,createdDateTime,lastModifiedDateTime&$expand=fields($select=${fieldSelect})&$filter=fields/BOLNumber_x0028_Won_x0029_ eq '${safeBol}'&$top=5`;

  try {
    const data = await graphGet(token, url, {
      Prefer: 'HonorNonIndexedQueriesWarningMayFailRandomly'
    });

    return (data.value || [])[0] || null;
  } catch (error) {
    // Graph can be moody about filtering SharePoint list fields. Fall back to a
    // full current-list scan so the app still behaves predictably.
    const items = await getAllListItemsWithFields(token, currentList.listId, fieldSelect);
    return items.find((item) => normalizeBolKey(item.fields?.BOLNumber_x0028_Won_x0029_) === normalizeBolKey(bol)) || null;
  }
}

async function setIntelliTrackEnabled(token, listId, orderId, enabled, etag = '') {
  const patchUrl = `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${encodeURIComponent(listId)}/items/${encodeURIComponent(orderId)}/fields`;
  return graphPatch(token, patchUrl, { EnableTracking: enabled }, etag ? { 'If-Match': etag } : {});
}



app.get('/available-trucks/distribution-list', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const listId = getAvailableTrucksEmailListId();

    if (!listId) {
      return res.status(500).json({
        success: false,
        error: 'AVAILABLE_TRUCKS_EMAIL_LIST_ID is not configured on the server.'
      });
    }

    const token = await getGraphToken();
    const { rows, warning } = await getAvailableTrucksDistributionRows(token, listId);
    const activeRows = rows.filter((row) => row.active);
    const inactiveRows = rows.filter((row) => !row.active);

    res.json({
      success: true,
      generatedAt: `${formatEasternTimestamp()} Eastern`,
      sourceListId: listId,
      count: activeRows.length,
      inactiveCount: inactiveRows.length,
      rows: activeRows,
      inactiveRows,
      sourceWarning: warning
    });
  } catch (error) {
    console.error(error);

    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to load Available Trucks distribution list.'
    });
  }
}));

app.post('/available-trucks/distribution-list', requireLookupAccess, async (req, res) => {
  try {
    const listId = getAvailableTrucksEmailListId();

    if (!listId) {
      return res.status(500).json({
        success: false,
        error: 'AVAILABLE_TRUCKS_EMAIL_LIST_ID is not configured on the server.'
      });
    }

    const token = await getGraphToken();
    const columnLookup = await getListColumnLookup(token, listId);
    const fields = buildAvailableTrucksDistributionFields(columnLookup, req.body || {});
    const emailKey = normalizeDistributionEmail(fields.Email || req.body?.email || req.body?.Email);

    const { rows } = await getAvailableTrucksDistributionRows(token, listId);
    const duplicate = rows.find((row) => row.emailKey === emailKey);

    if (duplicate) {
      const statusLabel = duplicate.active ? 'active' : 'inactive/hidden';

      return res.status(409).json({
        success: false,
        error: `${duplicate.email} is already ${statusLabel} on the Available Trucks distribution list${duplicate.company ? ` under ${duplicate.company}` : ''}.`
      });
    }

    const createdItem = await graphPost(
      token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${listId}/items`,
      { fields }
    );

    const created = cleanAvailableTrucksDistributionItem(createdItem);
    res.status(201).json({
      success: true,
      message: `${created.company || fields.Title} added to the Available Trucks distribution list.`,
      item: created
    });
  } catch (error) {
    console.error(error);

    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to add distribution-list contact.'
    });
  }
});



app.post('/available-trucks/republish', requireLookupAccess, async (req, res) => {
  try {
    const singleLineListId = getAvailableTrucksSingleLineListId();
    const sourceListId = getAvailableEquipmentSourceListId();

    if (!singleLineListId) {
      return res.status(500).json({
        success: false,
        error: 'AVAILABLE_TRUCKS_SINGLE_LINE_LIST_ID is not configured on the server.'
      });
    }

    if (!sourceListId) {
      return res.status(500).json({
        success: false,
        error: 'AVAILABLE_EQUIPMENT_SOURCE_LIST_ID is not configured on the server.'
      });
    }

    const recordId = String(req.body?.recordId || '').trim();

    if (!recordId) {
      return res.status(400).json({
        success: false,
        error: 'Choose an available-equipment row to republish.'
      });
    }

    const token = await getGraphToken();
    const currentList = await getCurrentBidListingSource(token);
    const [items, assignmentItems] = await Promise.all([
      getAllListItemsWithFields(token, singleLineListId, getAvailableTruckFieldSelect()),
      currentList
        ? getAllListItemsWithFields(token, currentList.listId, getAvailableTruckAssignmentFieldSelect())
        : Promise.resolve([])
    ]);

    const allRecords = items
      .map(cleanAvailableTruckRecord)
      .filter((record) => record.driverName || record.unitNo || record.currentLocation);
    const assignmentIndex = buildActiveFutureAssignmentIndex(assignmentItems, currentList);
    const currentAvailability = buildAvailableTrucksResponse(items, {
      assignmentIndex,
      activeDriverOptions: [],
      activeDriverOptionsWarning: ''
    });
    const sourceRecord = (currentAvailability.records || []).find((record) => String(record.id || '') === recordId);

    if (!sourceRecord) {
      return res.status(409).json({
        success: false,
        error: 'That available-equipment row is no longer current. Refresh the Available Equipment panel before republishing.'
      });
    }

    const republishSlot = getAvailableTruckRepublishSlot();
    const duplicate = allRecords.find((record) =>
      String(record.dateSent || '') === republishSlot.dateSent &&
      getTimeOfDaySortValue(record.timeOfDay) === getTimeOfDaySortValue(republishSlot.timeOfDay) &&
      isSameAvailableTruckIdentity(record, sourceRecord)
    );

    if (duplicate) {
      return res.status(409).json({
        success: false,
        error: `${formatAvailableTruckIdentityLabel(sourceRecord)} already has a ${republishSlot.timeOfDay} available-equipment posting for today. ${republishSlot.duplicateMessage}`
      });
    }

    const driver = getAvailableTruckRepublishDriver(sourceRecord);
    validateAvailableTruckSubmissionDriver(driver, 1);

    const submission = {
      dateSent: republishSlot.dateSent,
      timeOfDay: republishSlot.timeOfDay,
      drivers: [driver]
    };

    const columnLookup = await getListColumnLookup(token, sourceListId);
    const fields = buildAvailableTruckSourceFields(columnLookup, submission);

    const createdItem = await graphPost(
      token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${sourceListId}/items`,
      { fields }
    );

    res.status(201).json({
      success: true,
      sourceListId,
      itemId: createdItem.id || '',
      driverCount: 1,
      dateSent: republishSlot.dateSent,
      timeOfDay: republishSlot.timeOfDay,
      message: `${formatAvailableTruckIdentityLabel(sourceRecord)} queued for ${republishSlot.timeOfDay} republish today. Power Automate will send and dissect the source row shortly.`
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      error: error.message || 'Unable to republish available trucks.'
    });
  }
});

app.post('/available-trucks', requireLookupAccess, async (req, res) => {
  try {
    const listId = getAvailableEquipmentSourceListId();

    if (!listId) {
      return res.status(500).json({
        success: false,
        error: 'AVAILABLE_EQUIPMENT_SOURCE_LIST_ID is not configured on the server.'
      });
    }

    const drivers = (Array.isArray(req.body?.drivers) ? req.body.drivers : [])
      .slice(0, 8)
      .map(cleanAvailableTruckSubmissionDriver)
      .filter(hasAvailableTruckSubmissionDriver);

    if (drivers.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Add at least one available truck before submitting.'
      });
    }

    const token = await getGraphToken();
    const resolvedDrivers = await resolveAvailableTruckDriversFromRoster(token, drivers);

    resolvedDrivers.forEach((driver, index) => validateAvailableTruckSubmissionDriver(driver, index + 1));
    validateAvailableTruckSubmissionDuplicates(resolvedDrivers);

    const submission = {
      dateSent: req.body?.dateSent,
      timeOfDay: req.body?.timeOfDay,
      drivers: resolvedDrivers
    };

    const columnLookup = await getListColumnLookup(token, listId);
    const fields = buildAvailableTruckSourceFields(columnLookup, submission);

    const createdItem = await graphPost(
      token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${listId}/items`,
      { fields }
    );

    res.status(201).json({
      success: true,
      sourceListId: listId,
      itemId: createdItem.id || '',
      driverCount: resolvedDrivers.length,
      message: `${resolvedDrivers.length} available truck${resolvedDrivers.length === 1 ? '' : 's'} submitted. Power Automate will send and dissect the source row shortly.`
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      error: error.message || 'Unable to submit available trucks.'
    });
  }
});

app.get('/available-trucks', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const listId = getAvailableTrucksSingleLineListId();

    if (!listId) {
      return res.status(500).json({
        success: false,
        error: 'AVAILABLE_TRUCKS_SINGLE_LINE_LIST_ID is not configured on the server.'
      });
    }

    const lookbackDays = Math.max(
      1,
      Math.min(Number(req.query.days) || AVAILABLE_TRUCKS_DEFAULT_LOOKBACK_DAYS, 365)
    );

    const token = await getGraphToken();
    const currentList = await getCurrentBidListingSource(token);
    let activeDriverOptionsWarning = process.env.DRIVER_ROSTER_LIST_ID
      ? ''
      : 'DRIVER_ROSTER_LIST_ID is not configured, so active roster driver options could not be loaded.';

    const activeDriverOptionsPromise = process.env.DRIVER_ROSTER_LIST_ID
      ? getAvailableTruckRosterOptions(token).catch((error) => {
          activeDriverOptionsWarning = error.message || 'Driver Roster could not be loaded for available-truck posting.';
          return [];
        })
      : Promise.resolve([]);

    const [items, assignmentItems, activeDriverOptions] = await Promise.all([
      getAvailableTruckItems(token, listId),
      currentList
        ? getDashboardBidSource(token, currentList, { waitForRefresh: true })
        : Promise.resolve([]),
      activeDriverOptionsPromise
    ]);

    const assignmentIndex = buildActiveFutureAssignmentIndex(assignmentItems, currentList);

    res.json(buildAvailableTrucksResponse(items, {
      lookbackDays,
      assignmentIndex,
      activeDriverOptions,
      activeDriverOptionsWarning
    }));
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      error: error.message || 'Unable to load Available Trucks.'
    });
  }
}));

const customerPortalRoutes = createCustomerPortalRoutes(app, {
  getGraphToken,
  graphGet,
  graphPatch,
  getAllListItemsWithFields,
  getListColumns: getAllQuoteEngineColumns,
  getCurrentBidListingSource,
  getSalesLeadsListId,
  getCustomerTrackingRecords,
  getUploadEvidenceSets,
  buildCustomerTrackingSnapshot,
  setIntelliTrackEnabled,
  getSessionSecret: getCustomerTrackingSessionSecret,
  getSiteId: () => process.env.SITE_ID,
  getRosterListId: () => process.env.DRIVER_ROSTER_LIST_ID,
  getTimeOffListId: getDriverTimeOffListId,
  getAvailableTrucksListId: getAvailableTrucksSingleLineListId,
  requireLookupAccess,
  clearSalesLeadsCache: clearSalesLeadsReportCache
});

app.post('/api/v1/track/session', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');

  try {
    const passkey = normalizeTrackingPasskey(req.body?.token);
    if (!passkey) {
      return res.status(400).json({
        success: false,
        code: 'tracking_token_invalid',
        error: 'This shipment tracking link is not valid.'
      });
    }

    const graphToken = await getGraphToken();
    const record = await findCustomerTrackingRecordByPasskey(graphToken, passkey);

    if (!record) {
      return res.status(401).json({
        success: false,
        code: 'tracking_token_invalid',
        error: 'This shipment tracking link is not available.'
      });
    }

    if (record.disableTracking) {
      return res.status(410).json({
        success: false,
        code: 'tracking_ended',
        error: 'Tracking for this shipment has ended.'
      });
    }

    const sessionToken = createCustomerTrackingSessionToken(
      record,
      getCustomerTrackingSessionSecret()
    );
    setCustomerTrackingSessionCookie(req, res, sessionToken);
    res.json(await buildCustomerTrackingSnapshot(graphToken, record));
  } catch (error) {
    console.error('Customer tracking token exchange failed.');
    res.status(error.statusCode || 503).json({
      success: false,
      code: error.code || 'tracking_unavailable',
      error: 'KOLE Track is temporarily unavailable.'
    });
  }
});

app.get('/api/v1/track/shipment', requireCustomerTrackingSession, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');

  try {
    res.json(await buildCustomerTrackingSnapshot(
      req.customerTracking.graphToken,
      req.customerTracking.record
    ));
  } catch {
    console.error('Customer tracking snapshot failed.');
    res.status(503).json({
      success: false,
      code: 'tracking_unavailable',
      error: 'KOLE Track is temporarily unavailable.'
    });
  }
});

app.get('/tracking/intellitrack', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const listId = getKoleAutoUpdaterListId();

    if (!listId) {
      return res.status(500).json({
        success: false,
        error: 'KOLE_AUTO_UPDATER_LIST_ID is not configured on the server.'
      });
    }

    const token = await getGraphToken();
    const items = await getIntelliTrackItems(token, listId);

    const records = items
      .map(cleanIntelliTrackRecord)
      .filter((record) => !record.DisableTracking)
      .sort(sortIntelliTrackRecords);

    res.json({
      success: true,
      generatedAt: `${formatEasternTimestamp()} Eastern`,
      sourceListId: listId,
      count: records.length,
      records
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      error: error.message || 'Unable to load IntelliTrack.'
    });
  }
}));

app.get('/tracking/intellitrack/order', requireLookupAccess, async (req, res) => {
  try {
    const bol = normalizeBolKey(req.query.bol);

    if (!bol) {
      return res.status(400).json({
        success: false,
        error: 'Enter a BOL number.'
      });
    }

    const token = await getGraphToken();
    const currentList = await getCurrentBidListingSource(token);

    if (!currentList) {
      return res.status(404).json({
        success: false,
        error: 'Bid Listing not found.'
      });
    }

    const item = await findCurrentBidOrderByBol(token, currentList, bol);

    if (!item) {
      return res.status(404).json({
        success: false,
        error: `No current Bid Listing order was found for ${bol}.`
      });
    }

    res.json({
      success: true,
      order: cleanIntelliTrackBidOrder(item, currentList)
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      error: error.message || 'Unable to search IntelliTrack order.'
    });
  }
});

app.post('/tracking/intellitrack/order/:id', requireLookupAccess, async (req, res) => {
  try {
    const enabled = req.body?.enabled === true;
    const orderId = String(req.params.id || '').trim();

    if (!orderId) {
      return res.status(400).json({
        success: false,
        error: 'A Bid Listing item ID is required.'
      });
    }

    const token = await getGraphToken();
    const currentList = await getCurrentBidListingSource(token);

    if (!currentList) {
      return res.status(404).json({
        success: false,
        error: 'Bid Listing not found.'
      });
    }

    const fieldSelect = getIntelliTrackBidFieldSelect();
    const readUrl = `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${currentList.listId}/items/${orderId}?$select=id,createdDateTime,lastModifiedDateTime&$expand=fields($select=${fieldSelect})`;
    const currentItem = await graphGet(token, readUrl);
    const currentOrder = cleanIntelliTrackBidOrder(currentItem, currentList);

    if (enabled && !currentOrder.CanStartTracking) {
      return res.status(400).json({
        success: false,
        error: currentOrder.StartBlockedReason || 'This order is not eligible for IntelliTrack.'
      });
    }

    await setIntelliTrackEnabled(token, currentList.listId, orderId, enabled);

    const updatedItem = await graphGet(token, readUrl);
    const updatedOrder = cleanIntelliTrackBidOrder(updatedItem, currentList);

    res.json({
      success: true,
      enabled,
      message: enabled
        ? 'IntelliTrack request submitted. Power Automate will create the tracking record shortly.'
        : 'IntelliTrack stop request submitted. Power Automate will remove the tracking record shortly.',
      order: updatedOrder
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      error: error.message || 'Unable to update IntelliTrack status.'
    });
  }
});

app.get('/tracking/driver-positions', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const token = await getGraphToken();
    res.json(await buildBootstrapDriverPositionsPayload(token, {
      forceRefresh: parseBoolean(req.query.refresh)
    }));
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      error: error.message || 'Unable to load driver position tracking.'
    });
  }
}));


app.get('/upload-digest', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const token = await getGraphToken();
    const targetDate = normalizeEasternDateOnly(req.query.date) || formatEasternDate();
    const uploadDigestListId =
      process.env.UPLOAD_DIGEST_LIST_ID || DEFAULT_UPLOAD_DIGEST_LIST_ID;

    if (!uploadDigestListId) {
      return res.status(500).json({
        success: false,
        error: 'UPLOAD_DIGEST_LIST_ID is not configured on the server.'
      });
    }

    const uploadItems = await getUploadDigestItems(token);

    const rawRecords = uploadItems
      .map(buildUploadDigestRecord)
      .filter((record) => normalizeEasternDateOnly(record.UploadDate) === targetDate)
      .sort((a, b) => {
        const aTime = new Date(a.UploadDate).getTime();
        const bTime = new Date(b.UploadDate).getTime();

        if (Number.isNaN(aTime) && Number.isNaN(bTime)) return 0;
        if (Number.isNaN(aTime)) return 1;
        if (Number.isNaN(bTime)) return -1;

        return bTime - aTime;
      });

    const seenUploadKeys = new Set();
    const records = [];

    rawRecords.forEach((record) => {
      const bolKey = normalizeBolKey(record.BOLNumber);
      const typeKey = normalizeText(record.UploadType) || 'unknown';
      const uploadKey = `${bolKey}|${typeKey}`;

      if (!bolKey || seenUploadKeys.has(uploadKey)) return;

      seenUploadKeys.add(uploadKey);
      records.push(record);
    });

    res.json({
      success: true,
      generatedAt: `${formatEasternTimestamp()} Eastern`,
      targetDate,
      count: records.length,
      rawCount: rawRecords.length,
      recordsScanned: uploadItems.length,
      records
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      error: error.message || 'Unable to load Upload Digest.'
    });
  }
}));

app.get(['/operations/today', '/operations/snapshot'], requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const cacheRevision = cachedLargeReports.revision;
    const targetDate = formatEasternDate();
    const forceRefresh = String(req.query.refresh || '').toLowerCase() === 'true';
    const cachedOperations = cachedLargeReports.get('cachedOperationsToday');

    if (
      !forceRefresh &&
      cachedOperations &&
      cachedOperations.targetDate === targetDate &&
      Date.now() - cachedOperationsTodayAt < OPERATIONS_TODAY_CACHE_MS
    ) {
      return res.json({
        ...cachedOperations.payload,
        cache: {
          hit: true,
          ageSeconds: Math.round((Date.now() - cachedOperationsTodayAt) / 1000)
        }
      });
    }

    const token = await getGraphToken();

    const lists = await getSearchableBidLists(token);

    const currentList = lists.find(
      (list) => list.label === 'Bid Listing'
    );

    if (!currentList) {
      return res.status(404).json({
        success: false,
        error: 'Bid Listing not found.'
      });
    }

    const items = await getDashboardBidSource(token, currentList, { forceRefresh, waitForRefresh: true });

    const plus7 = addDaysToDateInput(targetDate, 7);

    const allWon = items
      .map((item) => buildOperationsRecord(item, currentList))
      .filter((r) => normalizeText(r.Status) === 'won');

    const openWon = allWon.filter((r) => !parseBoolean(r.Processed));

    const [evidenceSets, driverTimeOffResult, driverTimeOffRosterOptions] = await Promise.all([
      getUploadEvidenceSets(token),
      getDriverTimeOffListId()
        ? getDriverTimeOffRows(token).catch((error) => ({ rows: [], warning: error.message || 'Driver Time Off could not be loaded.' }))
        : Promise.resolve({ rows: [], warning: 'DRIVER_TIME_OFF_LOG_LIST_ID is not configured.' }),
      process.env.DRIVER_ROSTER_LIST_ID
        ? getAvailableTruckRosterOptions(token).catch(() => [])
        : Promise.resolve([])
    ]);
    const driverTimeOffCurrent = buildDriverTimeOffCurrentResponse(driverTimeOffResult.rows || [], { targetDate });

    let activeToday = openWon
      .filter((r) => {
        const pickup = normalizeEasternDateOnly(r.PickupDate);
        const delivery = normalizeEasternDateOnly(r.DeliveryDate);

        return pickup && delivery && pickup <= targetDate && delivery >= targetDate;
      })
      .map((r) => addUploadEvidence(r, evidenceSets));

    const loadingToday = openWon
      .filter((r) => normalizeEasternDateOnly(r.PickupDate) === targetDate)
      .map((r) => addUploadEvidence(r, evidenceSets));

    const deliveringToday = allWon
      .filter((r) => normalizeEasternDateOnly(r.DeliveryDate) === targetDate)
      .map((r) => addUploadEvidence(r, evidenceSets));

    const loadingNext7 = openWon
      .filter((r) => {
        const pickup = normalizeEasternDateOnly(r.PickupDate);
        return pickup > targetDate && pickup <= plus7;
      })
      .map((r) => addUploadEvidence(r, evidenceSets));

    await hydrateOfficeCheckInSummaries(token, [...loadingToday, ...deliveringToday], currentList);

    const orderNoteIndicatorResult = await getOperationOrderNoteIndicators(token, activeToday);
    activeToday = activeToday.map((record) => addOperationOrderNoteIndicators(record, orderNoteIndicatorResult.byOrder));

    const payload = {
      success: true,
      generatedAt: `${formatEasternTimestamp()} Eastern`,
      targetDate,
      counts: {
        rawItemsScanned: items.length,
        eligibleWon: allWon.length,
        eligibleWonOpen: openWon.length,
        eligibleWonSettled: allWon.length - openWon.length,
        activeToday: activeToday.length,
        loadingToday: loadingToday.length,
        deliveringToday: deliveringToday.length,
        loadingNext7: loadingNext7.length
      },
      uploadDigest: {
        checked: true,
        recordsScanned: evidenceSets.uploadDigestCount
      },
      orderNotes: {
        checked: Boolean(getOrderNotesListId()),
        activeNoteTypes: [...getActiveOrderNoteTypes()],
        recordsScanned: orderNoteIndicatorResult.recordsScanned || 0,
        usedFallback: orderNoteIndicatorResult.usedFallback || false,
        warning: orderNoteIndicatorResult.warning || ''
      },
      driverTimeOff: {
        ...driverTimeOffCurrent,
        warning: driverTimeOffResult.warning || '',
        activeDriverOptions: driverTimeOffRosterOptions || []
      },
      activeToday,
      loadingToday,
      deliveringToday,
      loadingNext7
    };

    if (cacheRevision === cachedLargeReports.revision) {
      cachedLargeReports.set('cachedOperationsToday', {
        targetDate,
        payload
      });
      cachedOperationsTodayAt = Date.now();
    }

    res.json(payload);
  } catch (error) {
    console.error(error);

    res.status(500).json({
      success: false,
      error: error.message
    });
  }
}));



app.get('/driver-time-off/current', requireLookupAccess, async (req, res) => {
  try {
    const token = await getGraphToken();
    const [{ rows, warning }, activeDriverOptions] = await Promise.all([
      getDriverTimeOffRows(token),
      process.env.DRIVER_ROSTER_LIST_ID ? getAvailableTruckRosterOptions(token).catch(() => []) : Promise.resolve([])
    ]);

    res.json({
      ...buildDriverTimeOffCurrentResponse(rows),
      warning,
      activeDriverOptions
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, error: error.message || 'Unable to load current Driver Time Off.' });
  }
});

app.get('/reports/driver-time-off', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const currentYear = Number(formatEasternDate().slice(0, 4));
    const minYear = currentYear - DRIVER_TIME_OFF_DEFAULT_REPORT_YEARS_BACK;
    const maxYear = currentYear + 1;
    const year = parseReportInteger(req.query.year || currentYear, 'year', minYear, maxYear);
    const token = await getGraphToken();
    const [{ rows, warning }, activeDriverOptions] = await Promise.all([
      getDriverTimeOffRows(token),
      process.env.DRIVER_ROSTER_LIST_ID ? getAvailableTruckRosterOptions(token).catch(() => []) : Promise.resolve([])
    ]);

    res.json({
      ...buildDriverTimeOffReportResponse(rows, { year }),
      warning,
      activeDriverOptions
    });
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({ success: false, error: error.message || 'Unable to load Driver Time Off report.' });
  }
}));


app.get('/reports/driver-time-off/pdf', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const currentYear = Number(formatEasternDate().slice(0, 4));
    const minYear = currentYear - DRIVER_TIME_OFF_DEFAULT_REPORT_YEARS_BACK;
    const maxYear = currentYear + 1;
    const year = parseReportInteger(req.query.year || currentYear, 'year', minYear, maxYear);
    const token = await getGraphToken();
    const { rows, warning } = await getDriverTimeOffRows(token);
    const baseReport = {
      ...buildDriverTimeOffReportResponse(rows, { year }),
      warning
    };
    const report = applyDriverTimeOffReportFilter(baseReport, {
      filterType: req.query.filterType,
      filterKey: req.query.filterKey,
      filterLabel: req.query.filterLabel
    });
    const pdfBuffer = createDriverTimeOffPdfBuffer(report);
    const safeYear = String(year || 'driver-time-off').replace(/[^0-9A-Za-z_-]+/g, '-');
    const safeFilter = report.filter?.label
      ? `_${String(report.filter.label).replace(/[^0-9A-Za-z_-]+/g, '-').replace(/^-+|-+$/g, '')}`
      : '';
    const fileName = `Kole_Driver_Time_Off_${safeYear}${safeFilter}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.end(pdfBuffer);
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to export Driver Time Off report PDF.'
    });
  }
}));

app.post('/driver-time-off', requireLookupAccess, async (req, res) => {
  try {
    const listId = getDriverTimeOffListId();
    if (!listId) {
      return res.status(500).json({ success: false, error: 'DRIVER_TIME_OFF_LOG_LIST_ID is not configured on the server.' });
    }
    const token = await getGraphToken();
    const rosterOption = await resolveDriverTimeOffRosterOption(token, req.body?.rosterDriverKey);
    const fields = buildDriverTimeOffFieldsFromBody(req.body, rosterOption);
    const createdItem = await graphPost(
      token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${listId}/items`,
      { fields }
    );

    cachedLargeReports.delete('cachedOperationsToday');
    cachedOperationsTodayAt = 0;

    customerPortalRoutes.clearCapacityCache();
    res.status(201).json({ success: true, itemId: createdItem.id || '', message: 'Driver time off added.' });
  } catch (error) {
    console.error(error);
    res.status(400).json({ success: false, error: error.message || 'Unable to add Driver Time Off.' });
  }
});

app.patch('/driver-time-off/:id', requireLookupAccess, async (req, res) => {
  try {
    const listId = getDriverTimeOffListId();
    const itemId = String(req.params.id || '').trim();
    if (!listId) {
      return res.status(500).json({ success: false, error: 'DRIVER_TIME_OFF_LOG_LIST_ID is not configured on the server.' });
    }
    if (!itemId) {
      return res.status(400).json({ success: false, error: 'A Driver Time Off item ID is required.' });
    }
    const token = await getGraphToken();
    const rosterOption = await resolveDriverTimeOffRosterOption(token, req.body?.rosterDriverKey);
    const fields = buildDriverTimeOffFieldsFromBody(req.body, rosterOption);
    await graphPatch(
      token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${listId}/items/${itemId}/fields`,
      fields
    );

    cachedLargeReports.delete('cachedOperationsToday');
    cachedOperationsTodayAt = 0;

    customerPortalRoutes.clearCapacityCache();
    res.json({ success: true, itemId, message: 'Driver time off updated.' });
  } catch (error) {
    console.error(error);
    res.status(400).json({ success: false, error: error.message || 'Unable to update Driver Time Off.' });
  }
});



app.get('/reports/no-availability/pdf', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const yearParam = String(req.query.year || 'all').trim().toLowerCase();
    const selectedYear = yearParam === 'all'
      ? 'all'
      : parseReportInteger(yearParam, 'year', ARCHIVE_YEAR_MIN, getMaximumReportYear());
    const sources = getNoAvailabilitySources();

    if (sources.length === 0) {
      return res.status(500).json({
        success: false,
        error: 'No Availability list IDs are not configured on the server.'
      });
    }

    const token = await getGraphToken();
    const settled = await mapSequentialSettled(sources, async (source) => {
      const items = await getAllListItemsWithFields(
        token,
        source.listId,
        getNoAvailabilityFieldSelect(),
        { mapItem: (item) => cleanNoAvailabilityItem(item, source) }
      );

      return items;
    });

    const rows = settled
      .filter((result) => result.status === 'fulfilled')
      .flatMap((result) => result.value);

    const report = buildNoAvailabilityResponse(rows, { year: selectedYear });
    const pdfBuffer = createNoAvailabilityPdfBuffer(report);
    const safeScope = selectedYear === 'all' ? 'All_Years' : String(selectedYear).replace(/[^0-9A-Za-z_-]+/g, '-');
    const fileName = `Kole_No_Availability_Top_${safeScope}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.end(pdfBuffer);
  } catch (error) {
    console.error(error);

    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to export No Availability PDF.'
    });
  }
}));

app.get('/reports/no-availability', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const yearParam = String(req.query.year || 'all').trim().toLowerCase();
    const selectedYear = yearParam === 'all'
      ? 'all'
      : parseReportInteger(yearParam, 'year', ARCHIVE_YEAR_MIN, getMaximumReportYear());
    const sources = getNoAvailabilitySources();

    if (sources.length === 0) {
      return res.status(500).json({
        success: false,
        error: 'No Availability list IDs are not configured on the server.'
      });
    }

    const token = await getGraphToken();
    const settled = await mapSequentialSettled(sources, async (source) => {
      const items = await getAllListItemsWithFields(
        token,
        source.listId,
        getNoAvailabilityFieldSelect(),
        { mapItem: (item) => cleanNoAvailabilityItem(item, source) }
      );

      return items;
    });

    const rows = settled
      .filter((result) => result.status === 'fulfilled')
      .flatMap((result) => result.value);

    const failedLists = settled
      .map((result, index) => ({ result, source: sources[index] }))
      .filter((entry) => entry.result.status === 'rejected')
      .map((entry) => ({
        sourceLabel: entry.source.label,
        listId: entry.source.listId,
        error: entry.result.reason?.message || 'Unknown No Availability list failure'
      }));

    const report = buildNoAvailabilityResponse(rows, { year: selectedYear });

    res.json({
      ...report,
      source: 'No Availability + archives',
      sourceLists: sources.map((source) => ({
        key: source.key,
        label: source.label,
        sourceYear: source.sourceYear,
        listId: source.listId
      })),
      sourceRecordsScanned: rows.length,
      failedLists
    });
  } catch (error) {
    console.error(error);

    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to load No Availability report.'
    });
  }
}));

app.get('/reports/customer-booking-trends', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const throughMonth = parseReportInteger(req.query.month, 'month', 1, 12);
    const throughYear = parseReportInteger(req.query.year, 'year', ARCHIVE_YEAR_MIN, getMaximumReportYear());
    const lockStatus = getCustomerTrendReportLockStatus(throughYear, throughMonth);

    if (!lockStatus.isUnlocked) {
      return res.status(423).json({
        success: false,
        error: 'REPORT_LOCKED',
        message: `${lockStatus.reportLabel} Customer Booking Trends is not available yet.`,
        reportLabel: lockStatus.reportLabel,
        unlockLabel: lockStatus.unlockLabel,
        lockReason:
          'Customer Booking Trends unlock at 8:00 AM Eastern on the 5th day of the following month. This keeps monthly sales reporting aligned with finalized prior-month activity.'
      });
    }

    const token = await getGraphToken();
    const reportYears = [];
    for (let year = ARCHIVE_YEAR_MIN; year <= throughYear; year += 1) reportYears.push(year);
    const sourceLists = await getBidReportSourceLists(token, reportYears);

    if (sourceLists.length === 0) {
      return res.status(404).json({
        success: false,
        error: `No Bid Listing source list was found for customer trends through ${lockStatus.reportLabel}.`
      });
    }

    const bidBundle = await getBidReportItemsFromSources(
      token,
      sourceLists,
      getCustomerBookingTrendsSourceFieldSelect()
    );
    const trendRecords = bidBundle.items
      .map((item) => getCustomerBookingTrendRecordFromBidItem(
        item,
        getBidReportItemSourceList(item)
      ))
      .filter(Boolean);

    const report = buildCustomerBookingTrendsResponse(trendRecords, throughYear, throughMonth);

    res.json({
      ...report,
      source: 'Bid Listing + archives',
      sourceLists: sourceLists.map((list) => ({ label: list.label, year: list.year, listId: list.listId })),
      sourceRecordsScanned: bidBundle.scannedRecords,
      duplicateRecordsRemoved: bidBundle.duplicateRecordsRemoved,
      sourceWarnings: bidBundle.sourceWarnings,
      failedLists: bidBundle.failedLists
    });
  } catch (error) {
    console.error(error);

    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to load Customer Booking Trends.'
    });
  }
}));



function getRosterReportDisplayName(roster = {}) {
  return cleanRosterText(roster.tmsName) || cleanRosterText(roster.operatorTeamName) || '-';
}

function getDriverRosterStatusLabel(status) {
  const normalized = normalizeText(status);
  if (normalized === 'active') return 'Active';
  if (normalized === 'inactive') return 'Inactive';
  return String(status || 'Unknown').trim() || 'Unknown';
}

function normalizeDriverRosterReportStatus(value, fallback = 'active') {
  const normalized = normalizeText(value || fallback);
  if (normalized === 'all') return 'all';
  if (normalized === 'inactive') return 'inactive';
  return 'active';
}

function filterDriverRosterByStatus(rosterItems = [], status = 'active') {
  const normalized = normalizeDriverRosterReportStatus(status);
  if (normalized === 'all') return [...rosterItems];
  return rosterItems.filter((roster) => normalizeText(roster.status) === normalized);
}

function buildDriverRosterReportResponse(rosterItems = [], status = 'active') {
  const normalizedStatus = normalizeDriverRosterReportStatus(status);
  const rows = filterDriverRosterByStatus(rosterItems, normalizedStatus)
    .sort(sortDriverRosterRecords)
    .map((roster) => ({
      ...roster,
      displayName: getRosterReportDisplayName(roster)
    }));
  const activeCount = rosterItems.filter((roster) => normalizeText(roster.status) === 'active').length;
  const inactiveCount = rosterItems.filter((roster) => normalizeText(roster.status) === 'inactive').length;
  const reportLabel = normalizedStatus === 'inactive'
    ? 'Inactive Driver Roster'
    : normalizedStatus === 'all'
      ? 'Driver Roster'
      : 'Active Driver Roster';

  return {
    success: true,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    reportLabel,
    status: normalizedStatus,
    sourceListId: process.env.DRIVER_ROSTER_LIST_ID,
    count: rows.length,
    activeCount,
    inactiveCount,
    rows
  };
}

function getRosterEquipmentLabel(roster = {}) {
  return uniqueNonEmpty([roster.soloOrTeam, roster.trailerType]).join(' / ') || '-';
}

function getRosterTractorLabel(roster = {}) {
  return uniqueNonEmpty([
    roster.tractorYear,
    roster.tractorMake,
    roster.tractorPlate ? `Plate ${roster.tractorPlate}` : '',
    roster.tractorOwner ? `Owner ${roster.tractorOwner}` : ''
  ]).join(' · ') || '-';
}

function getRosterTrailerLabel(roster = {}) {
  return uniqueNonEmpty([
    roster.trailerUnitNumber ? `Unit ${roster.trailerUnitNumber}` : '',
    roster.trailerLength ? `${roster.trailerLength} ft` : '',
    roster.trailerYear,
    roster.trailerMake,
    roster.trailerPlate ? `Plate ${roster.trailerPlate}` : '',
    roster.trailerOwner ? `Owner ${roster.trailerOwner}` : ''
  ]).join(' · ') || '-';
}

function buildFleetEquipmentReportResponse(rosterItems = [], status = 'active') {
  const normalizedStatus = normalizeDriverRosterReportStatus(status);
  const filtered = filterDriverRosterByStatus(rosterItems, normalizedStatus).sort((a, b) => {
    if (normalizedStatus === 'all') {
      const statusCompare = getDriverRosterStatusLabel(a.status).localeCompare(getDriverRosterStatusLabel(b.status));
      if (statusCompare !== 0) return statusCompare;
    }

    return sortDriverRosterRecords(a, b);
  });

  const rows = filtered.map((roster) => ({
    ...roster,
    displayName: getRosterReportDisplayName(roster),
    equipmentLabel: getRosterEquipmentLabel(roster),
    tractorLabel: getRosterTractorLabel(roster),
    trailerLabel: getRosterTrailerLabel(roster),
    statusLabel: getDriverRosterStatusLabel(roster.status)
  }));

  const statusLabel = normalizedStatus === 'all' ? 'All' : getDriverRosterStatusLabel(normalizedStatus);

  return {
    success: true,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    reportLabel: `${statusLabel} Fleet Equipment`,
    status: normalizedStatus,
    sourceListId: process.env.DRIVER_ROSTER_LIST_ID,
    count: rows.length,
    activeCount: rosterItems.filter((roster) => normalizeText(roster.status) === 'active').length,
    inactiveCount: rosterItems.filter((roster) => normalizeText(roster.status) === 'inactive').length,
    rows
  };
}

function sendPdfResponse(res, pdfBuffer, fileName) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', pdfBuffer.length);
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.end(pdfBuffer);
}

function createDriverRosterPdfBuffer(report) {
  const statusLabel = report.status === 'inactive' ? 'Inactive' : report.status === 'all' ? 'All' : 'Active';
  const writer = createPdfReportWriter({
    title: report.reportLabel || `${statusLabel} Driver Roster`,
    subtitle: `Generated: ${report.generatedAt || '-'}    Source: Driver Roster`
  });

  writer.addSectionTitle('Roster Summary');
  writer.addParagraph('Report scope', statusLabel);
  if (report.status === 'all') {
    writer.addParagraph('Total drivers', `${formatPdfNumber(report.count)} driver(s)`);
    writer.addParagraph('Active drivers', formatPdfNumber(report.activeCount));
    writer.addParagraph('Inactive drivers', formatPdfNumber(report.inactiveCount));
  } else {
    writer.addParagraph(`${statusLabel} drivers`, `${formatPdfNumber(report.count)} driver(s)`);
  }

  const isInactive = report.status === 'inactive';
  const columns = isInactive
    ? [
        { label: 'Driver / TMS Name', width: 150, value: (row) => row.displayName || getRosterReportDisplayName(row) },
        { label: 'Truck', width: 50, value: 'truck', mono: true },
        { label: 'Phone', width: 88, value: 'cellPhone1' },
        { label: 'Email', width: 162, value: 'emailAddress1' },
        { label: 'Equipment', width: 104, value: (row) => getRosterEquipmentLabel(row) },
        { label: 'Start', width: 68, value: (row) => formatPdfRosterDate(row.startDate) },
        { label: 'Term', width: 68, value: (row) => formatPdfRosterDate(row.termDate) }
      ]
    : [
        { label: 'Driver / TMS Name', width: 172, value: (row) => row.displayName || getRosterReportDisplayName(row) },
        { label: 'Truck', width: 58, value: 'truck', mono: true },
        { label: 'Phone', width: 94, value: 'cellPhone1' },
        { label: 'Email', width: 182, value: 'emailAddress1' },
        { label: 'Equipment', width: 136, value: (row) => getRosterEquipmentLabel(row) },
        { label: 'Start', width: 78, value: (row) => formatPdfRosterDate(row.startDate) }
      ];

  writer.addSectionTitle(report.reportLabel || 'Driver Roster', `${formatPdfNumber(report.count)} row(s)`);
  writer.addTable(columns, report.rows || [], 'No driver roster rows found.');

  return writer.finish();
}

function createFleetEquipmentPdfBuffer(report) {
  const statusLabel = report.status === 'all' ? 'All' : getDriverRosterStatusLabel(report.status);
  const writer = createPdfReportWriter({
    title: report.reportLabel || 'Fleet Equipment',
    subtitle: `Generated: ${report.generatedAt || '-'}    Source: Driver Roster`
  });

  writer.addSectionTitle('Fleet Summary');
  writer.addParagraph('Report scope', statusLabel);
  if (report.status === 'all') {
    writer.addParagraph('Total equipment rows', `${formatPdfNumber(report.count)} row(s)`);
    writer.addParagraph('Active drivers', formatPdfNumber(report.activeCount));
    writer.addParagraph('Inactive drivers', formatPdfNumber(report.inactiveCount));
  } else {
    writer.addParagraph(`${statusLabel} equipment rows`, `${formatPdfNumber(report.count)} row(s)`);
  }

  const summaryColumns = [
    { label: 'Driver / TMS Name', width: report.status === 'all' ? 150 : 176, value: (row) => row.displayName || getRosterReportDisplayName(row) },
    { label: 'Truck', width: 50, value: 'truck', mono: true }
  ];

  if (report.status === 'all') {
    summaryColumns.push({ label: 'Status', width: 58, value: 'statusLabel' });
  }

  summaryColumns.push(
    { label: 'Equipment', width: 150, value: 'equipmentLabel' },
    { label: 'Reg Weight', width: 86, value: (row) => row.registeredWeight || '-' },
    { label: 'Empty Weight', width: 92, value: (row) => row.emptyWeight || '-' },
    { label: 'Overall Length', width: 108, value: (row) => row.overallLength || '-' }
  );

  writer.addSectionTitle('Fleet Equipment Summary', `${formatPdfNumber(report.count)} row(s)`);
  writer.addTable(summaryColumns, report.rows || [], 'No fleet equipment rows found.');

  writer.addSectionTitle('Tractor / Trailer Details', `${formatPdfNumber(report.count)} row(s)`);
  writer.addTable([
    { label: 'Driver / TMS Name', width: 160, value: (row) => row.displayName || getRosterReportDisplayName(row) },
    { label: 'Truck', width: 48, value: 'truck', mono: true },
    { label: 'Tractor', width: 246, value: 'tractorLabel' },
    { label: 'Trailer', width: 266, value: 'trailerLabel' }
  ], report.rows || [], 'No tractor/trailer details found.');

  return writer.finish();
}

function getSalesLeadSuppressionReason(record = {}) {
  if (record.SuppressionReason) return record.SuppressionReason;
  if (normalizeText(record.FollowUpHandling) === 'suppressed') return 'Follow-up suppressed';
  if (normalizeText(record.Status) === 'ignore') return 'Status: Ignore';
  if (normalizeText(record.Status) === 'inactive') return 'Status: Inactive';
  return '-';
}

function createSalesLeadSuppressionPdfBuffer(report) {
  const rows = report.records || [];
  const writer = createPdfReportWriter({
    title: report.reportLabel || 'Lead Suppression Report',
    subtitle: `Generated: ${report.generatedAt || '-'}    Source: Sales Leads`
  });

  writer.addSectionTitle('Suppression Summary');
  writer.addParagraph('Suppressed / ignored leads', `${formatPdfNumber(report.count)} customer(s)`);
  writer.addParagraph('Sales leads scanned', formatPdfNumber(report.recordsScanned));
  writer.addParagraph('Includes', 'Follow-up suppressed, Ignore status, and Inactive status records.');

  writer.addSectionTitle('Suppressed / Ignored Leads', `${formatPdfNumber(rows.length)} row(s)`);
  writer.addTable([
    { label: 'Company', width: 210, value: 'CompanyName' },
    { label: 'Status', width: 65, value: 'Status' },
    { label: 'Handling', width: 82, value: 'FollowUpHandling' },
    { label: 'Reason', width: 170, value: (row) => getSalesLeadSuppressionReason(row) },
    { label: 'Date', width: 68, value: (row) => formatPdfRosterDate(row.SuppressionDate) },
    { label: 'Quotes', width: 52, value: (row) => formatPdfNumber(row.QuoteCount) },
    { label: 'Notes', width: 52, value: (row) => formatPdfNumber(row.SalesNotesCount) }
  ], rows, 'No suppressed or ignored leads found.');

  return writer.finish();
}

function clearSalesLeadsReportCache() {
  cachedLargeReports.delete('cachedSalesLeadsBaseReport');
  cachedSalesLeadsBaseReportAt = 0;
}

async function getSalesLeadsBaseReportData(token, forceRefresh = false) {
  const salesLeadsListId = getSalesLeadsListId();

  if (!salesLeadsListId) {
    const error = new Error('SALES_LEADS_LIST_ID is not configured on the server.');
    error.statusCode = 500;
    throw error;
  }

  const now = Date.now();
  if (
    !forceRefresh &&
    cachedLargeReports.get('cachedSalesLeadsBaseReport') &&
    now - cachedSalesLeadsBaseReportAt < SALES_LEADS_REPORT_CACHE_MS
  ) {
    return cachedLargeReports.get('cachedSalesLeadsBaseReport');
  }

  const [items, customerRevenueIndex, notesBundle] = await Promise.all([
    getAllListItemsWithFields(token, salesLeadsListId, getSalesLeadFieldSelect()),
    buildCustomerRevenueIndex(token),
    getSalesLeadNotesBundle(token)
  ]);

  const records = items
    .map(cleanSalesLeadItem)
    .map((record) => enrichSalesLeadWithRevenue(record, customerRevenueIndex))
    .map((record) => enrichSalesLeadWithNotes(record, notesBundle.notesIndex));

  const baseReport = {
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    sourceListId: salesLeadsListId,
    notesSourceListId: notesBundle.sourceListId,
    notesStatus: notesBundle.status,
    notesError: notesBundle.error,
    notesScanned: notesBundle.recordsScanned,
    recordsScanned: records.length,
    records
  };
  cachedLargeReports.set('cachedSalesLeadsBaseReport', baseReport);
  cachedSalesLeadsBaseReportAt = now;

  return baseReport;
}

async function getSalesLeadsReportData(token, view = 'all', sort = '', forceRefresh = false) {
  const baseReport = await getSalesLeadsBaseReportData(token, forceRefresh);
  const records = baseReport.records || [];
  const filtered = filterSalesLeads(records, view);

  let sortMode = sort || 'name';
  if (normalizeText(view) === 'followupdue') sortMode = sort || 'followUp';
  if (normalizeText(view) === 'unconverted') sortMode = sort || 'quotes';
  if (normalizeText(view) === 'aviation') sortMode = sort || 'quotes';

  return {
    success: true,
    generatedAt: baseReport.generatedAt,
    reportLabel: normalizeText(view) === 'suppressed' ? 'Lead Suppression Report' : 'Sales Leads',
    sourceListId: baseReport.sourceListId,
    notesSourceListId: baseReport.notesSourceListId,
    notesStatus: baseReport.notesStatus,
    notesError: baseReport.notesError,
    notesScanned: baseReport.notesScanned,
    view,
    sort: sortMode,
    recordsScanned: baseReport.recordsScanned,
    count: filtered.length,
    summary: getSalesLeadSummary(records),
    records: sortSalesLeads(filtered, sortMode)
  };
}


app.get('/driver-roster/:itemId/edit', requireLookupAccess, async (req, res) => {
  try {
    const itemId = getDriverRosterEditItemId(req.params.itemId);
    const token = await getGraphToken();
    const { siteId, listId } = assertDriverRosterConfig();
    const item = await getDriverRosterItemById(token, itemId, true);
    const columns = await getAllQuoteEngineColumns(token, listId, siteId);
    const fields = buildDriverRosterEditSchema(columns);
    res.json({
      success: true, etag: getDriverRosterEditETag(item), fields,
      values: Object.fromEntries(fields.map((field) => [field.key, item.fields?.[field.field] ?? '']))
    });
  } catch (error) {
    res.status(error.safeForClient ? error.statusCode : 503).json({
      success: false,
      error: error.safeForClient ? error.message : 'Unable to load this driver for editing. Try again in a moment.'
    });
  }
});

app.patch('/driver-roster/:itemId', requireLookupAccess, async (req, res) => {
  let lockedId = '';
  let lockedTruck = '';
  let patchAttempted = false;
  try {
    const itemId = getDriverRosterEditItemId(req.params.itemId);
    const etag = req.body?.etag;
    if (typeof etag !== 'string' || !etag.trim() || etag.trim() === '*' || etag.length > 512 || /[\r\n]/.test(etag)) {
      throw driverRosterEditError('Reload the driver before saving changes.');
    }
    if (inFlightDriverRosterEdits.has(itemId)) throw driverRosterEditError('This driver is already being saved. Wait for that save to finish.', 409);
    inFlightDriverRosterEdits.add(itemId);
    lockedId = itemId;
    const token = await getGraphToken();
    const { siteId, listId } = assertDriverRosterConfig();
    const currentItem = await getDriverRosterItemById(token, itemId, true);
    if (getDriverRosterEditETag(currentItem) !== etag) {
      throw driverRosterEditError('This driver changed since you opened the editor. Reload the latest record before saving.', 409, 'DRIVER_ROSTER_CHANGED');
    }
    const columns = await getAllQuoteEngineColumns(token, listId, siteId);
    const patch = buildDriverRosterEditPatch(req.body?.changes, columns, currentItem.fields);
    if (Object.hasOwn(patch, 'Trucks') && normalizeText(currentItem.fields?.Status) === 'active' && !currentItem.fields?.TermDate &&
        normalizeTruckKey(patch.Trucks) !== normalizeTruckKey(currentItem.fields?.Trucks)) {
      const truckKey = normalizeTruckKey(patch.Trucks);
      if (inFlightDriverRosterTruckEdits.has(truckKey)) throw driverRosterEditError('That truck assignment is being updated. Try again after it finishes.', 409);
      inFlightDriverRosterTruckEdits.add(truckKey);
      lockedTruck = truckKey;
      await assertDriverRosterTruckAvailable(token, itemId, patch.Trucks);
    }
    let updatedItem = currentItem;
    let refreshWarning = '';
    if (Object.keys(patch).length) {
      patchAttempted = true;
      await graphPatch(token, `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${listId}/items/${encodeURIComponent(itemId)}/fields`, patch, { 'If-Match': etag });
      clearDriverRosterMutationCaches();
      updatedItem = { ...currentItem, fields: { ...currentItem.fields, ...patch } };
      try { updatedItem = await getDriverRosterItemById(token, itemId, true); }
      catch { refreshWarning = 'Saved values are shown. The latest server view could not be reloaded yet.'; }
    }
    const roster = cleanDriverRosterItem(updatedItem);
    res.json({
      success: true, roster,
      reportRow: buildFleetEquipmentReportResponse([roster], 'all').rows[0],
      rosterOption: buildAvailableTruckRosterOptions([roster])[0] || null,
      message: Object.keys(patch).length ? 'Driver record saved.' : 'No changes to save.',
      warning: refreshWarning
    });
  } catch (error) {
    const conflict = error.graphStatus === 412 || error.code === 'DRIVER_ROSTER_CHANGED';
    const uncertain = patchAttempted && (!error.graphStatus || error.graphStatus >= 500);
    if (patchAttempted) clearDriverRosterMutationCaches();
    res.status(conflict ? 409 : error.safeForClient ? error.statusCode : 502).json({
      success: false,
      requiresReload: conflict || uncertain,
      error: conflict ? 'This driver changed during the save. Reload the latest record before saving again.'
        : error.safeForClient ? error.message
          : uncertain ? 'The save outcome could not be confirmed. Reload the driver to check the saved values before trying again.'
            : 'SharePoint could not save this driver. Check the field values and try again.'
    });
  } finally {
    if (lockedId) inFlightDriverRosterEdits.delete(lockedId);
    if (lockedTruck) inFlightDriverRosterTruckEdits.delete(lockedTruck);
  }
});

app.get('/driver-roster/lookup', requireLookupAccess, async (req, res) => {
  try {
    const truck = cleanRosterText(req.query.truck || '');

    if (!truck) {
      return res.status(400).json({ success: false, error: 'Truck number is required.' });
    }

    const token = await getGraphToken();
    const rosterByTruck = await getDriverRosterByTruck(token);
    const roster = rosterByTruck.get(normalizeTruckKey(truck)) || null;

    if (!roster) {
      return res.status(404).json({
        success: false,
        error: `No Driver Roster record matched truck ${truck}.`
      });
    }

    res.json({
      success: true,
      truck,
      generatedAt: `${formatEasternTimestamp()} Eastern`,
      roster
    });
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to lookup Driver Roster record.'
    });
  }
});

app.patch('/driver-roster/:itemId/terminate', requireLookupAccess, async (req, res) => {
  let lockedId = '';
  let patchAttempted = false;
  try {
    const itemId = String(req.params.itemId || '').trim();

    if (!/^\d+$/.test(itemId)) {
      return res.status(400).json({ success: false, error: 'A valid Driver Roster item ID is required.' });
    }
    if (inFlightDriverRosterEdits.has(itemId)) {
      throw driverRosterEditError('This driver is already being saved. Wait for that save to finish.', 409);
    }
    inFlightDriverRosterEdits.add(itemId);
    lockedId = itemId;

    const terminationDate = getDriverRosterTerminationDate(req.body?.terminationDate);
    const token = await getGraphToken();
    const currentItem = await getDriverRosterItemById(token, itemId);
    const currentRoster = cleanDriverRosterItem(currentItem);
    const currentStatus = normalizeText(currentRoster.status);
    const currentTermDate = getDriverRosterDateOnly(currentRoster.termDate);
    const startDate = getDriverRosterDateOnly(currentRoster.startDate);

    if (startDate && terminationDate < startDate) {
      const error = new Error('Termination date cannot be earlier than the driver start date.');
      error.statusCode = 400;
      error.safeForClient = true;
      throw error;
    }

    if ((currentStatus === 'inactive' || currentStatus === 'terminated') && currentTermDate === terminationDate) {
      return res.json({
        success: true,
        alreadyTerminated: true,
        message: `${currentRoster.tmsName || currentRoster.operatorTeamName || 'Driver'} was already terminated effective ${terminationDate}.`,
        roster: currentRoster
      });
    }

    if (currentStatus !== 'active' || currentTermDate) {
      return res.status(409).json({
        success: false,
        code: 'DRIVER_ROSTER_NOT_ACTIVE',
        error: 'This driver is no longer active. Refresh the Driver Roster before trying again.'
      });
    }

    const { siteId, listId } = assertDriverRosterConfig();
    const patchUrl = `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${listId}/items/${encodeURIComponent(itemId)}/fields`;
    driverKernelService.validate(currentItem.fields);

    const etag = getDriverRosterEditETag(currentItem);
    patchAttempted = true;
    await graphPatch(token, patchUrl, {
      Status: 'Inactive',
      TermDate: terminationDate
    }, {
      'If-Match': etag
    });

    clearDriverRosterMutationCaches();

    let updatedItem = { ...currentItem, fields: { ...currentItem.fields, Status: 'Inactive', TermDate: terminationDate } };
    let warning = '';
    try { updatedItem = await getDriverRosterItemById(token, itemId); }
    catch { warning = 'The saved roster values are shown; the latest server view could not be reloaded.'; }
    const updatedRoster = cleanDriverRosterItem(updatedItem);
    const driverKernel = await driverKernelService.send(token, 'INACTIVATE', {
      id: itemId, fields: { ...currentItem.fields, Status: 'Inactive', TermDate: terminationDate }
    });

    res.json({
      success: true,
      message: `Driver terminated effective ${terminationDate}. ${driverKernel.status === 'queued' ? driverKernel.message : ''}`.trim(),
      warning,
      driverKernel,
      roster: updatedRoster
    });
  } catch (error) {
    const conflict = Number(error.graphStatus) === 412 || /412|precondition/i.test(error.message || '');
    const statusCode = conflict ? 409 : (error.safeForClient ? error.statusCode : 500);

    if (patchAttempted) clearDriverRosterMutationCaches();

    res.status(statusCode).json({
      success: false,
      requiresReload: patchAttempted,
      code: conflict ? 'DRIVER_ROSTER_CHANGED' : undefined,
      error: conflict
        ? 'This Driver Roster record changed while it was being terminated. Refresh it and try again.'
        : error.safeForClient
          ? error.message
          : 'Unable to terminate this driver right now.'
    });
  } finally {
    if (lockedId) inFlightDriverRosterEdits.delete(lockedId);
  }
});

app.post('/driver-roster/:itemId/kernel/retry', requireLookupAccess, async (req, res) => {
  let lockedId = '';
  try {
    const itemId = getDriverRosterEditItemId(req.params.itemId);
    if (inFlightDriverRosterEdits.has(itemId)) {
      throw driverRosterEditError('This driver is being saved. Retry request delivery after that save finishes.', 409);
    }
    inFlightDriverRosterEdits.add(itemId);
    lockedId = itemId;
    const token = await getGraphToken();
    const item = await getDriverRosterItemById(token, itemId);
    const driverKernel = await driverKernelService.retry(token, req.body?.retryToken, item);
    res.json({ success: true, driverKernel });
  } catch (error) {
    res.status(error.safeForClient ? error.statusCode : 502).json({
      success: false,
      error: error.safeForClient ? error.message : 'Driver setup request delivery could not be checked. Retry shortly.'
    });
  } finally {
    if (lockedId) inFlightDriverRosterEdits.delete(lockedId);
  }
});

app.get('/driver-roster/history-batch', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const trucks = String(req.query.trucks || '')
      .split(',')
      .map((truck) => cleanRosterText(truck))
      .filter(Boolean);

    if (!trucks.length) {
      return res.status(400).json({ success: false, error: 'At least one truck number is required.' });
    }

    const token = await getGraphToken();
    const snapshotBatch = await buildDriverHistorySnapshotBatch(token, trucks);
    res.json(snapshotBatch);
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to preload driver history snapshots.'
    });
  }
}));

app.get('/driver-roster/history', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const truck = cleanRosterText(req.query.truck || '');

    if (!truck) {
      return res.status(400).json({ success: false, error: 'Truck number is required.' });
    }

    const token = await getGraphToken();
    const snapshot = await buildDriverHistorySnapshot(token, truck);
    res.json(snapshot);
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to load driver history snapshot.'
    });
  }
}));

app.get('/reports/active-driver-roster', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    if (!process.env.DRIVER_ROSTER_LIST_ID) {
      return res.status(500).json({
        success: false,
        error: 'DRIVER_ROSTER_LIST_ID is not configured on the server.'
      });
    }

    const token = await getGraphToken();
    const rosterItems = await getDriverRosterItems(token);
    res.json(buildDriverRosterReportResponse(rosterItems, 'active'));
  } catch (error) {
    console.error(error);
    res.status(500).json({
      success: false,
      error: error.message || 'Unable to load active driver roster.'
    });
  }
}));

app.get('/reports/active-driver-roster/pdf', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const token = await getGraphToken();
    const rosterItems = await getDriverRosterItems(token);
    const report = buildDriverRosterReportResponse(rosterItems, 'active');
    const pdfBuffer = createDriverRosterPdfBuffer(report);
    sendPdfResponse(res, pdfBuffer, 'Kole_Active_Driver_Roster.pdf');
  } catch (error) {
    console.error(error);
    res.status(500).json({
      success: false,
      error: error.message || 'Unable to export Active Driver Roster PDF.'
    });
  }
}));

app.get('/reports/inactive-driver-roster', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    if (!process.env.DRIVER_ROSTER_LIST_ID) {
      return res.status(500).json({
        success: false,
        error: 'DRIVER_ROSTER_LIST_ID is not configured on the server.'
      });
    }

    const token = await getGraphToken();
    const rosterItems = await getDriverRosterItems(token);
    res.json(buildDriverRosterReportResponse(rosterItems, 'inactive'));
  } catch (error) {
    console.error(error);
    res.status(500).json({
      success: false,
      error: error.message || 'Unable to load inactive driver roster.'
    });
  }
}));

app.get('/reports/inactive-driver-roster/pdf', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const token = await getGraphToken();
    const rosterItems = await getDriverRosterItems(token);
    const report = buildDriverRosterReportResponse(rosterItems, 'inactive');
    const pdfBuffer = createDriverRosterPdfBuffer(report);
    sendPdfResponse(res, pdfBuffer, 'Kole_Inactive_Driver_Roster.pdf');
  } catch (error) {
    console.error(error);
    res.status(500).json({
      success: false,
      error: error.message || 'Unable to export Inactive Driver Roster PDF.'
    });
  }
}));

app.get('/reports/fleet-equipment', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    if (!process.env.DRIVER_ROSTER_LIST_ID) {
      return res.status(500).json({
        success: false,
        error: 'DRIVER_ROSTER_LIST_ID is not configured on the server.'
      });
    }

    const token = await getGraphToken();
    const rosterItems = await getDriverRosterItems(token);
    res.json(buildFleetEquipmentReportResponse(rosterItems, req.query.status || 'active'));
  } catch (error) {
    console.error(error);
    res.status(500).json({
      success: false,
      error: error.message || 'Unable to load Fleet Equipment report.'
    });
  }
}));

app.get('/reports/fleet-equipment/pdf', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const status = normalizeDriverRosterReportStatus(req.query.status || 'active');
    const token = await getGraphToken();
    const rosterItems = await getDriverRosterItems(token);
    const report = buildFleetEquipmentReportResponse(rosterItems, status);
    const pdfBuffer = createFleetEquipmentPdfBuffer(report);
    const safeStatus = status === 'all' ? 'All' : getDriverRosterStatusLabel(status);
    sendPdfResponse(res, pdfBuffer, `Kole_Fleet_Equipment_${safeStatus}.pdf`);
  } catch (error) {
    console.error(error);
    res.status(500).json({
      success: false,
      error: error.message || 'Unable to export Fleet Equipment PDF.'
    });
  }
}));

app.get('/reports/sales-leads/suppression/pdf', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const token = await getGraphToken();
    const report = await getSalesLeadsReportData(token, 'suppressed', 'name');
    const pdfBuffer = createSalesLeadSuppressionPdfBuffer(report);
    sendPdfResponse(res, pdfBuffer, 'Kole_Lead_Suppression_Report.pdf');
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to export Lead Suppression Report PDF.'
    });
  }
}));

async function buildBootstrapOperationsPayload(token, currentList, items, evidenceSets, cacheRevision = cachedLargeReports.revision) {
  const targetDate = formatEasternDate();
  const cachedOperations = cachedLargeReports.get('cachedOperationsToday');

  if (
    cachedOperations &&
    cachedOperations.targetDate === targetDate &&
    Date.now() - cachedOperationsTodayAt < OPERATIONS_TODAY_CACHE_MS
  ) {
    return {
      ...cachedOperations.payload,
      cache: {
        hit: true,
        ageSeconds: Math.round((Date.now() - cachedOperationsTodayAt) / 1000)
      }
    };
  }

  if (!currentList) throw new Error('Bid Listing not found.');

  const plus7 = addDaysToDateInput(targetDate, 7);
  const allWon = items
    .map((item) => buildOperationsRecord(item, currentList))
    .filter((record) => normalizeText(record.Status) === 'won');
  const openWon = allWon.filter((record) => !parseBoolean(record.Processed));
  const [driverTimeOffResult, driverTimeOffRosterOptions] = await Promise.all([
    getDriverTimeOffListId()
      ? getDriverTimeOffRows(token).catch((error) => ({ rows: [], warning: error.message || 'Driver Time Off could not be loaded.' }))
      : Promise.resolve({ rows: [], warning: 'DRIVER_TIME_OFF_LOG_LIST_ID is not configured.' }),
    process.env.DRIVER_ROSTER_LIST_ID
      ? getAvailableTruckRosterOptions(token).catch(() => [])
      : Promise.resolve([])
  ]);
  const driverTimeOffCurrent = buildDriverTimeOffCurrentResponse(driverTimeOffResult.rows || [], { targetDate });

  let activeToday = openWon
    .filter((record) => {
      const pickup = normalizeEasternDateOnly(record.PickupDate);
      const delivery = normalizeEasternDateOnly(record.DeliveryDate);
      return pickup && delivery && pickup <= targetDate && delivery >= targetDate;
    })
    .map((record) => addUploadEvidence(record, evidenceSets));
  const loadingToday = openWon
    .filter((record) => normalizeEasternDateOnly(record.PickupDate) === targetDate)
    .map((record) => addUploadEvidence(record, evidenceSets));
  const deliveringToday = allWon
    .filter((record) => normalizeEasternDateOnly(record.DeliveryDate) === targetDate)
    .map((record) => addUploadEvidence(record, evidenceSets));
  const loadingNext7 = openWon
    .filter((record) => {
      const pickup = normalizeEasternDateOnly(record.PickupDate);
      return pickup > targetDate && pickup <= plus7;
    })
    .map((record) => addUploadEvidence(record, evidenceSets));
  await hydrateOfficeCheckInSummaries(token, [...loadingToday, ...deliveringToday], currentList);
  const orderNoteIndicatorResult = await getOperationOrderNoteIndicators(token, activeToday);
  activeToday = activeToday.map((record) => addOperationOrderNoteIndicators(record, orderNoteIndicatorResult.byOrder));

  const payload = {
    success: true,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    targetDate,
    counts: {
      rawItemsScanned: items.length,
      eligibleWon: allWon.length,
      eligibleWonOpen: openWon.length,
      eligibleWonSettled: allWon.length - openWon.length,
      activeToday: activeToday.length,
      loadingToday: loadingToday.length,
      deliveringToday: deliveringToday.length,
      loadingNext7: loadingNext7.length
    },
    uploadDigest: {
      checked: true,
      recordsScanned: evidenceSets.uploadDigestCount
    },
    orderNotes: {
      checked: Boolean(getOrderNotesListId()),
      activeNoteTypes: [...getActiveOrderNoteTypes()],
      recordsScanned: orderNoteIndicatorResult.recordsScanned || 0,
      usedFallback: orderNoteIndicatorResult.usedFallback || false,
      warning: orderNoteIndicatorResult.warning || ''
    },
    driverTimeOff: {
      ...driverTimeOffCurrent,
      warning: driverTimeOffResult.warning || '',
      activeDriverOptions: driverTimeOffRosterOptions || []
    },
    activeToday,
    loadingToday,
    deliveringToday,
    loadingNext7
  };

  if (cacheRevision === cachedLargeReports.revision) {
    cachedLargeReports.set('cachedOperationsToday', { targetDate, payload });
    cachedOperationsTodayAt = Date.now();
  }
  return payload;
}

function formatRosterDutyDate(value) {
  const date = normalizeSharePointBusinessDate(value);
  return date ? `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}` : '';
}

function compareRosterDutyLoads(a, b) {
  const dateDiff = String(a.PickupDate || '9999-12-31').localeCompare(String(b.PickupDate || '9999-12-31'));
  if (dateDiff) return dateDiff;
  const aClock = parseAssignmentPickupClock(a.PickupTime, a.PickupAMPM);
  const bClock = parseAssignmentPickupClock(b.PickupTime, b.PickupAMPM);
  return (aClock.hour * 60 + aClock.minute) - (bClock.hour * 60 + bClock.minute) ||
    String(a.id).localeCompare(String(b.id), undefined, { numeric: true });
}

function buildRosterDutyState(loads, currentTimeOff, targetDate, timeOffWarning = '') {
  // Evidence, not a scheduled date span, establishes that pickup occurred.
  const pickedUp = loads.filter((load) => load.hasPickupEvidence);
  const delivering = pickedUp.find((load) => load.DeliveryDate === targetDate);
  const pickupToday = loads.find((load) => load.PickupDate === targetDate && !load.hasPickupEvidence);
  const currentLoad = delivering || pickedUp[0] || pickupToday || null;
  const nextLoad = loads.find((load) => load !== currentLoad && !load.hasPickupEvidence && load.PickupDate > targetDate) || null;
  const unresolvedLoad = loads.find((load) => !load.PickupDate || load.PickupDate < targetDate);
  let dutyState;
  let dutyLabel;
  let dutyLoadLabel = '—';
  let dutyTimingLabel = '—';
  let dutyLoad = null;

  if (currentLoad) {
    dutyState = delivering ? 'delivering_today' : pickedUp.length ? 'in_transit' : 'pickup_today';
    dutyLabel = delivering ? 'Delivering Today' : pickedUp.length ? 'In Transit' : 'Picking Up Today';
    dutyLoad = currentLoad;
    const date = formatRosterDutyDate(dutyState === 'pickup_today' ? currentLoad.PickupDate : currentLoad.DeliveryDate);
    dutyTimingLabel = date ? `${dutyState === 'pickup_today' ? 'Pickup' : 'Delivers'} ${date}` : 'Timing unavailable';
  } else if (currentTimeOff) {
    dutyState = 'off_time';
    dutyLabel = 'Off Time';
    dutyLoadLabel = currentTimeOff.reason || 'Off Time';
    dutyTimingLabel = `Returns ${formatRosterDutyDate(currentTimeOff.endDate || currentTimeOff.startDate)}`;
  } else if (timeOffWarning || unresolvedLoad) {
    dutyState = 'attention';
    dutyLabel = 'Attention';
    dutyLoad = unresolvedLoad || null;
    dutyTimingLabel = timeOffWarning ? 'Time off unavailable' : 'Confirm assignment';
  } else if (nextLoad) {
    dutyState = 'next_pickup';
    dutyLabel = 'Next Pickup';
    dutyLoad = nextLoad;
    const time = [nextLoad.PickupTime, nextLoad.PickupAMPM].filter(Boolean).join(' ');
    dutyTimingLabel = [formatRosterDutyDate(nextLoad.PickupDate), time].filter(Boolean).join(' · ');
  } else {
    dutyState = 'available';
    dutyLabel = 'Available';
  }

  if (dutyLoad) dutyLoadLabel = dutyLoad.BOL || '—';
  return { dutyState, dutyLabel, currentLoad, nextLoad, currentTimeOff, dutyLoad, dutyLoadLabel, dutyTimingLabel };
}

function buildActiveDriverRosterPositions(rosterItems, positionItems, bidItems, currentList, evidenceSets, timeOffResult, targetDate) {
  // New Vision is an occasional subcontractor, not part of the internal roster panel.
  const activeRoster = filterDriverRosterByStatus(rosterItems, 'active')
    .filter((roster) => normalizeTruckKey(roster.truck) !== '5550');
  const positionByTruck = new Map();
  // Latest telemetry wins; never use the telemetry's cached ActiveInRoster flag for membership.
  positionItems.map(cleanDriverPositionItem).sort(sortDriverPositions).forEach((position) => {
    const key = normalizeTruckKey(position.equipmentId);
    if (key && !positionByTruck.has(key)) positionByTruck.set(key, position);
  });

  const loadsByTruck = new Map();
  bidItems.forEach((item) => {
    const record = buildOperationsRecord(item, currentList);
    if (normalizeText(record.Status) !== 'won' || parseBoolean(record.Processed) || parseBoolean(item.fields?.FinalSettleSent)) return;
    const load = addUploadEvidence({
      ...record,
      PickupDate: normalizeSharePointBusinessDate(record.PickupDate),
      DeliveryDate: normalizeSharePointBusinessDate(record.DeliveryDate)
    }, evidenceSets);
    if (load.hasDeliveryEvidence) return;
    pushAssignmentToMapArray(loadsByTruck, normalizeTruckKey(load.Truck), load);
  });
  loadsByTruck.forEach((loads) => loads.sort(compareRosterDutyLoads));

  const offByTruck = new Map();
  const offByName = new Map();
  const currentOff = buildDriverTimeOffCurrentResponse(timeOffResult.rows || [], { targetDate }).records;
  currentOff.forEach((row) => {
    const key = normalizeTruckKey(row.truckNumber);
    pushAssignmentToMapArray(offByTruck, key, row);
    // Name fallback only for records without a truck; never cross a known truck assignment.
    if (!key) pushAssignmentToMapArray(offByName, normalizeSearchValue(row.operatorName), row);
  });

  return activeRoster.map((roster) => {
    const key = normalizeTruckKey(roster.truck);
    const position = positionByTruck.get(key);
    const currentTimeOff = (offByTruck.get(key) ||
      offByName.get(normalizeSearchValue(roster.tmsName)) ||
      offByName.get(normalizeSearchValue(roster.operatorTeamName)) || [])[0] || null;
    return {
      ...(position || {
        currentCityState: '', latitude: null, longitude: null, speed: null,
        ignitionStatus: '', ignitionStatusLabel: '', positionTimeUtc: '',
        positionAgeMinutes: null, isMoving: false, isStale: false
      }),
      // Identity belongs to the roster, including duplicate/blank truck records.
      id: roster.id,
      positionId: position?.id || null,
      equipmentId: roster.truck,
      driverName: getRosterReportDisplayName(roster),
      roster,
      hasRosterDetails: true,
      hasPosition: Boolean(position),
      ...buildRosterDutyState(loadsByTruck.get(key) || [], currentTimeOff, targetDate, timeOffResult.warning)
    };
  }).sort(sortDriverPositions);
}

async function buildBootstrapDriverPositionsPayload(token, options = {}) {
  const listId = process.env.DRIVER_POSITIONS_LIST_ID;
  if (!listId) throw new Error('DRIVER_POSITIONS_LIST_ID is not configured on the server.');
  const currentList = options.currentList || await getCurrentBidListingSource(token);
  if (!currentList) throw new Error('Bid Listing not found.');
  const [rosterItems, positionItems, bidItems, evidenceSets, timeOffResult] = await Promise.all([
    getDriverRosterItems(token),
    getDriverPositionItems(token, listId),
    options.bidItems || getDashboardBidSource(token, currentList, { forceRefresh: options.forceRefresh === true, waitForRefresh: true }),
    options.evidenceSets || getUploadEvidenceSets(token),
    getDriverTimeOffListId()
      ? getDriverTimeOffRows(token)
      : Promise.resolve({ rows: [], warning: 'Driver Time Off is not configured; duty availability cannot be confirmed.' })
  ]);
  const targetDate = formatEasternDate();
  const positions = buildActiveDriverRosterPositions(rosterItems, positionItems, bidItems, currentList, evidenceSets, timeOffResult, targetDate);
  return {
    success: true,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    targetDate,
    sourceListId: listId,
    rosterSourceListId: process.env.DRIVER_ROSTER_LIST_ID || '',
    warning: timeOffResult.warning || '',
    counts: {
      total: positions.length,
      moving: positions.filter((position) => position.hasPosition && position.isMoving).length,
      stopped: positions.filter((position) => position.hasPosition && !position.isMoving).length,
      stale: positions.filter((position) => position.hasPosition && position.isStale).length,
      noPosition: positions.filter((position) => !position.hasPosition).length,
      missingRosterDetails: 0
    },
    positions
  };
}


async function buildBootstrapIntelliTrackPayload(token) {
  const listId = getKoleAutoUpdaterListId();
  if (!listId) throw new Error('KOLE_AUTO_UPDATER_LIST_ID is not configured on the server.');

  const items = await getIntelliTrackItems(token, listId);
  const records = items
    .map(cleanIntelliTrackRecord)
    .filter((record) => !record.DisableTracking)
    .sort(sortIntelliTrackRecords);
  return {
    success: true,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    sourceListId: listId,
    count: records.length,
    records
  };
}

async function buildBootstrapUploadDigestPayload(token, dateValue) {
  const targetDate = normalizeEasternDateOnly(dateValue) || formatEasternDate();
  const listId = process.env.UPLOAD_DIGEST_LIST_ID || DEFAULT_UPLOAD_DIGEST_LIST_ID;
  if (!listId) throw new Error('UPLOAD_DIGEST_LIST_ID is not configured on the server.');

  const uploadItems = await getUploadDigestItems(token);
  const rawRecords = uploadItems
    .map(buildUploadDigestRecord)
    .filter((record) => normalizeEasternDateOnly(record.UploadDate) === targetDate)
    .sort((a, b) => {
      const aTime = new Date(a.UploadDate).getTime();
      const bTime = new Date(b.UploadDate).getTime();
      if (Number.isNaN(aTime) && Number.isNaN(bTime)) return 0;
      if (Number.isNaN(aTime)) return 1;
      if (Number.isNaN(bTime)) return -1;
      return bTime - aTime;
    });
  const seenUploadKeys = new Set();
  const records = rawRecords.filter((record) => {
    const bolKey = normalizeBolKey(record.BOLNumber);
    const uploadKey = `${bolKey}|${normalizeText(record.UploadType) || 'unknown'}`;
    if (!bolKey || seenUploadKeys.has(uploadKey)) return false;
    seenUploadKeys.add(uploadKey);
    return true;
  });
  return {
    success: true,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    targetDate,
    count: records.length,
    rawCount: rawRecords.length,
    recordsScanned: uploadItems.length,
    records
  };
}

async function buildBootstrapAvailableTrucksPayload(token, currentList, assignmentItems) {
  const listId = getAvailableTrucksSingleLineListId();
  if (!listId) throw new Error('AVAILABLE_TRUCKS_SINGLE_LINE_LIST_ID is not configured on the server.');

  let activeDriverOptionsWarning = process.env.DRIVER_ROSTER_LIST_ID
    ? ''
    : 'DRIVER_ROSTER_LIST_ID is not configured, so active roster driver options could not be loaded.';
  const [items, activeDriverOptions] = await Promise.all([
    getAvailableTruckItems(token, listId),
    process.env.DRIVER_ROSTER_LIST_ID
      ? getAvailableTruckRosterOptions(token).catch((error) => {
          activeDriverOptionsWarning = error.message || 'Driver Roster could not be loaded for available-truck posting.';
          return [];
        })
      : Promise.resolve([])
  ]);
  const assignmentIndex = buildActiveFutureAssignmentIndex(assignmentItems || [], currentList);
  return buildAvailableTrucksResponse(items, {
    lookbackDays: AVAILABLE_TRUCKS_DEFAULT_LOOKBACK_DAYS,
    assignmentIndex,
    activeDriverOptions,
    activeDriverOptionsWarning
  });
}

async function buildBootstrapAvailableTruckDistributionPayload(token) {
  const listId = getAvailableTrucksEmailListId();
  if (!listId) throw new Error('AVAILABLE_TRUCKS_EMAIL_LIST_ID is not configured on the server.');

  const { rows, warning } = await getAvailableTrucksDistributionRows(token, listId);
  const activeRows = rows.filter((row) => row.active);
  const inactiveRows = rows.filter((row) => !row.active);
  return {
    success: true,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    sourceListId: listId,
    count: activeRows.length,
    inactiveCount: inactiveRows.length,
    rows: activeRows,
    inactiveRows,
    sourceWarning: warning
  };
}

async function buildBootstrapRecruitingPayload(token) {
  const { lists } = assertRecruitingConfig();
  const [candidateItems, requirementItems] = await Promise.all([
    getAllRecruitingItems(token, lists.candidates, RECRUITING_CANDIDATE_FIELD_SELECT),
    getAllRecruitingItems(token, lists.requirements, RECRUITING_REQUIREMENT_FIELD_SELECT)
  ]);
  const candidates = candidateItems.map(normalizeRecruitingCandidate).sort(sortRecruitingCandidates);
  const requirements = requirementItems.map(normalizeRecruitingRequirement).sort(sortRecruitingRequirements);
  const currentRequirements = dedupeRecruitingRequirements(requirements);
  const candidateIds = new Set(candidates.map((candidate) => candidate.candidateId).filter(Boolean));
  const today = formatEasternDate();
  return {
    success: true,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    summary: buildRecruitingDashboard(candidates, currentRequirements),
    candidates,
    readyToQualify: candidates.filter((candidate) => candidate.status === RECRUITING_CANDIDATE_STATUS.READY_TO_QUALIFY),
    followUpDue: candidates.filter((candidate) => (
      candidate.nextFollowUpDate &&
      candidate.nextFollowUpDate <= today &&
      !RECRUITING_CLOSED_STATUSES.has(candidate.status)
    )),
    openRequirements: currentRequirements.filter((requirement) => (
      candidateIds.has(requirement.candidateId) &&
      requirement.active &&
      requirement.result !== 'Satisfactory'
    ))
  };
}

async function settleBootstrapModule(work, moduleKey = '') {
  if (moduleKey) {
    logServerMemory('Dashboard bootstrap module started', { module: moduleKey });
  }

  try {
    const data = await work();
    if (moduleKey) {
      logServerMemory('Dashboard bootstrap module finished', { module: moduleKey });
    }
    return { ok: true, data };
  } catch (error) {
    console.error('Dashboard bootstrap module failed.', {
      module: moduleKey, statusCode: Number(error?.statusCode || error?.status || 0) || null
    });
    if (moduleKey) {
      logServerMemory('Dashboard bootstrap module failed', {
        module: moduleKey,
        statusCode: Number(error?.statusCode || error?.status || 0) || null
      });
    }
    return { ok: false, error: error?.safeForClient === true ? error.message : 'Unable to load dashboard module. Please try again.' };
  }
}

app.get('/dashboard/bootstrap', requireLookupAccess, coalesceLookupJson(withHeavyWorkload(async (req, res) => {
  try {
    const cacheRevision = cachedLargeReports.revision;
    const allowedModules = new Set([
      'operations',
      'driverPositions',
      'uploadDigest',
      'intelliTrack',
      'availableTrucks',
      'availableTruckDistribution',
      'recruiting',
      'actionAlerts'
    ]);
    const requestedModules = String(req.query.include || '')
      .split(',')
      .map((value) => value.trim())
      .filter((value) => allowedModules.has(value));
    const moduleKeys = requestedModules.length ? [...new Set(requestedModules)] : [...allowedModules];
    const token = await getGraphToken();
    const needsBidSource = moduleKeys.some((key) => ['operations', 'driverPositions', 'availableTrucks', 'actionAlerts'].includes(key));
    const currentList = needsBidSource ? await getCurrentBidListingSource(token) : null;
    const bidItemsPromise = currentList
      ? getDashboardBidSource(token, currentList, { waitForRefresh: true })
      : Promise.resolve([]);
    const evidencePromise = moduleKeys.some((key) => ['operations', 'driverPositions', 'actionAlerts'].includes(key))
      ? getUploadEvidenceSets(token)
      : Promise.resolve({ pickupEvidenceBols: new Set(), deliveryEvidenceBols: new Set(), uploadDigestCount: 0 });

    const builders = {
      operations: async () => buildBootstrapOperationsPayload(token, currentList, await bidItemsPromise, await evidencePromise, cacheRevision),
      driverPositions: () => buildBootstrapDriverPositionsPayload(token, {
        currentList, bidItems: bidItemsPromise, evidenceSets: evidencePromise
      }),
      uploadDigest: () => buildBootstrapUploadDigestPayload(token, req.query.uploadDate),
      intelliTrack: () => buildBootstrapIntelliTrackPayload(token),
      availableTrucks: async () => buildBootstrapAvailableTrucksPayload(token, currentList, await bidItemsPromise),
      availableTruckDistribution: () => buildBootstrapAvailableTruckDistributionPayload(token),
      recruiting: () => buildBootstrapRecruitingPayload(token),
      actionAlerts: async () => {
        if (!currentList) throw new Error('Bid Listing was not found.');
        return buildReportActionAlertsResponse(await bidItemsPromise, currentList, {
          token,
          uploadEvidenceSets: await evidencePromise
        });
      }
    };

    const entries = [];
    for (const moduleKey of moduleKeys) {
      entries.push([
        moduleKey,
        await settleBootstrapModule(builders[moduleKey], moduleKey)
      ]);
    }

    res.json({
      success: true,
      generatedAt: `${formatEasternTimestamp()} Eastern`,
      modules: Object.fromEntries(entries)
    });
  } catch (error) {
    console.error('Dashboard bootstrap failed.', { statusCode: Number(error?.statusCode || error?.status || 0) || null });
    res.status(500).json({
      success: false,
      error: 'Unable to load dashboard bootstrap. Please try again.'
    });
  }
})));


function getServiceLocationField(fields, aliases) {
  return getFlexibleField(fields || {}, aliases);
}

function normalizeServiceLocationDate(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : raw;
}

function cleanServiceLocationItem(item) {
  const fields = item?.fields || {};
  const activeValue = getServiceLocationField(fields, ['Active']);

  return {
    id: String(item?.id || ''),
    Title: String(getServiceLocationField(fields, ['Title', 'Location Name', 'Name']) || '').trim(),
    LocationID: String(getServiceLocationField(fields, ['LocationID', 'Location ID']) || '').trim(),
    Address1: String(getServiceLocationField(fields, ['Address1', 'Address 1']) || '').trim(),
    Address2: String(getServiceLocationField(fields, ['Address2', 'Address 2']) || '').trim(),
    City: String(getServiceLocationField(fields, ['City']) || '').trim(),
    State: String(getServiceLocationField(fields, ['State']) || '').trim().toUpperCase(),
    PostalCode: String(getServiceLocationField(fields, ['PostalCode', 'Postal Code', 'ZIP', 'Zip']) || '').trim(),
    ContactName: String(getServiceLocationField(fields, ['ContactName', 'Contact Name']) || '').trim(),
    Phone: String(getServiceLocationField(fields, ['Phone', 'Phone Number']) || '').trim(),
    OperatingDays: String(getServiceLocationField(fields, ['OperatingDays', 'Operating Days']) || '').trim(),
    OperatingHours: String(getServiceLocationField(fields, ['OperatingHours', 'Operating Hours']) || '').trim(),
    ServiceNotesKeyword: String(getServiceLocationField(fields, ['ServiceNotesKeyword', 'Service Notes Keyword']) || '').trim(),
    SearchAliases: String(getServiceLocationField(fields, ['SearchAliases', 'Search Aliases']) || '').trim(),
    ParentComplex: String(getServiceLocationField(fields, ['ParentComplex', 'Parent Complex']) || '').trim(),
    Active: activeValue === '' ? true : parseBoolean(activeValue),
    LastVerified: normalizeServiceLocationDate(getServiceLocationField(fields, ['LastVerified', 'Last Verified'])),
    NormalizedAddress: String(getServiceLocationField(fields, ['NormalizedAddress', 'Normalized Address']) || '').trim(),
    modifiedAt: String(item?.lastModifiedDateTime || '').trim()
  };
}

function sortServiceLocations(a, b) {
  const titleDiff = String(a.Title || '').localeCompare(String(b.Title || ''), undefined, { sensitivity: 'base', numeric: true });
  if (titleDiff !== 0) return titleDiff;
  const cityDiff = String(a.City || '').localeCompare(String(b.City || ''), undefined, { sensitivity: 'base', numeric: true });
  if (cityDiff !== 0) return cityDiff;
  return String(a.State || '').localeCompare(String(b.State || ''), undefined, { sensitivity: 'base' });
}

async function getServiceLocationsListId(token, forceRefresh = false) {
  const configured = String(process.env.SERVICE_LOCATIONS_LIST_ID || '').trim();
  if (configured) return configured;

  const now = Date.now();
  if (!forceRefresh && cachedServiceLocationsListId && now - cachedServiceLocationsListIdAt < BID_LIST_CACHE_MS) {
    return cachedServiceLocationsListId;
  }

  const data = await graphGet(
    token,
    `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists?$select=id,displayName,list&$top=999`
  );
  const target = normalizeGraphName(DEFAULT_SERVICE_LOCATIONS_LIST_NAME);
  const matched = (data.value || []).find((list) => (
    list?.list?.hidden !== true && normalizeGraphName(list.displayName) === target
  ));

  cachedServiceLocationsListId = matched?.id || '';
  cachedServiceLocationsListIdAt = now;
  return cachedServiceLocationsListId;
}

function buildServiceLocationsResponse(items, listId) {
  const records = items.map(cleanServiceLocationItem).sort(sortServiceLocations);
  const states = [...new Set(records.map((record) => record.State).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));

  return {
    success: true,
    generatedAt: `${formatEasternTimestamp()} Eastern`,
    sourceListId: listId,
    count: records.length,
    activeCount: records.filter((record) => record.Active).length,
    inactiveCount: records.filter((record) => !record.Active).length,
    states,
    records
  };
}

async function getServiceLocationsReport(token, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedLargeReports.get('cachedServiceLocationsReport') && now - cachedServiceLocationsReportAt < SERVICE_LOCATIONS_CACHE_MS) {
    return cachedLargeReports.get('cachedServiceLocationsReport');
  }

  const listId = await getServiceLocationsListId(token, forceRefresh);
  if (!listId) {
    const error = new Error(`${DEFAULT_SERVICE_LOCATIONS_LIST_NAME} was not found. Set SERVICE_LOCATIONS_LIST_ID or confirm the list display name.`);
    error.statusCode = 404;
    throw error;
  }

  const result = await getAllListItemsWithFieldsResilient(token, listId);
  const report = {
    ...buildServiceLocationsResponse(result.items, listId),
    warning: result.warning || ''
  };

  cachedLargeReports.set('cachedServiceLocationsReport', report);
  cachedServiceLocationsReportAt = now;
  return report;
}

function getServiceLocationRawField(fields, aliases) {
  for (const name of aliases) {
    if (fields?.[name] !== undefined && fields?.[name] !== null && fields?.[name] !== '') {
      return fields[name];
    }
  }

  const normalizedAliases = aliases.map(normalizeGraphName);
  const matchedKey = Object.keys(fields || {}).find((key) => normalizedAliases.includes(normalizeGraphName(key)));
  return matchedKey ? fields[matchedKey] : '';
}

function normalizeServiceLocationMapLink(value) {
  const raw = value && typeof value === 'object'
    ? value.Url || value.url || value.Value || value.value || ''
    : value;
  const candidate = String(raw || '').trim();
  if (!candidate) return '';

  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : '';
  } catch {
    return '';
  }
}

async function getServiceLocationNotesListId(token, forceRefresh = false) {
  const configured = String(process.env.SERVICE_LOCATION_NOTES_LIST_ID || '').trim();
  if (configured) return configured;

  const now = Date.now();
  if (
    !forceRefresh &&
    cachedServiceLocationNotesListIdAt &&
    now - cachedServiceLocationNotesListIdAt < BID_LIST_CACHE_MS
  ) {
    return cachedServiceLocationNotesListId;
  }

  const data = await graphGet(
    token,
    `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists?$select=id,displayName,list&$top=999`
  );
  const target = normalizeGraphName(DEFAULT_SERVICE_LOCATION_NOTES_LIST_NAME);
  const matched = (data.value || []).find((list) => (
    list?.list?.hidden !== true && normalizeGraphName(list.displayName) === target
  ));

  cachedServiceLocationNotesListId = matched?.id || '';
  cachedServiceLocationNotesListIdAt = now;
  return cachedServiceLocationNotesListId;
}

function getServiceLocationNotesFieldSelect() {
  return ['LocationKey', 'FacilityNotes', 'MapLink'].join(',');
}

function cleanServiceLocationNotesItem(item) {
  const fields = item?.fields || {};
  const locationKey = String(getServiceLocationField(fields, ['LocationKey', 'Location Key']) || '').trim();

  return {
    locationKey,
    facilityNotes: stripHtml(getServiceLocationField(fields, ['FacilityNotes', 'Facility Notes'])),
    mapLink: normalizeServiceLocationMapLink(getServiceLocationRawField(fields, ['MapLink', 'Map Link']))
  };
}

async function getServiceLocationNotesByKey(token, forceRefresh = false) {
  const now = Date.now();
  if (
    !forceRefresh &&
    cachedLargeReports.get('cachedServiceLocationNotesByKey') &&
    now - cachedServiceLocationNotesByKeyAt < SERVICE_LOCATIONS_CACHE_MS
  ) {
    return cachedLargeReports.get('cachedServiceLocationNotesByKey');
  }

  const listId = await getServiceLocationNotesListId(token, forceRefresh);
  if (!listId) {
    const error = new Error(`${DEFAULT_SERVICE_LOCATION_NOTES_LIST_NAME} was not found. Set SERVICE_LOCATION_NOTES_LIST_ID or confirm the list display name.`);
    error.statusCode = 404;
    throw error;
  }

  const result = await getAllListItemsWithFieldsResilient(token, listId, getServiceLocationNotesFieldSelect());
  const notesByKey = new Map();

  result.items.map(cleanServiceLocationNotesItem).forEach((record) => {
    const key = normalizeText(record.locationKey);
    if (!key) return;

    const existing = notesByKey.get(key);
    if (!existing) {
      notesByKey.set(key, record);
      return;
    }

    if (
      existing.facilityNotes !== record.facilityNotes ||
      existing.mapLink !== record.mapLink
    ) {
      notesByKey.set(key, { locationKey: record.locationKey, ambiguous: true });
    }
  });

  if (result.usedFallback) {
    console.warn('Service Location Notes selected-field lookup failed; the full-field fallback succeeded.');
  }

  cachedLargeReports.set('cachedServiceLocationNotesByKey', notesByKey);
  cachedServiceLocationNotesByKeyAt = now;
  return notesByKey;
}

function getServiceLocationText(body, key) {
  return String(body?.[key] ?? '').trim();
}

function setServiceLocationField(fields, columnLookup, aliases, value, options = {}) {
  const columnName = resolveListColumnName(columnLookup, aliases);
  if (!columnName) {
    if (options.required) {
      const error = new Error(`${options.label || aliases[0]} field was not found on the Service Locations list.`);
      error.statusCode = 500;
      throw error;
    }
    return '';
  }

  fields[columnName] = options.boolean ? Boolean(value) : String(value ?? '').trim();
  return columnName;
}

function buildServiceLocationPatch(body, columnLookup) {
  const title = getServiceLocationText(body, 'Title');
  if (!title) {
    const error = new Error('Location name is required.');
    error.statusCode = 400;
    throw error;
  }

  const state = getServiceLocationText(body, 'State').toUpperCase();
  if (state && state.length > 2) {
    const error = new Error('State must use the two-letter abbreviation.');
    error.statusCode = 400;
    throw error;
  }

  const fields = {};
  setServiceLocationField(fields, columnLookup, ['Title', 'Location Name', 'Name'], title, { required: true, label: 'Location name' });
  setServiceLocationField(fields, columnLookup, ['Address1', 'Address 1'], getServiceLocationText(body, 'Address1'));
  setServiceLocationField(fields, columnLookup, ['Address2', 'Address 2'], getServiceLocationText(body, 'Address2'));
  setServiceLocationField(fields, columnLookup, ['City'], getServiceLocationText(body, 'City'));
  setServiceLocationField(fields, columnLookup, ['State'], state);
  setServiceLocationField(fields, columnLookup, ['PostalCode', 'Postal Code', 'ZIP', 'Zip'], getServiceLocationText(body, 'PostalCode'));
  setServiceLocationField(fields, columnLookup, ['ContactName', 'Contact Name'], getServiceLocationText(body, 'ContactName'));
  setServiceLocationField(fields, columnLookup, ['Phone', 'Phone Number'], getServiceLocationText(body, 'Phone'));
  setServiceLocationField(fields, columnLookup, ['OperatingDays', 'Operating Days'], getServiceLocationText(body, 'OperatingDays'));
  setServiceLocationField(fields, columnLookup, ['OperatingHours', 'Operating Hours'], getServiceLocationText(body, 'OperatingHours'));
  setServiceLocationField(fields, columnLookup, ['ServiceNotesKeyword', 'Service Notes Keyword'], getServiceLocationText(body, 'ServiceNotesKeyword'));
  setServiceLocationField(fields, columnLookup, ['SearchAliases', 'Search Aliases'], getServiceLocationText(body, 'SearchAliases'));
  setServiceLocationField(fields, columnLookup, ['ParentComplex', 'Parent Complex'], getServiceLocationText(body, 'ParentComplex'));
  setServiceLocationField(fields, columnLookup, ['Active'], body?.Active !== false, { boolean: true, required: true, label: 'Active' });
  setServiceLocationField(fields, columnLookup, ['LastVerified', 'Last Verified'], formatEasternDate(), { required: true, label: 'Last Verified' });

  return fields;
}

app.get('/reports/service-locations', requireLookupAccess, withHeavyWorkload(async (req, res) => {
  try {
    const token = await getGraphToken();
    const forceRefresh = parseBoolean(req.query.refresh);
    const report = await getServiceLocationsReport(token, forceRefresh);
    res.json(report);
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to load Service Locations.'
    });
  }
}));

app.post('/service-locations', requireLookupAccess, async (req, res) => {
  try {
    const token = await getGraphToken();
    const listId = await getServiceLocationsListId(token);
    if (!listId) {
      return res.status(404).json({
        success: false,
        error: `${DEFAULT_SERVICE_LOCATIONS_LIST_NAME} was not found. Set SERVICE_LOCATIONS_LIST_ID or confirm the list display name.`
      });
    }

    const columnLookup = await getListColumnLookup(token, listId);
    const fields = buildServiceLocationPatch(req.body || {}, columnLookup);
    const createdItem = await graphPost(
      token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${listId}/items`,
      { fields }
    );

    const itemId = String(createdItem?.id || '').trim();
    if (!itemId) {
      const error = new Error('SharePoint created the Service Location but did not return an item ID.');
      error.statusCode = 502;
      throw error;
    }

    const verifiedItem = await graphGet(
      token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${listId}/items/${encodeURIComponent(itemId)}?$expand=fields`
    );
    const record = cleanServiceLocationItem(verifiedItem);

    cachedLargeReports.delete('cachedServiceLocationsReport');
    cachedServiceLocationsReportAt = 0;

    res.status(201).json({
      success: true,
      itemId,
      message: `${record.Title || 'Service location'} created and verified.`,
      record
    });
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 400).json({
      success: false,
      error: error.message || 'Unable to create Service Location.'
    });
  }
});

app.patch('/service-locations/:id', requireLookupAccess, async (req, res) => {
  try {
    const itemId = String(req.params.id || '').trim();
    if (!itemId) {
      return res.status(400).json({ success: false, error: 'A Service Location item ID is required.' });
    }

    const token = await getGraphToken();
    const listId = await getServiceLocationsListId(token);
    if (!listId) {
      return res.status(404).json({
        success: false,
        error: `${DEFAULT_SERVICE_LOCATIONS_LIST_NAME} was not found. Set SERVICE_LOCATIONS_LIST_ID or confirm the list display name.`
      });
    }

    const columnLookup = await getListColumnLookup(token, listId);
    const fields = buildServiceLocationPatch(req.body || {}, columnLookup);
    await graphPatch(
      token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${listId}/items/${encodeURIComponent(itemId)}/fields`,
      fields
    );

    const updatedItem = await graphGet(
      token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${listId}/items/${encodeURIComponent(itemId)}?$expand=fields`
    );
    const record = cleanServiceLocationItem(updatedItem);

    cachedLargeReports.delete('cachedServiceLocationsReport');
    cachedServiceLocationsReportAt = 0;

    res.json({
      success: true,
      itemId,
      message: `${record.Title || 'Service location'} updated and verified.`,
      record
    });
  } catch (error) {
    console.error(error);
    res.status(error.statusCode || 400).json({
      success: false,
      error: error.message || 'Unable to update Service Location.'
    });
  }
});

// ============================================================
// KOLE CONNECT MOBILE - NOTIFICATION EVENT TRIGGERS
// ============================================================

const MOBILE_NOTIFICATION_SCHEMA_CACHE_MS = 5 * 60 * 1000;
const MOBILE_NOTIFICATION_REGISTRATION_WINDOW_MS = 15 * 60 * 1000;
const MOBILE_NOTIFICATION_REGISTRATION_MAX_VERSIONS = 20;
const MOBILE_NOTIFICATION_REQUIRED_COLUMNS = Object.freeze([
  'Title',
  'NotificationID',
  'EventType',
  'BidID',
  'LoadID',
  'BOLNumber',
  'TruckNumber',
  'PreviousTruckNumber',
  'DriverRosterItemID',
  'ChangedFields',
  'CreatedAt',
  'DeliveryStatus',
  'DeliveredAt',
  'SourceListID',
  'SourceItemID',
  'SourceModified',
  'SourceVersion',
  'Status',
  'PreviousStatus',
  'Origin',
  'Destination',
  'PickupDate',
  'PickupTime',
  'DeliveryDate',
  'DeliveryTime',
  'EventPayload'
]);
let cachedMobileNotificationSchema = null;
let cachedMobileNotificationSchemaAt = 0;
const MOBILE_PUSH_SUBSCRIPTION_REQUIRED_COLUMNS = Object.freeze([
  'Title',
  'SubscriptionID',
  'DriverRosterItemID',
  'TruckNumber',
  'Endpoint',
  'P256dh',
  'Auth',
  'UserAgent',
  'Platform',
  'Active',
  'CreatedAt',
  'LastSeenAt',
  'LastDeliveredAt',
  'DisabledAt',
  'LastError'
]);
let cachedMobilePushSubscriptionSchema = null;
let cachedMobilePushSubscriptionSchemaAt = 0;

function getMobilePushSubscriptionConfig() {
  return {
    siteId: String(process.env.SITE_ID || '').trim(),
    listId: String(process.env.MOBILE_PUSH_SUBSCRIPTIONS_LIST_ID || '').trim()
  };
}

async function getMobilePushSubscriptionSchema(token, forceRefresh = false) {
  const { siteId, listId } = getMobilePushSubscriptionConfig();

  if (!siteId || !listId) {
    throw createMobilePushError(
      'Mobile Push Subscriptions storage is not configured on the server.',
      503,
      'MOBILE_PUSH_STORE_UNAVAILABLE'
    );
  }

  const now = Date.now();
  if (
    !forceRefresh &&
    cachedMobilePushSubscriptionSchema?.siteId === siteId &&
    cachedMobilePushSubscriptionSchema?.listId === listId &&
    now - cachedMobilePushSubscriptionSchemaAt < MOBILE_NOTIFICATION_SCHEMA_CACHE_MS
  ) {
    return cachedMobilePushSubscriptionSchema;
  }

  const data = await graphGet(
    token,
    `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${listId}/columns` +
      '?$select=name,displayName,hidden,readOnly,indexed,enforceUniqueValues&$top=999'
  );
  const columnsByName = new Map(
    (data.value || [])
      .filter((column) => column?.name)
      .map((column) => [column.name, column])
  );
  const missing = MOBILE_PUSH_SUBSCRIPTION_REQUIRED_COLUMNS.filter((name) => !columnsByName.has(name));
  const readOnly = MOBILE_PUSH_SUBSCRIPTION_REQUIRED_COLUMNS.filter((name) => columnsByName.get(name)?.readOnly === true);

  if (missing.length > 0 || readOnly.length > 0) {
    throw createMobilePushError(
      'Mobile Push Subscriptions list schema does not match the configured contract.',
      503,
      'MOBILE_PUSH_SCHEMA_MISMATCH'
    );
  }

  const subscriptionIdColumn = columnsByName.get('SubscriptionID');
  if (subscriptionIdColumn.indexed !== true || subscriptionIdColumn.enforceUniqueValues !== true) {
    throw createMobilePushError(
      'SubscriptionID must be indexed and enforce unique values.',
      503,
      'MOBILE_PUSH_IDEMPOTENCY_NOT_ENFORCED'
    );
  }

  cachedMobilePushSubscriptionSchema = { siteId, listId };
  cachedMobilePushSubscriptionSchemaAt = now;
  return cachedMobilePushSubscriptionSchema;
}

function getMobilePushSubscriptionFieldSelect() {
  return [
    'SubscriptionID',
    'DriverRosterItemID',
    'TruckNumber',
    'Endpoint',
    'P256dh',
    'Auth',
    'UserAgent',
    'Platform',
    'Active',
    'CreatedAt',
    'LastSeenAt',
    'LastDeliveredAt',
    'DisabledAt',
    'LastError'
  ].join(',');
}

function cleanMobilePushSubscriptionItem(item) {
  const fields = item?.fields || {};

  return {
    itemId: String(item?.id || ''),
    eTag: String(item?.eTag || item?.['@odata.etag'] || ''),
    subscriptionId: String(fields.SubscriptionID || '').trim(),
    driverRosterItemId: String(fields.DriverRosterItemID || '').trim(),
    truckNumber: String(fields.TruckNumber || '').trim(),
    endpoint: String(fields.Endpoint || '').trim(),
    p256dh: String(fields.P256dh || '').trim(),
    auth: String(fields.Auth || '').trim(),
    userAgent: String(fields.UserAgent || '').trim(),
    platform: String(fields.Platform || '').trim(),
    active: fields.Active === undefined ? true : parseBoolean(fields.Active),
    createdAt: fields.CreatedAt || '',
    lastSeenAt: fields.LastSeenAt || '',
    lastDeliveredAt: fields.LastDeliveredAt || '',
    disabledAt: fields.DisabledAt || null,
    lastError: String(fields.LastError || '').trim()
  };
}

async function getMobilePushSubscriptionById(token, subscriptionId) {
  const schema = await getMobilePushSubscriptionSchema(token);
  const safeId = escapeODataString(subscriptionId);
  const fieldSelect = getMobilePushSubscriptionFieldSelect();
  const data = await graphGet(
    token,
    `https://graph.microsoft.com/v1.0/sites/${schema.siteId}/lists/${schema.listId}/items` +
      `?$select=id,eTag&$expand=fields($select=${fieldSelect})` +
      `&$filter=fields/SubscriptionID eq '${safeId}'&$top=1`,
    { Prefer: 'HonorNonIndexedQueriesWarningMayFailRandomly' }
  );

  const item = (data.value || [])[0];
  return item ? cleanMobilePushSubscriptionItem(item) : null;
}

function buildMobilePushSubscriptionFields(record, includeCreatedAt = false) {
  const fields = {
    Title: `Mobile Push ${String(record.subscriptionId || '').slice(-10)}`,
    SubscriptionID: record.subscriptionId,
    DriverRosterItemID: record.driverRosterItemId,
    TruckNumber: record.truckNumber,
    Endpoint: record.endpoint,
    P256dh: record.p256dh,
    Auth: record.auth,
    UserAgent: record.userAgent,
    Platform: record.platform,
    Active: true,
    LastSeenAt: record.lastSeenAt,
    DisabledAt: null,
    LastError: ''
  };

  if (includeCreatedAt) fields.CreatedAt = record.createdAt;
  return fields;
}

async function patchMobilePushSubscription(token, schema, existing, fields) {
  await graphPatch(
    token,
    `https://graph.microsoft.com/v1.0/sites/${schema.siteId}/lists/${schema.listId}` +
      `/items/${encodeURIComponent(existing.itemId)}/fields`,
    fields,
    { 'If-Match': existing.eTag || '*' }
  );

  return { ...existing, ...cleanMobilePushSubscriptionItem({ fields }), ...fields };
}

async function saveMobilePushSubscription(token, record, existing = null) {
  const schema = await getMobilePushSubscriptionSchema(token);

  if (existing) {
    await patchMobilePushSubscription(
      token,
      schema,
      existing,
      buildMobilePushSubscriptionFields(record, false)
    );
    return { ...existing, ...record };
  }

  try {
    const createdItem = await graphPost(
      token,
      `https://graph.microsoft.com/v1.0/sites/${schema.siteId}/lists/${schema.listId}/items`,
      { fields: buildMobilePushSubscriptionFields(record, true) }
    );
    const itemId = String(createdItem?.id || '').trim();

    if (!itemId) {
      throw createMobilePushError(
        'SharePoint did not confirm the Mobile Push subscription item ID.',
        502,
        'MOBILE_PUSH_CREATE_UNCONFIRMED'
      );
    }

    return { ...record, itemId, eTag: String(createdItem.eTag || '') };
  } catch (error) {
    if (error?.code === 'MOBILE_PUSH_CREATE_UNCONFIRMED') throw error;

    const raced = await getMobilePushSubscriptionById(token, record.subscriptionId).catch(() => null);
    if (!raced) {
      throw createMobilePushError(
        'The Mobile Push subscription could not be stored.',
        502,
        'MOBILE_PUSH_PERSIST_FAILED'
      );
    }

    if (raced.driverRosterItemId !== record.driverRosterItemId) {
      throw createMobilePushError(
        'This push subscription belongs to a different Mobile session.',
        403,
        'MOBILE_PUSH_SUBSCRIPTION_OWNERSHIP'
      );
    }

    await patchMobilePushSubscription(
      token,
      schema,
      raced,
      buildMobilePushSubscriptionFields(record, false)
    );
    return { ...raced, ...record };
  }
}

async function listActiveMobilePushSubscriptions(token, driverRosterItemId) {
  const schema = await getMobilePushSubscriptionSchema(token);
  const fieldSelect = getMobilePushSubscriptionFieldSelect();
  const safeDriverId = escapeODataString(driverRosterItemId);
  const filteredUrl = `https://graph.microsoft.com/v1.0/sites/${schema.siteId}/lists/${schema.listId}/items` +
    `?$select=id,eTag&$expand=fields($select=${fieldSelect})` +
    `&$filter=fields/DriverRosterItemID eq '${safeDriverId}'&$top=999`;
  let items;

  try {
    const data = await graphGet(token, filteredUrl, {
      Prefer: 'HonorNonIndexedQueriesWarningMayFailRandomly'
    });
    items = data.value || [];
  } catch {
    items = await getAllListItemsWithFields(token, schema.listId, fieldSelect);
  }

  return items
    .map(cleanMobilePushSubscriptionItem)
    .filter((subscription) => (
      subscription.driverRosterItemId === String(driverRosterItemId) &&
      subscription.active &&
      subscription.endpoint &&
      subscription.p256dh &&
      subscription.auth
    ));
}

async function updateMobilePushSubscriptionDelivery(token, subscription, patch) {
  const schema = await getMobilePushSubscriptionSchema(token);
  const fields = {};

  if (Object.prototype.hasOwnProperty.call(patch, 'active')) fields.Active = Boolean(patch.active);
  if (Object.prototype.hasOwnProperty.call(patch, 'disabledAt')) fields.DisabledAt = patch.disabledAt || null;
  if (Object.prototype.hasOwnProperty.call(patch, 'lastDeliveredAt')) fields.LastDeliveredAt = patch.lastDeliveredAt || null;
  if (Object.prototype.hasOwnProperty.call(patch, 'lastSeenAt')) fields.LastSeenAt = patch.lastSeenAt || null;
  if (Object.prototype.hasOwnProperty.call(patch, 'lastError')) fields.LastError = String(patch.lastError || '').slice(0, 500);

  if (Object.keys(fields).length === 0) return;

  await graphPatch(
    token,
    `https://graph.microsoft.com/v1.0/sites/${schema.siteId}/lists/${schema.listId}` +
      `/items/${encodeURIComponent(subscription.itemId)}/fields`,
    fields,
    { 'If-Match': subscription.eTag || '*' }
  );
}

async function updateMobileNotificationEventDelivery(token, itemId, patch) {
  const schema = await getMobileNotificationEventSchema(token);
  const current = await graphGet(
    token,
    `https://graph.microsoft.com/v1.0/sites/${schema.siteId}/lists/${schema.listId}` +
      `/items/${encodeURIComponent(itemId)}?$select=id,eTag&$expand=fields($select=DeliveryStatus,DeliveredAt)`
  );

  await graphPatch(
    token,
    `https://graph.microsoft.com/v1.0/sites/${schema.siteId}/lists/${schema.listId}` +
      `/items/${encodeURIComponent(itemId)}/fields`,
    {
      DeliveryStatus: patch.deliveryStatus,
      DeliveredAt: patch.deliveredAt || null
    },
    { 'If-Match': current.eTag || current['@odata.etag'] || '*' }
  );
}

function createGraphMobilePushRepository(token) {
  return {
    getSubscriptionById: (subscriptionId) => getMobilePushSubscriptionById(token, subscriptionId),
    saveSubscription: (record, existing) => saveMobilePushSubscription(token, record, existing),
    deactivateSubscription: (existing, patch) => updateMobilePushSubscriptionDelivery(token, existing, patch),
    listActiveSubscriptions: (driverRosterItemId) => listActiveMobilePushSubscriptions(token, driverRosterItemId),
    updateSubscriptionDelivery: (subscription, patch) => updateMobilePushSubscriptionDelivery(token, subscription, patch),
    updateEventDelivery: (itemId, patch) => updateMobileNotificationEventDelivery(token, itemId, patch)
  };
}

function getMobilePushPlatform(userAgent = '') {
  const normalized = String(userAgent || '').toLowerCase();
  if (/iphone|ipad|ipod/.test(normalized)) return 'iOS';
  if (normalized.includes('android')) return 'Android';
  if (normalized.includes('windows')) return 'Windows';
  if (normalized.includes('macintosh') || normalized.includes('mac os')) return 'macOS';
  if (normalized.includes('linux')) return 'Linux';
  return 'Web';
}

function sendConfiguredMobilePush(subscription, payload, event) {
  const topic = String(event?.eventId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(-32);

  return webpush.sendNotification(subscription, payload, {
    timeout: MOBILE_PUSH_SEND_TIMEOUT_MS,
    TTL: MOBILE_PUSH_TTL_SECONDS,
    urgency: 'high',
    ...(topic ? { topic } : {})
  });
}

function getGraphMobilePushService(token) {
  return createMobilePushService({
    repository: createGraphMobilePushRepository(token),
    sendNotification: mobilePushConfigured ? sendConfiguredMobilePush : null
  });
}

function createMobileNotificationError(message, statusCode = 500, code = '') {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (code) error.code = code;
  return error;
}

function getMobileNotificationEventConfig() {
  return {
    siteId: String(process.env.MOBILE_NOTIFICATION_EVENTS_SITE_ID || process.env.SITE_ID || '').trim(),
    listId: String(process.env.MOBILE_NOTIFICATION_EVENTS_LIST_ID || '').trim()
  };
}

function getMobileNotificationIngestSecret() {
  return String(process.env.MOBILE_NOTIFICATION_INGEST_SECRET || '').trim();
}

function mobileNotificationSecretsMatch(expected, supplied) {
  const expectedBuffer = Buffer.from(String(expected || ''), 'utf8');
  const suppliedBuffer = Buffer.from(String(supplied || ''), 'utf8');

  return (
    expectedBuffer.length > 0 &&
    expectedBuffer.length === suppliedBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)
  );
}

function requireMobileNotificationIngestAccess(req, res, next) {
  const expectedSecret = getMobileNotificationIngestSecret();

  if (!expectedSecret) {
    return res.status(500).json({
      success: false,
      error: 'Mobile notification change ingestion is not configured on the server.'
    });
  }

  const suppliedSecret = String(req.headers['x-kole-notification-secret'] || '').trim();
  if (!mobileNotificationSecretsMatch(expectedSecret, suppliedSecret)) {
    return res.status(401).json({
      success: false,
      error: 'Invalid or missing notification ingestion credentials.'
    });
  }

  next();
}

async function getMobileNotificationEventSchema(token, forceRefresh = false) {
  const { siteId, listId } = getMobileNotificationEventConfig();

  if (!siteId || !listId) {
    throw createMobileNotificationError(
      'Notification event persistence is not configured. Provision the approved SharePoint list and set MOBILE_NOTIFICATION_EVENTS_LIST_ID.',
      503,
      'MOBILE_NOTIFICATION_STORE_UNAVAILABLE'
    );
  }

  const now = Date.now();
  if (
    !forceRefresh &&
    cachedMobileNotificationSchema?.siteId === siteId &&
    cachedMobileNotificationSchema?.listId === listId &&
    now - cachedMobileNotificationSchemaAt < MOBILE_NOTIFICATION_SCHEMA_CACHE_MS
  ) {
    return cachedMobileNotificationSchema;
  }

  const data = await graphGet(
    token,
    `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${listId}/columns?$select=name,displayName,hidden,readOnly,indexed,enforceUniqueValues&$top=999`
  );
  const columnsByName = new Map(
    (data.value || [])
      .filter((column) => column?.name)
      .map((column) => [column.name, column])
  );
  const missing = MOBILE_NOTIFICATION_REQUIRED_COLUMNS.filter((name) => !columnsByName.has(name));
  const readOnly = MOBILE_NOTIFICATION_REQUIRED_COLUMNS.filter((name) => columnsByName.get(name)?.readOnly === true);

  if (missing.length > 0 || readOnly.length > 0) {
    const details = [
      missing.length ? `missing: ${missing.join(', ')}` : '',
      readOnly.length ? `read-only: ${readOnly.join(', ')}` : ''
    ].filter(Boolean).join('; ');

    throw createMobileNotificationError(
      `Notification Events list schema does not match the required contract (${details}).`,
      503,
      'MOBILE_NOTIFICATION_SCHEMA_MISMATCH'
    );
  }

  const notificationIdColumn = columnsByName.get('NotificationID');
  if (notificationIdColumn.indexed !== true || notificationIdColumn.enforceUniqueValues !== true) {
    throw createMobileNotificationError(
      'NotificationID must be indexed and enforce unique values before notification events can be persisted safely.',
      503,
      'MOBILE_NOTIFICATION_IDEMPOTENCY_NOT_ENFORCED'
    );
  }

  cachedMobileNotificationSchema = { siteId, listId };
  cachedMobileNotificationSchemaAt = now;
  return cachedMobileNotificationSchema;
}

async function findPersistedMobileNotificationEvent(token, schema, eventId) {
  const safeEventId = escapeODataString(eventId);
  const data = await graphGet(
    token,
    `https://graph.microsoft.com/v1.0/sites/${schema.siteId}/lists/${schema.listId}/items` +
      `?$select=id&$expand=fields($select=NotificationID,DriverRosterItemID,DeliveryStatus,DeliveredAt)` +
      `&$filter=fields/NotificationID eq '${safeEventId}'&$top=1`,
    { Prefer: 'HonorNonIndexedQueriesWarningMayFailRandomly' }
  );

  const item = (data.value || [])[0];
  if (!item) return null;

  return {
    itemId: String(item.id || ''),
    driverRosterItemId: String(item.fields?.DriverRosterItemID || '').trim(),
    deliveryStatus: String(item.fields?.DeliveryStatus || '').trim(),
    deliveredAt: item.fields?.DeliveredAt || null
  };
}

function buildMobileNotificationEventFields(event, target) {
  const storedEvent = {
    ...event,
    driverRosterItemId: target.driverRosterItemId,
    deliveryStatus: target.deliveryStatus
  };
  const titleReference = event.bidId || event.bolNumber || event.loadId;

  return {
    Title: `${event.eventType} ${titleReference}`.slice(0, 255),
    NotificationID: event.eventId,
    EventType: event.eventType,
    BidID: event.bidId,
    LoadID: event.loadId,
    BOLNumber: event.bolNumber,
    TruckNumber: event.truckNumber,
    PreviousTruckNumber: event.previousTruckNumber,
    DriverRosterItemID: target.driverRosterItemId,
    ChangedFields: JSON.stringify(event.changedFields),
    CreatedAt: event.createdAt,
    DeliveryStatus: target.deliveryStatus,
    SourceListID: event.sourceListId,
    SourceItemID: event.sourceItemId,
    SourceModified: event.sourceModified,
    SourceVersion: event.sourceVersion,
    Status: event.status,
    PreviousStatus: event.previousStatus,
    Origin: event.origin,
    Destination: event.destination,
    PickupDate: event.pickupDate,
    PickupTime: event.pickupTime,
    DeliveryDate: event.deliveryDate,
    DeliveryTime: event.deliveryTime,
    EventPayload: JSON.stringify(storedEvent)
  };
}

async function persistMobileNotificationEvent(token, event, target) {
  const schema = await getMobileNotificationEventSchema(token);
  const existing = await findPersistedMobileNotificationEvent(token, schema, event.eventId);

  if (existing) {
    return {
      itemId: existing.itemId,
      created: false,
      idempotentReplay: true,
      driverRosterItemId: existing.driverRosterItemId,
      deliveryStatus: existing.deliveryStatus,
      deliveredAt: existing.deliveredAt
    };
  }

  let createdItem;

  try {
    createdItem = await graphPost(
      token,
      `https://graph.microsoft.com/v1.0/sites/${schema.siteId}/lists/${schema.listId}/items`,
      { fields: buildMobileNotificationEventFields(event, target) }
    );
  } catch {
    const duplicate = await findPersistedMobileNotificationEvent(token, schema, event.eventId).catch(() => null);
    if (duplicate) {
      return {
        itemId: duplicate.itemId,
        created: false,
        idempotentReplay: true,
        driverRosterItemId: duplicate.driverRosterItemId,
        deliveryStatus: duplicate.deliveryStatus,
        deliveredAt: duplicate.deliveredAt
      };
    }

    throw createMobileNotificationError(
      'The notification event could not be stored. Retrying the same source change is safe.',
      502,
      'MOBILE_NOTIFICATION_PERSIST_FAILED'
    );
  }

  const itemId = String(createdItem?.id || '').trim();
  if (!itemId) {
    throw createMobileNotificationError(
      'SharePoint did not confirm the notification event item ID. Retry the same source change before processing newer changes.',
      502,
      'MOBILE_NOTIFICATION_CREATE_UNCONFIRMED'
    );
  }

  return {
    itemId,
    created: true,
    idempotentReplay: false,
    driverRosterItemId: target.driverRosterItemId,
    deliveryStatus: target.deliveryStatus,
    deliveredAt: null
  };
}

async function resolveMobileNotificationTargets(token, events) {
  let rosterItems;

  try {
    rosterItems = await getDriverRosterItems(token);
  } catch {
    return events.map(() => ({
      driverRosterItemId: '',
      deliveryStatus: 'TargetLookupPending',
      targetMatched: false
    }));
  }

  return events.map((event) => {
    const driver = findActiveMobileDriverForTruck(rosterItems, event.truckNumber);

    return driver
      ? {
        driverRosterItemId: String(driver.id || ''),
        deliveryStatus: 'Pending',
        targetMatched: true
      }
      : {
        driverRosterItemId: '',
        deliveryStatus: 'NoActiveDriver',
        targetMatched: false
      };
  });
}

async function recordBidListingNotificationChange(token, input) {
  const currentList = input.currentList;
  if (!currentList?.listId) {
    throw createMobileNotificationError('Bid Listing was not found.', 404, 'MOBILE_NOTIFICATION_LIST_NOT_FOUND');
  }

  const currentItem = input.currentItem || {};
  const events = createBidListingNotificationEvents({
    previousItem: input.previousItem || null,
    currentItem,
    sourceListId: currentList.listId,
    sourceItemId: String(input.sourceItemId || currentItem.id || '').trim(),
    sourceModified: String(input.sourceModified || currentItem.lastModifiedDateTime || '').trim(),
    sourceVersion: String(input.sourceVersion || currentItem.sourceVersion || '').trim(),
    registrationWindowActive: input.registrationWindowActive === true
  });

  if (events.length === 0) {
    return { events: [], createdCount: 0, idempotentCount: 0 };
  }

  if (events.some((event) => event.proximityNoticeKey)) {
    // Finish any older coalesced read, then refresh before push wakes Mobile Home.
    await inFlightRequests.get(`dashboard-bid-source:${currentList.listId}`);
    await getDashboardBidSource(token, currentList, { forceRefresh: true, waitForRefresh: true });
  }

  const targets = await resolveMobileNotificationTargets(token, events);
  const persistedEvents = [];

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    const target = targets[index];
    const persistence = await persistMobileNotificationEvent(token, event, target);
    const driverRosterItemId = persistence.driverRosterItemId || target.driverRosterItemId;
    const initialDeliveryStatus = persistence.deliveryStatus || target.deliveryStatus;
    let deliveryResult = {
      attempted: false,
      deliveryStatus: initialDeliveryStatus
    };

    if (initialDeliveryStatus === MOBILE_PUSH_DELIVERY_STATUSES.PENDING) {
      try {
        deliveryResult = await getGraphMobilePushService(token).deliverEvent({
          ...event,
          itemId: persistence.itemId,
          driverRosterItemId,
          deliveryStatus: initialDeliveryStatus
        });
      } catch {
        console.warn('A persisted Mobile notification event could not complete its push delivery attempt.');
        deliveryResult = {
          attempted: false,
          deliveryStatus: MOBILE_PUSH_DELIVERY_STATUSES.PENDING,
          warning: 'Push delivery did not complete; the durable event remains pending.'
        };
      }
    }

    persistedEvents.push({
      ...event,
      ...target,
      driverRosterItemId,
      persistedItemId: persistence.itemId,
      idempotentReplay: persistence.idempotentReplay,
      deliveryStatus: deliveryResult.deliveryStatus,
      deliveryAttempted: deliveryResult.attempted === true,
      deliveredCount: Number(deliveryResult.deliveredCount || 0),
      failedCount: Number(deliveryResult.failedCount || 0),
      deliveryWarning: deliveryResult.warning || ''
    });
  }

  return {
    events: persistedEvents,
    createdCount: persistedEvents.filter((event) => !event.idempotentReplay).length,
    idempotentCount: persistedEvents.filter((event) => event.idempotentReplay).length
  };
}

function getMobileNotificationBidFieldSelect() {
  return Array.from(new Set([
    'ProximityNoticeKey',
    'Processed',
    'FinalSettleSent',
    'BOLNumber_x0028_Won_x0029_',
    'BidID',
    'Status',
    'Truck_x0020_Number',
    ...DRIVER_IMPACTING_FIELDS
  ])).join(',');
}

function compareSharePointVersionIdsDescending(a, b) {
  const aParts = String(a?.id || '').split('.').map((value) => Number(value) || 0);
  const bParts = String(b?.id || '').split('.').map((value) => Number(value) || 0);
  const length = Math.max(aParts.length, bParts.length);

  for (let index = 0; index < length; index += 1) {
    const difference = (bParts[index] || 0) - (aParts[index] || 0);
    if (difference !== 0) return difference;
  }

  return 0;
}

function sharePointModifiedValuesMatch(a, b) {
  const aTime = Date.parse(a || '');
  const bTime = Date.parse(b || '');
  if (!Number.isFinite(aTime) || !Number.isFinite(bTime)) return false;
  return Math.abs(aTime - bTime) < 1000;
}

function getBidListingNotificationField(item, fieldName) {
  const fields = item?.fields && typeof item.fields === 'object' ? item.fields : {};
  return String(fields[fieldName] ?? '').trim();
}

async function isBidListingRegistrationWindowActive(
  token,
  currentList,
  itemId,
  versions,
  observedItem,
  previousItem,
  previousVersion
) {
  const currentBolNumber = getBidListingNotificationField(
    observedItem,
    'BOLNumber_x0028_Won_x0029_'
  );
  const previousBolNumber = getBidListingNotificationField(
    previousItem,
    'BOLNumber_x0028_Won_x0029_'
  );
  const currentStatus = getBidListingNotificationField(observedItem, 'Status').toUpperCase();
  const previousStatus = getBidListingNotificationField(previousItem, 'Status').toUpperCase();
  const currentTruck = getBidListingNotificationField(observedItem, 'Truck_x0020_Number').toUpperCase();
  const previousTruck = getBidListingNotificationField(previousItem, 'Truck_x0020_Number').toUpperCase();

  if (
    !currentBolNumber ||
    currentStatus !== 'WON' ||
    previousStatus !== 'WON' ||
    !currentTruck ||
    currentTruck !== previousTruck
  ) {
    return false;
  }

  if (!previousBolNumber) return true;

  const observedAt = Date.parse(observedItem?.lastModifiedDateTime || '');
  const previousVersionIndex = versions.findIndex((version) => (
    String(version.id || '') === String(previousVersion?.id || '')
  ));

  if (!Number.isFinite(observedAt) || previousVersionIndex < 0) return false;

  const maximumIndex = Math.min(
    versions.length,
    previousVersionIndex + 1 + MOBILE_NOTIFICATION_REGISTRATION_MAX_VERSIONS
  );

  for (let index = previousVersionIndex + 1; index < maximumIndex; index += 1) {
    const candidateVersion = versions[index];
    const candidateAt = Date.parse(candidateVersion.lastModifiedDateTime || '');

    if (
      !Number.isFinite(candidateAt) ||
      observedAt - candidateAt > MOBILE_NOTIFICATION_REGISTRATION_WINDOW_MS
    ) {
      break;
    }

    const candidateItem = await getBidListingVersionItem(
      token,
      currentList,
      itemId,
      candidateVersion.id
    );
    const candidateBolNumber = getBidListingNotificationField(
      candidateItem,
      'BOLNumber_x0028_Won_x0029_'
    );

    if (!candidateBolNumber) return true;
    if (candidateBolNumber !== currentBolNumber) return false;
  }

  return false;
}

async function getBidListingVersionItem(token, currentList, itemId, versionId) {
  const version = await graphGet(
    token,
    `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${currentList.listId}` +
      `/items/${encodeURIComponent(itemId)}/versions/${encodeURIComponent(versionId)}?$expand=fields`
  );

  return {
    ...version,
    id: String(itemId),
    sourceVersion: String(version.id || versionId)
  };
}

async function getBidListingVersionsForNotification(token, currentList, itemId, options = {}) {
  const requestedModified = String(options.sourceModified || '').trim();
  const requestedVersion = String(options.sourceVersion || '').trim();
  let url = `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${currentList.listId}` +
    `/items/${encodeURIComponent(itemId)}/versions?$select=id,lastModifiedDateTime&$top=50`;
  const versions = [];

  while (url && versions.length < 1000) {
    const data = await graphGet(token, url);
    versions.push(...(data.value || []));
    url = data['@odata.nextLink'] || null;

    const sorted = versions.slice().sort(compareSharePointVersionIdsDescending);
    const targetIndex = requestedVersion
      ? sorted.findIndex((version) => String(version.id || '') === requestedVersion)
      : requestedModified
        ? sorted.findIndex((version) => sharePointModifiedValuesMatch(version.lastModifiedDateTime, requestedModified))
        : 0;

    if (targetIndex >= 0 && (targetIndex < sorted.length - 1 || !url)) break;
    if (!requestedVersion && !requestedModified) break;
  }

  return versions.sort(compareSharePointVersionIdsDescending);
}

async function getBidListingNotificationChangeContext(token, currentList, itemId, options = {}) {
  const fieldSelect = getMobileNotificationBidFieldSelect();
  const itemUrl = `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${currentList.listId}` +
    `/items/${encodeURIComponent(itemId)}?$select=id,createdDateTime,lastModifiedDateTime,eTag&$expand=fields($select=${fieldSelect})`;
  const currentItem = await graphGet(token, itemUrl);
  const requestedModified = String(options.sourceModified || '').trim();
  const requestedVersion = String(options.sourceVersion || '').trim();
  let versions = [];

  try {
    versions = await getBidListingVersionsForNotification(token, currentList, itemId, {
      sourceModified: requestedModified && !sharePointModifiedValuesMatch(requestedModified, currentItem.lastModifiedDateTime)
        ? requestedModified
        : '',
      sourceVersion: requestedVersion
    });
  } catch {
    versions = [];
  }

  let observedItem = currentItem;
  let observedVersion = null;

  if (requestedVersion) {
    observedVersion = versions.find((version) => String(version.id || '') === requestedVersion) || null;
    if (!observedVersion) {
      if (requestedModified && sharePointModifiedValuesMatch(requestedModified, currentItem.lastModifiedDateTime)) {
        observedVersion = {
          id: requestedVersion,
          lastModifiedDateTime: currentItem.lastModifiedDateTime
        };
      } else {
        throw createMobileNotificationError(
          'The requested Bid Listing version is no longer available. Confirm item version history and retry this change.',
          409,
          'MOBILE_NOTIFICATION_VERSION_NOT_FOUND'
        );
      }
    }

    if (
      requestedModified &&
      !sharePointModifiedValuesMatch(requestedModified, observedVersion.lastModifiedDateTime)
    ) {
      throw createMobileNotificationError(
        'sourceModified and sourceVersion refer to different Bid Listing changes.',
        409,
        'MOBILE_NOTIFICATION_SOURCE_MISMATCH'
      );
    }

    if (!sharePointModifiedValuesMatch(observedVersion.lastModifiedDateTime, currentItem.lastModifiedDateTime)) {
      observedItem = await getBidListingVersionItem(token, currentList, itemId, requestedVersion);
    }
  } else if (requestedModified && !sharePointModifiedValuesMatch(requestedModified, currentItem.lastModifiedDateTime)) {
    observedVersion = versions.find((version) => (
      sharePointModifiedValuesMatch(version.lastModifiedDateTime, requestedModified)
    )) || null;

    if (!observedVersion) {
      throw createMobileNotificationError(
        'The requested Bid Listing modification is no longer available in version history.',
        409,
        'MOBILE_NOTIFICATION_MODIFICATION_NOT_FOUND'
      );
    }

    observedItem = await getBidListingVersionItem(token, currentList, itemId, observedVersion.id);
  } else {
    observedVersion = versions.find((version) => (
      sharePointModifiedValuesMatch(version.lastModifiedDateTime, currentItem.lastModifiedDateTime)
    )) || null;
  }

  const observedIndex = observedVersion
    ? versions.findIndex((version) => String(version.id || '') === String(observedVersion.id || ''))
    : -1;
  const previousVersion = observedIndex >= 0
    ? versions[observedIndex + 1] || null
    : versions.find((version) => (
      Date.parse(version.lastModifiedDateTime || '') < Date.parse(observedItem.lastModifiedDateTime || '')
    )) || null;
  let previousItem = null;

  if (previousVersion) {
    previousItem = await getBidListingVersionItem(token, currentList, itemId, previousVersion.id);
  } else {
    const observedVersionNumber = Number.parseFloat(String(observedVersion?.id || requestedVersion || ''));
    const createdAt = Date.parse(currentItem.createdDateTime || '');
    const observedAt = Date.parse(observedItem.lastModifiedDateTime || '');
    const appearsNew = (
      observedVersionNumber === 1 ||
      (Number.isFinite(createdAt) && Number.isFinite(observedAt) && Math.abs(createdAt - observedAt) < 2000)
    );

    if (!appearsNew) {
      throw createMobileNotificationError(
        'Bid Listing version history is required to compare this change with its previous values.',
        409,
        'MOBILE_NOTIFICATION_VERSION_HISTORY_REQUIRED'
      );
    }
  }

  const registrationWindowActive = await isBidListingRegistrationWindowActive(
    token,
    currentList,
    itemId,
    versions,
    observedItem,
    previousItem,
    previousVersion
  ).catch(() => false);

  return {
    previousItem,
    currentItem: observedItem,
    sourceItemId: String(itemId),
    sourceModified: String(observedItem.lastModifiedDateTime || requestedModified || '').trim(),
    sourceVersion: String(observedVersion?.id || requestedVersion || observedItem.sourceVersion || '').trim(),
    registrationWindowActive
  };
}

app.post('/mobile/notification-events/bid-listing-change', requireMobileNotificationIngestAccess, async (req, res) => {
  try {
    const itemId = String(req.body?.itemId || '').trim();
    const sourceModified = String(req.body?.sourceModified || '').trim();
    const sourceVersion = String(req.body?.sourceVersion || '').trim();

    if (!/^\d{1,12}$/.test(itemId)) {
      return res.status(400).json({ success: false, error: 'A valid Bid Listing item ID is required.' });
    }

    if (sourceModified && !Number.isFinite(Date.parse(sourceModified))) {
      return res.status(400).json({ success: false, error: 'sourceModified must be a valid timestamp.' });
    }

    if (sourceVersion && !/^\d+(?:\.\d+)?$/.test(sourceVersion)) {
      return res.status(400).json({ success: false, error: 'sourceVersion must be a valid SharePoint version.' });
    }

    const token = await getGraphToken();
    const currentList = await getCurrentBidListingSource(token);
    if (!currentList) {
      return res.status(404).json({ success: false, error: 'Bid Listing was not found.' });
    }

    const change = await getBidListingNotificationChangeContext(token, currentList, itemId, {
      sourceModified,
      sourceVersion
    });
    const result = await recordBidListingNotificationChange(token, {
      currentList,
      ...change
    });

    const events = result.events.map((event) => ({
      eventId: event.eventId,
      eventType: event.eventType,
      loadId: event.loadId,
      bidId: event.bidId,
      truckNumber: event.truckNumber,
      previousTruckNumber: event.previousTruckNumber,
      changedFields: event.changedFields,
      targetMatched: event.targetMatched,
      deliveryStatus: event.deliveryStatus,
      deliveryAttempted: event.deliveryAttempted,
      deliveredCount: event.deliveredCount,
      failedCount: event.failedCount,
      idempotentReplay: event.idempotentReplay
    }));

    res.status(result.createdCount > 0 ? 201 : 200).json({
      success: true,
      sourceItemId: itemId,
      sourceModified: change.sourceModified,
      sourceVersion: change.sourceVersion,
      createdCount: result.createdCount,
      idempotentCount: result.idempotentCount,
      events
    });
  } catch (error) {
    console.error('Mobile notification change ingestion failed.');
    const isExpected = Boolean(error?.statusCode && error?.code);

    res.status(isExpected ? error.statusCode : 502).json({
      success: false,
      code: isExpected ? error.code : 'MOBILE_NOTIFICATION_PROCESSING_FAILED',
      error: isExpected
        ? error.message
        : 'Unable to process this Bid Listing notification change. Retrying the same change is safe.'
    });
  }
});
// ============================================================
// KOLE CONNECT MOBILE - DRIVER AUTHENTICATION
// ============================================================

const MOBILE_SESSION_EXPIRES_IN = '30d';
const MOBILE_UPLOAD_MAX_FILE_SIZE = 20 * 1024 * 1024;
const MOBILE_UPLOAD_MAX_FILES = 10;
const MOBILE_UPLOAD_HEADER_BYTES = 32;
const MOBILE_UPLOAD_MAX_ACTIVE_FILE_BUFFERS = 1;
const MOBILE_UPLOAD_TYPES = new Set(['pickup', 'delivery']);
const MOBILE_UPLOAD_EXTENSIONS_BY_TYPE = new Map([
  ['image/jpeg', ['.jpg', '.jpeg']],
  ['image/png', ['.png']],
  ['image/heic', ['.heic']],
  ['image/heif', ['.heif', '.heic']],
  ['application/pdf', ['.pdf']]
]);
const MOBILE_UPLOAD_GENERIC_MIME_TYPES = new Set(['', 'application/octet-stream']);
const MOBILE_UPLOAD_HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1']);
const CHECK_IN_TIMES_FIELD_DEFINITIONS = Object.freeze({
  bol: Object.freeze({ label: 'BOL', aliases: Object.freeze(['BOL', 'Title']) }),
  loadId: Object.freeze({ label: 'Load ID', aliases: Object.freeze(['Load ID']) }),
  truck: Object.freeze({ label: 'Truck', aliases: Object.freeze(['Truck']) }),
  operator: Object.freeze({ label: 'Operator', aliases: Object.freeze(['Operator']) }),
  stop: Object.freeze({ label: 'Stop', aliases: Object.freeze(['Stop']) }),
  stopSequence: Object.freeze({ label: 'Stop Sequence', aliases: Object.freeze(['Stop Sequence']) }),
  action: Object.freeze({ label: 'Action', aliases: Object.freeze(['Action']) }),
  time: Object.freeze({ label: 'Time', aliases: Object.freeze(['Time']) }),
  latitude: Object.freeze({ label: 'Latitude', aliases: Object.freeze(['Latitude']) }),
  longitude: Object.freeze({ label: 'Longitude', aliases: Object.freeze(['Longitude']) }),
  accuracy: Object.freeze({
    label: 'Accuracy',
    aliases: Object.freeze(['Accuracy', 'GPS Accuracy in Meters'])
  }),
  locationStatus: Object.freeze({ label: 'Location Status', aliases: Object.freeze(['Location Status']) }),
  entrySource: Object.freeze({ label: 'Entry Source', aliases: Object.freeze(['EntrySource']) }),
  earlyArrival: Object.freeze({ label: 'Early Arrival', aliases: Object.freeze(['EarlyArrival', 'Early Arrival']), optional: true })
});
let mobileUploadActiveFileBuffers = 0;
const mobileUploadFileBufferWaiters = [];
let loadPaperworkUploadParser = null;

async function getCheckInTimesListId(token, forceRefresh = false) {
  const configured = String(process.env.CHECK_IN_TIMES_LIST_ID || '').trim();
  if (configured) return configured;

  const now = Date.now();
  if (
    !forceRefresh &&
    cachedCheckInTimesListIdAt &&
    now - cachedCheckInTimesListIdAt < BID_LIST_CACHE_MS
  ) {
    return cachedCheckInTimesListId;
  }

  let url = `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists?$select=id,displayName,list&$top=999`;
  let matchedListId = '';

  while (url && !matchedListId) {
    const data = await graphGet(token, url);
    const matched = (data.value || []).find((list) => (
      list?.list?.hidden !== true &&
      String(list.displayName || '').trim() === DEFAULT_CHECK_IN_TIMES_LIST_NAME
    ));

    matchedListId = String(matched?.id || '').trim();
    url = data['@odata.nextLink'] || null;
  }

  cachedCheckInTimesListId = matchedListId;
  cachedCheckInTimesListIdAt = now;
  return cachedCheckInTimesListId;
}

function getCheckInTimesColumnByAliases(columnsByAlias, aliases = []) {
  for (const alias of aliases) {
    const column = columnsByAlias.get(normalizeGraphName(alias));
    if (column) return column;
  }

  return null;
}

async function getCheckInTimesSchema(token, forceRefresh = false) {
  const siteId = String(process.env.SITE_ID || '').trim();
  const listId = await getCheckInTimesListId(token, forceRefresh);

  if (!siteId || !listId) {
    throw createMobileCheckinError(
      `${DEFAULT_CHECK_IN_TIMES_LIST_NAME} was not found. Set CHECK_IN_TIMES_LIST_ID or confirm the exact list display name.`,
      503,
      'CHECK_IN_TIMES_LIST_UNAVAILABLE'
    );
  }

  const now = Date.now();
  if (
    !forceRefresh &&
    cachedCheckInTimesSchema?.siteId === siteId &&
    cachedCheckInTimesSchema?.listId === listId &&
    now - cachedCheckInTimesSchemaAt < BID_LIST_CACHE_MS
  ) {
    return cachedCheckInTimesSchema;
  }

  const data = await graphGet(
    token,
    `https://graph.microsoft.com/v1.0/sites/${siteId}/lists/${encodeURIComponent(listId)}/columns` +
      '?$select=name,displayName,hidden,readOnly,text,number,choice,dateTime,boolean&$top=999'
  );
  const columnsByAlias = new Map();

  (data.value || [])
    .filter((column) => column?.hidden !== true && column?.name)
    .forEach((column) => {
      [column.name, column.displayName]
        .filter(Boolean)
        .forEach((name) => {
          const key = normalizeGraphName(name);
          if (!columnsByAlias.has(key)) columnsByAlias.set(key, column);
        });
    });

  const columns = {};
  const missing = [];
  const readOnly = [];

  Object.entries(CHECK_IN_TIMES_FIELD_DEFINITIONS).forEach(([key, definition]) => {
    const column = getCheckInTimesColumnByAliases(columnsByAlias, definition.aliases);

    // A missing or incompatible override column must not disable ordinary check-ins.
    if (definition.optional && (!column || column.readOnly === true || !column.boolean)) return;

    if (!column) {
      missing.push(definition.label);
      return;
    }
    if (column.readOnly === true) {
      readOnly.push(definition.label);
      return;
    }

    columns[key] = column;
  });

  if (missing.length || readOnly.length) {
    const details = [
      missing.length ? `missing: ${missing.join(', ')}` : '',
      readOnly.length ? `read-only: ${readOnly.join(', ')}` : ''
    ].filter(Boolean).join('; ');

    throw createMobileCheckinError(
      `${DEFAULT_CHECK_IN_TIMES_LIST_NAME} columns do not match the required contract (${details}).`,
      503,
      'CHECK_IN_TIMES_SCHEMA_MISMATCH'
    );
  }

  cachedCheckInTimesSchema = {
    siteId,
    listId,
    columns,
    fieldNames: Object.fromEntries(
      Object.entries(columns).map(([key, column]) => [key, column.name])
    )
  };
  cachedCheckInTimesSchemaAt = now;
  return cachedCheckInTimesSchema;
}

function getCheckInTimesFieldSelect(schema) {
  return [...new Set(Object.values(schema.fieldNames))].join(',');
}

function getCheckInTimesLoadFilter(schema, loadId) {
  const loadIdColumn = schema.columns.loadId;
  const isNumberColumn = loadIdColumn.number !== undefined && loadIdColumn.number !== null;

  return isNumberColumn
    ? String(Number(loadId))
    : `'${escapeODataString(loadId)}'`;
}

async function getFilteredCheckInTimesItems(token, schema, loadId) {
  const fieldSelect = getCheckInTimesFieldSelect(schema);
  const loadFilter = getCheckInTimesLoadFilter(schema, loadId);
  let url =
    `https://graph.microsoft.com/v1.0/sites/${schema.siteId}/lists/${encodeURIComponent(schema.listId)}/items` +
    `?$select=id&$expand=fields($select=${fieldSelect})` +
    `&$filter=fields/${schema.fieldNames.loadId} eq ${loadFilter}&$top=999`;
  const items = [];

  while (url) {
    const data = await graphGet(token, url, {
      Prefer: 'HonorNonIndexedQueriesWarningMayFailRandomly'
    });
    items.push(...(data.value || []));
    url = data['@odata.nextLink'] || null;
  }

  return items;
}

async function getCheckInTimesEventsForLoad(token, loadId) {
  const schema = await getCheckInTimesSchema(token);
  let items;

  try {
    items = await getFilteredCheckInTimesItems(token, schema, loadId);
  } catch {
    console.warn('Check In Times filtered lookup failed; retrying with a bounded-field list scan.');
    const fallback = await getAllListItemsWithFieldsResilient(
      token,
      schema.listId,
      getCheckInTimesFieldSelect(schema)
    );
    items = fallback.items;
  }

  return items
    .map((item) => cleanMobileStopEventItem(item, schema.fieldNames))
    .filter((event) => event.loadId === String(loadId))
    .sort((left, right) => {
      const timeDifference = (Date.parse(left.time || '') || 0) - (Date.parse(right.time || '') || 0);
      if (timeDifference !== 0) return timeDifference;
      return String(left.id).localeCompare(String(right.id), undefined, { numeric: true });
    });
}

function buildOfficeCheckInSummary(events = [], available = true) {
  const validEvents = events.filter((event) => Number.isFinite(Date.parse(event.time || '')));
  const summarizeStop = (stop) => {
    // Scheduled office cards represent stop 1. Preserve Mobile's canonical
    // earliest In/Out resolution and idempotent one-event-per-action semantics.
    const state = deriveMobileStopState(validEvents, stop, 1);
    return {
      arrivedAt: state.arrivedEvent ? new Date(state.arrivedEvent.time).toISOString() : null,
      departedAt: state.departedEvent ? new Date(state.departedEvent.time).toISOString() : null
    };
  };
  return { available, pickup: summarizeStop('Pickup'), delivery: summarizeStop('Delivery') };
}

async function hydrateOfficeCheckInSummaries(token, records, sourceList) {
  for (const record of records) record.checkInSummary = buildOfficeCheckInSummary([], false);
  // SharePoint item IDs are only unique within a list; archives must never join.
  if (sourceList?.label !== 'Bid Listing') return;
  const eligible = records.filter((record) => (
    record.SourceListId === sourceList.listId && /^\d{1,12}$/.test(String(record.id))
  ));
  if (!eligible.length) return;
  const byRecordId = new Map(eligible.map((record) => [String(record.id), []]));
  const byBol = new Map(eligible
    .filter((record) => normalizeBolKey(record.BOL))
    .map((record) => [normalizeBolKey(record.BOL), String(record.id)]));
  const resolveRecordId = (event) => {
    const bol = normalizeBolKey(event.bol);
    // A present BOL is authoritative, even when unmatched. Only blank BOLs
    // may fall back to the internal item ID (including for manual punches).
    return bol ? byBol.get(bol) : byRecordId.has(event.loadId) ? event.loadId : undefined;
  };
  try {
    const schema = await getCheckInTimesSchema(token);
    // Office details also need this BOL-visible read: Mobile's Load ID query
    // cannot find manual punches with missing or mistyped Load IDs.
    // One paginated list read, never one Graph request per dashboard row.
    const result = await getAllListItemsWithFieldsResilient(
      token, schema.listId, getCheckInTimesFieldSelect(schema), {
        mapItem: (item) => {
          const event = cleanMobileStopEventItem(item, schema.fieldNames);
          return resolveRecordId(event) ? event : null;
        }
      }
    );
    for (const event of result.items) {
      if (!event) continue;
      const recordId = resolveRecordId(event);
      if (recordId) byRecordId.get(recordId).push(event);
    }
    for (const record of eligible) {
      record.checkInSummary = buildOfficeCheckInSummary(byRecordId.get(String(record.id)));
    }
  } catch {
    console.warn('Office check-in status unavailable; orders will continue without check-in times.');
  }
}

function getCheckInTimesWriteValue(column, value) {
  if (value === null || value === undefined || value === '') return null;

  if (column?.boolean) return value === true;

  if (column?.number !== undefined && column?.number !== null) {
    const numericValue = Number(value);
    return Number.isFinite(numericValue) ? numericValue : null;
  }

  return String(value);
}

function buildCheckInTimesFields(schema, event) {
  const earlyArrivalColumn = schema.columns.earlyArrival;
  if (event.earlyArrival === true && (!earlyArrivalColumn?.boolean || earlyArrivalColumn.readOnly === true)) {
    throw createMobileCheckinError(
      'Early check-in is temporarily unavailable. Please contact dispatch.',
      503,
      'EARLY_ARRIVAL_UNAVAILABLE'
    );
  }
  const fields = {};
  const values = {
    bol: event.bol,
    loadId: event.loadId,
    truck: event.truck,
    operator: event.operator,
    stop: event.stop,
    stopSequence: event.stopSequence,
    action: event.action,
    time: event.time,
    latitude: event.latitude,
    longitude: event.longitude,
    accuracy: event.accuracy,
    locationStatus: event.locationStatus,
    entrySource: event.entrySource || 'Driver',
    earlyArrival: event.earlyArrival === true
  };

  Object.entries(values).forEach(([key, value]) => {
    if (!schema.fieldNames[key]) return;
    const storedValue = getCheckInTimesWriteValue(schema.columns[key], value);
    if (storedValue !== null) fields[schema.fieldNames[key]] = storedValue;
  });

  return fields;
}

async function createCheckInTimesEvent(token, event) {
  const schema = await getCheckInTimesSchema(token);
  const created = await graphPost(
    token,
    `https://graph.microsoft.com/v1.0/sites/${schema.siteId}/lists/${encodeURIComponent(schema.listId)}/items`,
    { fields: buildCheckInTimesFields(schema, event) }
  );

  if (!created?.fields) {
    return { ...event, id: String(created?.id || '') };
  }

  return cleanMobileStopEventItem(created, schema.fieldNames);
}

// Retain attempted writes, including uncertain Graph outcomes, for this process.
// Never evict an uncertain result to make room for another write.
const manualCheckInWrites = new Set();
const MANUAL_CHECK_IN_WRITE_LIMIT = 10000;

function parseManualCheckInTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const [year, month, day, hour, minute] = value.split(/[-T:]/).map(Number);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 ||
      day > getDaysInMonth(year, month) || hour > 23 || minute > 59) return null;
  const wallTime = Date.UTC(year, month - 1, day, hour, minute);
  // Check both Eastern offsets against the existing zoned formatter. Reject
  // nonexistent spring times and ambiguous fall times instead of guessing.
  const matches = [4, 5].map((offset) => new Date(wallTime + offset * 3600000)).filter((date) => {
    const parts = getEasternParts(date);
    return parts.year === year && parts.month === month && parts.day === day &&
      parts.hour % 24 === hour && parts.minute === minute;
  });
  return matches.length === 1 ? matches[0].toISOString() : null;
}

app.post('/check-in-times/manual', requireLookupAccess, async (req, res) => {
  let writeKey = '';
  let writeAttempted = false;
  try {
    const { loadId, sourceListId, stop, action, time } = req.body || {};
    const timestamp = parseManualCheckInTime(time);
    if (typeof loadId !== 'string' || !/^[1-9]\d{0,11}$/.test(loadId) ||
        typeof sourceListId !== 'string' || !sourceListId ||
        !['Pickup', 'Delivery'].includes(stop) || !['In', 'Out'].includes(action)) {
      return res.status(400).json({ success: false, error: 'Choose a current order and a valid Pickup or Delivery IN/OUT stamp.' });
    }
    if (!timestamp) {
      return res.status(400).json({ success: false, error: 'Enter a valid Eastern date and time. Times skipped or repeated during daylight saving changes cannot be used.' });
    }
    const token = await getGraphToken();
    const lists = await getSearchableBidLists(token);
    const currentList = lists.find((list) => list.label === 'Bid Listing');
    if (!currentList || sourceListId !== currentList.listId) {
      return res.status(400).json({ success: false, error: 'Manual stamps are only available for the current Bid Listing.' });
    }
    const key = `${currentList.listId}:${loadId}:${stop}:${action}`;
    if (manualCheckInWrites.has(key)) {
      return res.status(409).json({ success: false, error: 'This stamp has already been submitted. Refresh the order and verify Check In Times before trying again.' });
    }
    if (manualCheckInWrites.size >= MANUAL_CHECK_IN_WRITE_LIMIT) {
      return res.status(503).json({ success: false, error: 'Manual stamps are temporarily unavailable. Contact support.' });
    }
    manualCheckInWrites.add(key);
    writeKey = key;
    const item = await graphGet(token,
      `https://graph.microsoft.com/v1.0/sites/${process.env.SITE_ID}/lists/${encodeURIComponent(currentList.listId)}/items/${encodeURIComponent(loadId)}?$expand=fields`);
    if (isOrderEditSettled(item.fields || {})) {
      return res.status(423).json({ success: false, error: 'Final-settled orders are read-only.' });
    }
    const record = buildRecordResponse(item, currentList);
    await hydrateOfficeCheckInSummaries(token, [record], currentList);
    if (!record.checkInSummary?.available) {
      return res.status(503).json({ success: false, error: 'Check In Times is unavailable. No stamp was created.' });
    }
    const existing = record.checkInSummary[stop.toLowerCase()];
    if (existing[action === 'In' ? 'arrivedAt' : 'departedAt']) {
      return res.status(409).json({ success: false, error: 'That stamp already exists. Refresh the order to see it.' });
    }
    writeAttempted = true;
    await createCheckInTimesEvent(token, {
      loadId, bol: record.BOL, truck: record.Truck, operator: record.Driver,
      stop, stopSequence: 1, action, time: timestamp, entrySource: 'Dispatch'
    });
    return res.json({ success: true });
  } catch {
    return res.status(503).json({ success: false, error: writeAttempted
      ? 'The stamp could not be confirmed. Refresh the order and verify Check In Times; do not submit it again.'
      : 'Unable to verify this order and its stamps. No stamp was created.' });
  } finally {
    if (writeAttempted) clearOrderEditCaches();
    else if (writeKey) manualCheckInWrites.delete(writeKey);
  }
});

const mobileCheckinService = createMobileCheckinService({
  repository: {
    listEvents: (context, loadId) => getCheckInTimesEventsForLoad(context.token, loadId),
    createEvent: (context, event) => createCheckInTimesEvent(context.token, event)
  }
});

async function getMobileStopEventsHydration(token, loadId) {
  try {
    const events = await getCheckInTimesEventsForLoad(token, loadId);
    return {
      stopEvents: events.map(toMobileStopEventResponse),
      stopEventsAvailable: true,
      stopEventsError: ''
    };
  } catch {
    console.warn('Check In Times hydration failed; the load will continue without stop-event controls.');
    return {
      stopEvents: [],
      stopEventsAvailable: false,
      stopEventsError: 'Check-in is temporarily unavailable.'
    };
  }
}

function getMobileCheckinErrorResponse(error) {
  if (Number(error?.statusCode) >= 400 && Number(error?.statusCode) < 600 && error?.code) {
    return {
      status: Number(error.statusCode),
      code: error.code,
      message: error.message
    };
  }

  return {
    status: 503,
    code: 'CHECK_IN_TEMPORARILY_UNAVAILABLE',
    message: 'Check-in is temporarily unavailable.'
  };
}

function getMobileUploadOriginalExtension(fileName) {
  const leafName = String(fileName || '').split(/[\\/]/).pop() || '';
  const extensionMatch = leafName.toLowerCase().match(/\.[a-z0-9]{1,10}$/);
  return extensionMatch ? extensionMatch[0] : '';
}

function isMobileUploadFileCandidateAllowed(file) {
  const mimeType = normalizeText(file?.mimetype);

  if (MOBILE_UPLOAD_EXTENSIONS_BY_TYPE.has(mimeType)) return true;
  if (!MOBILE_UPLOAD_GENERIC_MIME_TYPES.has(mimeType)) return false;

  const extension = getMobileUploadOriginalExtension(file?.originalname);
  return Array.from(MOBILE_UPLOAD_EXTENSIONS_BY_TYPE.values()).some((extensions) =>
    extensions.includes(extension)
  );
}

const mobileUploadParser = multer({
  storage: multer.diskStorage({
    destination: os.tmpdir(),
    filename: (req, file, callback) => {
      callback(null, `kole-mobile-${Date.now()}-${crypto.randomBytes(12).toString('hex')}.tmp`);
    }
  }),
  limits: {
    fileSize: MOBILE_UPLOAD_MAX_FILE_SIZE,
    files: MOBILE_UPLOAD_MAX_FILES,
    fields: 4,
    fieldSize: 2048
  },
  fileFilter: (req, file, callback) => {
    if (isMobileUploadFileCandidateAllowed(file)) {
      callback(null, true);
      return;
    }

    const error = new Error('Only JPEG, PNG, HEIC/HEIF, and PDF files are supported.');
    error.statusCode = 415;
    callback(error);
  }
}).array('files', MOBILE_UPLOAD_MAX_FILES);

function parseMobileUpload(req, res) {
  return new Promise((resolve, reject) => {
    mobileUploadParser(req, res, (error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

function getMobileUploadContentTypeFromHeader(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return '';

  if (
    buffer.length >= 4 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return 'image/jpeg';
  }

  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }

  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }

  if (buffer.length >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buffer.subarray(8, 12).toString('ascii').toLowerCase();

    if (MOBILE_UPLOAD_HEIF_BRANDS.has(brand)) {
      return brand.startsWith('hei') || brand.startsWith('he') ? 'image/heic' : 'image/heif';
    }
  }

  return '';
}

async function getMobileUploadContentType(file) {
  const fileHandle = await fs.promises.open(file.path, 'r');

  try {
    const header = Buffer.alloc(MOBILE_UPLOAD_HEADER_BYTES);
    const { bytesRead } = await fileHandle.read(header, 0, header.length, 0);
    return getMobileUploadContentTypeFromHeader(header.subarray(0, bytesRead));
  } finally {
    await fileHandle.close();
  }
}

function acquireMobileUploadFileBufferSlot() {
  return new Promise((resolve) => {
    const grantSlot = () => {
      let released = false;

      resolve(() => {
        if (released) return;
        released = true;

        const nextWaiter = mobileUploadFileBufferWaiters.shift();
        if (nextWaiter) {
          nextWaiter();
        } else {
          mobileUploadActiveFileBuffers -= 1;
        }
      });
    };

    if (mobileUploadActiveFileBuffers < MOBILE_UPLOAD_MAX_ACTIVE_FILE_BUFFERS) {
      mobileUploadActiveFileBuffers += 1;
      grantSlot();
    } else {
      mobileUploadFileBufferWaiters.push(grantSlot);
    }
  });
}

async function withMobileUploadFileBufferSlot(operation) {
  const release = await acquireMobileUploadFileBufferSlot();

  try {
    return await operation();
  } finally {
    release();
  }
}

function getMobileUploadMemoryUsage() {
  const memory = process.memoryUsage();
  const toMb = (bytes) => Math.round((Number(bytes || 0) / (1024 * 1024)) * 10) / 10;

  return {
    rssMb: toMb(memory.rss),
    heapUsedMb: toMb(memory.heapUsed),
    externalMb: toMb(memory.external),
    ...(Number.isFinite(memory.arrayBuffers) ? { arrayBuffersMb: toMb(memory.arrayBuffers) } : {})
  };
}

function getMobileUploadLogContext(req) {
  const files = Array.isArray(req.files) ? req.files : [];
  const loadId = String(req.body?.loadId || '').trim();
  const uploadType = normalizeText(req.body?.uploadType);
  const totalIncomingBytes = files.reduce((total, file) => total + Number(file?.size || 0), 0);
  const requestContentLengthBytes = Number(req.headers?.['content-length'] || 0);

  return {
    loadId: /^\d{1,12}$/.test(loadId) ? loadId : 'invalid',
    uploadType: MOBILE_UPLOAD_TYPES.has(uploadType) ? uploadType : 'invalid',
    fileCount: files.length,
    totalIncomingBytes,
    totalIncomingMb: Math.round((totalIncomingBytes / (1024 * 1024)) * 10) / 10,
    requestContentLengthBytes: Number.isFinite(requestContentLengthBytes)
      ? requestContentLengthBytes
      : 0,
    driverId: String(req.mobileDriver?.id || ''),
    truck: String(req.mobileDriver?.truck || ''),
    memory: getMobileUploadMemoryUsage()
  };
}

function getMobileUploadErrorDiagnostics(error) {
  let code = String(error?.code || '').trim();
  let message = String(error?.message || '').trim();

  if (message.startsWith('{')) {
    try {
      const graphError = JSON.parse(message)?.error;
      code = code || String(graphError?.code || '').trim();
      message = String(graphError?.message || 'Microsoft Graph request failed.').trim();
    } catch {
      message = 'Upstream request failed.';
    }
  }

  message = message
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/https?:\/\/\S+/gi, '[redacted-url]')
    .slice(0, 500);

  return {
    errorName: String(error?.name || 'Error').slice(0, 100),
    errorCode: code.slice(0, 100),
    statusCode: Number(error?.statusCode || error?.status || 0) || null,
    message: message || 'Mobile upload failed.',
    stack: typeof error?.stack === 'string'
      ? error.stack.split('\n').slice(1, 7).join('\n')
      : ''
  };
}

function logMobileUploadFailure(req, error) {
  console.error('Mobile upload failed', {
    ...getMobileUploadLogContext(req),
    error: getMobileUploadErrorDiagnostics(error)
  });
}

function sendMobileUploadFailure(req, res, status, message, code) {
  logMobileUploadFailure(req, {
    name: 'MobileUploadRequestError',
    code,
    statusCode: status,
    message
  });

  return res.status(status).json({
    success: false,
    error: message
  });
}

async function cleanupMobileUploadFiles(files, req) {
  const cleanupErrors = [];

  for (const file of Array.isArray(files) ? files : []) {
    if (!file?.path) continue;

    try {
      await fs.promises.unlink(file.path);
      file.path = '';
    } catch (error) {
      if (error?.code !== 'ENOENT') cleanupErrors.push(error);
    }
  }

  if (cleanupErrors.length > 0) {
    console.warn('Mobile upload temp cleanup failed', {
      ...getMobileUploadLogContext(req),
      cleanupFailureCount: cleanupErrors.length,
      error: getMobileUploadErrorDiagnostics(cleanupErrors[0])
    });
  }
}

function getMobileUploadSafeFileName(file, contentType) {
  const originalName = String(file?.originalname || 'upload').split(/[\\/]/).pop() || 'upload';
  const originalExtension = getMobileUploadOriginalExtension(originalName);
  const allowedExtensions = MOBILE_UPLOAD_EXTENSIONS_BY_TYPE.get(contentType) || [''];
  const extension = allowedExtensions.includes(originalExtension)
    ? originalExtension
    : allowedExtensions[0];
  const baseName = originalExtension
    ? originalName.slice(0, -originalExtension.length)
    : originalName;
  const safeBaseName = baseName
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 80) || 'upload';
  const timestamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  const collisionToken = crypto.randomBytes(4).toString('hex');

  return `${timestamp}-${collisionToken}-${safeBaseName}${extension}`;
}

function getLoadPaperworkUploadParser() {
  if (loadPaperworkUploadParser) return loadPaperworkUploadParser;

  loadPaperworkUploadParser = multer({
    storage: multer.diskStorage({
      destination: os.tmpdir(),
      filename: (req, file, callback) => {
        callback(null, `kole-paperwork-${Date.now()}-${crypto.randomBytes(12).toString('hex')}.tmp`);
      }
    }),
    limits: {
      fileSize: MOBILE_UPLOAD_MAX_FILE_SIZE,
      files: MOBILE_UPLOAD_MAX_FILES,
      fields: 4,
      fieldSize: 2048
    },
    fileFilter: (req, file, callback) => {
      if (isMobileUploadFileCandidateAllowed(file)) {
        callback(null, true);
        return;
      }

      const error = new Error('Only PDF, JPEG, PNG, and HEIC/HEIF files are supported.');
      error.statusCode = 415;
      callback(error);
    }
  }).array('files', MOBILE_UPLOAD_MAX_FILES);

  return loadPaperworkUploadParser;
}

function parseLoadPaperworkUpload(req, res) {
  return new Promise((resolve, reject) => {
    getLoadPaperworkUploadParser()(req, res, (error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

async function cleanupLoadPaperworkUploadFiles(files) {
  for (const file of Array.isArray(files) ? files : []) {
    if (!file?.path) continue;

    try {
      await fs.promises.unlink(file.path);
      file.path = '';
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        console.warn('Load Paperwork upload temp cleanup failed.');
      }
    }
  }
}

function getLoadPaperworkSafeFileName(file, contentType) {
  const originalName = String(file?.originalname || 'upload').split(/[\\/]/).pop() || 'upload';
  const originalExtension = getMobileUploadOriginalExtension(originalName);
  const allowedExtensions = MOBILE_UPLOAD_EXTENSIONS_BY_TYPE.get(contentType) || [''];
  const extension = allowedExtensions.includes(originalExtension)
    ? originalExtension
    : allowedExtensions[0];

  return sanitizeLoadPaperworkFileName(originalName, extension);
}

async function uploadLoadPaperworkFile(token, context, file, contentType, existingNames) {
  const preferredName = getLoadPaperworkSafeFileName(file, contentType);

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const candidateName = getUniqueLoadPaperworkFileName(preferredName, existingNames);
    existingNames.add(candidateName.toLowerCase());
    const uploadUrl =
      `https://graph.microsoft.com/v1.0/drives/${encodeURIComponent(context.driveId)}` +
      `/items/${encodeURIComponent(context.loadFolder.id)}:/${encodeURIComponent(candidateName)}:/content`;

    try {
      return await withMobileUploadFileBufferSlot(() =>
        graphPutFileStream(
          token,
          uploadUrl,
          file.path,
          file.size,
          contentType,
          { 'If-None-Match': '*' }
        )
      );
    } catch (error) {
      if (![409, 412].includes(Number(error?.graphStatus)) || attempt === 3) throw error;
    }
  }

  throw createLoadPaperworkError(
    'A unique filename could not be reserved for this upload.',
    409,
    'LOAD_PAPERWORK_FILENAME_CONFLICT'
  );
}

function getMobileUploadErrorResponse(error) {
  if (error instanceof multer.MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') {
      return {
        status: 413,
        message: `Each file must be ${Math.round(MOBILE_UPLOAD_MAX_FILE_SIZE / (1024 * 1024))} MB or smaller.`
      };
    }

    if (error.code === 'LIMIT_FILE_COUNT' || error.code === 'LIMIT_UNEXPECTED_FILE') {
      return {
        status: 400,
        message: `Upload no more than ${MOBILE_UPLOAD_MAX_FILES} files at once.`
      };
    }

    return { status: 400, message: 'The upload form is invalid.' };
  }

  if (Number(error?.statusCode) >= 400 && Number(error?.statusCode) < 500) {
    return { status: Number(error.statusCode), message: error.message };
  }

  return { status: Number(error?.statusCode) || 500, message: 'Unable to upload these files right now.' };
}

function getMobileSessionSecret() {
  const secret = String(process.env.MOBILE_SESSION_SECRET || '').trim();

  if (!secret) {
    const error = new Error('MOBILE_SESSION_SECRET is not configured on the server.');
    error.statusCode = 500;
    throw error;
  }

  return secret;
}

function getMobilePinFingerprint(pin) {
  return crypto
    .createHash('sha256')
    .update(String(pin || '').trim())
    .digest('hex');
}

function createMobileSessionToken(roster) {
  return jwt.sign(
    {
      type: 'kole-mobile',
      rosterId: String(roster.id || ''),
      truck: String(roster.truck || ''),
      pinFingerprint: getMobilePinFingerprint(roster.pin)
    },
    getMobileSessionSecret(),
    {
      expiresIn: MOBILE_SESSION_EXPIRES_IN
    }
  );
}

function getMobileBearerToken(req) {
  const authHeader = String(req.headers.authorization || '').trim();
  const match = authHeader.match(/^Bearer\s+(.+)$/i);

  return match ? match[1].trim() : '';
}

async function requireMobileSession(req, res, next) {
  try {
    const sessionToken = getMobileBearerToken(req);

    if (!sessionToken) {
      return res.status(401).json({
        success: false,
        error: 'Mobile sign-in required.'
      });
    }

    let session;

    try {
      session = jwt.verify(sessionToken, getMobileSessionSecret());
    } catch {
      return res.status(401).json({
        success: false,
        error: 'Your Mobile session has expired or is no longer valid.'
      });
    }

    if (session?.type !== 'kole-mobile' || !session?.rosterId) {
      return res.status(401).json({
        success: false,
        error: 'Invalid Mobile session.'
      });
    }

    const graphToken = await getGraphToken();
    const rosterItems = await getDriverRosterItems(graphToken);

    const roster = rosterItems.find(
      (item) => String(item.id || '') === String(session.rosterId || '')
    );

    if (!roster) {
      return res.status(401).json({
        success: false,
        error: 'This driver profile is no longer available.'
      });
    }

    if (normalizeText(roster.status) !== 'active') {
      return res.status(401).json({
        success: false,
        error: 'This driver profile is not active.'
      });
    }

    if (!String(roster.pin || '').trim()) {
      return res.status(401).json({
        success: false,
        error: 'Mobile access has been disabled for this driver.'
      });
    }

    if (
      getMobilePinFingerprint(roster.pin) !==
      String(session.pinFingerprint || '')
    ) {
      return res.status(401).json({
        success: false,
        error: 'Your Mobile credentials have changed. Please sign in again.'
      });
    }

    req.mobileDriver = roster;
    next();
  } catch (error) {
    console.error('Mobile session validation failed:', error);

    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to validate Mobile session.'
    });
  }
}

app.get('/mobile/push/public-key', requireMobileSession, (req, res) => {
  const publicConfiguration = buildMobilePushPublicConfiguration({
    configured: mobilePushConfigured,
    publicKey: process.env.VAPID_PUBLIC_KEY
  });

  if (!publicConfiguration.configured) {
    return res.status(503).json({
      success: false,
      configured: false,
      publicKey: '',
      error: 'Mobile notifications are not configured on the server.'
    });
  }

  res.json({ success: true, ...publicConfiguration });
});

app.post('/mobile/push/subscribe', requireMobileSession, async (req, res) => {
  try {
    const graphToken = await getGraphToken();
    const service = getGraphMobilePushService(graphToken);
    const userAgent = String(req.headers['user-agent'] || '').trim();
    const result = await service.subscribe({
      driver: req.mobileDriver,
      subscription: req.body?.subscription || {},
      userAgent,
      platform: getMobilePushPlatform(userAgent)
    });

    res.status(result.created ? 201 : 200).json({
      success: true,
      subscriptionId: result.subscriptionId,
      created: result.created,
      active: true
    });
  } catch (error) {
    console.error('Mobile Push subscription registration failed.');
    const isExpected = Boolean(error?.statusCode && error?.code);

    res.status(isExpected ? error.statusCode : 502).json({
      success: false,
      code: isExpected ? error.code : 'MOBILE_PUSH_SUBSCRIBE_FAILED',
      error: isExpected ? error.message : 'Unable to enable notifications on this device.'
    });
  }
});

app.post('/mobile/push/unsubscribe', requireMobileSession, async (req, res) => {
  try {
    const graphToken = await getGraphToken();
    const service = getGraphMobilePushService(graphToken);
    const result = await service.unsubscribe({
      driver: req.mobileDriver,
      endpoint: req.body?.endpoint || req.body?.subscription?.endpoint || ''
    });

    res.json({
      success: true,
      subscriptionId: result.subscriptionId,
      deactivated: result.deactivated,
      idempotentReplay: result.idempotentReplay
    });
  } catch (error) {
    console.error('Mobile Push subscription deactivation failed.');
    const isExpected = Boolean(error?.statusCode && error?.code);

    res.status(isExpected ? error.statusCode : 502).json({
      success: false,
      code: isExpected ? error.code : 'MOBILE_PUSH_UNSUBSCRIBE_FAILED',
      error: isExpected ? error.message : 'Unable to disable notifications on this device.'
    });
  }
});

const MOBILE_HOME_PRIMARY_ACTIONS = Object.freeze({
  pickup_upload_needed: Object.freeze({ type: 'upload_pickup', label: 'Upload Pickup Photos' }),
  delivery_upload_needed: Object.freeze({ type: 'upload_delivery', label: 'Upload Delivery Photos' }),
  delivering_today: Object.freeze({ type: 'view_delivery', label: 'View Delivery' }),
  in_transit: Object.freeze({ type: 'view_load', label: 'View Load' }),
  pickup_today: Object.freeze({ type: 'view_pickup', label: 'View Pickup' }),
  upcoming_load: Object.freeze({ type: 'view_load', label: 'View Load' })
});

function getMobileHomeText(value) {
  return String(getChoiceValue(value) || '').trim();
}

function buildMobileHomeLoadSummary(item) {
  const fields = item?.fields || {};

  return {
    ProximityNoticeKey: getMobileProximityNoticeKey(fields),
    id: String(item?.id || ''),
    BOL: getMobileHomeText(fields.BOLNumber_x0028_Won_x0029_),
    BidID: getMobileHomeText(fields.BidID),
    Origin: getMobileHomeText(fields.Shipment_x0020_Origin),
    Destination: getMobileHomeText(fields.Shipment_x0020_Destination),
    Status: getMobileHomeText(fields.Status),
    PickupDate: normalizeSharePointBusinessDate(fields.Pickup_x0020_Offer_x0020_Date),
    DeliveryDate: normalizeSharePointBusinessDate(fields.Expected_x0020_Delivery_x0020_Da),
    PickupTime: getMobileHomeText(fields.Pickup1PickupTime),
    PickupAMPM: getMobileHomeText(fields.Pickup1AMorPM),
    DeliveryTime: getMobileHomeText(fields.Delivery1Time),
    DeliveryAMPM: getMobileHomeText(fields.Delivery1AMorPM),
    Pickup1Name: getMobileHomeText(fields.Pickup1Name),
    Pickup1City: getMobileHomeText(fields.Pickup1City),
    Pickup1State: getMobileHomeText(fields.Pickup2State),
    Delivery1Name: getMobileHomeText(fields.Delivery1Name),
    Delivery1City: getMobileHomeText(fields.Delivery1City),
    Delivery1State: getMobileHomeText(fields.Delivery1State)
  };
}

function getMobileOperationalValue(value) {
  if (value === null || value === undefined || value === '') return '';

  const resolved = getFlexibleFieldValue(value) ?? value;

  if (typeof resolved === 'number' || typeof resolved === 'boolean') {
    return resolved;
  }

  return String(resolved).trim();
}

function getMobileOperationalIndicator(value) {
  const resolved = getMobileOperationalValue(value);
  return resolved === '' ? null : parseBoolean(resolved);
}

function isMobileOversizedLoad(fields = {}) {
  return (
    parseBoolean(fields.PermitsRequested) ||
    getNumberValue(fields.Permits_x002f_Escort_x0020_Fees_) > 0
  );
}

const MOBILE_ADDRESS_TOKEN_REPLACEMENTS = Object.freeze({
  avenue: 'ave',
  boulevard: 'blvd',
  circle: 'cir',
  court: 'ct',
  drive: 'dr',
  east: 'e',
  highway: 'hwy',
  lane: 'ln',
  northeast: 'ne',
  northwest: 'nw',
  parkway: 'pkwy',
  place: 'pl',
  road: 'rd',
  south: 's',
  southeast: 'se',
  southwest: 'sw',
  street: 'st',
  terrace: 'ter',
  trail: 'trl',
  turnpike: 'tpke',
  west: 'w'
});

function normalizeMobileAddressText(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => MOBILE_ADDRESS_TOKEN_REPLACEMENTS[token] || token)
    .join(' ');
}

function normalizeMobilePostalCode(value) {
  return String(value || '').replace(/\D/g, '').slice(0, 5);
}

function buildMobileServiceLocationAddressKey({ address1, city, state, zip }) {
  const normalizedAddress = normalizeMobileAddressText(address1);
  if (!normalizedAddress) return '';

  return [
    normalizedAddress,
    normalizeMobileAddressText(city),
    normalizeMobileAddressText(state),
    normalizeMobilePostalCode(zip)
  ].join('|');
}

function getMobileServiceLocationNames(location) {
  return uniqueNonEmpty([
    location?.Title,
    ...String(location?.SearchAliases || '').split(/[\n,;|]+/)
  ]).map(normalizeSearchValue).filter(Boolean);
}

function resolveMobileServiceLocation(stop, serviceLocations = []) {
  const directLocationKey = String(stop?.locationKey || '').trim();
  if (directLocationKey) {
    return { status: 'resolved_direct', locationKey: directLocationKey };
  }

  const addressKey = buildMobileServiceLocationAddressKey(stop || {});
  if (!addressKey) return { status: 'no_match', locationKey: '' };

  const candidates = serviceLocations.filter((location) => (
    location?.Active !== false &&
    String(location?.LocationID || '').trim() &&
    buildMobileServiceLocationAddressKey({
      address1: location?.Address1,
      city: location?.City,
      state: location?.State,
      zip: location?.PostalCode
    }) === addressKey
  ));

  if (candidates.length === 0) return { status: 'no_match', locationKey: '' };

  const stopName = normalizeSearchValue(stop?.name);
  if (stopName) {
    const nameMatches = candidates.filter((location) => getMobileServiceLocationNames(location).includes(stopName));
    if (nameMatches.length === 1) {
      return { status: 'resolved_address_name', locationKey: nameMatches[0].LocationID };
    }
    if (nameMatches.length > 1) return { status: 'ambiguous', locationKey: '' };
  }

  if (candidates.length === 1) {
    return { status: 'resolved_unique_address', locationKey: candidates[0].LocationID };
  }

  return { status: 'ambiguous', locationKey: '' };
}

function getMobileServiceLocationStops(item) {
  const fields = item?.fields || {};

  return {
    pickup: {
      locationKey: getMobileHomeText(fields.OriginLocationKey),
      name: getMobileHomeText(fields.Pickup1Name),
      address1: getMobileHomeText(fields.Pickup1Address1),
      city: getMobileHomeText(fields.Pickup1City),
      state: getMobileHomeText(fields.Pickup2State),
      zip: getMobileHomeText(fields.Pickup2Zip)
    },
    delivery: {
      locationKey: getMobileHomeText(fields.DestLocationKey),
      name: getMobileHomeText(fields.Delivery1Name),
      address1: getMobileHomeText(fields.Deliver1Address1),
      city: getMobileHomeText(fields.Delivery1City),
      state: getMobileHomeText(fields.Delivery1State),
      zip: getMobileHomeText(fields.Delivery1Zip)
    }
  };
}

function buildMobileResolvedServiceLocation(resolution, notesByKey) {
  if (!resolution?.locationKey) return null;

  const note = notesByKey?.get(normalizeText(resolution.locationKey));
  if (note?.ambiguous) {
    return {
      locationKey: resolution.locationKey,
      facilityNotes: '',
      mapLink: ''
    };
  }

  return {
    locationKey: resolution.locationKey,
    facilityNotes: note?.facilityNotes || '',
    mapLink: note?.mapLink || ''
  };
}

async function getMobileServiceLocationDetails(token, item) {
  const stops = getMobileServiceLocationStops(item);
  let serviceLocations = [];

  if (!stops.pickup.locationKey || !stops.delivery.locationKey) {
    try {
      const report = await getServiceLocationsReport(token);
      serviceLocations = report.records || [];
    } catch (error) {
      console.warn('Mobile Service Locations retrieval failed; address-based location notes were omitted.', {
        statusCode: Number(error?.statusCode) || null
      });
    }
  }

  const pickupResolution = resolveMobileServiceLocation(stops.pickup, serviceLocations);
  const deliveryResolution = resolveMobileServiceLocation(stops.delivery, serviceLocations);

  if (pickupResolution.status === 'ambiguous') {
    console.warn('Mobile pickup Service Location match was ambiguous; location notes were omitted.');
  }
  if (deliveryResolution.status === 'ambiguous') {
    console.warn('Mobile delivery Service Location match was ambiguous; location notes were omitted.');
  }

  const hasResolvedLocation = pickupResolution.locationKey || deliveryResolution.locationKey;
  if (!hasResolvedLocation) {
    return { pickupServiceLocation: null, deliveryServiceLocation: null };
  }

  let notesByKey = null;
  try {
    notesByKey = await getServiceLocationNotesByKey(token);
  } catch (error) {
    console.warn('Mobile Service Location Notes retrieval failed; the load will continue without location notes.', {
      statusCode: Number(error?.statusCode) || null
    });
  }

  const pickupServiceLocation = buildMobileResolvedServiceLocation(pickupResolution, notesByKey);
  const deliveryServiceLocation = buildMobileResolvedServiceLocation(deliveryResolution, notesByKey);

  if (pickupServiceLocation && notesByKey?.get(normalizeText(pickupServiceLocation.locationKey))?.ambiguous) {
    console.warn('Multiple Service Location Notes records conflict for the pickup Location Key; notes were omitted.');
  }
  if (deliveryServiceLocation && notesByKey?.get(normalizeText(deliveryServiceLocation.locationKey))?.ambiguous) {
    console.warn('Multiple Service Location Notes records conflict for the delivery Location Key; notes were omitted.');
  }

  return { pickupServiceLocation, deliveryServiceLocation };
}

async function getMobilePermitFolderWebUrl(token, item, roster) {
  const fields = item?.fields || {};

  if (
    !isMobileOversizedLoad(fields) ||
    !process.env.DISPATCH_ONEDRIVE_ID ||
    !process.env.PERMIT_REQUESTS_FOLDER_ID
  ) {
    return '';
  }

  const bol = getMobileHomeText(fields.BOLNumber_x0028_Won_x0029_);

  if (!bol) return '';

  const permitRootItems = await getAllChildrenFromFolder(
    token,
    process.env.DISPATCH_ONEDRIVE_ID,
    process.env.PERMIT_REQUESTS_FOLDER_ID
  );
  const candidateOperators = uniqueNonEmpty([
    getMobileHomeText(fields.Operator_x002f_Team),
    getMobileHomeText(fields.TMSName),
    roster?.operatorTeamName,
    roster?.tmsName
  ]);

  for (const operatorTeam of candidateOperators) {
    const match = findPermitFolderMatch(permitRootItems, bol, operatorTeam);
    if (match?.item?.webUrl) return match.item.webUrl;
  }

  return findPermitFolderMatch(permitRootItems, bol, '')?.item?.webUrl || '';
}

function buildMobileLoadDetail(item) {
  const fields = item?.fields || {};

  const load = {
    ProximityNoticeKey: getMobileProximityNoticeKey(fields),
    id: String(item?.id || ''),
    BOL: getMobileHomeText(fields.BOLNumber_x0028_Won_x0029_),
    BidID: getMobileHomeText(fields.BidID),
    Origin: getMobileHomeText(fields.Shipment_x0020_Origin),
    Destination: getMobileHomeText(fields.Shipment_x0020_Destination),
    Status: getMobileHomeText(fields.Status),

    PickupDate: normalizeSharePointBusinessDate(fields.Pickup_x0020_Offer_x0020_Date),
    PickupTime: getMobileHomeText(fields.Pickup1PickupTime),
    PickupAMPM: getMobileHomeText(fields.Pickup1AMorPM),
    Pickup1Name: getMobileHomeText(fields.Pickup1Name),
    Pickup1Address1: getMobileHomeText(fields.Pickup1Address1),
    Pickup1City: getMobileHomeText(fields.Pickup1City),
    Pickup1State: getMobileHomeText(fields.Pickup2State),
    Pickup1Zip: getMobileHomeText(fields.Pickup2Zip),
    Pickup1ContactName: getMobileHomeText(fields.Pickup1ContactName),
    Pickup1ContactNumber: getMobileHomeText(fields.Pickup1ContactNumber),

    DeliveryDate: normalizeSharePointBusinessDate(fields.Expected_x0020_Delivery_x0020_Da),
    DeliveryTime: getMobileHomeText(fields.Delivery1Time),
    DeliveryAMPM: getMobileHomeText(fields.Delivery1AMorPM),
    Delivery1Name: getMobileHomeText(fields.Delivery1Name),
    Delivery1Address1: getMobileHomeText(fields.Deliver1Address1),
    Delivery1City: getMobileHomeText(fields.Delivery1City),
    Delivery1State: getMobileHomeText(fields.Delivery1State),
    Delivery1Zip: getMobileHomeText(fields.Delivery1Zip),
    Delivery1ContactName: getMobileHomeText(fields.Delivery1ContactName),
    Delivery1ContactNumber: getMobileHomeText(fields.Delivery1ContactNumber),

    OrderNotes: stripHtml(getMobileHomeText(fields.OrderNotes)),

    Freight: getMobileOperationalValue(fields.Freight_x0020_Description),
    Item1QTY: getMobileOperationalValue(fields.Item1QTY),
    Item1Description: getMobileOperationalValue(fields.Item1Description),
    Item1Serial: getMobileOperationalValue(fields.Item1Serial),
    Item1Dimensions: getMobileOperationalValue(fields.Item1Dimensions),
    EstimatedWeight: getMobileOperationalValue(fields.EstimatedWeight),
    TotalPieces: getMobileOperationalValue(fields.TotalPieces),
    ShipperNumber: getMobileOperationalValue(fields.ShipperNumber),

    NoOfTarpsNeeded: getMobileOperationalValue(fields.No_x002e_ofTarpsNeeded),
    Route: getMobileOperationalValue(fields.Route),
    AircraftRelated: getMobileOperationalIndicator(fields.Aircraft_x0020_Related_x003f_),
    TeamRequired: getMobileOperationalIndicator(fields.Team_x0020_Required),
    IsOversized: isMobileOversizedLoad(fields)
  };

  return {
    ...load,
    pickupCheckInAvailableAt: getMobileCheckinAvailableAt(load, 'Pickup'),
    deliveryCheckInAvailableAt: getMobileCheckinAvailableAt(load, 'Delivery')
  };
}

function compareMobileHomeLoads(a, b) {
  const pickupDiff = String(a.PickupDate || '9999-12-31').localeCompare(
    String(b.PickupDate || '9999-12-31')
  );
  if (pickupDiff !== 0) return pickupDiff;

  const deliveryDiff = String(a.DeliveryDate || '9999-12-31').localeCompare(
    String(b.DeliveryDate || '9999-12-31')
  );
  if (deliveryDiff !== 0) return deliveryDiff;

  return String(a.BOL || a.BidID || a.id).localeCompare(
    String(b.BOL || b.BidID || b.id),
    undefined,
    { numeric: true }
  );
}

function getMobileHomeLoadKey(load) {
  return String(load?.id || `${load?.BOL || ''}|${load?.BidID || ''}|${load?.PickupDate || ''}`);
}

function getMobileHomeSelection(roster, items = [], uploadEvidenceSets = {}) {
  const today = formatEasternDate();

  const loads = items
    .filter((item) => isMobileLoadEligibleForRoster(roster, item))
    .map(buildMobileHomeLoadSummary)
    .map((load) => addUploadEvidence(load, {
      pickupEvidenceBols: uploadEvidenceSets.pickupEvidenceBols || new Set(),
      deliveryEvidenceBols: uploadEvidenceSets.deliveryEvidenceBols || new Set()
    }))
    .sort(compareMobileHomeLoads);
  // Upload evidence advances the action shown for Won loads, but does not close
  // them out. Won loads remain available until Processed or FinalSettleSent is
  // set. A TONU leaves the driver's view once either folder has the required BOL.
  const activeLoads = loads.filter((load) => shouldKeepMobileLoadVisible(load));

  // TONU orders remain actionable until the cancelled BOL is logged. This must
  // not depend on scheduled dates because cancellation can happen at any stage.
  const cancelledBolUploadNeeded = activeLoads
    .filter((load) => normalizeText(load.Status) === 'tonu')
    .sort(compareMobileHomeLoads);
  const deliveryUploadNeeded = activeLoads
    .filter(
      (load) =>
        normalizeText(load.Status) === 'won' &&
        load.DeliveryDate &&
        load.DeliveryDate <= today &&
        load.hasPickupEvidence &&
        !load.hasDeliveryEvidence
    )
    .sort((a, b) => {
      const deliveryDiff = a.DeliveryDate.localeCompare(b.DeliveryDate);
      return deliveryDiff || compareMobileHomeLoads(a, b);
    });
  const pickupUploadNeeded = activeLoads
    .filter(
      (load) =>
        load.PickupDate &&
        load.PickupDate <= today &&
        !load.hasPickupEvidence
    )
    .sort(compareMobileHomeLoads);
  const deliveringToday = activeLoads.filter(
    (load) => load.DeliveryDate === today && load.hasPickupEvidence
  );
  const inTransit = activeLoads.filter(
    (load) =>
      load.PickupDate &&
      load.DeliveryDate &&
      load.PickupDate <= today &&
      load.DeliveryDate > today &&
      load.hasPickupEvidence
  );
  const pickupToday = activeLoads.filter((load) => load.PickupDate === today);
  const upcoming = activeLoads.filter((load) => load.PickupDate && load.PickupDate > today);

  let homeState = 'no_load';
  let currentLoad = null;

  if (cancelledBolUploadNeeded.length) {
    homeState = 'delivery_upload_needed';
    currentLoad = cancelledBolUploadNeeded[0];
  } else if (deliveryUploadNeeded.length) {
    homeState = 'delivery_upload_needed';
    currentLoad = deliveryUploadNeeded[0];
  } else if (pickupUploadNeeded.length) {
    homeState = 'pickup_upload_needed';
    currentLoad = pickupUploadNeeded[0];
  } else if (deliveringToday.length) {
    homeState = 'delivering_today';
    currentLoad = deliveringToday[0];
  } else if (inTransit.length) {
    homeState = 'in_transit';
    currentLoad = inTransit[0];
  } else if (pickupToday.length) {
    homeState = 'pickup_today';
    currentLoad = pickupToday[0];
  } else if (upcoming.length) {
    homeState = 'upcoming_load';
    currentLoad = upcoming[0];
  }

  let nextLoad = null;
  let upcomingLoads = [];

  if (currentLoad) {
    const currentKey = getMobileHomeLoadKey(currentLoad);
    upcomingLoads = activeLoads
      .filter(
        (load) =>
          getMobileHomeLoadKey(load) !== currentKey &&
          load.PickupDate &&
          load.PickupDate >= today &&
          (!currentLoad.PickupDate || load.PickupDate >= currentLoad.PickupDate)
      )
      .sort(compareMobileHomeLoads);

    nextLoad = upcomingLoads[0] || null;
  }

  return {
    targetDate: today,
    homeState,
    currentLoad,
    nextLoad,
    upcomingLoads,
    loads: activeLoads
  };
}

async function getMobilePaperworkAccessibleLoad({ driver, loadId, context, forceRefresh }) {
  const graphToken = context?.graphToken || await getGraphToken();
  const currentList = await getCurrentBidListingSource(graphToken);

  if (!currentList) {
    throw createLoadPaperworkError(
      'The current Bid Listing is not available.',
      404,
      'MOBILE_PAPERWORK_CURRENT_LIST_NOT_AVAILABLE'
    );
  }

  const [items, uploadEvidenceSets] = await Promise.all([
    getDashboardBidSource(graphToken, currentList, {
      forceRefresh: forceRefresh === true,
      waitForRefresh: true
    }),
    getUploadEvidenceSets(graphToken)
  ]);
  const selection = getMobileHomeSelection(driver, items, uploadEvidenceSets);
  const selectedItem = getMobileAvailableLoadItem(selection, items, loadId);

  if (!selectedItem) return null;

  return {
    graphToken,
    currentList,
    selectedItem,
    selection
  };
}

const mobilePaperworkService = createMobilePaperworkService({
  getAccessibleLoad: getMobilePaperworkAccessibleLoad,
  resolvePaperworkContext: ({ access }) => resolveLoadPaperworkContext(
    access.graphToken,
    access.selectedItem.id,
    access.currentList.listId
  ),
  getDocumentContent: ({ access, paperworkContext, document }) => (
    getMobilePaperworkContentResponse(
      access.graphToken,
      paperworkContext,
      document
    )
  )
});

function buildMobileHomePayload(roster, items = [], uploadEvidenceSets = {}) {
  const selection = getMobileHomeSelection(roster, items, uploadEvidenceSets);
  const primaryAction = selection.homeState === 'delivery_upload_needed' &&
    normalizeText(selection.currentLoad?.Status) === 'tonu'
    ? { type: 'upload_delivery', label: 'Upload Cancelled BOL' }
    : MOBILE_HOME_PRIMARY_ACTIONS[selection.homeState] || null;

  return {
    success: true,
    targetDate: selection.targetDate,
    driver: {
      id: roster.id,
      truck: roster.truck,
      name: roster.operatorTeamName || roster.tmsName || 'Truck ' + roster.truck,
      tmsName: roster.tmsName,
      soloOrTeam: roster.soloOrTeam
    },
    homeState: selection.homeState,
    currentLoad: selection.currentLoad,
    nextLoad: selection.nextLoad,
    upcomingLoads: selection.upcomingLoads,
    primaryAction
  };
}

// ------------------------------------------------------------
// POST /mobile/login
// ------------------------------------------------------------

app.post('/mobile/login', async (req, res) => {
  try {
    const truck = String(req.body?.truck || '').trim();
    const pin = String(req.body?.pin || '').trim();

    if (!truck || !pin) {
      return res.status(400).json({
        success: false,
        error: 'Truck number and PIN are required.'
      });
    }

    const graphToken = await getGraphToken();
    const rosterItems = await getDriverRosterItems(graphToken);
    const truckKey = normalizeTruckKey(truck);

    const roster = rosterItems.find(
      (item) =>
        normalizeTruckKey(item.truck) === truckKey &&
        normalizeText(item.status) === 'active'
    );

    // Deliberately use the same response whether the truck or PIN is wrong.
    if (!roster || !roster.pin || String(roster.pin).trim() !== pin) {
      return res.status(401).json({
        success: false,
        error: 'Truck number or PIN is incorrect.'
      });
    }

    const sessionToken = createMobileSessionToken(roster);

    res.json({
      success: true,
      token: sessionToken,
      driver: {
        id: roster.id,
        truck: roster.truck,
        name: roster.operatorTeamName || roster.tmsName || 'Truck ' + roster.truck,
        tmsName: roster.tmsName,
        driverType: roster.driverType,
        soloOrTeam: roster.soloOrTeam
      }
    });
  } catch (error) {
    console.error('Mobile login failed:', error);

    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Unable to sign in to Kole Connect Mobile.'
    });
  }
});

// ------------------------------------------------------------
// GET /mobile/me
// ------------------------------------------------------------

app.get('/mobile/me', requireMobileSession, async (req, res) => {
  const roster = req.mobileDriver;

  res.json({
    success: true,
    driver: {
      id: roster.id,
      truck: roster.truck,
      name: roster.operatorTeamName || roster.tmsName || 'Truck ' + roster.truck,
      tmsName: roster.tmsName,
      driverType: roster.driverType,
      soloOrTeam: roster.soloOrTeam,
      emailAddress1: roster.emailAddress1,
      cellPhone1: roster.cellPhone1
    }
  });
});

// ------------------------------------------------------------
// GET /mobile/strapping-examples
// ------------------------------------------------------------

app.get('/mobile/strapping-examples', requireMobileSession, async (req, res) => {
  try {
    const requestedEngine = String(req.query?.engine || '').trim();
    if (requestedEngine.length > 80) {
      return res.status(400).json({
        success: false,
        error: 'The requested engine type is invalid.'
      });
    }

    const engines = await favoritesService.listEngineOptions();
    if (!requestedEngine) {
      return res.json({ success: true, engines, selectedEngine: null, photos: [] });
    }

    const normalizedEngine = normalizeEngineName(requestedEngine);
    const selectedEngine = engines.find((engine) => engine.id === normalizedEngine?.key);
    if (!selectedEngine) {
      return res.status(404).json({
        success: false,
        error: 'No strapping examples are available for that engine type.'
      });
    }

    const result = await favoritesService.listPhotoPage({ model: selectedEngine.id });
    const photos = result.items.map((photo) => ({
      id: photo.id,
      stage: photo.stage,
      capturedAt: photo.capturedAt,
      alt: photo.alt,
      thumbnailUrl: `/mobile/strapping-examples/photos/${encodeURIComponent(photo.id)}/thumbnail`,
      fullUrl: `/mobile/strapping-examples/photos/${encodeURIComponent(photo.id)}/content`
    }));

    return res.json({
      success: true,
      engines,
      selectedEngine,
      photos,
      unavailableFavoriteCount: result.diagnostics.length
    });
  } catch (error) {
    console.error('Mobile strapping examples failed.', {
      code: error?.code || 'MOBILE_STRAPPING_EXAMPLES_FAILED'
    });
    return sendPhotoLibraryError(res, error, 'Unable to load strapping examples right now.');
  }
});

async function sendMobileStrappingExampleImage(req, res, size) {
  try {
    const reference = photoLibraryService.getPhotoReference(req.params.photoId);
    if (reference.hidden) {
      return res.status(404).json({
        success: false,
        error: 'That strapping example is no longer available.'
      });
    }
    const token = await getGraphToken();
    const response = size === 'thumbnail'
      ? await getPhotoLibraryThumbnailResponse(token, reference)
      : await getPhotoLibraryContentResponse(token, reference);
    await streamPhotoLibraryImage(
      res,
      response,
      reference,
      size === 'thumbnail' ? 15 * 60 : 5 * 60,
      'Authorization'
    );
  } catch (error) {
    if (res.headersSent || isPhotoLibraryClientDisconnect(req, res, error)) return;
    console.error('Mobile strapping example image failed.', {
      code: error?.code || 'MOBILE_STRAPPING_IMAGE_FAILED'
    });
    return sendPhotoLibraryError(res, error, 'Unable to retrieve that strapping example.');
  }
}

app.get(
  '/mobile/strapping-examples/photos/:photoId/thumbnail',
  requireMobileSession,
  (req, res) => sendMobileStrappingExampleImage(req, res, 'thumbnail')
);

app.get(
  '/mobile/strapping-examples/photos/:photoId/content',
  requireMobileSession,
  (req, res) => sendMobileStrappingExampleImage(req, res, 'content')
);

// ------------------------------------------------------------
// GET /mobile/home
// ------------------------------------------------------------

app.get('/mobile/home', requireMobileSession, async (req, res) => {
  try {
    const graphToken = await getGraphToken();
    const currentList = await getCurrentBidListingSource(graphToken);

    if (!currentList) {
      return res.status(404).json({
        success: false,
        error: 'The current Bid Listing is not available.'
      });
    }

    const [items, uploadEvidenceSets] = await Promise.all([
      getDashboardBidSource(graphToken, currentList, { waitForRefresh: true }),
      getUploadEvidenceSets(graphToken)
    ]);

    res.json(buildMobileHomePayload(req.mobileDriver, items, uploadEvidenceSets));
  } catch {
    console.error('Mobile home failed.');

    res.status(500).json({
      success: false,
      error: 'Unable to load your Mobile home right now.'
    });
  }
});

// ------------------------------------------------------------
// GET /mobile/my-load
// ------------------------------------------------------------

app.get('/mobile/my-load', requireMobileSession, async (req, res) => {
  try {
    const requestedLoadId = String(req.query?.loadId || '').trim();

    if (requestedLoadId && !/^\d{1,12}$/.test(requestedLoadId)) {
      return res.status(400).json({
        success: false,
        error: 'The requested load is invalid.'
      });
    }

    const graphToken = await getGraphToken();
    const currentList = await getCurrentBidListingSource(graphToken);

    if (!currentList) {
      return res.status(404).json({
        success: false,
        error: 'The current Bid Listing is not available.'
      });
    }

    const [items, uploadEvidenceSets] = await Promise.all([
      getDashboardBidSource(graphToken, currentList, { waitForRefresh: true }),
      getUploadEvidenceSets(graphToken)
    ]);
    const selection = getMobileHomeSelection(req.mobileDriver, items, uploadEvidenceSets);
    const availableSelections = [
      selection.currentLoad,
      ...(selection.upcomingLoads || [])
    ].filter(Boolean);
    const selectedSummary = requestedLoadId
      ? availableSelections.find((load) => String(load.id || '') === requestedLoadId)
      : selection.currentLoad;

    if (requestedLoadId && !selectedSummary) {
      return res.status(404).json({
        success: false,
        error: 'That load is not available for this Mobile session.'
      });
    }

    const selectedItem = selectedSummary
      ? getMobileAvailableLoadItem(selection, items, selectedSummary.id)
      : null;
    const selectedLoadId = String(selectedSummary?.id || '');
    const currentLoadId = String(selection.currentLoad?.id || '');
    const nextLoadId = String(selection.nextLoad?.id || '');
    const loadRole = selectedLoadId && selectedLoadId === currentLoadId
      ? 'current'
      : selectedLoadId && selectedLoadId === nextLoadId
        ? 'next'
        : selectedLoadId
          ? 'upcoming'
          : 'current';
    const selectedLoad = selectedItem ? buildMobileLoadDetail(selectedItem) : null;
    let permitFolderWebUrl = '';
    let serviceLocationDetails = {
      pickupServiceLocation: null,
      deliveryServiceLocation: null
    };
    let stopEventsHydration = {
      stopEvents: [],
      stopEventsAvailable: false,
      stopEventsError: 'Check-in is temporarily unavailable.'
    };

    if (selectedItem) {
      [serviceLocationDetails, permitFolderWebUrl, stopEventsHydration] = await Promise.all([
        getMobileServiceLocationDetails(graphToken, selectedItem).catch(() => {
          console.warn('Mobile Service Location hydration failed; the load will continue without location notes.');
          return { pickupServiceLocation: null, deliveryServiceLocation: null };
        }),
        selectedLoad?.IsOversized
          ? getMobilePermitFolderWebUrl(graphToken, selectedItem, req.mobileDriver).catch(() => {
            console.warn('Mobile permit folder lookup failed.');
            return '';
          })
          : Promise.resolve(''),
        getMobileStopEventsHydration(graphToken, selectedLoadId)
      ]);
    }

    res.json({
      success: true,
      driver: {
        id: req.mobileDriver.id,
        truck: req.mobileDriver.truck,
        name: req.mobileDriver.operatorTeamName || req.mobileDriver.tmsName || 'Truck ' + req.mobileDriver.truck,
        tmsName: req.mobileDriver.tmsName,
        soloOrTeam: req.mobileDriver.soloOrTeam
      },
      homeState: selection.homeState,
      loadRole,
      hasLoad: Boolean(selectedItem),
      load: selectedLoad
        ? {
          ...selectedLoad,
          ...serviceLocationDetails,
          PermitFolderWebUrl: permitFolderWebUrl,
          ...stopEventsHydration
        }
        : null
    });
  } catch {
    console.error('Mobile load failed.');

    res.status(500).json({
      success: false,
      error: 'Unable to load your current load right now.'
    });
  }
});

// ------------------------------------------------------------
// GET /mobile/loads/:loadId/paperwork
// ------------------------------------------------------------

app.get('/mobile/loads/:loadId/paperwork', requireMobileSession, async (req, res) => {
  try {
    const result = await mobilePaperworkService.list({
      driver: req.mobileDriver,
      loadId: req.params.loadId,
      context: { graphToken: await getGraphToken() }
    });

    res.set('Cache-Control', 'private, no-store');
    return res.json({
      success: true,
      documents: result.documents
    });
  } catch (error) {
    const failure = getMobilePaperworkErrorResponse(error, 'list');
    console.error('Mobile paperwork listing failed.', {
      code: failure.code,
      statusCode: failure.status
    });

    return res.status(failure.status).json({
      success: false,
      code: failure.code,
      error: failure.message
    });
  }
});

// ------------------------------------------------------------
// GET /mobile/loads/:loadId/paperwork/:documentId
// ------------------------------------------------------------

app.get('/mobile/loads/:loadId/paperwork/:documentId', requireMobileSession, async (req, res) => {
  try {
    const result = await mobilePaperworkService.open({
      driver: req.mobileDriver,
      loadId: req.params.loadId,
      documentId: req.params.documentId,
      context: { graphToken: await getGraphToken() }
    });

    res.status(200);
    res.set({
      'Cache-Control': 'private, no-store',
      'Content-Disposition': getMobilePaperworkContentDisposition(result.document.name),
      'Content-Type': 'application/pdf',
      Pragma: 'no-cache',
      'X-Content-Type-Options': 'nosniff'
    });

    await pipeline(Readable.fromWeb(result.content.body), res);
  } catch (error) {
    if (res.headersSent) {
      if (!['ABORT_ERR', 'ERR_STREAM_PREMATURE_CLOSE'].includes(String(error?.code || ''))) {
        console.error('Mobile paperwork stream ended unexpectedly.');
      }
      return;
    }

    const failure = getMobilePaperworkErrorResponse(error, 'open');
    console.error('Mobile paperwork open failed.', {
      code: failure.code,
      statusCode: failure.status
    });

    return res.status(failure.status).json({
      success: false,
      code: failure.code,
      error: failure.message
    });
  }
});

// ------------------------------------------------------------
// POST /mobile/stop-event
// ------------------------------------------------------------

app.post('/mobile/stop-event', requireMobileSession, async (req, res) => {
  try {
    const input = validateMobileStopEventInput(req.body);
    const graphToken = await getGraphToken();
    const currentList = await getCurrentBidListingSource(graphToken);

    if (!currentList) {
      throw createMobileCheckinError(
        'The current Bid Listing is not available.',
        404,
        'CURRENT_LIST_NOT_AVAILABLE'
      );
    }

    const items = await getDashboardBidSource(graphToken, currentList, {
      waitForRefresh: true
    });
    const selectedItem = items.find((item) => String(item?.id || '') === input.loadId);

    if (!selectedItem || !isMobileLoadEligibleForRoster(req.mobileDriver, selectedItem)) {
      throw createMobileCheckinError(
        'That load is not available for this Mobile session.',
        404,
        'LOAD_NOT_AVAILABLE'
      );
    }

    const fields = selectedItem.fields || {};
    const result = await mobileCheckinService.recordEvent({
      input,
      driver: {
        truck: req.mobileDriver.truck,
        operator:
          req.mobileDriver.operatorTeamName ||
          req.mobileDriver.tmsName ||
          `Truck ${req.mobileDriver.truck}`
      },
      load: {
        id: String(selectedItem.id || ''),
        bol: getMobileHomeText(fields.BOLNumber_x0028_Won_x0029_),
        truck: getMobileHomeText(
          fields.Truck_x0020_Number || fields['Truck_x0020_Number/Value']
        ),
        PickupDate: normalizeSharePointBusinessDate(fields.Pickup_x0020_Offer_x0020_Date),
        PickupTime: getMobileHomeText(fields.Pickup1PickupTime),
        PickupAMPM: getMobileHomeText(fields.Pickup1AMorPM),
        DeliveryDate: normalizeSharePointBusinessDate(fields.Expected_x0020_Delivery_x0020_Da),
        DeliveryTime: getMobileHomeText(fields.Delivery1Time),
        DeliveryAMPM: getMobileHomeText(fields.Delivery1AMorPM)
      },
      context: { token: graphToken }
    });

    return res.status(result.idempotentReplay ? 200 : 201).json({
      success: true,
      event: toMobileStopEventResponse(result.event),
      idempotentReplay: result.idempotentReplay
    });
  } catch (error) {
    const failure = getMobileCheckinErrorResponse(error);
    console.error('Mobile stop event failed.', { code: failure.code });

    return res.status(failure.status).json({
      success: false,
      code: failure.code,
      error: failure.message
    });
  }
});

// ------------------------------------------------------------
// POST /mobile/upload
// ------------------------------------------------------------

app.post('/mobile/upload', requireMobileSession, async (req, res) => {
  try {
    await parseMobileUpload(req, res);

    console.info('Mobile upload parsed', getMobileUploadLogContext(req));

    const loadId = String(req.body?.loadId || '').trim();
    const uploadType = normalizeText(req.body?.uploadType);

    if (!/^\d{1,12}$/.test(loadId)) {
      return sendMobileUploadFailure(
        req,
        res,
        400,
        'A valid load is required.',
        'INVALID_LOAD_ID'
      );
    }

    if (!MOBILE_UPLOAD_TYPES.has(uploadType)) {
      return sendMobileUploadFailure(
        req,
        res,
        400,
        'Upload type must be Pickup or Delivery.',
        'INVALID_UPLOAD_TYPE'
      );
    }

    if (!Array.isArray(req.files) || req.files.length === 0) {
      return sendMobileUploadFailure(
        req,
        res,
        400,
        'Select at least one photo or PDF to upload.',
        'NO_UPLOAD_FILES'
      );
    }

    const preparedFiles = [];

    for (const file of req.files) {
      preparedFiles.push({
        file,
        contentType: await getMobileUploadContentType(file)
      });
    }

    if (preparedFiles.some((entry) => !entry.contentType)) {
      return sendMobileUploadFailure(
        req,
        res,
        415,
        'One or more files are not a valid JPEG, PNG, HEIC/HEIF, or PDF.',
        'INVALID_FILE_CONTENT'
      );
    }

    if (!process.env.DISPATCH_ONEDRIVE_ID || !getLoadPicturesFolderId()) {
      return sendMobileUploadFailure(
        req,
        res,
        500,
        'Mobile upload storage is not configured on the server.',
        'UPLOAD_STORAGE_NOT_CONFIGURED'
      );
    }

    const graphToken = await getGraphToken();
    const currentList = await getCurrentBidListingSource(graphToken);

    if (!currentList) {
      return sendMobileUploadFailure(
        req,
        res,
        404,
        'The current Bid Listing is not available.',
        'CURRENT_LIST_NOT_AVAILABLE'
      );
    }

    const items = await getDashboardBidSource(graphToken, currentList, {
      waitForRefresh: true
    });
    const selectedItem = items.find((item) => String(item?.id || '') === loadId);

    if (!selectedItem || !isMobileLoadEligibleForRoster(req.mobileDriver, selectedItem)) {
      return sendMobileUploadFailure(
        req,
        res,
        404,
        'That load is not available for this Mobile session.',
        'LOAD_NOT_AVAILABLE'
      );
    }

    const fields = selectedItem.fields || {};
    const bol = getMobileHomeText(fields.BOLNumber_x0028_Won_x0029_);

    if (!bol) {
      return sendMobileUploadFailure(
        req,
        res,
        409,
        'This load does not have a BOL folder reference yet.',
        'BOL_NOT_AVAILABLE'
      );
    }

    const candidateDrivers = uniqueNonEmpty([
      getMobileHomeText(fields.TMSName),
      getMobileHomeText(fields.Operator_x002f_Team),
      req.mobileDriver.operatorTeamName,
      req.mobileDriver.tmsName
    ]);
    const photoMatch = await findLoadPhotoFolderForBol(graphToken, bol, {
      candidateDrivers
    });

    if (!photoMatch) {
      return sendMobileUploadFailure(
        req,
        res,
        404,
        'The load photo folder could not be found for this BOL.',
        'LOAD_PHOTO_FOLDER_NOT_FOUND'
      );
    }

    const loadFolderChildren = await getAllChildrenFromFolder(
      graphToken,
      process.env.DISPATCH_ONEDRIVE_ID,
      photoMatch.loadFolder.id
    );
    const targetFolder = findUploadTypeFolder(loadFolderChildren, uploadType);

    if (!targetFolder) {
      return sendMobileUploadFailure(
        req,
        res,
        404,
        `The ${uploadType === 'pickup' ? 'Pickup' : 'Delivery'} photo folder could not be found for this load.`,
        'UPLOAD_TYPE_FOLDER_NOT_FOUND'
      );
    }

    const uploaded = [];

    for (const { file, contentType } of preparedFiles) {
      const safeName = getMobileUploadSafeFileName(file, contentType);
      const uploadUrl =
        `https://graph.microsoft.com/v1.0/drives/${encodeURIComponent(process.env.DISPATCH_ONEDRIVE_ID)}` +
        `/items/${encodeURIComponent(targetFolder.id)}:/${encodeURIComponent(safeName)}:/content`;

      try {
        const storedFile = await withMobileUploadFileBufferSlot(() =>
          graphPutFileStream(
            graphToken,
            uploadUrl,
            file.path,
            file.size,
            contentType
          )
        );

        uploaded.push({
          name: storedFile.name || safeName,
          size: Number(storedFile.size || file.size || 0)
        });
      } finally {
        await cleanupMobileUploadFiles([file], req);
      }
    }

    console.info('Mobile upload completed', {
      ...getMobileUploadLogContext(req),
      uploadedCount: uploaded.length
    });

    return res.status(201).json({
      success: true,
      load: {
        id: String(selectedItem.id || ''),
        BOL: bol,
        Origin: getMobileHomeText(fields.Shipment_x0020_Origin),
        Destination: getMobileHomeText(fields.Shipment_x0020_Destination)
      },
      uploadType,
      uploaded
    });
  } catch (error) {
    logMobileUploadFailure(req, error);
    const failure = getMobileUploadErrorResponse(error);

    if (!res.headersSent) {
      return res.status(failure.status).json({
        success: false,
        error: failure.message
      });
    }
  } finally {
    await cleanupMobileUploadFiles(req.files, req);
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  logServerMemory('Server memory baseline');
});
