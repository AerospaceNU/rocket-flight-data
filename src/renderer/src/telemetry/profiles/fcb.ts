import type { EventProfile, StateEventProfile } from './types';

// State codes of the AerospaceNU stm32-avionics firmware (StateId_e in scheduler.h). The enum
// was reordered several times, so logs from older boards use different numbers for the same
// state. Each map below is copied from the firmware at the commit named in `source`; for each
// log the map whose state machine fits the recorded states is used (resolveStateProfile).

const FIRMWARE_REPO = 'AerospaceNU/stm32-avionics';

type FcbStateMap = {
  source: string;
  stateNames: Record<number, string>;
  preFlight: number;
  initialize: number;
  /** Flight states in order, from launch to landing. */
  flight: number[];
  postFlight: number;
};

function fcbStateProfile(map: FcbStateMap): StateEventProfile {
  const flightPath = [map.preFlight, ...map.flight, map.postFlight];
  const flightTransitions: Array<[number, number]> = [[map.initialize, map.preFlight]];
  for (let index = 1; index < flightPath.length; index += 1) {
    flightTransitions.push([flightPath[index - 1], flightPath[index]]);
  }
  const inFlight = new Set(map.flight);
  return {
    stateColumn: 'state',
    stateNames: map.stateNames,
    // Leaving pre-flight for any flight state is launch (a log may miss the first flight state).
    isLaunchTransition: (previousState, currentState) =>
      currentState === map.flight[0] || (previousState === map.preFlight && inFlight.has(currentState)),
    isEndTransition: (_previousState, currentState) => currentState === map.postFlight,
    isInFlightState: (state) => inFlight.has(state),
    source: map.source,
    initialStates: [map.preFlight, map.initialize],
    flightTransitions
  };
}

// Current firmware: common/system/scheduler.h, unchanged since ef9813b0 (2022-09-12).
export const FCB_STATE_NAMES: Record<number, string> = {
  0: 'CliEraseFlash',
  1: 'CliOffload',
  2: 'Ascent',
  3: 'Descent',
  4: 'Initialize',
  5: 'PostFlight',
  6: 'PreFlight',
  7: 'SimTempState'
};

const fcbCurrentStates = fcbStateProfile({
  source: `${FIRMWARE_REPO} common/system/scheduler.h @ e76763fe7e7407b609aed960eb980243b1f95426 (codes from ef9813b0e6606316e281ac986c6728cf3dd400c7, 2022-09-12)`,
  stateNames: FCB_STATE_NAMES,
  preFlight: 6,
  initialize: 4,
  flight: [2, 3],
  postFlight: 5
});

// Mar-Sep 2022 (e.g. 2022-04-23, 2022-06-11 logs): one Ascent and one Descent state.
const fcb2022States = fcbStateProfile({
  source: `${FIRMWARE_REPO} System/scheduler.h @ f425f5274be18a2be430357532ebb000ee8769bc (2022-03-29, merged in 24606bc33c7b0572f98573155c4c99dfff2c3a4c)`,
  stateNames: {
    0: 'CliCalibrate',
    1: 'CliEraseFlash',
    2: 'CliOffload',
    3: 'Ascent',
    4: 'Initialize',
    5: 'Descent',
    6: 'PostFlight',
    7: 'PreFlight',
    8: 'SimTempState'
  },
  preFlight: 7,
  initialize: 4,
  flight: [3, 5],
  postFlight: 6
});

// Mar 2022 (e.g. 2022-04-02 logs): Ascent merged, drogue and main descent still separate.
const fcbMarch2022States = fcbStateProfile({
  source: `${FIRMWARE_REPO} System/scheduler.h @ 2b0bd421346430adb47fdcbdd8d23adec4eec8f2 (2022-03-15)`,
  stateNames: {
    0: 'CliCalibrate',
    1: 'CliConfig',
    2: 'CliEraseFlash',
    3: 'CliHelp',
    4: 'CliMain',
    5: 'CliOffload',
    6: 'CliSense',
    7: 'Ascent',
    8: 'DrogueDescentN',
    9: 'Initialize',
    10: 'MainDescent',
    11: 'PostFlight',
    12: 'PreFlight',
    13: 'Shutdown'
  },
  preFlight: 12,
  initialize: 9,
  flight: [7, 8, 10],
  postFlight: 11
});

// 2021 to early 2022 (e.g. 2021-11-20, 2022-01-08 logs): powered and coast ascent. Codes 7-14
// are the same from 0807de96 through 9331235a; the CLI codes 1-6 moved in between, so they are
// left unnamed.
const fcb2021States = fcbStateProfile({
  source: `${FIRMWARE_REPO} H750VBT6-flight-board-v0/System/scheduler.h @ 0807de96ba9d0a94baba8504a5db6ab33ef07e50 (2021-02-05; codes 7-14 unchanged through 9331235a65c83a935cfe2a69bf6828dadc1ca818)`,
  stateNames: {
    0: 'CliCalibrate',
    7: 'CoastAscent',
    8: 'DrogueDescentN',
    9: 'Initialize',
    10: 'MainDescent',
    11: 'PostFlight',
    12: 'PoweredAscent',
    13: 'PreFlight',
    14: 'Shutdown'
  },
  preFlight: 13,
  initialize: 9,
  flight: [12, 7, 8, 10],
  postFlight: 11
});

const fcbOlderStates = [fcb2022States, fcbMarch2022States, fcb2021States];

// On-board FCB log: state column is trustworthy.
export const fcbProfile: EventProfile = {
  state: fcbCurrentStates,
  stateVariants: fcbOlderStates
};

// Ground-station relayed telemetry: same state codes, but transitions are
// noisy (dropped/garbled packets produce spurious PostFlight), so the raw
// states are only trusted when auto-detect is off.
export const fcbGroundStationProfile: EventProfile = {
  state: fcbCurrentStates,
  stateVariants: fcbOlderStates,
  unreliableStates: true
};
