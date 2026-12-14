import express from "express";
import Database from "better-sqlite3";
import { createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ADMIN_ROLE, VOUCHER_ROLE, openAuthStore } from "./auth-store.js";
import {
  AIRPORT_COUNTS_SQL,
  EVENT_COUNT_SQL,
  EVENT_DETAIL_SQL,
  EVENT_ROWS_SQL,
  MAX_FLIGHT_SECONDS,
} from "./flight-sql.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const DOCS_DIR = path.join(ROOT_DIR, "docs");
const APP_VERSION = readPackageVersion();
const DEFAULT_DATA_DIR = process.env.PJET_DATA_DIR || path.join(ROOT_DIR, "data");
const DEFAULT_DB_DIR = path.join(DEFAULT_DATA_DIR, "pjet");
// The flight ledger is produced and kept current by a separate adsbfi-proxy
// installation; PJET only reads it.
const DEFAULT_ADSBFI_DB_DIR = path.resolve(ROOT_DIR, "..", "adsbfi-proxy", "data", "db");
const COOKIE_NAME = "pjet_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const LOGIN_ATTEMPTS = new Map();
const DEFAULT_SQLITE_CACHE_KIB = 262_144;
const DEFAULT_SQLITE_MMAP_BYTES = 2_147_418_112;
const DEFAULT_EMISSIONS_CACHE_MAX = 100_000;
const INGEST_SLOT_MINUTES = 30;
const EUROCONTROL_FAST_METHODOLOGY = "eurocontrol_fast";
const EUROCONTROL_FAST_LABEL = "EUROCONTROL Fast Model";

function environment(name, fallback = "") {
  return process.env[name] || fallback;
}

const parsedEmissionsCacheMax = Number(
  environment("PJET_EMISSIONS_CACHE_MAX", DEFAULT_EMISSIONS_CACHE_MAX)
);
const EMISSIONS_CACHE_MAX = Number.isFinite(parsedEmissionsCacheMax) ? Math.max(0, parsedEmissionsCacheMax) : DEFAULT_EMISSIONS_CACHE_MAX;
// Search limits for voucher logins (admins are exempt). SQLite queries run on the main
// thread, so the main protection is one search at a time per voucher: a long download
// still works, but one login can't run several in parallel. Window and airport caps are
// available but off by default (0 = no cap).
function nonNegativeSetting(name, fallback) {
  const value = Number(environment(name, fallback));
  return Number.isFinite(value) ? Math.max(0, value) : fallback;
}
const VOUCHER_MAX_SEARCH_DAYS = nonNegativeSetting("PJET_MAX_SEARCH_DAYS", 0);
const VOUCHER_MAX_SEARCH_AIRPORTS = nonNegativeSetting("PJET_MAX_SEARCH_AIRPORTS", 0);
const VOUCHER_SEARCHES_RUNNING = new Map();
const MODEL_DISPLAY_CACHE = new Map();
const EUROCONTROL_ICAO_CACHE = new Map();
const EUROCONTROL_ROUTE_CACHE = new Map();
const EUROCONTROL_FAST_ESTIMATE_CACHE = new Map();

function readPackageVersion() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
    return typeof manifest.version === "string" && manifest.version ? manifest.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const EARTH_RADIUS_KM = 6371;
const KM_PER_NM = 1.852;
const EUROCONTROL_GCD_CORRECTION_KM = 95;
const EUROCONTROL_MAX_DISTANCE_NM = 999_999;
// EU/EEA/Swiss ETS Jet A/A-1 factor in force since 2024-01-01; the SET 2025
// (v5.15) workbook applies it to every row whose own CO2_COEFF is >= 3.15
// (jets and turboprops), leaving the 3.10 piston factor untouched.
const EUROCONTROL_JET_TURBOPROP_CO2_COEFF = 3.16;
const EUROCONTROL_CURVES_PATH = path.resolve(process.env.PJET_EUROCONTROL_CURVES || path.join(DEFAULT_DATA_DIR, "eurocontrol.csv"));
const EUROCONTROL_CURVES = loadEurocontrolCurves(EUROCONTROL_CURVES_PATH);
// The only emissions model. Its SET curves are licensed data kept outside the
// repository; without them every flight is reported as unestimated.
const EMISSIONS_MODEL = {
  value: EUROCONTROL_FAST_METHODOLOGY,
  label: EUROCONTROL_FAST_LABEL,
  available: EUROCONTROL_CURVES.size > 0,
};
if (!EMISSIONS_MODEL.available) {
  console.warn(`No EUROCONTROL SET curves at ${EUROCONTROL_CURVES_PATH}; emissions will not be estimated.`);
}
// Model-text patterns that resolve an aircraft without a registry ICAO type
// designator to a SET curve.
const EUROCONTROL_AIRCRAFT_CODE_PATTERNS = [
  [/\b560XLS?\b|CITATION (EXCEL|XLS)/, "C56X"],
  [/\bEMB\s*505\b|PHENOM 300/, "E55P"],
  [/\b525B\b|CITATION CJ3/, "C25B"],
  [/LEARJET.*\b45(XR)?\b|\bLEAR\s*45\b/, "LJ45"],
  [/LEARJET.*\b40(XR)?\b|\bLEAR\s*40\b/, "LJ40"],
  [/LEARJET.*\b70\b|\bLEAR\s*70\b/, "LJ70"],
  [/LEARJET.*\b75\b|\bLEAR\s*75\b/, "LJ75"],
  [/\bGULFSTREAM G280\b|\bG280\b/, "G280"],
  [/\bTEXTRON.*\b700\b|\bCESSNA.*\b700\b|CITATION LONGITUDE/, "C700"],
  [/\bFALCON 2000(EX|LX|LXS)?\b|MYSTERE FALCON 2000/, "F2TH"],
  [/\bHAWKER (750|800|800XP|850XP|900XP)\b|\b800XP\b|\b850XP\b|\b900XP\b/, "H25B"],
  [/\bHAWKER 1000\b|\b1000A\b|\b1000B\b/, "H25C"],
  [/\bCITATION X\b|\bCESSNA.*\b750\b|\b750\b/, "C750"],
  [/\b525A\b|CITATION CJ2/, "C25A"],
  [/\b525C\b|CITATION CJ4/, "C25C"],
  [/CITATION M2\b/, "C25M"],
  [/\bCESSNA.*\b525\b|\bTEXTRON.*\b525\b|CITATIONJET|CITATION JET|CITATION CJ1\b/, "C525"],
  [/\bBEECHJET\b|\b400A\b|HAWKER 400(XP)?\b/, "BE40"],
  [/\bMU[\s-]?300\b/, "MU30"],
  [/\bGVII[\s-]?G600\b|\bGULFSTREAM G600\b|\bG600\b/, "GA6C"],
  [/\bGVII[\s-]?G500\b|\bGULFSTREAM G500\b|\bG500\b/, "GA5C"],
  [/\bGVI\b|\bGULFSTREAM G650(ER)?\b|\bG650(ER)?\b/, "GLF6"],
  [/\bGV[\s-]?SP\b|\bGULFSTREAM G550\b|\bG550\b|\bGULFSTREAM G5\b|\bGULFSTREAM G-V\b|\bG-V\b/, "GLF5"],
  [/\bGIV[\s-]?X\b|\bGULFSTREAM G450\b|\bG450\b|\bGULFSTREAM G400\b|\bG[\s-]?IV\b|\bGIV\b/, "GLF4"],
  [/\bG[\s-]?V\b/, "GLF5"],
  [/\bHAWKER 4000\b|\b4000\b/, "HA4T"],
  [/\bEMB\s*545\b|LEGACY 450|PRAETOR 500/, "E545"],
  [/\bEMB\s*550\b|LEGACY 500|PRAETOR 600/, "E550"],
  [/\bPC[\s-]?24\b/, "PC24"],
  [/\bFALCON 900/, "F900"],
  [/\bSF[\s-]?50\b|VISION JET/, "SF50"],
  [/\bCESSNA.*\b680A\b|\bTEXTRON.*\b680A\b|CITATION LATITUDE/, "C68A"],
  [/\bCESSNA.*\b680\b|\bTEXTRON.*\b680\b|CITATION SOVEREIGN/, "C680"],
  [/\bCESSNA.*\b650\b|CITATION III|CITATION VII/, "C650"],
  [/\bHA[\s-]?420\b|HONDAJET|HONDA JET/, "HDJT"],
  [/\bEMB\s*500\b|PHENOM 100/, "E50P"],
  [/\bFALCON 7X\b/, "FA7X"],
  [/\bFALCON 8X\b/, "FA8X"],
  [/\bFALCON 6X\b/, "FA6X"],
  [/LEARJET.*\b60\b|\bLEAR\s*60\b/, "LJ60"],
  [/\bCESSNA.*\b510\b|CITATION MUSTANG|MUSTANG/, "C510"],
  [/\bGULFSTREAM 200\b|\bGULFSTREAM G200\b|\bG200\b|\bGALAXY\b|\b1126\b/, "GALX"],
  [/\bGULFSTREAM G150\b|\bG150\b/, "G150"],
  [/\bPREMIER\b|\bHAWKER 200\b|\bRAYTHEON.*\b390\b|\bBEECH.*\b390\b|\b390\b/, "PRM1"],
  [/\bEMB[\s-]?135BJ\b|LEGACY 600|LEGACY 650/, "E35L"],
  [/\bCL[\s-]?600[\s-]?2B16\b|\bCL[\s-]?600 CHALLENGER\b|CHALLENGER (604|605|650)|CANADAIR CHALLENGER/, "CL60"],
  [/LEARJET.*\b31A?\b|\bLEAR\s*31A?\b/, "LJ31"],
  [/LEARJET.*\b35A?\b|\bLEAR\s*35A?\b/, "LJ35"],
  [/LEARJET.*\b55[BC]?\b|\bLEAR\s*55[BC]?\b/, "LJ55"],
  [/\bFALCON 10\b/, "FA10"],
  [/\bFALCON 20\b/, "FA20"],
  [/\bFALCON 50\b|MYSTERE[\s-]?FALCON 50/, "FA50"],
  [/\bBAE 125 800A\b|\bBAE 125 800\b|\b125 800A\b|\b125 800\b/, "H25B"],
  [/\b1125\b|WESTWIND ASTRA|\bASTRA\b/, "ASTR"],
  [/\b1124\b|IAI.*WESTWIND|ISRAEL.*WESTWIND/, "WW24"],
  [/SABRELINER|\bNA[\s-]?265\b/, "SBR1"],
  [/\bEA5[05]0\b|\bEA\s*5[05]0\b|ECLIPSE.*\b5[05]0\b/, "EA50"],
  [/\bBD[\s-]?100.*CHALLENGER 350|CHALLENGER 350|CHALLENGER 3500|\bCL35\b/, "CL35"],
  [/\bBD[\s-]?100|CHALLENGER 300|\bCL30\b/, "CL30"],
  [/\bGLOBAL 5500\b|\bGL5T\b/, "GL5T"],
  [/\bGLOBAL (7000|7500|8000)\b|\bGL7T\b|\bBD[\s-]?700[\s-]?2A12\b/, "GL7T"],
  [/\bBD[\s-]?700\b|GLOBAL (5000|6000|6500|EXPRESS)|\bGLEX\b/, "GLEX"],
  [/\bGULFSTREAM G700\b|\bG700\b/, "GA7C"],
  [/\bGULFSTREAM G800\b|\bG800\b/, "GA8C"],
  [/\bCESSNA.*\bS550\b|\bS550\b|CITATION S2|CITATION S II\b/, "C550"],
  [/\bCESSNA.*\b551\b|\b551\b|CITATION II SP\b|CITATION 2SP\b/, "C551"],
  [/CITATION BRAVO|\b550B\b/, "C55B"],
  [/\bCESSNA.*\b550\b|CITATION II\b|\b550\b/, "C550"],
  [/\bCESSNA.*\b560\b|CITATION V\b|CITATION ULTRA|CITATION ENCORE|\b560\b/, "C560"],
  [/\bCESSNA.*\b501\b|CITATION 1SP\b|CITATION I SP\b/, "C501"],
  [/\bCESSNA.*\b500\b|CITATION I\b|CITATION 1\b/, "C500"],
];

