import { access, copyFile, mkdir, open, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { flightWindowKey, hasFlightWindow, isInFlightWindow, readFlightWindow, type FlightWindow } from '../shared/flightWindow';
import { buildTimeValues } from '../shared/timeAxis';
import {
  getAltimeterDefinition,
  getImporterById,
  getImporterForAltimeter
} from './importers/registry';
import type { ImportPreview, ParsedImport, ParseOptions } from './importers/types';
import type { StandardColumnMapping, StandardColumnRef } from '../shared/importConfig';
import { getStandardColumnsForImporter } from '../shared/importConfig';
import { getColumnIndexByAliases, isMeaningfulGpsCoordinate, parseNumber } from '../shared/telemetryMath';
import type { ColumnUnitMap } from '../shared/units';

export type FlightSummary = {
  directoryName: string;
  path: string;
  date: string;
  name: string;
  location: string;
  altimeterCount: number;
  hasGpsData: boolean;
  peakAltitudeMeters: number | null;
  peakVelocityMs: number | null;
  peakAccelerationMss: number | null;
  altimeters: ImportedAltimeterSummary[];
};

export type CustomAttribute = {
  key: string;
  value: string;
};

export type ImportedAltimeterSummary = {
  id: string;
  flightDirectoryName: string;
  flightDate: string;
  rocketName: string;
  flightLocation: string;
  altimeterDirectoryName: string;
  altimeterDirectory: string;
  altimeterName: string;
  altimeterNote: string;
  motor: string;
  flightNotes: string;
  hasGpsData: boolean;
  peakAltitudeMeters: number | null;
  peakVelocityMs: number | null;
  peakAccelerationMss: number | null;
  rowCount: number;
  attributes: Record<string, string>;
};

export type ImportedDataset = {
  summary: ImportedAltimeterSummary;
  attributes: CustomAttribute[];
  headers: string[];
  columnUnits: ColumnUnitMap;
  rows: string[][];
};

export type ReadDatasetOptions = {
  sanitize?: boolean;
};

export type SaveImportRequest = {
  altimeterId: string;
  filePaths: string[];
  flightMode: 'new' | 'existing';
  newFlight?: {
    date: string;
    name: string;
    location: string;
  };
  existingFlightDirectoryName?: string;
  flightLocation: string;
  altimeterNote: string;
  customAttributes: CustomAttribute[];
};

export type SaveImportResult = {
  outputDirectory: string;
  flightDirectory: string;
  altimeterDirectory: string;
  attributesPath: string;
  rowsWritten: number;
  dataset: ImportedAltimeterSummary;
};

export type AltimeterDetectionResult = {
  altimeterId: string | null;
  confidence: 'high' | 'medium' | 'low' | 'none';
  reason: string;
};

function sanitizePathSegment(value: string) {
  const sanitized = value
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');

  return sanitized || 'Untitled';
}

function csvCell(value: string) {
  if (!/[",\r\n]/.test(value)) {
    return value;
  }

  return `"${value.replace(/"/g, '""')}"`;
}

function csvLine(values: string[]) {
  return values.map((value) => csvCell(value)).join(',');
}

function parseCsvLine(line: string) {
  const values: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];

    if (char === '"') {
      if (inQuotes && line[index + 1] === '"') {
        current += '"';
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === ',' && !inQuotes) {
      values.push(current);
      current = '';
    } else {
      current += char;
    }
  }

  values.push(current);
  return values;
}

function parseCsvRows(contents: string) {
  return contents
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => parseCsvLine(line));
}

async function readAttributes(attributesPath: string): Promise<CustomAttribute[]> {
  const contents = await readFile(attributesPath, 'utf8');
  const rows = parseCsvRows(contents);
  const dataRows = rows[0]?.[0] === 'key' && rows[0]?.[1] === 'value' ? rows.slice(1) : rows;

  return dataRows
    .filter((row) => row[0])
    .filter((row) => row[0] !== 'source_files')
    .map((row) => ({
      key: row[0] ?? '',
      value: row[1] ?? ''
    }));
}

async function writeAttributes(attributesPath: string, attributes: CustomAttribute[]) {
  const attributesCsv = [
    csvLine(['key', 'value']),
    ...attributes
      .filter((attribute) => attribute.key.trim())
      .map((attribute) => csvLine([attribute.key.trim(), attribute.value]))
  ].join('\n');

  await writeFile(attributesPath, `${attributesCsv}\n`, 'utf8');
}

const ATTRIBUTES_FILE_NAME = 'attributes.csv';
const LEGACY_GENERATED_LOG_FILE_NAME = 'log.csv';
const RESERVED_FILE_NAMES = new Set([ATTRIBUTES_FILE_NAME]);

// Keys that live in the per-flight attributes.csv (<flight>/attributes.csv) and
// are authoritative: they are shared by every altimeter in the flight and edited
// in one place. A value here overrides any leftover copy in an altimeter file.
export const FLIGHT_LEVEL_ATTRIBUTE_KEYS = [
  'flight_date',
  'rocket_name',
  'flight_location',
  'motor'
] as const;

function flightAttributesPath(outputDirectory: string, flightDirectoryName: string) {
  return path.join(outputDirectory, flightDirectoryName, ATTRIBUTES_FILE_NAME);
}

async function readFlightAttributesRecord(
  outputDirectory: string,
  flightDirectoryName: string
): Promise<Record<string, string>> {
  try {
    return attributesToRecord(await readAttributes(flightAttributesPath(outputDirectory, flightDirectoryName)));
  } catch {
    return {};
  }
}

