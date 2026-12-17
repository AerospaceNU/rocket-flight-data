/*
 * Per-altimeter event profiles.
 *
 * Each altimeter family reports flight phase differently (different state
 * column, different numeric codes, different launch/end semantics). A profile
 * captures that altimeter-specific knowledge so the generic event-marker
 * builder in events.ts stays free of per-altimeter branching. Adding a new
 * altimeter = add a profile module and register it in profiles/index.ts.
 */

export type StateEventProfile = {
  /** Header name of the integer flight-state column this altimeter writes. */
  stateColumn: string;
  /** Human-readable name for each known state code (used for event labels). */
  stateNames: Record<number, string>;
  /** True when a transition prev -> cur marks liftoff (first match wins). */
  isLaunchTransition: (previousState: number, currentState: number) => boolean;
  /** True when a transition prev -> cur marks the end of flight (last match wins). */
  isEndTransition: (previousState: number, currentState: number) => boolean;
  /**
   * True for states that mean the rocket is still flying. When the log ends in one of these (no end transition,
   * e.g. radio contact lost under the main), the flight runs to the last sample instead of the last event.
   */
  isInFlightState?: (state: number) => boolean;
  /** Where the state codes come from (firmware file and commit). */
  source?: string;
  /** States a log starts in before launch. Used with flightTransitions to pick a state map. */
  initialStates?: number[];
  /** Normal flight transitions [from, to] in this firmware's state machine. */
  flightTransitions?: Array<[number, number]>;
};

export type EventProfile = {
  /** State-machine config, or undefined for altimeters with no state column. */
  state?: StateEventProfile;
  /**
   * State maps from older firmware that wrote the same column with different codes. For each
   * log, the map whose state machine best explains the recorded states is used (see
   * resolveStateProfile). Ties go to `state`.
   */
  stateVariants?: StateEventProfile[];
  /** True when the file starts at launch with no useful pre-flight samples. */
  launchAtStart?: boolean;
  /**
   * When true the raw state column is considered unreliable: it is only used
   * when auto-detect is OFF. With auto-detect ON the builder ignores it and
   * relies on altitude-based launch/end estimation instead.
   */
  unreliableStates?: boolean;
};
