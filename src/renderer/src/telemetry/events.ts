import type { ImportedDataset } from '../importTypes';
import {
  autoDetectEnabled,
  getColumnIndex,
  getColumnIndexByAliases,
  parseNumber,
  type AutoDetectOptions
} from './core';
import { getEventProfile, readStateSequence, resolveStateProfile } from './profiles';
import { readFlightWindow, type FlightWindow } from '../../../shared/flightWindow';

// State-name maps now live with their per-altimeter profiles; re-export for
// any callers that still reference them by their historic location.
export { FLIGHT_STATE_NAMES, EASYMINI_STATE_NAMES, FCB_STATE_NAMES } from './profiles';

export type EventMarker = {
  label: string;
  time: number;
  rowIndex: number;
  color: string;
};

export type EventWindow = {
  events: EventMarker[];
  launchTime: number | null;
  flightStartTime: number;
  flightEndTime: number;
};

export type DataWindow = {
  start: number;
  end: number;
};

export type RelativeFlightTimeline = {
  rawEventData: EventWindow;
  eventData: EventWindow;
  launchOffset: number;
  xValues: number[];
  dataWindow: DataWindow;
  visibleIndexes: number[];
  visibleEvents: EventMarker[];
};

const MAX_EVENT_MARKERS = 200;
const CONTINUITY_LOST_DEBOUNCE_SECONDS = 2;
export { FLIGHT_START_TIME_ATTRIBUTE, FLIGHT_END_TIME_ATTRIBUTE } from '../../../shared/flightWindow';

function getDatasetAttribute(dataset: ImportedDataset, key: string) {
  const direct = dataset.attributes.find(
    (attribute) => attribute.key.trim().toLowerCase() === key
  )?.value;

  if (direct !== undefined) {
    return direct;
  }

  return Object.entries(dataset.summary.attributes).find(
    ([attributeKey]) => attributeKey.trim().toLowerCase() === key
  )?.[1];
}

/** Manual flight window from the altimeter's attributes (see src/shared/flightWindow.ts). */
export function getManualFlightWindow(dataset: ImportedDataset): FlightWindow {
  return readFlightWindow((key) => getDatasetAttribute(dataset, key));
}

function getManualFlightStartTime(dataset: ImportedDataset): number | null {
  return getManualFlightWindow(dataset).start;
}

export function getImporterId(dataset: ImportedDataset) {
  return dataset.attributes.find((attribute) => attribute.key === 'importer_id')?.value ??
    dataset.summary.attributes.importer_id ??
    '';
}

function collectValidAltitudeVelocitySamples(
  rows: string[][],
  startIndex: number,
  altitudeIndex: number,
  velocityIndex: number | null,
  limit: number,
  requireVelocity: boolean
) {
  const samples: Array<{ altitude: number; velocity: number | null }> = [];

  for (let index = startIndex; index < rows.length && samples.length < limit; index += 1) {
    const altitude = parseNumber(rows[index]?.[altitudeIndex]);
    const velocity = velocityIndex === null ? null : parseNumber(rows[index]?.[velocityIndex]);

    if (altitude === null || (requireVelocity && velocity === null)) {
      continue;
    }

    samples.push({ altitude, velocity });
  }

  return samples;
}