// Overlay the authoritative flight-level keys onto a record (used for the in-memory
// summary/dataset only; never written back into altimeter files).
function mergeFlightLevelAttributes(
  altimeterAttributes: Record<string, string>,
  flightAttributes: Record<string, string>
): Record<string, string> {
  const merged = { ...altimeterAttributes };
  for (const key of FLIGHT_LEVEL_ATTRIBUTE_KEYS) {
    if (flightAttributes[key] !== undefined && flightAttributes[key] !== '') {
      merged[key] = flightAttributes[key];
    }
  }
  return merged;
}

const FLIGHT_LEVEL_KEY_SET = new Set<string>(FLIGHT_LEVEL_ATTRIBUTE_KEYS);

function isFlightLevelKey(key: string) {
  return FLIGHT_LEVEL_KEY_SET.has(key);
}

async function writeFlightAttributesRecord(
  outputDirectory: string,
  flightDirectoryName: string,
  record: Record<string, string>
) {
  await writeAttributes(
    flightAttributesPath(outputDirectory, flightDirectoryName),
    Object.entries(record).map(([key, value]) => ({ key, value }))
  );
}

// Update the per-flight attributes.csv with the authoritative manual keys taken
// from `source`, plus a running max of the flight's aggregate peaks. Preserves
// any other keys already present in the flight file.
async function upsertFlightAttributes(
  outputDirectory: string,
  flightDirectoryName: string,
  source: Record<string, string>,
  peaks: { peakAltitudeMeters: number | null; peakVelocityMs: number | null; peakAccelerationMss: number | null }
) {
  const existing = await readFlightAttributesRecord(outputDirectory, flightDirectoryName);
  const next = { ...existing };

  for (const key of FLIGHT_LEVEL_ATTRIBUTE_KEYS) {
    if (source[key] !== undefined && source[key] !== '') {
      next[key] = source[key];
    }
  }

  const maxPeak = (key: string, value: number | null, digits: number) => {
    if (value === null) return;
    const previous = parseNumberAttribute(next[key]);
    next[key] = (previous === null ? value : Math.max(previous, value)).toFixed(digits);
  };
  maxPeak('peak_altitude_m', peaks.peakAltitudeMeters, 2);
  maxPeak('peak_velocity_ms', peaks.peakVelocityMs, 2);
  maxPeak('peak_acceleration_mss', peaks.peakAccelerationMss, 2);

  await writeFlightAttributesRecord(outputDirectory, flightDirectoryName, next);
}
const PARSE_CACHE_VERSION = '5';

async function copyOriginalFiles(filePaths: string[], destinationDirectory: string) {
  await mkdir(destinationDirectory, { recursive: true });
  const usedNames = new Set<string>([...RESERVED_FILE_NAMES].map((fileName) => fileName.toLowerCase()));

  for (const filePath of filePaths) {
    const parsed = path.parse(filePath);
    let fileName = parsed.base;
    let copyIndex = 2;

    while (usedNames.has(fileName.toLowerCase())) {
      fileName = `${parsed.name}-${copyIndex}${parsed.ext}`;
      copyIndex += 1;
    }

    usedNames.add(fileName.toLowerCase());
    await copyFile(filePath, path.join(destinationDirectory, fileName));
  }
}

async function listOriginalFilePaths(altimeterDirectory: string): Promise<string[]> {
  const entries = await readdir(altimeterDirectory, { withFileTypes: true });

  const originalFileEntries = entries.filter(
    (entry) => entry.isFile() && !RESERVED_FILE_NAMES.has(entry.name.toLowerCase())
  );
  const hasNonLegacyLogFile = originalFileEntries.some(
    (entry) => entry.name.toLowerCase() !== LEGACY_GENERATED_LOG_FILE_NAME
  );

  return originalFileEntries
    .filter(
      (entry) =>
        !(hasNonLegacyLogFile && entry.name.toLowerCase() === LEGACY_GENERATED_LOG_FILE_NAME)
    )
    .map((entry) => path.join(altimeterDirectory, entry.name));
}

async function computeSourceFingerprint(altimeterDirectory: string) {
  const filePaths = await listOriginalFilePaths(altimeterDirectory);
  const parts = await Promise.all(
    filePaths.map(async (filePath) => {
      const fileStat = await stat(filePath);
      return `v2:${path.basename(filePath)}:${fileStat.size}`;
    })
  );

  return parts.sort().join('|');
}

function attributesToRecord(attributes: CustomAttribute[]) {
  return attributes.reduce<Record<string, string>>((record, attribute) => {
    record[attribute.key] = attribute.value;
    return record;
  }, {});
}

function datasetHasGpsHeaders(headers: string[], rows: string[][]) {
  const latitudeIndex = getColumnIndexByAliases(headers, ['gps_lat_mod', 'latitude', 'lat', 'gps_lat', 'gpslatitudedeg']);
  const longitudeIndex = getColumnIndexByAliases(headers, ['gps_long_mod', 'longitude', 'lon', 'lng', 'gps_long', 'gpslongitudedeg']);
  const altitudeIndex = getColumnIndexByAliases(headers, ['altitude', 'altitude_m', 'altitudem', 'gps_alt']);
  if (latitudeIndex === null || longitudeIndex === null || altitudeIndex === null) {
    return false;
  }

  return rows.some((row) =>
    isMeaningfulGpsCoordinate(parseNumber(row[latitudeIndex]), parseNumber(row[longitudeIndex]))
  );
}