function parseArgs(argv) {
  const args = {
    host: process.env.HOST || "127.0.0.1",
    port: Number(process.env.PORT || 8080),
    dbDir: environment("PJET_DB_DIR", DEFAULT_DB_DIR),
    adsbfiDbDir: environment("PJET_ADSBFI_DB_DIR", environment("ADSBFI_DB_DIR", DEFAULT_ADSBFI_DB_DIR)),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--host") args.host = argv[++index];
    else if (value === "--port") args.port = Number(argv[++index]);
    else if (value === "--db-dir") args.dbDir = argv[++index];
    else if (value === "--adsbfi-db-dir") args.adsbfiDbDir = argv[++index];
  }
  return args;
}

function escapeSqlString(value) {
  return String(value).replaceAll("'", "''");
}

function openDatabase(adsbfiDbDir) {
  const eventsPath = path.join(adsbfiDbDir, "events.sqlite");
  const airportsPath = path.join(adsbfiDbDir, "airports.sqlite");
  const aircraftPath = path.join(adsbfiDbDir, "aircraft.sqlite");
  for (const required of [eventsPath, airportsPath, aircraftPath]) {
    if (!fs.existsSync(required)) {
      throw new Error(`Missing ${required}; set PJET_ADSBFI_DB_DIR to an adsbfi-proxy database directory`);
    }
  }
  const cacheKiB = Number(environment("PJET_SQLITE_CACHE_KIB", DEFAULT_SQLITE_CACHE_KIB));
  const mmapBytes = Number(environment("PJET_SQLITE_MMAP_BYTES", DEFAULT_SQLITE_MMAP_BYTES));
  const db = new Database(eventsPath, { fileMustExist: true });
  db.exec(`
    ATTACH DATABASE '${escapeSqlString(airportsPath)}' AS airports;
    ATTACH DATABASE '${escapeSqlString(aircraftPath)}' AS aircraft;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -${Number.isFinite(cacheKiB) && cacheKiB > 0 ? Math.round(cacheKiB) : DEFAULT_SQLITE_CACHE_KIB};
    PRAGMA mmap_size = ${Number.isFinite(mmapBytes) && mmapBytes > 0 ? Math.round(mmapBytes) : DEFAULT_SQLITE_MMAP_BYTES};
    PRAGMA query_only = ON;
  `);
  const hasEndpoints = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'endpoints'").get();
  if (!hasEndpoints) {
    throw new Error(`${eventsPath} has no endpoints table; it must be an adsbfi-proxy movement ledger`);
  }
  const aircraftColumns = new Set(db.prepare("SELECT name FROM aircraft.pragma_table_info('aircraft')").all().map((row) => row.name));
  if (!aircraftColumns.has("icao_type")) {
    throw new Error(`${aircraftPath} is missing the icao_type column; rebuild it with "adsbfi-proxy import-aircraft"`);
  }
  return db;
}

function icaoHex(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return "";
  return numeric.toString(16).padStart(6, "0");
}

function toIso(value) {
  if (value === null || value === undefined) return null;
  return new Date(Number(value) * 1000).toISOString();
}

function readLedgerMeta(db) {
  const values = Object.fromEntries(db.prepare("SELECT key, value FROM meta").all().map((row) => [row.key, row.value]));
  const ledger = {
    inferenceVersion: values.inference_version || null,
    ledgerSchema: values.ledger_schema || null,
  };
  if (values.endpoint_count && values.min_endpoint_ts && values.max_endpoint_ts) {
    return {
      ...ledger,
      count: Number(values.endpoint_count),
      min_ts: Number(values.min_endpoint_ts),
      max_ts: Number(values.max_endpoint_ts),
      source: "meta",
    };
  }
  return {
    ...ledger,
    ...db.prepare("SELECT COUNT(*) AS count, MIN(ts) AS min_ts, MAX(ts) AS max_ts FROM endpoints").get(),
    source: "endpoints_scan",
  };
}

function readEventRange(db) {
  const started = performance.now();
  const ledgerRow = readLedgerMeta(db);
  return {
    movements: Number(ledgerRow.count || 0),
    minTime: toIso(ledgerRow.min_ts),
    maxTime: toIso(ledgerRow.max_ts),
    source: ledgerRow.source,
    queryMs: roundNumber(performance.now() - started, 3),
  };
}

function readProcessedMeta(adsbfiDbDir) {
  const statePath = path.join(adsbfiDbDir, "build_state.sqlite");
  if (!fs.existsSync(statePath)) return null;
  const stateDb = new Database(statePath, { readonly: true, fileMustExist: true });
  try {
    return stateDb
      .prepare(
        `
        SELECT
          COUNT(*) AS processed_count,
          MAX(slot_ts) AS max_slot_ts
        FROM processed_files
        `
      )
      .get();
  } finally {
    stateDb.close();
  }
}

function fileSize(pathname) {
  try {
    return fs.statSync(pathname).size;
  } catch {
    return null;
  }
}

function databaseFileStats(adsbfiDbDir) {
  const names = [
    "events.sqlite",
    "events.sqlite-wal",
    "events.sqlite-shm",
    "airports.sqlite",
    "airports.sqlite-wal",
    "airports.sqlite-shm",
    "aircraft.sqlite",
    "aircraft.sqlite-wal",
    "aircraft.sqlite-shm",
    "build_state.sqlite",
    "build_state.sqlite-wal",
    "build_state.sqlite-shm",
  ];
  const files = names.map((name) => {
    const bytes = fileSize(path.join(adsbfiDbDir, name));
    return { name, bytes };
  });
  const totalBytes = files.reduce((total, file) => total + (file.bytes || 0), 0);
  return { totalBytes, files };
}

function readJsonFile(pathname) {
  try {
    return JSON.parse(fs.readFileSync(pathname, "utf8"));
  } catch {
    return null;
  }
}