export function estimateLaunchTimeFromAltitude(
  dataset: ImportedDataset,
  xValues: number[],
  options?: AutoDetectOptions
) {
  if (!autoDetectEnabled(options) || dataset.rows.length < 5 || dataset.rows.length !== xValues.length) {
    return null;
  }

  const altitudeIndex = getColumnIndexByAliases(dataset.headers, [
    'altitude',
    'altitude_m',
    'height',
    'height_m',
    'altitudem',
    'gps_alt'
  ]);
  const velocityIndex = getColumnIndexByAliases(dataset.headers, [
    'velocity_m_s',
    'velocity',
    'vertical_velocity',
    'speed_m_s'
  ]);
  if (altitudeIndex === null) {
    return null;
  }

  const altitudes = dataset.rows.map((row) => parseNumber(row[altitudeIndex]));
  const baselineSampleLimit = Math.min(30, Math.max(5, Math.floor(altitudes.length * 0.1)));
  const baselineSample: number[] = [];
  for (const altitude of altitudes) {
    if (altitude === null) {
      continue;
    }
    baselineSample.push(altitude);
    if (baselineSample.length >= baselineSampleLimit) {
      break;
    }
  }

  if (baselineSample.length < 5) {
    return null;
  }

  const sortedBaseline = [...baselineSample].sort((left, right) => left - right);
  const baseline = sortedBaseline[Math.floor(sortedBaseline.length / 2)] ?? baselineSample[0];

  if (velocityIndex !== null) {
    for (let index = 0; index < altitudes.length; index += 1) {
      const altitude = altitudes[index];
      const velocity = parseNumber(dataset.rows[index]?.[velocityIndex]);
      if (altitude === null || velocity === null || altitude < baseline + 0.25 || velocity < 5) {
        continue;
      }

      const nextSamples = collectValidAltitudeVelocitySamples(dataset.rows, index, altitudeIndex, velocityIndex, 7, true);
      let lastAltitude: number | null = null;
      const sustained = nextSamples.filter((sample) => {
        lastAltitude = sample.altitude;
        return sample.altitude >= baseline + 0.25 && sample.velocity !== null && sample.velocity > 2;
      });

      if (sustained.length >= 4 && lastAltitude !== null && lastAltitude >= baseline + 8) {
        return xValues[index] ?? null;
      }
    }
  }

  for (let index = 0; index < altitudes.length; index += 1) {
    const altitude = altitudes[index];
    const velocity = velocityIndex === null ? null : parseNumber(dataset.rows[index]?.[velocityIndex]);
    if (altitude === null || altitude < baseline + 8 || (velocity !== null && velocity < 2)) {
      continue;
    }

    const nextSamples = collectValidAltitudeVelocitySamples(dataset.rows, index, altitudeIndex, velocityIndex, 5, false);
    const sustained = nextSamples.filter((sample) => {
      return sample.altitude >= baseline + 8 && (sample.velocity === null || sample.velocity > 0);
    });

    if (sustained.length >= 3) {
      return xValues[index] ?? null;
    }
  }

  return null;
}

export function estimateGpsLaunchTime(
  rows: string[][],
  xValues: number[],
  altitudeIndex: number,
  velocityIndex: number | null = null,
  options?: AutoDetectOptions
): number | null {
  if (!autoDetectEnabled(options) || rows.length < 5 || xValues.length !== rows.length) {
    return null;
  }

  const altitudes = rows.map((row) => parseNumber(row[altitudeIndex]));
  const velocities = velocityIndex === null ? null : rows.map((row) => parseNumber(row[velocityIndex]));
  const baselineSample = altitudes
    .slice(0, Math.min(30, Math.max(5, Math.floor(altitudes.length * 0.1))))
    .filter((value): value is number => value !== null);

  if (baselineSample.length < 5) {
    return null;
  }

  const sortedBaseline = [...baselineSample].sort((left, right) => left - right);
  const baseline = sortedBaseline[Math.floor(sortedBaseline.length / 2)] ?? baselineSample[0];

  if (velocities) {
    for (let index = 0; index < altitudes.length; index += 1) {
      const altitude = altitudes[index];
      const velocity = velocities[index];
      if (altitude === null || velocity === null || altitude < baseline + 0.25 || velocity < 5) {
        continue;
      }

      const lookaheadEnd = Math.min(index + 7, altitudes.length);
      let sustainedCount = 0;
      let lastAltitude: number | null = null;

      for (let lookahead = index; lookahead < lookaheadEnd; lookahead += 1) {
        const nextAltitude = altitudes[lookahead];
        const nextVelocity = velocities[lookahead];
        if (nextAltitude !== null) {
          lastAltitude = nextAltitude;
        }
        if (nextAltitude !== null && nextVelocity !== null && nextAltitude >= baseline + 0.25 && nextVelocity > 2) {
          sustainedCount += 1;
        }
      }

      if (sustainedCount >= 4 && lastAltitude !== null && lastAltitude >= baseline + 8) {
        return xValues[index] ?? null;
      }
    }
  }

  const threshold = baseline + 15;

  for (let index = 0; index < altitudes.length; index += 1) {
    const altitude = altitudes[index];
    if (altitude === null || altitude < threshold) {
      continue;
    }

    const nextAltitudes = altitudes
      .slice(index, Math.min(index + 4, altitudes.length))
      .filter((value): value is number => value !== null);

    if (nextAltitudes.length >= 3 && nextAltitudes.every((value) => value >= baseline + 10)) {
      return xValues[index] ?? null;
    }
  }

  return null;
}