function computePeakFromRef(
  headers: string[],
  rows: string[][],
  ref: StandardColumnRef | undefined,
  options: { absolute: boolean }
): number | null {
  if (!ref) return null;
  const index = headers.indexOf(ref.column);
  if (index < 0) return null;
  const scale = ref.scaleToStandard ?? 1;

  let peak: number | null = null;
  for (const row of rows) {
    const raw = row[index];
    if (raw === undefined || raw === '') continue;
    const value = Number.parseFloat(raw);
    if (!Number.isFinite(value)) continue;
    const scaled = (options.absolute ? Math.abs(value) : value) * scale;
    if (peak === null || scaled > peak) peak = scaled;
  }
  return peak;
}

function computeStandardPeaks(
  mapping: StandardColumnMapping | null,
  headers: string[],
  rows: string[][]
): {
  peakAltitudeMeters: number | null;
  peakVelocityMs: number | null;
  peakAccelerationMss: number | null;
} {
  if (!mapping) {
    return {
      peakAltitudeMeters: null,
      peakVelocityMs: null,
      peakAccelerationMss: null
    };
  }
  return {
    peakAltitudeMeters: computePeakFromRef(headers, rows, mapping.altitudeMeters, { absolute: false }),
    peakVelocityMs: computePeakFromRef(headers, rows, mapping.velocityMetersPerSecond, { absolute: true }),
    peakAccelerationMss: computePeakFromRef(
      headers,
      rows,
      mapping.accelerationMetersPerSecondSquared,
      { absolute: true }
    )
  };
}

function parseNumberAttribute(value: string | undefined): number | null {
  if (!value) return null;
  const number = Number.parseFloat(value);
  return Number.isFinite(number) ? number : null;
}

async function hasImportedAltimeter(altimeterDirectory: string) {
  try {
    await access(path.join(altimeterDirectory, ATTRIBUTES_FILE_NAME));
    return true;
  } catch {
    return false;
  }
}

function splitFlightDirectoryName(directoryName: string) {
  const match = directoryName.match(/^(\d{4}-\d{2}-\d{2})\s+(.+)$/);

  return {
    date: match?.[1] ?? '',
    name: match?.[2] ?? directoryName
  };
}

function resolveInsideOutputDirectory(outputDirectory: string, datasetDirectory: string) {
  const resolvedOutputDirectory = path.resolve(outputDirectory);
  const resolvedDatasetDirectory = path.resolve(datasetDirectory);
  const allowedPrefix = `${resolvedOutputDirectory}${path.sep}`;

  if (
    resolvedDatasetDirectory !== resolvedOutputDirectory &&
    !resolvedDatasetDirectory.startsWith(allowedPrefix)
  ) {
    throw new Error('Dataset path is outside the active flight data directory.');
  }

  return resolvedDatasetDirectory;
}

type CachedMetrics = {
  rowCount: number;
  peakAltitudeMeters: number | null;
  peakVelocityMs: number | null;
  peakAccelerationMss: number | null;
};

const METRIC_ATTRIBUTE_KEYS = [
  'row_count',
  'peak_altitude_m',
  'peak_velocity_ms',
  'peak_acceleration_mss'
] as const;

// Records which manual flight window (if any) the cached peaks were computed for.
const PEAK_WINDOW_ATTRIBUTE = 'peak_window_s';

export const DERIVED_ATTRIBUTE_KEYS = [
  ...METRIC_ATTRIBUTE_KEYS,
  PEAK_WINDOW_ATTRIBUTE,
  'has_gps_data',
  'parser_cache_version',
  'source_fingerprint'
] as const;

function metricsFromAttributes(attributes: Record<string, string>): Partial<CachedMetrics> {
  const result: Partial<CachedMetrics> = {};
  const rowCount = parseNumberAttribute(attributes.row_count);
  if (rowCount !== null) result.rowCount = rowCount;
  if (attributes.peak_altitude_m !== undefined) {
    result.peakAltitudeMeters = parseNumberAttribute(attributes.peak_altitude_m);
  }
  if (attributes.peak_velocity_ms !== undefined) {
    result.peakVelocityMs = parseNumberAttribute(attributes.peak_velocity_ms);
  }
  if (attributes.peak_acceleration_mss !== undefined) {
    result.peakAccelerationMss = parseNumberAttribute(attributes.peak_acceleration_mss);
  }
  return result;
}

function parseBooleanAttribute(value: string | undefined): boolean | null {
  if (value === undefined) return null;
  if (value.toLowerCase() === 'true') return true;
  if (value.toLowerCase() === 'false') return false;
  return null;
}

function sourceFingerprintIdentity(sourceFingerprint: string) {
  return sourceFingerprint
    .split('|')
    .filter(Boolean)
    .map((part) => {
      const fields = part.split(':');
      if (fields[0] === 'v2') {
        return fields.slice(1, 3).join(':');
      }
      return fields.slice(0, 2).join(':');
    })
    .sort()
    .join('|');
}

function hasMatchingSourceFingerprint(storedFingerprint: string | undefined, sourceFingerprint: string) {
  if (!storedFingerprint || !sourceFingerprint) return false;
  return (
    storedFingerprint === sourceFingerprint ||
    sourceFingerprintIdentity(storedFingerprint) === sourceFingerprintIdentity(sourceFingerprint)
  );
}