function secondsSince(isoTime, now) {
  const timeMs = Date.parse(isoTime || "");
  return Number.isFinite(timeMs) ? Math.max(0, Math.round((now.getTime() - timeMs) / 1000)) : null;
}

function buildInfo(db, options) {
  const ledgerRow = readLedgerMeta(db);
  const processedRow = readProcessedMeta(options.adsbfiDbDir);
  const workerStatus = readJsonFile(path.join(options.adsbfiDbDir, "proxy-status.json"));
  const now = new Date();
  const maxTime = toIso(ledgerRow.max_ts);
  return {
    now: now.toISOString(),
    service: {
      name: "Private Jet Emissions Tracker",
      version: APP_VERSION,
      dataSource: "adsbfi-proxy (adsb.fi heatmaps)",
      ingestSlotMinutes: INGEST_SLOT_MINUTES,
      maxFlightHours: MAX_FLIGHT_SECONDS / 3600,
      isIngesting: Boolean(workerStatus?.build_running),
    },
    database: {
      adsbfiDbDir: options.adsbfiDbDir,
      inferenceVersion: ledgerRow.inferenceVersion,
      ledgerSchema: ledgerRow.ledgerSchema,
      movements: Number(ledgerRow.count || 0),
      minTime: toIso(ledgerRow.min_ts),
      maxTime,
      secondsSinceLatestMovement: secondsSince(maxTime, now),
      processedFiles: processedRow
        ? {
            count: Number(processedRow.processed_count || 0),
            maxSlotTime: toIso(processedRow.max_slot_ts),
          }
        : null,
      size: databaseFileStats(options.adsbfiDbDir),
    },
    ingest: workerStatus
      ? {
          processedThrough: workerStatus.processed_through || null,
          lagSeconds: workerStatus.lag_seconds ?? null,
          lastPollAt: workerStatus.last_poll_at || null,
          secondsSinceLastPoll: secondsSince(workerStatus.last_poll_at, now),
          lastBuildAt: workerStatus.last_build_at || null,
          downloadError: workerStatus.download_error || null,
          buildError: workerStatus.build_error || null,
          workerStatus,
        }
      : null,
  };
}

function markdownTitle(markdown, fallback) {
  const heading = String(markdown || "")
    .split(/\r?\n/)
    .find((line) => /^#\s+/.test(line));
  if (heading) return heading.replace(/^#\s+/, "").trim();
  return fallback
    .replace(/\.md$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

function readDocs() {
  const files = fs.existsSync(DOCS_DIR)
    ? fs
        .readdirSync(DOCS_DIR, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.md$/i.test(entry.name))
        .map((entry) => entry.name)
        .sort((left, right) => left.localeCompare(right))
    : [];
  return {
    updatedAt: new Date().toISOString(),
    docs: files.map((name) => {
      const markdown = fs.readFileSync(path.join(DOCS_DIR, name), "utf8");
      return {
        name,
        title: markdownTitle(markdown, name),
        markdown,
      };
    }),
  };
}

function renderInfoPage() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Private Jet Emissions Tracker Info</title>
    <link rel="stylesheet" href="/info.css" />
  </head>
  <body class="auth-pending">
    <main class="info-shell">
      <header class="info-header">
        <div>
          <h1>Private Jet Emissions Tracker Info</h1>
          <p id="infoUpdated">Loading</p>
        </div>
        <button type="button" id="refreshButton">Refresh</button>
      </header>
      <section id="infoStatus" class="status" aria-live="polite">Loading database status</section>
      <section id="infoContent" class="info-content"></section>
    </main>
    <div id="loginOverlay" class="login-overlay">
      <form id="loginForm" class="login-panel">
        <h2>Enter Password</h2>
        <label>
          <span>Password</span>
          <input id="passwordInput" type="password" placeholder="Password" autocomplete="current-password" />
        </label>
        <button type="submit">Open Info</button>
        <div id="loginError" class="login-error" role="alert"></div>
      </form>
    </div>
    <script src="/info.js"></script>
  </body>
</html>`;
}

function renderDocsPage() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Private Jet Emissions Tracker Docs</title>
    <link rel="stylesheet" href="/info.css" />
    <link rel="stylesheet" href="/docs.css" />
  </head>
  <body class="auth-pending">
    <main class="info-shell docs-shell">
      <header class="info-header">
        <div>
          <h1>Private Jet Emissions Tracker Docs</h1>
          <p id="docsUpdated">Loading</p>
        </div>
        <button type="button" id="refreshButton">Refresh</button>
      </header>
      <section id="docsStatus" class="status" aria-live="polite">Loading docs</section>
      <nav id="docsNav" class="docs-nav" aria-label="Documentation files"></nav>
      <section id="docsContent" class="docs-content"></section>
    </main>
    <div id="loginOverlay" class="login-overlay">
      <form id="loginForm" class="login-panel">
        <h2>Enter Password</h2>
        <label>
          <span>Password</span>
          <input id="passwordInput" type="password" placeholder="Password" autocomplete="current-password" />
        </label>
        <button type="submit">Open Docs</button>
        <div id="loginError" class="login-error" role="alert"></div>
      </form>
    </div>
    <script src="/docs.js"></script>
  </body>
</html>`;
}

function renderAdminPage() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Private Jet Emissions Tracker Admin</title>
    <link rel="stylesheet" href="/info.css" />
    <link rel="stylesheet" href="/admin.css" />
  </head>
  <body class="auth-pending">
    <main class="info-shell admin-shell">
      <header class="info-header">
        <div>
          <h1>Private Jet Emissions Tracker Admin</h1>
          <p>Manage the admin password and journalist vouchers.</p>
        </div>
        <div class="admin-header-actions">
          <button type="button" id="refreshButton">Refresh</button>
          <a class="button-link" href="/">Open PJET</a>
        </div>
      </header>
      <section id="adminStatus" class="status" aria-live="polite">Loading credentials</section>
      <div class="admin-content">
        <section class="info-section">
          <h2>Admin password</h2>
          <form id="adminPasswordForm" class="admin-form">
            <label>
              <span>Current admin password</span>
              <input id="currentAdminPassword" type="password" autocomplete="current-password" required />
            </label>
            <label>
              <span>New admin password</span>
              <input id="newAdminPassword" type="password" autocomplete="new-password" required />
            </label>
            <label>
              <span>Confirm password</span>
              <input id="confirmAdminPassword" type="password" autocomplete="new-password" required />
            </label>
            <button type="submit">Update admin password</button>
          </form>
          <p class="admin-note">Changing this password signs out every existing admin session, including this one.</p>
        </section>

        <section class="info-section">
          <h2>Journalist vouchers</h2>
          <form id="voucherForm" class="admin-form voucher-form">
            <label>
              <span>New voucher</span>
              <input id="voucherPassword" type="text" autocomplete="off" spellcheck="false" required />
            </label>
            <button type="submit">Add voucher</button>
          </form>
          <div class="table-wrap">
            <table class="voucher-table">
              <thead>
                <tr>
                  <th>Voucher ID</th>
                  <th>Queries</th>
                  <th>Created</th>
                  <th><span class="visually-hidden">Actions</span></th>
                </tr>
              </thead>
              <tbody id="voucherRows"></tbody>
            </table>
          </div>
          <p class="admin-note">Voucher values are shown only when created. Save them securely before leaving this page.</p>
          <p id="emptyVouchers" class="admin-empty" hidden>No vouchers have been added.</p>
        </section>
      </div>
    </main>

    <div id="loginOverlay" class="login-overlay">
      <form id="loginForm" class="login-panel">
        <h2>Enter Admin Password</h2>
        <label>
          <span>Admin password</span>
          <input id="passwordInput" type="password" placeholder="Password" autocomplete="current-password" />
        </label>
        <button type="submit">Open Admin</button>
        <div id="loginError" class="login-error" role="alert"></div>
      </form>
    </div>
    <script src="/admin.js"></script>
  </body>
</html>`;
}

function parseCookies(header) {
  return Object.fromEntries(
    String(header || "")
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const index = part.indexOf("=");
        if (index === -1) return [part, ""];
        const value = part.slice(index + 1);
        try {
          return [part.slice(0, index), decodeURIComponent(value)];
        } catch {
          return [part.slice(0, index), value];
        }
      })
  );
}

function base64Url(buffer) {
  return Buffer.from(buffer).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

function hmac(value, authStore) {
  return base64Url(createHmac("sha256", authStore.sessionSecret).update(value).digest());
}

function safeTokenEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function signSession(credential, issued, authStore) {
  const payload = `${credential.credentialId}.${credential.sessionVersion}.${issued}`;
  return `${payload}.${hmac(payload, authStore)}`;
}

function authenticatedCredential(request, authStore) {
  const cookies = parseCookies(request.headers.cookie || "");
  const token = cookies[COOKIE_NAME];
  if (!token) return null;
  const [credentialIdRaw, sessionVersionRaw, issuedRaw, signature, ...extra] = token.split(".");
  if (extra.length) return null;
  const credentialId = Number(credentialIdRaw);
  const sessionVersion = Number(sessionVersionRaw);
  const issued = Number(issuedRaw);
  if (!Number.isInteger(credentialId) || credentialId < 1) return null;
  if (!Number.isInteger(sessionVersion) || sessionVersion < 1) return null;
  if (!Number.isInteger(issued) || !signature) return null;
  const now = Math.floor(Date.now() / 1000);
  if (issued > now + 300 || now - issued > SESSION_TTL_SECONDS) return null;
  const payload = `${credentialIdRaw}.${sessionVersionRaw}.${issuedRaw}`;
  if (!safeTokenEqual(signature, hmac(payload, authStore))) return null;
  const credential = authStore.findById(credentialId);
  if (!credential || credential.sessionVersion !== sessionVersion) return null;
  return credential;
}

function isSecureRequest(request) {
  const forwardedProto = String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  return request.secure || forwardedProto === "https";
}

function clearSessionCookie(response) {
  response.set("set-cookie", `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
}

function isLoopbackAddress(address) {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function loginClientKey(request) {
  const peer = request.socket.remoteAddress || "unknown";
  if (!isLoopbackAddress(peer)) return peer;
  const forwarded = request.headers["x-forwarded-for"];
  if (typeof forwarded !== "string") return peer;
  return forwarded.split(",")[0].trim() || peer;
}

function loginRetryAfterSeconds(clientKey, now = Date.now()) {
  const attempt = LOGIN_ATTEMPTS.get(clientKey);
  if (!attempt) return 0;
  if (attempt.resetAt <= now) {
    LOGIN_ATTEMPTS.delete(clientKey);
    return 0;
  }
  return attempt.failures >= LOGIN_MAX_FAILURES ? Math.max(1, Math.ceil((attempt.resetAt - now) / 1000)) : 0;
}

function recordFailedLogin(clientKey, now = Date.now()) {
  const attempt = LOGIN_ATTEMPTS.get(clientKey);
  if (!attempt || attempt.resetAt <= now) {
    LOGIN_ATTEMPTS.set(clientKey, { failures: 1, resetAt: now + LOGIN_WINDOW_MS });
    return;
  }
  attempt.failures += 1;
}

function login(request, response, authStore) {
  const clientKey = loginClientKey(request);
  const retryAfter = loginRetryAfterSeconds(clientKey);
  if (retryAfter) {
    response.set("Retry-After", String(retryAfter));
    response.status(429).json({ error: "Too many login attempts; try again later" });
    return;
  }
  const password = typeof request.body?.password === "string" ? request.body.password : "";
  const credential = password ? authStore.findByPassword(password) : null;
  if (!credential) {
    recordFailedLogin(clientKey);
    response.status(401).json({ error: "Invalid password" });
    return;
  }
  LOGIN_ATTEMPTS.delete(clientKey);
  const issued = String(Math.floor(Date.now() / 1000));
  const secure = isSecureRequest(request) ? " Secure;" : "";
  response
    .set(
      "set-cookie",
      `${COOKIE_NAME}=${encodeURIComponent(signSession(credential, issued, authStore))}; Path=/; Max-Age=${SESSION_TTL_SECONDS}; HttpOnly; SameSite=Lax;${secure}`
    )
    .json({ ok: true, role: credential.role });
}

function logout(request, response) {
  clearSessionCookie(response);
  response.json({ ok: true });
}

function requireAuth(authStore) {
  return (request, response, next) => {
    const credential = authenticatedCredential(request, authStore);
    if (!credential) {
      clearSessionCookie(response);
      response.status(401).json({ error: "Authentication required" });
      return;
    }
    request.authCredential = credential;
    next();
  };
}

function requireAdmin(request, response, next) {
  if (request.authCredential?.role !== ADMIN_ROLE) {
    response.status(403).json({ error: "Admin password required" });
    return;
  }
  next();
}

// One search at a time per voucher: a new search from the same login cancels the one
// still running (the page already abandons a search when its inputs change; this makes
// the server stop working on it too). Streamed searches stop at their next chunk.
function oneSearchPerVoucher(request, response, next) {
  const credential = request.authCredential;
  if (credential?.role !== VOUCHER_ROLE) {
    next();
    return;
  }
  const key = credential.credentialId;
  const previous = VOUCHER_SEARCHES_RUNNING.get(key);
  if (previous && !previous.writableEnded) previous.destroy();
  VOUCHER_SEARCHES_RUNNING.set(key, response);
  response.once("close", () => {
    if (VOUCHER_SEARCHES_RUNNING.get(key) === response) VOUCHER_SEARCHES_RUNNING.delete(key);
  });
  next();
}

function recordSuccessfulQuery(request, authStore) {
  if (request.authCredential?.role !== VOUCHER_ROLE) return;
  authStore.incrementQueryCount(request.authCredential.credentialId);
}

function managedPassword(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    const error = new Error(`${label} is required`);
    error.statusCode = 400;
    throw error;
  }
  const password = value.trim();
  if (password.length > 200) {
    const error = new Error(`${label} must be 200 characters or fewer`);
    error.statusCode = 400;
    throw error;
  }
  return password;
}

function credentialWriteError(error) {
  if (String(error?.code || "").startsWith("SQLITE_CONSTRAINT")) {
    const conflict = new Error("That password is already in use");
    conflict.statusCode = 409;
    return conflict;
  }
  return error;
}

function parseTime(value, field) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field} is required`);
  }
  const text = value.trim();
  const parsed = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00Z` : text);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${field} must be an ISO date or datetime`);
  }
  return Math.floor(parsed / 1000);
}

function parseNumber(value, field) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${field} must be numeric`);
  }
  return parsed;
}

