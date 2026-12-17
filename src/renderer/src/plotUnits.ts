import type { ColumnUnitMap, DisplayUnitSystem } from '../../shared/units';
import {
  convertDisplayValue,
  displayUnitLabel
} from '../../shared/units';
import { parseNumber } from './telemetry/core';

export function parseDisplaySeriesValue(
  rawValue: string | undefined,
  header: string,
  columnUnits: ColumnUnitMap,
  displayUnits: DisplayUnitSystem
) {
  const value = parseNumber(rawValue);
  if (value === null) return Number.NaN;
  return convertDisplayValue(value, columnUnits[header], displayUnits);
}

export function seriesDisplayLabel(
  label: string,
  header: string,
  columnUnits: ColumnUnitMap,
  displayUnits: DisplayUnitSystem
) {
  const unit = displayUnitLabel(columnUnits[header], displayUnits);
  if (!unit) return label;
  // Values are converted to the display unit, so a unit baked into the column
  // name (altitudeFt, velocityMS, altitude_m) would contradict the shown unit.
  const baseLabel = label.endsWith(header)
    ? label.slice(0, label.length - header.length) + stripHeaderUnitSuffix(header)
    : label;
  return `${baseLabel} (${unit})`;
}

function stripHeaderUnitSuffix(header: string) {
  const stripped = header
    .replace(/(?<=[a-z])(?:FtS|Ft|MSS|MS|M)$/, '')
    .replace(/(?<=[a-z0-9])_(?:m_s2|m_s|ft_s|m|ft)$/, '');
  return stripped || header;
}

export function yAxisTitleForSeries(
  headers: string[],
  columnUnits: ColumnUnitMap,
  displayUnits: DisplayUnitSystem
) {
  const units = Array.from(
    new Set(
      headers
        .map((header) => displayUnitLabel(columnUnits[header], displayUnits))
        .filter((unit) => unit.length > 0)
    )
  );

  if (units.length === 0) return 'Value';
  if (units.length === 1) return `Value (${units[0]})`;
  return 'Value (mixed units)';
}