function hasFreshDerivedAttributes(attributes: Record<string, string>, sourceFingerprint: string) {
  return (
    hasCompleteDerivedAttributes(attributes) &&
    hasMatchingSourceFingerprint(attributes.source_fingerprint, sourceFingerprint)
  );
}

// Complete also means the cached peaks were computed for the current manual flight window.
function hasCompleteDerivedAttributes(attributes: Record<string, string>) {
  const windowKey = flightWindowKey(readFlightWindow((key) => attributes[key]));
  return (
    attributes.parser_cache_version === PARSE_CACHE_VERSION &&
    (attributes[PEAK_WINDOW_ATTRIBUTE] ?? '') === windowKey &&
    metricsFromAttributes(attributes).rowCount !== undefined &&
    parseBooleanAttribute(attributes.has_gps_data) !== null
  );
}

type LineEndingCounts = { crlf: number; loneLf: number };

// Keyed by path, size and mtime so a file is only scanned once per session.
const lineEndingCountCache = new Map<string, LineEndingCounts>();

async function countLineEndings(filePath: string, size: number, mtimeMs: number): Promise<LineEndingCounts> {
  const key = `${filePath}\0${size}\0${mtimeMs}`;
  const cachedCounts = lineEndingCountCache.get(key);
  if (cachedCounts) return cachedCounts;

  const contents = await readFile(filePath);
  let crlf = 0;
  let loneLf = 0;
  for (let index = 0; index < contents.length; index += 1) {
    if (contents[index] !== 0x0a) continue;
    if (index > 0 && contents[index - 1] === 0x0d) crlf += 1;
    else loneLf += 1;
  }

  const counts = { crlf, loneLf };
  lineEndingCountCache.set(key, counts);
  return counts;
}

/**
 * Git's core.autocrlf (on by default in Git for Windows and in the bundled MinGit) checks text files out with
 * different line endings than the committed blob, so every file size differs from the one recorded in
 * source_fingerprint. Treat a source file as unchanged when its size matches the recorded size after converting
 * its line endings either way; otherwise every Windows checkout re-parses and rewrites attributes.csv, which
 * leaves the repository dirty and makes "Sync Repository From GitHub" fail.
 */
async function matchesSourceFingerprintIgnoringLineEndings(
  altimeterDirectory: string,
  storedFingerprint: string | undefined
): Promise<boolean> {
  if (!storedFingerprint) return false;

  const storedSizes = new Map<string, number>();
  for (const part of storedFingerprint.split('|').filter(Boolean)) {
    const fields = part.split(':');
    if (fields[0] !== 'v2' || fields.length !== 3) return false;
    const size = Number(fields[2]);
    if (!Number.isFinite(size)) return false;
    storedSizes.set(fields[1], size);
  }

  const filePaths = await listOriginalFilePaths(altimeterDirectory);
  if (filePaths.length !== storedSizes.size) return false;

  for (const filePath of filePaths) {
    const storedSize = storedSizes.get(path.basename(filePath));
    if (storedSize === undefined) return false;
    const fileStat = await stat(filePath);
    if (fileStat.size === storedSize) continue;
    const { crlf, loneLf } = await countLineEndings(filePath, fileStat.size, fileStat.mtimeMs);
    if (fileStat.size - crlf !== storedSize && fileStat.size + loneLf !== storedSize) return false;
  }

  return true;
}

// Rows inside the manual flight window, on the same time axis the viewer uses.
// Without a window (or a time column) every row counts.
function rowsInFlightWindow(headers: string[], rows: string[][], window: FlightWindow): string[][] {
  if (!hasFlightWindow(window)) return rows;
  const times = buildTimeValues(headers, rows);
  if (!times) return rows;
  return rows.filter((_, index) => isInFlightWindow(times[index], window));
}

function computeMetricsFromParsed(
  parsed: { headers: string[]; rows: string[][] },
  mapping: StandardColumnMapping | null,
  window: FlightWindow = { start: null, end: null }
): CachedMetrics {
  const peakRows = rowsInFlightWindow(parsed.headers, parsed.rows, window);
  const peaks = computeStandardPeaks(mapping, parsed.headers, peakRows);
  return {
    rowCount: parsed.rows.length,
    ...peaks
  };
}

async function parseAltimeterOriginals(
  altimeterDirectory: string,
  importerId: string,
  options: ParseOptions = {}
): Promise<ParsedImport> {
  const importer = getImporterById(importerId);
  if (!importer) {
    throw new Error(`No importer registered for id: ${importerId}`);
  }
  const filePaths = await listOriginalFilePaths(altimeterDirectory);
  if (filePaths.length === 0) {
    throw new Error(`No original files found in ${altimeterDirectory}`);
  }
  return importer.parse(filePaths, options);
}

async function readDatasetRows(
  altimeterDirectory: string,
  importerId: string,
  options: ParseOptions = {}
): Promise<{ headers: string[]; columnUnits: ColumnUnitMap; rows: string[][] }> {
  const parsed = await parseAltimeterOriginals(altimeterDirectory, importerId, options);
  return { headers: parsed.headers, columnUnits: parsed.columnUnits, rows: parsed.rows };
}

async function resolveDatasetImporterId(
  altimeterDirectory: string,
  storedImporterId: string
): Promise<string> {
  const filePaths = await listOriginalFilePaths(altimeterDirectory);
  if (filePaths.length === 0) {
    return storedImporterId;
  }

  const detected = await detectAltimeter(filePaths);
  if (!detected.altimeterId || detected.confidence !== 'high') {
    return storedImporterId;
  }

  try {
    return getImporterForAltimeter(detected.altimeterId).importer.id;
  } catch {
    return storedImporterId;
  }
}