export function buildEventMarkers(
  dataset: ImportedDataset,
  xValues: number[],
  options?: AutoDetectOptions
): EventWindow {
  const attributes = dataset.attributes.reduce<Record<string, string>>((record, attribute) => {
    record[attribute.key] = attribute.value;
    return record;
  }, {});
  const importerId = attributes.importer_id ?? '';
  const profile = getEventProfile(importerId);
  // Unreliable state columns (e.g. ground-station relay with spurious PostFlight
  // transitions) are only trusted when auto-detect is off; with auto-detect on we
  // ignore them and let altitude-based estimation find launch/end instead.
  const useStateColumn =
    Boolean(profile?.state) && (!profile?.unreliableStates || !autoDetectEnabled(options));
  const stateIndex =
    useStateColumn && profile?.state ? getColumnIndex(dataset.headers, profile.state.stateColumn) : null;
  // Older firmware may number the states differently: pick the map that fits this log.
  const stateProfile =
    stateIndex !== null
      ? resolveStateProfile(profile, readStateSequence(dataset.rows, stateIndex))
      : profile?.state ?? null;
  const stateNameIndex = getColumnIndex(dataset.headers, 'state_name');
  const drogueFiredIndex = getColumnIndex(dataset.headers, 'drogueFired');
  const mainFiredIndex = getColumnIndex(dataset.headers, 'mainFired');
  // SillyGoose logs continuity as 0/1; SeriousGoose logs a pyro state byte (0 none, 1 continuity, 2 armed with
  // continuity), so any value above 0 means the channel has continuity on both.
  const continuityColumns: Record<string, [string, string]> = {
    sillygoose: ['drogueCont', 'mainCont'],
    seriousgoose: ['drogueState', 'mainState']
  };
  const continuityColumnNames = continuityColumns[importerId] ?? null;
  const drogueContinuityIndex = continuityColumnNames ? getColumnIndex(dataset.headers, continuityColumnNames[0]) : null;
  const mainContinuityIndex = continuityColumnNames ? getColumnIndex(dataset.headers, continuityColumnNames[1]) : null;
  const events: EventMarker[] = [];
  let launchTime: number | null =
    getManualFlightStartTime(dataset) ?? (profile?.launchAtStart ? xValues[0] ?? 0 : null);
  let flightEndTime: number | null = null;
  let hasSeenDrogueContinuity = false;
  let hasSeenMainContinuity = false;
  let lastDrogueContinuityLostTime = Number.NEGATIVE_INFINITY;
  let lastMainContinuityLostTime = Number.NEGATIVE_INFINITY;

  const continuityPresent = (value: string | undefined) => {
    const parsed = Number.parseFloat(value ?? '');
    return Number.isFinite(parsed) && parsed > 0;
  };

  for (let index = 1; index < dataset.rows.length; index += 1) {
    if (stateIndex !== null && stateProfile !== null) {
      const previousState = Number.parseInt(dataset.rows[index - 1]?.[stateIndex] ?? '', 10);
      const currentState = Number.parseInt(dataset.rows[index]?.[stateIndex] ?? '', 10);

      if (Number.isFinite(previousState) && Number.isFinite(currentState) && previousState !== currentState) {
        const previousName =
          stateNameIndex !== null
            ? dataset.rows[index - 1]?.[stateNameIndex]
            : stateProfile.stateNames[previousState];
        const currentName =
          stateNameIndex !== null
            ? dataset.rows[index]?.[stateNameIndex]
            : stateProfile.stateNames[currentState];
        const hasKnownState =
          Boolean(previousName) || Boolean(currentName) || stateNameIndex !== null;

        if (hasKnownState) {
          events.push({
            label: `${previousName ?? previousState} -> ${currentName ?? currentState}`,
            time: xValues[index],
            rowIndex: index,
            color: '#74c69d'
          });
        }

        if (hasKnownState && launchTime === null && stateProfile.isLaunchTransition(previousState, currentState)) {
          launchTime = xValues[index];
        }

        if (hasKnownState && stateProfile.isEndTransition(previousState, currentState)) {
          flightEndTime = xValues[index];
        }
      }
    }

    if (
      drogueFiredIndex !== null &&
      dataset.rows[index - 1]?.[drogueFiredIndex] === '0' &&
      dataset.rows[index]?.[drogueFiredIndex] === '1'
    ) {
      events.push({
        label: 'DROGUE FIRED',
        time: xValues[index],
        rowIndex: index,
        color: '#b07cff'
      });
    }

    if (drogueContinuityIndex !== null) {
      const previousContinuity = continuityPresent(dataset.rows[index - 1]?.[drogueContinuityIndex]);
      const currentContinuity = continuityPresent(dataset.rows[index]?.[drogueContinuityIndex]);
      const eventTime = xValues[index];

      if (previousContinuity || currentContinuity) {
        hasSeenDrogueContinuity = true;
      }
      if (
        hasSeenDrogueContinuity &&
        previousContinuity &&
        !currentContinuity &&
        Number.isFinite(eventTime) &&
        eventTime - lastDrogueContinuityLostTime >= CONTINUITY_LOST_DEBOUNCE_SECONDS
      ) {
        events.push({
          label: 'DROGUE CONTINUITY LOST',
          time: eventTime,
          rowIndex: index,
          color: '#ffbf66'
        });
        lastDrogueContinuityLostTime = eventTime;
      }
    }

    if (mainContinuityIndex !== null) {
      const previousContinuity = continuityPresent(dataset.rows[index - 1]?.[mainContinuityIndex]);
      const currentContinuity = continuityPresent(dataset.rows[index]?.[mainContinuityIndex]);
      const eventTime = xValues[index];

      if (previousContinuity || currentContinuity) {
        hasSeenMainContinuity = true;
      }
      if (
        hasSeenMainContinuity &&
        previousContinuity &&
        !currentContinuity &&
        Number.isFinite(eventTime) &&
        eventTime - lastMainContinuityLostTime >= CONTINUITY_LOST_DEBOUNCE_SECONDS
      ) {
        events.push({
          label: 'MAIN CONTINUITY LOST',
          time: eventTime,
          rowIndex: index,
          color: '#ffbf66'
        });
        lastMainContinuityLostTime = eventTime;
      }
    }

    if (
      mainFiredIndex !== null &&
      dataset.rows[index - 1]?.[mainFiredIndex] === '0' &&
      dataset.rows[index]?.[mainFiredIndex] === '1'
    ) {
      events.push({
        label: 'MAIN FIRED',
        time: xValues[index],
        rowIndex: index,
        color: '#69a7ff'
      });
    }
  }

  const drogueAt = parseNumber(attributes.drogue_at?.replace(/[^0-9.+-]/g, ''));
  const mainAt = parseNumber(attributes.main_at?.replace(/[^0-9.+-]/g, ''));

  if (drogueAt !== null) {
    events.push({
      label: 'DROGUE',
      time: drogueAt,
      rowIndex: xValues.findIndex((time) => time >= drogueAt),
      color: '#b07cff'
    });
  }

  if (mainAt !== null) {
    events.push({
      label: 'MAIN',
      time: mainAt,
      rowIndex: xValues.findIndex((time) => time >= mainAt),
      color: '#69a7ff'
    });
  }

  if (flightEndTime === null && launchTime !== null && stateIndex !== null && stateProfile?.isInFlightState) {
    const lastState = Number.parseInt(dataset.rows[dataset.rows.length - 1]?.[stateIndex] ?? '', 10);
    const lastTime = xValues[xValues.length - 1];
    if (Number.isFinite(lastState) && stateProfile.isInFlightState(lastState) && Number.isFinite(lastTime)) {
      flightEndTime = lastTime;
    }
  }

  const manualEndTime = getManualFlightWindow(dataset).end;
  if (manualEndTime !== null) {
    flightEndTime = manualEndTime;
  }

  const sortedEvents = events
    .sort((left, right) => left.time - right.time)
    .slice(0, MAX_EVENT_MARKERS);
  const firstEventTime = sortedEvents[0]?.time ?? xValues[0] ?? 0;
  const lastEventTime = sortedEvents[sortedEvents.length - 1]?.time ?? xValues[xValues.length - 1] ?? 0;

  return {
    events: sortedEvents,
    launchTime,
    flightStartTime: launchTime ?? firstEventTime,
    flightEndTime: flightEndTime ?? lastEventTime
  };
}