function normalizeAirportIds(value) {
  if (!Array.isArray(value)) {
    throw new Error("airportIds must be an array");
  }
  const ids = [...new Set(value.map((item) => Number(item)).filter((item) => Number.isInteger(item) && item > 0))];
  return ids;
}

function rowToAirport(row) {
  return {
    airportId: row.airport_id,
    code: row.code,
    name: row.name,
    latitude: row.lat_e7 / 1e7,
    longitude: row.lon_e7 / 1e7,
    airportType: row.airport_type,
  };
}

function rowToEvent(row) {
  const modelDisplay = resolveModelDisplay(row.manufacturer, row.model);
  return {
    eventId: row.event_id,
    icao: icaoHex(row.icao_id),
    registration: row.registration || row.n_number || null,
    aircraftModel: modelDisplay.modelName,
    aircraftType: row.aircraft_type || "unknown",
    takeoffTime: toIso(row.takeoff_ts),
    takeoffAirportId: row.takeoff_airport_id,
    takeoffAirportCode: row.takeoff_airport_code,
    takeoffAirportName: row.takeoff_airport_name,
    takeoffAirportLatitude: row.takeoff_lat_e7 === null ? null : row.takeoff_lat_e7 / 1e7,
    takeoffAirportLongitude: row.takeoff_lon_e7 === null ? null : row.takeoff_lon_e7 / 1e7,
    landingTime: toIso(row.landing_ts),
    landingAirportId: row.landing_airport_id,
    landingAirportCode: row.landing_airport_code,
    landingAirportName: row.landing_airport_name,
    landingAirportLatitude: row.landing_lat_e7 === null ? null : row.landing_lat_e7 / 1e7,
    landingAirportLongitude: row.landing_lon_e7 === null ? null : row.landing_lon_e7 / 1e7,
    operationMatches: row.operation_matches,
  };
}

function rowToEventSummary(row, emissions) {
  const modelDisplay = resolveModelDisplay(row.manufacturer, row.model);
  return {
    eventId: row.event_id,
    icao: icaoHex(row.icao_id),
    registration: row.registration || row.n_number || null,
    aircraftModel: modelDisplay.modelName,
    aircraftType: row.aircraft_type || "unknown",
    takeoffTime: toIso(row.takeoff_ts),
    takeoffAirportCode: row.takeoff_airport_code,
    landingTime: toIso(row.landing_ts),
    landingAirportCode: row.landing_airport_code,
    emissions: summarizeEmissionsForList(emissions),
  };
}

function rowToEventDetail(row, emissions) {
  return {
    ...rowToEvent(row),
    ownerName: row.owner_name || null,
    ownerCity: row.owner_city || null,
    ownerState: row.owner_state || null,
    ownerCountry: row.owner_country || null,
    ownerType: row.owner_type || null,
    yearManufactured: row.year_mfr || null,
    emissions: summarizeEmissionsForDetail(emissions),
  };
}

function compactModel(manufacturer, model) {
  return resolveModelDisplay(manufacturer, model).modelName;
}

function resolveModelDisplay(manufacturer, model) {
  const cacheKey = `${manufacturer || ""}\u0001${model || ""}`;
  if (MODEL_DISPLAY_CACHE.has(cacheKey)) return MODEL_DISPLAY_CACHE.get(cacheKey);
  const manufacturerText = String(manufacturer || "").trim();
  let modelText = String(model || "").trim();
  const normalizedManufacturer = normalizeAircraftText(manufacturerText);
  const normalizedModel = normalizeAircraftText(modelText);
  if (normalizedManufacturer && normalizedModel.startsWith(`${normalizedManufacturer} `)) {
    modelText = modelText.slice(manufacturerText.length).trim();
  }
  const parts = [manufacturerText, modelText].filter(Boolean);
  const modelName = parts.join(" ") || null;
  const display = {
    modelName,
    groupKey: normalizeAircraftText(modelName) || "UNKNOWN MODEL",
  };
  setBoundedCacheValue(MODEL_DISPLAY_CACHE, cacheKey, display);
  return display;
}