function replaceAttribute(attributes: CustomAttribute[], key: string, value: string): CustomAttribute[] {
  let replaced = false;
  const next = attributes.map((attribute) => {
    if (attribute.key !== key) return attribute;
    replaced = true;
    return { key, value };
  });

  return replaced ? next : [...next, { key, value }];
}

async function resolveDerivedData(
  altimeterDirectory: string,
  attributesPath: string,
  attributes: Record<string, string>
): Promise<{ metrics: CachedMetrics; hasGpsData: boolean; attributes: Record<string, string> }> {
  const importerId = attributes.importer_id;
  const mapping = importerId ? getStandardColumnsForImporter(importerId) : null;
  const cached = metricsFromAttributes(attributes);
  const cachedGpsData = parseBooleanAttribute(attributes.has_gps_data);

  let sourceFingerprint = '';
  try {
    sourceFingerprint = await computeSourceFingerprint(altimeterDirectory);
  } catch {
    sourceFingerprint = '';
  }

  if (
    sourceFingerprint &&
    (hasFreshDerivedAttributes(attributes, sourceFingerprint) ||
      (hasCompleteDerivedAttributes(attributes) &&
        (await matchesSourceFingerprintIgnoringLineEndings(altimeterDirectory, attributes.source_fingerprint))))
  ) {
    return {
      metrics: {
        rowCount: cached.rowCount ?? 0,
        peakAltitudeMeters: cached.peakAltitudeMeters ?? null,
        peakVelocityMs: cached.peakVelocityMs ?? null,
        peakAccelerationMss: cached.peakAccelerationMss ?? null
      },
      hasGpsData: cachedGpsData ?? false,
      attributes
    };
  }

  if (!importerId) {
    return {
      metrics: {
        rowCount: 0,
        peakAltitudeMeters: null,
        peakVelocityMs: null,
        peakAccelerationMss: null
      },
      hasGpsData: false,
      attributes
    };
  }

  let parsed: { headers: string[]; rows: string[][] };
  try {
    parsed = await readDatasetRows(altimeterDirectory, importerId);
  } catch {
    return {
      metrics: {
        rowCount: cached.rowCount ?? 0,
        peakAltitudeMeters: cached.peakAltitudeMeters ?? null,
        peakVelocityMs: cached.peakVelocityMs ?? null,
        peakAccelerationMss: cached.peakAccelerationMss ?? null
      },
      hasGpsData: cachedGpsData ?? false,
      attributes
    };
  }

  const window = readFlightWindow((key) => attributes[key]);
  const metrics = computeMetricsFromParsed(parsed, mapping, window);
  const hasGpsData = datasetHasGpsHeaders(parsed.headers, parsed.rows);

  const nextAttributes = { ...attributes };
  nextAttributes.row_count = String(metrics.rowCount);
  if (metrics.peakAltitudeMeters !== null) {
    nextAttributes.peak_altitude_m = metrics.peakAltitudeMeters.toFixed(2);
  } else {
    delete nextAttributes.peak_altitude_m;
  }
  if (metrics.peakVelocityMs !== null) {
    nextAttributes.peak_velocity_ms = metrics.peakVelocityMs.toFixed(2);
  } else {
    delete nextAttributes.peak_velocity_ms;
  }
  if (metrics.peakAccelerationMss !== null) {
    nextAttributes.peak_acceleration_mss = metrics.peakAccelerationMss.toFixed(2);
  } else {
    delete nextAttributes.peak_acceleration_mss;
  }
  const windowKey = flightWindowKey(window);
  if (windowKey) {
    nextAttributes[PEAK_WINDOW_ATTRIBUTE] = windowKey;
  } else {
    delete nextAttributes[PEAK_WINDOW_ATTRIBUTE];
  }
  nextAttributes.has_gps_data = hasGpsData ? 'true' : 'false';
  nextAttributes.parser_cache_version = PARSE_CACHE_VERSION;
  if (sourceFingerprint) {
    nextAttributes.source_fingerprint = sourceFingerprint;
  } else {
    delete nextAttributes.source_fingerprint;
  }

  const changed = DERIVED_ATTRIBUTE_KEYS.some((key) => attributes[key] !== nextAttributes[key]);
  if (changed) {
    await writeAttributes(
      attributesPath,
      Object.entries(nextAttributes).map(([key, value]) => ({ key, value }))
    );
  }

  return { metrics, hasGpsData, attributes: nextAttributes };
}