export function buildEventWindow(
  dataset: ImportedDataset,
  xValues: number[],
  options?: AutoDetectOptions,
  eventData = buildEventMarkers(dataset, xValues, options)
) {
  let launchTime = eventData.launchTime;
  const first = xValues[0] ?? 0;
  const last = xValues[xValues.length - 1] ?? first;

  if (launchTime === null) {
    launchTime = estimateLaunchTimeFromAltitude(dataset, xValues, options);
  }

  const start = launchTime ?? first;
  const end = eventData.flightEndTime ?? last;
  return { launchOffset: launchTime ?? 0, start, end };
}

export function buildWindow(xValues: number[], flightStartTime: number, flightEndTime: number) {
  const minTime = xValues[0] ?? 0;
  const maxTime = xValues[xValues.length - 1] ?? minTime;

  return {
    start: Math.max(minTime, flightStartTime - 20),
    end: Math.min(maxTime, flightEndTime + 20)
  };
}

export function buildRelativeFlightTimeline(
  dataset: ImportedDataset,
  rawXValues: number[],
  options: AutoDetectOptions | undefined,
  showFullData: boolean
): RelativeFlightTimeline {
  const rawEventData = buildEventMarkers(dataset, rawXValues, options);
  const window = buildEventWindow(dataset, rawXValues, options, rawEventData);
  const launchOffset = window.launchOffset;
  const xValues = launchOffset === 0
    ? rawXValues
    : rawXValues.map((value) => value - launchOffset);

  const eventData =
    launchOffset === 0
      ? rawEventData
      : {
          ...rawEventData,
          events: rawEventData.events.map((event) => ({ ...event, time: event.time - launchOffset })),
          flightStartTime:
            rawEventData.launchTime !== null ? rawEventData.flightStartTime - launchOffset : 0,
          flightEndTime:
            rawEventData.launchTime !== null || getManualFlightWindow(dataset).end !== null
              ? rawEventData.flightEndTime - launchOffset
              : (rawXValues[rawXValues.length - 1] ?? launchOffset) - launchOffset
        };
  const dataWindow = buildWindow(xValues, eventData.flightStartTime, eventData.flightEndTime);
  const visibleIndexes = showFullData
    ? dataset.rows.map((_, index) => index)
    : xValues
        .map((time, index) => ({ time, index }))
        .filter(({ time }) => time >= dataWindow.start && time <= dataWindow.end)
        .map(({ index }) => index);
  const visibleEvents = eventData.events.filter((event) =>
    showFullData ? true : event.time >= dataWindow.start && event.time <= dataWindow.end
  );

  return {
    rawEventData,
    eventData,
    launchOffset,
    xValues,
    dataWindow,
    visibleIndexes,
    visibleEvents
  };
}

export function normalizeEventLabel(label: string) {
  const normalized = label.trim().toUpperCase();
  if (normalized.includes('DROGUE') && normalized.includes('CONTINUITY')) return 'DROGUE_CONTINUITY';
  if (normalized.includes('MAIN') && normalized.includes('CONTINUITY')) return 'MAIN_CONTINUITY';
  if (normalized.includes('DROGUE')) return 'DROGUE';
  if (normalized.includes('MAIN')) return 'MAIN';
  if (normalized.includes('LAND') || normalized.includes('POST_FLIGHT')) return 'LANDING';
  if (normalized.includes('COAST')) return 'COAST';
  if (normalized.includes('BOOST')) return 'BOOST';
  if (normalized.includes('ASCENT')) return 'ASCENT';
  if (normalized.includes('DESCENT')) return 'DESCENT';
  return normalized;
}