function normalizeAircraftText(value) {
  return String(value || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function parseCsvRows(text) {
  const [headerLine, ...lines] = String(text || "").trim().split(/\r?\n/);
  const headers = headerLine.split(",");
  return lines
    .filter(Boolean)
    .map((line) => {
      const values = line.split(",");
      return Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ""]));
    });
}

function numericCsvValue(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function loadEurocontrolCurves(filename) {
  if (!filename || !fs.existsSync(filename)) return new Map();
  const rows = parseCsvRows(fs.readFileSync(filename, "utf8"));
  return new Map(
    rows
      .filter((row) => row.ICAO_TYPE_CODE)
      .map((row) => {
        const rowCo2Coefficient = numericCsvValue(row.CO2_COEFF);
        return [
          row.ICAO_TYPE_CODE,
          {
            aircraftIcaoCode: row.ICAO_TYPE_CODE,
            co2Coefficient:
              rowCo2Coefficient !== null && rowCo2Coefficient >= 3.15
                ? EUROCONTROL_JET_TURBOPROP_CO2_COEFF
                : rowCo2Coefficient,
            correctionFactor: numericCsvValue(row.CORR_FACTOR) ?? 1,
            breakpointsNm: [numericCsvValue(row.BreakPoint_1), numericCsvValue(row.BreakPoint_2)],
            slopesKgPerNm: [numericCsvValue(row.Slope_1), numericCsvValue(row.Slope_2), numericCsvValue(row.Slope_3)],
            interceptsKg: [numericCsvValue(row.Intercept_1), numericCsvValue(row.Intercept_2), numericCsvValue(row.Intercept_3)],
          },
        ];
      })
  );
}

// Registry designators that lack a SET curve but are variants of a type that
// has one, and are close enough to share it.
const EUROCONTROL_REGISTRY_TYPE_ALIASES = new Map([
  ["E45X", "E145"], // EMB-145XR: same fuselage as the EMB-145, extended range
]);
// Registry designators the registries themselves get wrong often enough that a
// model-text pattern match should win when the two disagree. G200: some
// registries tag Gulfstream G200s with the Giles G-200 kit plane's designator.
const EUROCONTROL_DISTRUSTED_REGISTRY_TYPES = new Set(["G200"]);

const EUROCONTROL_REGISTRY_BASIS = "registry ICAO type designator";
const EUROCONTROL_PATTERN_BASIS = "model text pattern";

function resolveEurocontrolIcaoCode(row) {
  const registryType = typeof row.icao_type === "string" ? row.icao_type.trim().toUpperCase() : "";
  const cacheKey = `${registryType}\u0001${row.manufacturer || ""}\u0001${row.model || ""}`;
  if (EUROCONTROL_ICAO_CACHE.has(cacheKey)) return EUROCONTROL_ICAO_CACHE.get(cacheKey);
  const text = normalizeAircraftText([row.manufacturer, row.model].filter(Boolean).join(" "));
  const match = text ? EUROCONTROL_AIRCRAFT_CODE_PATTERNS.find(([pattern]) => pattern.test(text)) : null;
  const patternCode = match?.[1] || null;
  let resolved = null;
  if (registryType) {
    const registryCode = EUROCONTROL_REGISTRY_TYPE_ALIASES.get(registryType) || registryType;
    if (EUROCONTROL_DISTRUSTED_REGISTRY_TYPES.has(registryCode) && patternCode && patternCode !== registryCode) {
      resolved = { code: patternCode, basis: EUROCONTROL_PATTERN_BASIS };
    } else {
      resolved = { code: registryCode, basis: EUROCONTROL_REGISTRY_BASIS };
    }
  } else if (patternCode) {
    resolved = { code: patternCode, basis: EUROCONTROL_PATTERN_BASIS };
  }
  setBoundedCacheValue(EUROCONTROL_ICAO_CACHE, cacheKey, resolved);
  return resolved;
}

function eurocontrolCurveForRow(row) {
  const resolved = resolveEurocontrolIcaoCode(row);
  const aircraftIcaoCode = resolved?.code || null;
  return {
    aircraftIcaoCode,
    aircraftIcaoCodeBasis: resolved?.basis || null,
    curve: aircraftIcaoCode ? EUROCONTROL_CURVES.get(aircraftIcaoCode) || null : null,
  };
}

function roundNumber(value, decimals = 2) {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function setBoundedCacheValue(cache, key, value) {
  if (!cache || EMISSIONS_CACHE_MAX <= 0) return;
  if (!cache.has(key) && cache.size >= EMISSIONS_CACHE_MAX) {
    cache.delete(cache.keys().next().value);
  }
  cache.set(key, value);
}

function haversineKm(startLat, startLon, endLat, endLon) {
  const startLatRad = (startLat * Math.PI) / 180;
  const startLonRad = (startLon * Math.PI) / 180;
  const endLatRad = (endLat * Math.PI) / 180;
  const endLonRad = (endLon * Math.PI) / 180;
  const deltaLat = endLatRad - startLatRad;
  const deltaLon = endLonRad - startLonRad;
  const haversineTerm =
    Math.sin(deltaLat / 2) ** 2 + Math.cos(startLatRad) * Math.cos(endLatRad) * Math.sin(deltaLon / 2) ** 2;
  const centralAngle = 2 * Math.asin(Math.sqrt(haversineTerm));
  return EARTH_RADIUS_KM * centralAngle;
}

function routeDistanceCacheKey(row) {
  return `${row.takeoff_airport_id}\u0001${row.landing_airport_id}`;
}

function eurocontrolEstimateCacheKey(aircraftIcaoCode, routeCacheKey, detail) {
  return `${aircraftIcaoCode || ""}\u0001${detail ? "detail" : "list"}\u0001${routeCacheKey}`;
}

function routeCoordinatesForRow(row) {
  const startLat = row.takeoff_lat_e7 / 1e7;
  const startLon = row.takeoff_lon_e7 / 1e7;
  const endLat = row.landing_lat_e7 / 1e7;
  const endLon = row.landing_lon_e7 / 1e7;
  if (
    !Number.isFinite(startLat) ||
    !Number.isFinite(startLon) ||
    !Number.isFinite(endLat) ||
    !Number.isFinite(endLon)
  ) {
    return null;
  }
  return { startLat, startLon, endLat, endLon };
}

function eurocontrolRouteDistance(row, routeCache = null) {
  const routeCacheKey = routeDistanceCacheKey(row);
  let routeDistance = routeCache?.get(routeCacheKey);
  if (routeDistance) return routeDistance;
  const coordinates = routeCoordinatesForRow(row);
  if (!coordinates) return null;
  const greatCircleKm = haversineKm(coordinates.startLat, coordinates.startLon, coordinates.endLat, coordinates.endLon);
  const greatCircleNm = greatCircleKm / KM_PER_NM;
  const correctedDistanceKm = greatCircleKm + EUROCONTROL_GCD_CORRECTION_KM;
  const correctedDistanceNm = correctedDistanceKm / KM_PER_NM;
  routeDistance = {
    greatCircleKm,
    greatCircleNm,
    correctedDistanceKm,
    correctedDistanceNm,
    gcdCorrectionKm: EUROCONTROL_GCD_CORRECTION_KM,
    gcdCorrectionNm: EUROCONTROL_GCD_CORRECTION_KM / KM_PER_NM,
  };
  setBoundedCacheValue(routeCache, routeCacheKey, routeDistance);
  return routeDistance;
}

function interpolateEurocontrolFuelKg(curve, distanceNm) {
  const breakPoint1 = curve.breakpointsNm[0];
  const breakPoint2 = Number.isFinite(curve.breakpointsNm[1]) ? curve.breakpointsNm[1] : EUROCONTROL_MAX_DISTANCE_NM;
  const xp = [0, breakPoint1, breakPoint2, EUROCONTROL_MAX_DISTANCE_NM];
  const yp = [
    curve.interceptsKg[0],
    curve.interceptsKg[0] + curve.slopesKgPerNm[0] * breakPoint1,
    Number.isFinite(curve.interceptsKg[1]) && Number.isFinite(curve.slopesKgPerNm[1])
      ? curve.interceptsKg[1] + curve.slopesKgPerNm[1] * breakPoint2
      : null,
    Number.isFinite(curve.interceptsKg[2]) && Number.isFinite(curve.slopesKgPerNm[2])
      ? curve.interceptsKg[2] + curve.slopesKgPerNm[2] * EUROCONTROL_MAX_DISTANCE_NM
      : null,
  ];
  const firstMissing = xp.findIndex((value, index) => !Number.isFinite(value) || !Number.isFinite(yp[index]));
  const usableXp = firstMissing === -1 ? xp : xp.slice(0, Math.max(2, firstMissing));
  const usableYp = firstMissing === -1 ? yp : yp.slice(0, Math.max(2, firstMissing));
  const i = usableXp.findIndex((value) => value > distanceNm);
  const upperIndex = i === -1 ? usableXp.length - 1 : Math.min(Math.max(i, 1), usableXp.length - 1);
  const lowerIndex = Math.max(upperIndex - 1, 0);
  const lowerX = usableXp[lowerIndex];
  const upperX = usableXp[upperIndex];
  const lowerY = usableYp[lowerIndex];
  const upperY = usableYp[upperIndex];
  const rawFuelKg = (distanceNm - lowerX) * ((upperY - lowerY) / (upperX - lowerX)) + lowerY;
  return {
    rawFuelKg,
    fuelKg: rawFuelKg * curve.correctionFactor,
    segmentIndex: upperIndex,
    segmentLabel: `Segment ${upperIndex}`,
    segmentStartNm: lowerX,
    segmentEndNm: upperX,
    segmentStartFuelKg: lowerY,
    segmentEndFuelKg: upperY,
    segmentSlopeKgPerNm: (upperY - lowerY) / (upperX - lowerX),
  };
}

function estimateEurocontrolFastEmissions(row, options = {}) {
  const detail = options.detail === true;
  const routeCache = options.routeCache || null;
  const estimateCache = options.estimateCache || null;
  const { aircraftIcaoCode, aircraftIcaoCodeBasis, curve } = eurocontrolCurveForRow(row);
  const routeCacheKey = routeDistanceCacheKey(row);
  const estimateCacheKey = estimateCache
    ? eurocontrolEstimateCacheKey(aircraftIcaoCode, routeCacheKey, detail)
    : null;
  if (estimateCache && estimateCache.has(estimateCacheKey)) return estimateCache.get(estimateCacheKey);
  const base = {
    methodology: EUROCONTROL_FAST_METHODOLOGY,
    label: EUROCONTROL_FAST_LABEL,
    scope: "whole_flight",
    scopeLabel: "Whole flight",
    gasBasis: "CO2 from fuel burn",
    aircraftIcaoCode,
  };
  if (!EMISSIONS_MODEL.available) {
    const estimate = { ...base, totalCo2eKg: null, unsupportedReason: "emissions_curves_unavailable" };
    setBoundedCacheValue(estimateCache, estimateCacheKey, estimate);
    return estimate;
  }
  if (!aircraftIcaoCode) {
    const estimate = { ...base, totalCo2eKg: null, unsupportedReason: "aircraft_not_supported" };
    setBoundedCacheValue(estimateCache, estimateCacheKey, estimate);
    return estimate;
  }
  if (!curve) {
    const estimate = { ...base, totalCo2eKg: null, unsupportedReason: "aircraft_not_in_method_dataset" };
    setBoundedCacheValue(estimateCache, estimateCacheKey, estimate);
    return estimate;
  }
  const routeDistance = eurocontrolRouteDistance(row, routeCache);
  if (!routeDistance) {
    const estimate = { ...base, totalCo2eKg: null, unsupportedReason: "missing_route_coordinates" };
    setBoundedCacheValue(estimateCache, estimateCacheKey, estimate);
    return estimate;
  }
  const interpolation = interpolateEurocontrolFuelKg(curve, routeDistance.correctedDistanceNm);
  const co2Kg = interpolation.fuelKg * curve.co2Coefficient;
  const estimate = {
    ...base,
    totalCo2eKg: roundNumber(co2Kg),
    totalFuelKg: roundNumber(interpolation.fuelKg),
    eurocontrolCurveSource: "SET 2025",
    eurocontrolCurveBasis: aircraftIcaoCodeBasis,
    ...(detail
      ? {
          ...routeDistance,
          co2Coefficient: curve.co2Coefficient,
          correctionFactor: curve.correctionFactor,
          breakpointsNm: curve.breakpointsNm.filter(Number.isFinite),
          slopesKgPerNm: curve.slopesKgPerNm.filter(Number.isFinite),
          interceptsKg: curve.interceptsKg.filter(Number.isFinite),
          rawFuelKg: interpolation.rawFuelKg,
          fuelKg: interpolation.fuelKg,
          curveSegment: interpolation.segmentLabel,
          segmentStartNm: interpolation.segmentStartNm,
          segmentEndNm: interpolation.segmentEndNm,
          segmentStartFuelKg: interpolation.segmentStartFuelKg,
          segmentEndFuelKg: interpolation.segmentEndFuelKg,
          segmentSlopeKgPerNm: interpolation.segmentSlopeKgPerNm,
        }
      : {}),
  };
  setBoundedCacheValue(estimateCache, estimateCacheKey, estimate);
  return estimate;
}

function summarizeEmissionsForList(emissions) {
  if (!emissions) return null;
  return {
    aircraftIcaoCode: emissions.aircraftIcaoCode,
    totalCo2eKg: roundNumber(emissions.totalCo2eKg),
    unsupportedReason: emissions.unsupportedReason,
  };
}

function summarizeEmissionsForDetail(emissions) {
  if (!emissions) return null;
  const { methodology, label, ...rest } = emissions;
  if (Number.isFinite(rest.totalCo2eKg)) rest.totalCo2eKg = roundNumber(rest.totalCo2eKg);
  return rest;
}

function buildModelGroups(rows, estimates) {
  const groups = new Map();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const emissions = estimates[index] || null;
    const modelDisplay = resolveModelDisplay(row.manufacturer, row.model);
    const key = modelDisplay.groupKey;
    const current = groups.get(key) || {
      modelName: modelDisplay.modelName || "Unknown model",
      totalCo2eKg: 0,
      eventCount: 0,
      estimatedEventCount: 0,
    };
    current.eventCount += 1;
    if (emissions && Number.isFinite(emissions.totalCo2eKg)) {
      current.totalCo2eKg += emissions.totalCo2eKg;
      current.estimatedEventCount += 1;
    }
    groups.set(key, current);
  }
  return [...groups.values()].map((group) => ({
    ...group,
    totalCo2eKg: group.estimatedEventCount ? roundNumber(group.totalCo2eKg) : null,
  }));
}

function summarizeEmissionsForEstimates(eventCount, estimates) {
  let totalCo2eKg = 0;
  let estimatedEventCount = 0;
  const unsupportedReasonCounts = {};
  for (const estimate of estimates) {
    if (estimate && Number.isFinite(estimate.totalCo2eKg)) {
      totalCo2eKg += estimate.totalCo2eKg;
      estimatedEventCount += 1;
    } else {
      const reason = estimate?.unsupportedReason || "unsupported";
      unsupportedReasonCounts[reason] = (unsupportedReasonCounts[reason] || 0) + 1;
    }
  }
  return {
    methodology: EMISSIONS_MODEL.value,
    label: EMISSIONS_MODEL.label,
    available: EMISSIONS_MODEL.available,
    scope: "whole_flight",
    scopeLabel: "Whole flight",
    gasBasis: "CO2 from fuel burn",
    totalCo2eKg: roundNumber(totalCo2eKg),
    estimatedEventCount,
    missingEventCount: eventCount - estimatedEventCount,
    unsupportedReasonCounts,
  };
}

function estimateEmissionRows(rows, options = {}) {
  const detail = options.detail === true;
  const estimateCache = detail ? new Map() : EUROCONTROL_FAST_ESTIMATE_CACHE;
  return rows.map((row) =>
    estimateEurocontrolFastEmissions(row, { detail, routeCache: EUROCONTROL_ROUTE_CACHE, estimateCache })
  );
}

function estimateEmissionsForRows(rows, options = {}) {
  const estimates = estimateEmissionRows(rows, options);
  return {
    estimates,
    summary: summarizeEmissionsForEstimates(rows.length, estimates),
  };
}

const EVENT_STREAM_CHUNK_SIZE = 10_000;

function createApi(db, authStore) {
  const app = express();
  app.set("trust proxy", "loopback");
  app.use("/api", (_request, response, next) => {
    response.set("Cache-Control", "no-store");
    next();
  });
  app.use(express.json({ limit: "1mb" }));

  app.post("/api/login", (request, response) => login(request, response, authStore));
  app.post("/api/logout", logout);
  app.get("/api/session", (request, response) => {
    const credential = authenticatedCredential(request, authStore);
    const cookies = parseCookies(request.headers.cookie || "");
    if (!credential && cookies[COOKIE_NAME]) clearSessionCookie(response);
    response.json({ authenticated: Boolean(credential), role: credential?.role || null });
  });

  app.get("/info", (request, response) => {
    response.type("html").send(renderInfoPage());
  });
  app.get("/docs", (request, response) => {
    response.type("html").send(renderDocsPage());
  });
  app.get("/admin", (request, response) => {
    response.type("html").send(renderAdminPage());
  });

  const publicDir = path.join(ROOT_DIR, "public");
  app.use("/", express.static(publicDir, { extensions: ["html"] }));
  app.use("/api", requireAuth(authStore));
  app.use("/api/admin", requireAdmin, (request, response, next) => {
    response.set("Cache-Control", "no-store");
    next();
  });

  app.get("/api/admin/vouchers", (request, response) => {
    response.json({ vouchers: authStore.listVouchers() });
  });

  app.post("/api/admin/vouchers", (request, response, next) => {
    try {
      const password = managedPassword(request.body?.password, "Voucher");
      const credentialId = authStore.createVoucher(password);
      response.status(201).json({ credentialId, vouchers: authStore.listVouchers() });
    } catch (error) {
      next(credentialWriteError(error));
    }
  });

  app.delete("/api/admin/vouchers/:credentialId", (request, response, next) => {
    try {
      const credentialId = Number(request.params.credentialId);
      if (!Number.isInteger(credentialId) || credentialId < 1) {
        const error = new Error("Invalid voucher ID");
        error.statusCode = 400;
        throw error;
      }
      if (!authStore.deleteVoucher(credentialId)) {
        response.status(404).json({ error: "Voucher not found" });
        return;
      }
      response.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  app.put("/api/admin/password", (request, response, next) => {
    try {
      const currentPassword = managedPassword(request.body?.currentPassword, "Current admin password");
      const password = managedPassword(request.body?.password, "New admin password");
      if (!authStore.updateAdminPassword(request.authCredential.credentialId, currentPassword, password)) {
        const error = new Error("Current admin password is incorrect");
        error.statusCode = 400;
        throw error;
      }
      clearSessionCookie(response);
      response.json({ ok: true, reauthenticate: true });
    } catch (error) {
      next(credentialWriteError(error));
    }
  });

  app.get("/api/meta", (request, response, next) => {
    try {
      const eventRange = readEventRange(db);
      const aircraftTypes = db
        .prepare("SELECT label FROM aircraft.aircraft_types ORDER BY label")
        .all()
        .map((row) => row.label);
      const airportTypes = db
        .prepare("SELECT label FROM airports.airport_types ORDER BY label")
        .all()
        .map((row) => row.label);
      response.json({
        version: APP_VERSION,
        movements: eventRange.movements,
        minTime: eventRange.minTime,
        maxTime: eventRange.maxTime,
        eventRangeSource: eventRange.source,
        eventRangeQueryMs: eventRange.queryMs,
        aircraftTypes,
        airportTypes,
        emissionsModel: EMISSIONS_MODEL,
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/events/range", (request, response, next) => {
    try {
      response.json(readEventRange(db));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/info", (request, response, next) => {
    try {
      response.json(buildInfo(db, args));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/docs", (request, response, next) => {
    try {
      response.json(readDocs());
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/airports", (request, response, next) => {
    try {
      const minLat = parseNumber(request.query.minLat, "minLat");
      const maxLat = parseNumber(request.query.maxLat, "maxLat");
      const minLon = parseNumber(request.query.minLon, "minLon");
      const maxLon = parseNumber(request.query.maxLon, "maxLon");
      const airportType = typeof request.query.type === "string" && request.query.type.trim() ? request.query.type.trim() : null;
      const excludeType =
        typeof request.query.excludeType === "string" && request.query.excludeType.trim()
          ? request.query.excludeType.trim()
          : null;
      const params = {
        minLatE7: Math.round(Math.min(minLat, maxLat) * 1e7),
        maxLatE7: Math.round(Math.max(minLat, maxLat) * 1e7),
        minLonE7: Math.round(Math.min(minLon, maxLon) * 1e7),
        maxLonE7: Math.round(Math.max(minLon, maxLon) * 1e7),
        airportType,
        excludeType,
      };
      const rows = db
        .prepare(
          `
          SELECT a.airport_id, a.code, a.name, a.lat_e7, a.lon_e7, t.label AS airport_type
          FROM airports.airports a
          JOIN airports.airport_types t ON t.airport_type_id = a.airport_type_id
          WHERE a.lat_e7 BETWEEN @minLatE7 AND @maxLatE7
            AND a.lon_e7 BETWEEN @minLonE7 AND @maxLonE7
            AND (@airportType IS NULL OR t.label = @airportType)
            AND (@excludeType IS NULL OR t.label != @excludeType)
          ORDER BY a.code
          `
        )
        .all(params);
      response.json({
        count: rows.length,
        airports: rows.map(rowToAirport),
      });
    } catch (error) {
      next(error);
    }
  });

  function parseEventQuery(payload, credential) {
    const startTs = parseTime(payload.start, "start");
    const endTs = parseTime(payload.end, "end");
    if (endTs <= startTs) {
      throw new Error("end must be after start");
    }
    const airportIds = normalizeAirportIds(payload.airportIds);
    if (credential?.role !== ADMIN_ROLE) {
      if (VOUCHER_MAX_SEARCH_DAYS && endTs - startTs > VOUCHER_MAX_SEARCH_DAYS * 86_400) {
        throw new Error(`the search window must be ${VOUCHER_MAX_SEARCH_DAYS} days or less; split longer periods`);
      }
      if (VOUCHER_MAX_SEARCH_AIRPORTS && airportIds.length > VOUCHER_MAX_SEARCH_AIRPORTS) {
        throw new Error(`a search must cover ${VOUCHER_MAX_SEARCH_AIRPORTS} airports or fewer`);
      }
    }
    const aircraftType =
      typeof payload.aircraftType === "string" && payload.aircraftType.trim() ? payload.aircraftType.trim() : null;
    return {
      startTs,
      endTs,
      aircraftType,
      airportIds,
    };
  }

  function eventSqlParams(query) {
    return {
      startTs: query.startTs,
      endTs: query.endTs,
      aircraftType: query.aircraftType,
      airportIdsJson: JSON.stringify(query.airportIds),
      maxFlightSeconds: MAX_FLIGHT_SECONDS,
    };
  }

  function emptyEventQueryResult(query) {
    return {
      startTs: query.startTs,
      endTs: query.endTs,
      aircraftType: query.aircraftType,
      airportIds: query.airportIds,
      events: [],
      modelGroups: [],
      airportCounts: [],
      emissions: estimateEmissionsForRows([]).summary,
    };
  }

  function queryAirportCounts(params) {
    return db
      .prepare(AIRPORT_COUNTS_SQL)
      .all(params)
      .map((row) => ({
        airportId: row.airport_id,
        code: row.code,
        name: row.name,
        latitude: row.lat_e7 / 1e7,
        longitude: row.lon_e7 / 1e7,
        airportType: row.airport_type,
        operations: Number(row.operations || 0),
        takeoffs: Number(row.takeoffs || 0),
        landings: Number(row.landings || 0),
      }));
  }

  function queryEventCount(params) {
    return Number(db.prepare(EVENT_COUNT_SQL).get(params)?.count || 0);
  }

  function queryEvents(payload, credential) {
    const query = parseEventQuery(payload, credential);
    if (!query.airportIds.length) {
      return emptyEventQueryResult(query);
    }
    const params = eventSqlParams(query);
    const eventRows = db.prepare(EVENT_ROWS_SQL).all(params);
    const emissionsResult = estimateEmissionsForRows(eventRows);
    const emissions = emissionsResult.summary;
    const events = eventRows.map((row, index) => rowToEventSummary(row, emissionsResult.estimates[index]));
    const modelGroups = buildModelGroups(eventRows, emissionsResult.estimates);

    const airportCounts = queryAirportCounts(params);

    return {
      startTs: query.startTs,
      endTs: query.endTs,
      aircraftType: query.aircraftType,
      airportIds: query.airportIds,
      events,
      modelGroups,
      airportCounts,
      emissions,
    };
  }

  function streamProgress(processed, total, startedAt) {
    const elapsedMs = performance.now() - startedAt;
    const eventsPerSecond = elapsedMs > 0 && processed > 0 ? processed / (elapsedMs / 1000) : null;
    const estimatedTotalMs = eventsPerSecond && total > 0 ? (total / eventsPerSecond) * 1000 : null;
    return {
      processed,
      total,
      percent: total > 0 ? roundNumber((processed / total) * 100, 1) : 100,
      elapsedMs: roundNumber(elapsedMs, 1),
      eventsPerSecond: eventsPerSecond ? roundNumber(eventsPerSecond, 1) : null,
      estimatedTotalMs: estimatedTotalMs ? roundNumber(estimatedTotalMs, 1) : null,
      remainingMs: estimatedTotalMs ? roundNumber(Math.max(0, estimatedTotalMs - elapsedMs), 1) : null,
    };
  }

  async function writeStreamJson(response, payload) {
    if (response.destroyed || response.writableEnded) return false;
    const canContinue = response.write(`${JSON.stringify(payload)}\n`);
    if (!canContinue) {
      await new Promise((resolve) => response.once("drain", resolve));
    }
    await new Promise((resolve) => setImmediate(resolve));
    return true;
  }

  async function streamEvents(payload, response, credential) {
    const query = parseEventQuery(payload, credential);
    response.status(200);
    response.set({
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    });
    response.flushHeaders?.();

    if (!query.airportIds.length) {
      const empty = emptyEventQueryResult(query);
      await writeStreamJson(response, {
        type: "meta",
        count: 0,
        airportCount: 0,
        airportCounts: [],
        chunkSize: EVENT_STREAM_CHUNK_SIZE,
        start: toIso(query.startTs),
        end: toIso(query.endTs),
        progress: streamProgress(0, 0, performance.now()),
      });
      await writeStreamJson(response, {
        type: "complete",
        count: 0,
        airportCount: 0,
        airportCounts: [],
        emissions: empty.emissions,
        events: [],
        modelGroups: [],
        progress: streamProgress(0, 0, performance.now()),
      });
      response.end();
      return;
    }

    const params = eventSqlParams(query);
    const countStarted = performance.now();
    const totalCount = queryEventCount(params);
    const countMs = performance.now() - countStarted;
    const airportCountsStarted = performance.now();
    const airportCounts = queryAirportCounts(params);
    const airportCountsMs = performance.now() - airportCountsStarted;
    const startedAt = performance.now();
    await writeStreamJson(response, {
      type: "meta",
      count: totalCount,
      airportCount: airportCounts.length,
      airportCounts,
      chunkSize: EVENT_STREAM_CHUNK_SIZE,
      start: toIso(query.startTs),
      end: toIso(query.endTs),
      timings: {
        countMs: roundNumber(countMs, 1),
        airportCountsMs: roundNumber(airportCountsMs, 1),
      },
      progress: streamProgress(0, totalCount, startedAt),
    });
    await writeStreamJson(response, {
      type: "progress",
      count: totalCount,
      airportCount: airportCounts.length,
      processed: 0,
      events: [],
      modelGroups: [],
      emissions: summarizeEmissionsForEstimates(0, []),
      progress: streamProgress(0, totalCount, startedAt),
    });

    const allRows = [];
    const allEstimates = [];
    let pendingRows = [];
    let processed = 0;

    const flushPending = async (type) => {
      const chunkRows = pendingRows;
      pendingRows = [];
      const chunkEstimates = chunkRows.length
        ? estimateEmissionRows(chunkRows)
        : [];
      for (let index = 0; index < chunkRows.length; index += 1) {
        allRows.push(chunkRows[index]);
        allEstimates.push(chunkEstimates[index] || null);
      }
      processed += chunkRows.length;
      const emissions = summarizeEmissionsForEstimates(allRows.length, allEstimates);
      const modelGroups = buildModelGroups(allRows, allEstimates);
      return writeStreamJson(response, {
        type,
        count: totalCount,
        airportCount: airportCounts.length,
        airportCounts: type === "complete" ? airportCounts : undefined,
        processed,
        events: chunkRows.map((row, index) => rowToEventSummary(row, chunkEstimates[index] || null)),
        modelGroups,
        emissions,
        progress: streamProgress(processed, totalCount, startedAt),
      });
    };

    for (const row of db.prepare(EVENT_ROWS_SQL).iterate(params)) {
      if (response.destroyed || response.writableEnded) return;
      pendingRows.push(row);
      if (pendingRows.length >= EVENT_STREAM_CHUNK_SIZE) {
        const shouldContinue = await flushPending("progress");
        if (!shouldContinue) return;
      }
    }
    await flushPending("complete");
    response.end();
  }

  async function streamEventSummary(payload, response, credential) {
    const query = parseEventQuery(payload, credential);
    response.status(200);
    response.set({
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    });
    response.flushHeaders?.();

    const startedAt = performance.now();
    if (!query.airportIds.length) {
      const emissions = estimateEmissionsForRows([]).summary;
      await writeStreamJson(response, {
        type: "complete",
        count: 0,
        emissions,
        start: toIso(query.startTs),
        end: toIso(query.endTs),
        progress: streamProgress(0, 0, startedAt),
      });
      response.end();
      return;
    }

    const params = eventSqlParams(query);
    const totalCount = queryEventCount(params);
    await writeStreamJson(response, {
      type: "meta",
      count: totalCount,
      start: toIso(query.startTs),
      end: toIso(query.endTs),
      chunkSize: EVENT_STREAM_CHUNK_SIZE,
      progress: streamProgress(0, totalCount, startedAt),
    });
    await writeStreamJson(response, {
      type: "progress",
      count: totalCount,
      processed: 0,
      start: toIso(query.startTs),
      end: toIso(query.endTs),
      progress: streamProgress(0, totalCount, startedAt),
    });

    const allEstimates = [];
    let pendingRows = [];
    let processed = 0;

    const flushPending = async (type) => {
      const chunkRows = pendingRows;
      pendingRows = [];
      const chunkEstimates = chunkRows.length
        ? estimateEmissionRows(chunkRows)
        : [];
      allEstimates.push(...chunkEstimates);
      processed += chunkRows.length;
      const emissions = summarizeEmissionsForEstimates(processed, allEstimates);
      return writeStreamJson(response, {
        type,
        count: totalCount,
        processed,
        emissions,
        start: toIso(query.startTs),
        end: toIso(query.endTs),
        progress: streamProgress(processed, totalCount, startedAt),
      });
    };

    for (const row of db.prepare(EVENT_ROWS_SQL).iterate(params)) {
      if (response.destroyed || response.writableEnded) return;
      pendingRows.push(row);
      if (pendingRows.length >= EVENT_STREAM_CHUNK_SIZE) {
        const shouldContinue = await flushPending("progress");
        if (!shouldContinue) return;
      }
    }
    await flushPending("complete");
    response.end();
  }

  function queryEventDetail(payload) {
    const eventId = Number(payload.eventId);
    if (!Number.isInteger(eventId) || eventId <= 0) {
      throw new Error("eventId must be a positive integer");
    }
    const row = db.prepare(EVENT_DETAIL_SQL).get({ eventId, maxFlightSeconds: MAX_FLIGHT_SECONDS });
    if (!row) return null;
    const emissionsResult = estimateEmissionsForRows([row], { detail: true });
    return rowToEventDetail(row, emissionsResult.estimates[0] || null);
  }

  app.post("/api/events", oneSearchPerVoucher, (request, response, next) => {
    try {
      const result = queryEvents(request.body || {}, request.authCredential);
      recordSuccessfulQuery(request, authStore);
      response.json({
        count: result.events.length,
        airportCount: result.airportCounts.length,
        emissions: result.emissions,
        events: result.events,
        modelGroups: result.modelGroups,
        airportCounts: result.airportCounts,
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/events/stream", oneSearchPerVoucher, async (request, response, next) => {
    try {
      await streamEvents(request.body || {}, response, request.authCredential);
      recordSuccessfulQuery(request, authStore);
    } catch (error) {
      if (response.headersSent) {
        await writeStreamJson(response, { type: "error", error: error.message || "Search failed" }).catch(() => false);
        response.end();
        return;
      }
      next(error);
    }
  });

  app.post("/api/events/summary", oneSearchPerVoucher, (request, response, next) => {
    try {
      const result = queryEvents(request.body || {}, request.authCredential);
      recordSuccessfulQuery(request, authStore);
      response.json({
        count: result.events.length,
        emissions: result.emissions,
        start: toIso(result.startTs),
        end: toIso(result.endTs),
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/events/summary/stream", oneSearchPerVoucher, async (request, response, next) => {
    try {
      await streamEventSummary(request.body || {}, response, request.authCredential);
      recordSuccessfulQuery(request, authStore);
    } catch (error) {
      if (response.headersSent) {
        await writeStreamJson(response, { type: "error", error: error.message || "Typical comparison failed" }).catch(() => false);
        response.end();
        return;
      }
      next(error);
    }
  });

  app.get("/api/events", oneSearchPerVoucher, (request, response, next) => {
    try {
      const payload = {
        start: request.query.start,
        end: request.query.end,
        aircraftType: request.query.aircraftType,
        airportIds: String(request.query.airportIds || "")
          .split(",")
          .filter(Boolean)
          .map((value) => Number(value)),
      };
      const result = queryEvents(payload, request.authCredential);
      recordSuccessfulQuery(request, authStore);
      response.json({
        count: result.events.length,
        airportCount: result.airportCounts.length,
        emissions: result.emissions,
        events: result.events,
        modelGroups: result.modelGroups,
        airportCounts: result.airportCounts,
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/events/:eventId", (request, response, next) => {
    try {
      const event = queryEventDetail({
        eventId: request.params.eventId,
      });
      if (!event) {
        response.status(404).json({ error: "event not found" });
        return;
      }
      response.json({ event });
    } catch (error) {
      next(error);
    }
  });

  app.use((error, request, response, next) => {
    if (response.headersSent) {
      next(error);
      return;
    }
    const status = error.statusCode || (/required|must|after|array/.test(error.message || "") ? 400 : 500);
    response.status(status).json({ error: error.message || "Request failed" });
  });

  return app;
}

const args = parseArgs(process.argv.slice(2));
const db = openDatabase(args.adsbfiDbDir);
const authStore = openAuthStore(args.dbDir, {
  bootstrapPassword: environment("PJET_PASSWORD"),
  bootstrapSessionSecret: environment("PJET_SESSION_SECRET"),
});
const app = createApi(db, authStore);
app.listen(args.port, args.host, () => {
  console.log(`Private Jet Emissions Tracker listening at http://${args.host}:${args.port}/`);
});