async function createImportedAltimeterSummary(
  outputDirectory: string,
  flightDirectoryName: string,
  altimeterDirectoryName: string,
  flightAttributes?: Record<string, string>
): Promise<ImportedAltimeterSummary | null> {
  const parsedFlight = splitFlightDirectoryName(flightDirectoryName);
  const altimeterDirectory = path.join(outputDirectory, flightDirectoryName, altimeterDirectoryName);
  const attributesPath = path.join(altimeterDirectory, ATTRIBUTES_FILE_NAME);

  if (!(await hasImportedAltimeter(altimeterDirectory))) {
    return null;
  }

  const initialAttributes = attributesToRecord(await readAttributes(attributesPath));
  const { metrics, hasGpsData, attributes } = await resolveDerivedData(
    altimeterDirectory,
    attributesPath,
    initialAttributes
  );

  // Authoritative flight-level values (motor, location, date, name) come from the
  // per-flight attributes.csv when present; fall back to any value still in the
  // altimeter file (legacy / unmigrated), then to the folder name.
  const flightLevel = flightAttributes ?? (await readFlightAttributesRecord(outputDirectory, flightDirectoryName));
  const mergedAttributes = mergeFlightLevelAttributes(attributes, flightLevel);

  return {
    id: path.join(flightDirectoryName, altimeterDirectoryName),
    flightDirectoryName,
    flightDate: mergedAttributes.flight_date ?? parsedFlight.date,
    rocketName: mergedAttributes.rocket_name ?? parsedFlight.name,
    flightLocation: mergedAttributes.flight_location ?? '',
    altimeterDirectoryName,
    altimeterDirectory,
    altimeterName: mergedAttributes.altimeter_name ?? altimeterDirectoryName,
    altimeterNote: mergedAttributes.altimeter_note ?? '',
    motor: mergedAttributes.motor ?? '',
    flightNotes: mergedAttributes.flight_notes ?? '',
    hasGpsData,
    peakAltitudeMeters: metrics.peakAltitudeMeters,
    peakVelocityMs: metrics.peakVelocityMs,
    peakAccelerationMss: metrics.peakAccelerationMss,
    rowCount: metrics.rowCount,
    attributes: mergedAttributes
  };
}

export async function ensureOutputDirectory(outputDirectory: string) {
  await mkdir(outputDirectory, { recursive: true });
}

export async function listFlights(outputDirectory: string): Promise<FlightSummary[]> {
  await ensureOutputDirectory(outputDirectory);

  const entries = await readdir(outputDirectory, { withFileTypes: true });
  const flights: FlightSummary[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const altimeterEntries = await readdir(path.join(outputDirectory, entry.name), {
      withFileTypes: true
    });
    const altimeters: ImportedAltimeterSummary[] = [];
    const flightAttributes = await readFlightAttributesRecord(outputDirectory, entry.name);

    for (const altimeterEntry of altimeterEntries) {
      if (!altimeterEntry.isDirectory()) {
        continue;
      }

      const summary = await createImportedAltimeterSummary(
        outputDirectory,
        entry.name,
        altimeterEntry.name,
        flightAttributes
      );

      if (summary) {
        altimeters.push(summary);
      }
    }

    if (altimeters.length === 0) {
      continue;
    }

    const parsed = splitFlightDirectoryName(entry.name);
    const maxOf = (selector: (a: ImportedAltimeterSummary) => number | null): number | null => {
      const values = altimeters.map(selector).filter((value): value is number => value !== null);
      return values.length > 0 ? Math.max(...values) : null;
    };

    flights.push({
      directoryName: entry.name,
      path: path.join(outputDirectory, entry.name),
      date: parsed.date,
      name: parsed.name,
      location: altimeters[0]?.flightLocation ?? '',
      altimeterCount: altimeters.length,
      hasGpsData: altimeters.some((altimeter) => altimeter.hasGpsData),
      peakAltitudeMeters: maxOf((a) => a.peakAltitudeMeters),
      peakVelocityMs: maxOf((a) => a.peakVelocityMs),
      peakAccelerationMss: maxOf((a) => a.peakAccelerationMss),
      altimeters
    });
  }

  return flights.sort((left, right) => right.directoryName.localeCompare(left.directoryName));
}

export async function readImportedDataset(
  outputDirectory: string,
  datasetDirectory: string,
  options: ReadDatasetOptions = {}
): Promise<ImportedDataset> {
  const altimeterDirectory = resolveInsideOutputDirectory(outputDirectory, datasetDirectory);
  const flightDirectory = path.dirname(altimeterDirectory);
  const flightDirectoryName = path.basename(flightDirectory);
  const altimeterDirectoryName = path.basename(altimeterDirectory);
  const summary = await createImportedAltimeterSummary(
    outputDirectory,
    flightDirectoryName,
    altimeterDirectoryName
  );

  if (!summary) {
    throw new Error('Dataset is missing attributes.csv.');
  }

  const attributes = await readAttributes(path.join(altimeterDirectory, ATTRIBUTES_FILE_NAME));
  const storedImporterId = summary.attributes.importer_id;
  if (!storedImporterId) {
    throw new Error('Dataset is missing importer_id attribute; cannot parse originals.');
  }

  const importerId = await resolveDatasetImporterId(altimeterDirectory, storedImporterId);
  const parsed = await readDatasetRows(altimeterDirectory, importerId, options);
  const effectiveAttributes =
    importerId === storedImporterId ? attributes : replaceAttribute(attributes, 'importer_id', importerId);
  const effectiveSummary =
    importerId === storedImporterId
      ? summary
      : {
          ...summary,
          attributes: {
            ...summary.attributes,
            importer_id: importerId
          }
        };

  return {
    summary: effectiveSummary,
    attributes: effectiveAttributes,
    headers: parsed.headers,
    columnUnits: parsed.columnUnits,
    rows: parsed.rows
  };
}

export async function saveImportedDatasetAttributes(
  outputDirectory: string,
  datasetDirectory: string,
  attributes: CustomAttribute[]
) {
  const altimeterDirectory = resolveInsideOutputDirectory(outputDirectory, datasetDirectory);
  const attributesPath = path.join(altimeterDirectory, ATTRIBUTES_FILE_NAME);
  // Flight-level keys (motor, location, date, name) live in the per-flight file;
  // never persist them back into an altimeter file.
  const altimeterAttributes = attributes.filter((attribute) => !isFlightLevelKey(attribute.key));
  await writeAttributes(attributesPath, altimeterAttributes);
  return readImportedDataset(outputDirectory, altimeterDirectory);
}

