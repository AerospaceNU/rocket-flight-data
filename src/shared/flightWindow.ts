// Optional manual flight window, set per altimeter in its attributes.csv.
// Times are seconds on the dataset's own time axis (the viewer's "Full Data"
// x axis before launch alignment). Useful for logs that record far more than
// the flight, e.g. ground-station captures that run long after landing.
//
//   flight_start_time_s  launch; the timeline is aligned so this is t = 0
//   flight_end_time_s    landing; the flight window ends here
//
// Either may be set alone. Peaks are computed only from samples inside the
// window; the raw data is never changed.

import { parseNumber } from './telemetryMath';

export const FLIGHT_START_TIME_ATTRIBUTE = 'flight_start_time_s';
export const FLIGHT_END_TIME_ATTRIBUTE = 'flight_end_time_s';

export type FlightWindow = {
  start: number | null;
  end: number | null;
};

export function readFlightWindow(getAttribute: (key: string) => string | undefined): FlightWindow {
  const read = (key: string) => {
    const value = getAttribute(key);
    return value === undefined ? null : parseNumber(value);
  };
  return { start: read(FLIGHT_START_TIME_ATTRIBUTE), end: read(FLIGHT_END_TIME_ATTRIBUTE) };
}

export function hasFlightWindow(window: FlightWindow) {
  return window.start !== null || window.end !== null;
}

/** Stable text form, stored next to cached peaks so a window edit invalidates them. */
export function flightWindowKey(window: FlightWindow): string {
  if (!hasFlightWindow(window)) return '';
  return `${window.start ?? ''}..${window.end ?? ''}`;
}

export function isInFlightWindow(time: number, window: FlightWindow) {
  if (!Number.isFinite(time)) return false;
  if (window.start !== null && time < window.start) return false;
  if (window.end !== null && time > window.end) return false;
  return true;
}
