import type { EventProfile } from './types';

// Generic "flightState" column (e.g. SillyGoose firmware). Codes are FlightState_e in
// AerospaceNU/nuli-avionics-flight-software platformio_nuli_avionics_flight_software/src/Avionics.h
// @ 3bce3e506e99a6a9bac83e4735f891f2cb7d5542.
export const FLIGHT_STATE_NAMES: Record<number, string> = {
  0: 'PRE_FLIGHT',
  1: 'ASCENT',
  2: 'DESCENT',
  3: 'POST_FLIGHT',
  // FlightState_e::UNKNOWN_FLIGHT_STATE: a board that boots mid-flight starts here until it resolves its state.
  4: 'UNKNOWN'
};

export const flightStateProfile: EventProfile = {
  state: {
    stateColumn: 'flightState',
    stateNames: FLIGHT_STATE_NAMES,
    isLaunchTransition: (previousState, currentState) =>
      previousState === 0 && (currentState === 1 || currentState === 2),
    isEndTransition: (_previousState, currentState) => currentState === 3,
    isInFlightState: (state) => state === 1 || state === 2
  }
};