export async function readFlightAttributes(
  outputDirectory: string,
  flightDirectoryName: string
): Promise<CustomAttribute[]> {
  resolveInsideOutputDirectory(outputDirectory, path.join(outputDirectory, flightDirectoryName));
  const record = await readFlightAttributesRecord(outputDirectory, flightDirectoryName);
  return Object.entries(record).map(([key, value]) => ({ key, value }));
}

// Derived/autogenerated flight-level keys the editor never sends; preserved as-is.
const PROTECTED_FLIGHT_ATTRIBUTE_KEYS = new Set<string>([
  'flight_date',
  'rocket_name',
  'peak_altitude_m',
  'peak_velocity_ms',
  'peak_acceleration_mss'
]);

export async function saveFlightAttributes(
  outputDirectory: string,
  flightDirectoryName: string,
  attributes: CustomAttribute[]
): Promise<FlightSummary[]> {
  resolveInsideOutputDirectory(outputDirectory, path.join(outputDirectory, flightDirectoryName));
  // The submitted attributes are authoritative for editable keys (supports add /
  // edit / delete); the derived keys (date/name/peaks) are preserved from the
  // existing file since the editor doesn't surface them.
  const existing = await readFlightAttributesRecord(outputDirectory, flightDirectoryName);
  // Keep the file's usual order (date, name, editable keys, peaks) so a save
  // doesn't reshuffle lines and produce noisy diffs.
  const next: Record<string, string> = {};
  for (const key of ['flight_date', 'rocket_name']) {
    if (existing[key] !== undefined) next[key] = existing[key];
  }
  for (const attribute of attributes) {
    const key = attribute.key.trim();
    if (key && !PROTECTED_FLIGHT_ATTRIBUTE_KEYS.has(key)) {
      next[key] = attribute.value;
    }
  }
  for (const key of PROTECTED_FLIGHT_ATTRIBUTE_KEYS) {
    if (existing[key] !== undefined && next[key] === undefined) next[key] = existing[key];
  }
  await writeFlightAttributesRecord(outputDirectory, flightDirectoryName, next);
  return listFlights(outputDirectory);
}

export async function previewImport(altimeterId: string, filePaths: string[]): Promise<ImportPreview> {
  const { importer } = getImporterForAltimeter(altimeterId);
  const parsed = await importer.parse(filePaths, { sanitize: true });

  return {
    headers: parsed.headers,
    columnUnits: parsed.columnUnits,
    rowCount: parsed.rows.length,
    attributes: parsed.attributes,
    warnings: parsed.warnings,
    sourceFiles: parsed.sourceFiles
  };
}

function detectFromText(contents: string): AltimeterDetectionResult {
  const firstLines = contents.split(/\r?\n/).slice(0, 200).join('\n');
  const lowerFirstLines = firstLines.toLowerCase();

  if (
    lowerFirstLines.includes('perfectflite slcf') ||
    lowerFirstLines.includes('data: (time, altitude, velocity')
  ) {
    return {
      altimeterId: 'stratologgercf',
      confidence: 'high',
      reason: 'PerfectFlite SLCF text export detected.'
    };
  }

  if (lowerFirstLines.includes('timestamp,latitude,longitude,altitude')) {
    return {
      altimeterId: 'rawgpsdata',
      confidence: 'high',
      reason: 'RawGPSData CSV header detected.'
    };
  }

  if (
    lowerFirstLines.includes('#version,serial,flight,time,state,state_name') ||
    lowerFirstLines.includes('state_name,acceleration,pressure,altitude,height')
  ) {
    return {
      altimeterId: 'easymini',
      confidence: 'high',
      reason: 'AltOS CSV export detected.'
    };
  }

  if (
    lowerFirstLines.includes('packettype') &&
    lowerFirstLines.includes('timestamp_ms') &&
    lowerFirstLines.includes('imu1_accel_x')
  ) {
    return {
      altimeterId: 'fcb',
      confidence: 'high',
      reason: 'FCB CSV header detected.'
    };
  }

  if (
    lowerFirstLines.includes('run start') &&
    (lowerFirstLines.includes('groundstationdatainterface') ||
      lowerFirstLines.includes('position data {') ||
      lowerFirstLines.includes('orientation {')) &&
    lowerFirstLines.includes('time_stamp_ms')
  ) {
    return {
      altimeterId: 'fcbgroundstation',
      confidence: 'high',
      reason: 'FCB ground station parsed log detected.'
    };
  }

  if (
    lowerFirstLines.includes('timestampms\t') &&
    (lowerFirstLines.includes('magfieldteslaraw_x') || lowerFirstLines.includes('\tmagx\t')) &&
    lowerFirstLines.includes('gpslatitudedeg')
  ) {
    return {
      altimeterId: 'seriousgoose',
      confidence: 'high',
      reason: 'SeriousGoose header detected.'
    };
  }

  if (
    lowerFirstLines.includes('timestampms') &&
    lowerFirstLines.includes('pressurepa') &&
    lowerFirstLines.includes('altitudem')
  ) {
    return {
      altimeterId: 'sillygoose',
      confidence: 'high',
      reason: 'SillyGoose header detected.'
    };
  }

  if (lowerFirstLines.includes('config\t') || lowerFirstLines.includes('config ')) {
    return {
      altimeterId: 'sillygoose',
      confidence: 'medium',
      reason: 'SillyGoose CONFIG line detected.'
    };
  }

  return {
    altimeterId: null,
    confidence: 'none',
    reason: 'No known altimeter format detected.'
  };
}

export async function detectAltimeter(filePaths: string[]): Promise<AltimeterDetectionResult> {
  for (const filePath of filePaths) {
    const handle = await open(filePath, 'r');
    let contents = '';
    try {
      const buffer = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      contents = buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
    const result = detectFromText(contents);

    if (result.altimeterId && getAltimeterDefinition(result.altimeterId)) {
      return result;
    }
  }

  return {
    altimeterId: null,
    confidence: 'none',
    reason: 'No known altimeter format detected.'
  };
}

export async function saveImport(
  outputDirectory: string,
  request: SaveImportRequest
): Promise<SaveImportResult> {
  await ensureOutputDirectory(outputDirectory);

  const { altimeter, importer } = getImporterForAltimeter(request.altimeterId);
  const parsed = await importer.parse(request.filePaths, { sanitize: true });

  if (parsed.rows.length === 0) {
    throw new Error('No data rows were found to import.');
  }

  const flightDirectoryName =
    request.flightMode === 'new'
      ? sanitizePathSegment(`${request.newFlight?.date ?? ''} ${request.newFlight?.name ?? ''}`)
      : sanitizePathSegment(request.existingFlightDirectoryName ?? '');

  const flightDate =
    request.flightMode === 'new'
      ? request.newFlight?.date ?? ''
      : splitFlightDirectoryName(flightDirectoryName).date;
  const rocketName =
    request.flightMode === 'new'
      ? request.newFlight?.name ?? ''
      : splitFlightDirectoryName(flightDirectoryName).name;
  const flightLocation =
    request.flightMode === 'new' ? request.newFlight?.location ?? '' : request.flightLocation;

  const altimeterDirectoryName = sanitizePathSegment(
    `${altimeter.name}${request.altimeterNote.trim() ? ` ${request.altimeterNote.trim()}` : ''}`
  );
  const flightDirectory = path.join(outputDirectory, flightDirectoryName);
  const altimeterDirectory = path.join(flightDirectory, altimeterDirectoryName);
  const attributesPath = path.join(altimeterDirectory, ATTRIBUTES_FILE_NAME);

  await mkdir(flightDirectory, { recursive: true });

  try {
    await mkdir(altimeterDirectory);
  } catch {
    throw new Error(`An altimeter import already exists at ${altimeterDirectory}`);
  }

  // Flight-level values are written to the per-flight attributes.csv, not the
  // altimeter file. For a NEW flight we seed them from the request; for an
  // EXISTING flight they already exist and must not be overwritten (only the
  // aggregate peaks get refreshed below).
  const isNewFlight = request.flightMode === 'new';
  const flightLevelValues: Record<string, string> = isNewFlight
    ? {
        flight_date: flightDate,
        rocket_name: rocketName,
        flight_location: flightLocation
      }
    : {};

  const attributes = new Map<string, string>();
  attributes.set('altimeter_name', altimeter.name);
  attributes.set('altimeter_note', request.altimeterNote.trim());
  attributes.set('importer_id', importer.id);
  attributes.set('imported_at', new Date().toISOString());
  attributes.set('row_count', String(parsed.rows.length));

  const peaks = computeStandardPeaks(altimeter.standardColumns, parsed.headers, parsed.rows);
  if (peaks.peakAltitudeMeters !== null) attributes.set('peak_altitude_m', peaks.peakAltitudeMeters.toFixed(2));
  if (peaks.peakVelocityMs !== null) attributes.set('peak_velocity_ms', peaks.peakVelocityMs.toFixed(2));
  if (peaks.peakAccelerationMss !== null) {
    attributes.set('peak_acceleration_mss', peaks.peakAccelerationMss.toFixed(2));
  }
  attributes.set('has_gps_data', datasetHasGpsHeaders(parsed.headers, parsed.rows) ? 'true' : 'false');
  attributes.set('parser_cache_version', PARSE_CACHE_VERSION);

  for (const [key, value] of Object.entries(parsed.attributes)) {
    attributes.set(key, value);
  }

  for (const attribute of request.customAttributes) {
    const key = attribute.key.trim();
    if (!key) continue;
    if (isFlightLevelKey(key)) {
      // Only a new flight may set flight-level keys; for an existing flight the
      // value already lives in the flight file and is left untouched.
      if (isNewFlight) flightLevelValues[key] = attribute.value;
    } else {
      attributes.set(key, attribute.value);
    }
  }

  await copyOriginalFiles(parsed.sourceFiles, altimeterDirectory);
  attributes.set('source_fingerprint', await computeSourceFingerprint(altimeterDirectory));
  await writeAttributes(
    attributesPath,
    Array.from(attributes.entries()).map(([key, value]) => ({ key, value }))
  );

  await upsertFlightAttributes(outputDirectory, flightDirectoryName, flightLevelValues, peaks);

  const summary = await createImportedAltimeterSummary(
    outputDirectory,
    flightDirectoryName,
    altimeterDirectoryName
  );

  if (!summary) {
    throw new Error('Import saved, but the dataset could not be reopened.');
  }

  return {
    outputDirectory,
    flightDirectory,
    altimeterDirectory,
    attributesPath,
    rowsWritten: parsed.rows.length,
    dataset: summary
  };
}
