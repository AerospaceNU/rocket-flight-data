import type { EventProfile, StateEventProfile } from './types';

/** Distinct consecutive state codes in a log, e.g. [6, 2, 3, 5]. Blank or non-numeric cells are skipped. */
export function readStateSequence(rows: string[][], stateIndex: number): number[] {
  const sequence: number[] = [];
  for (const row of rows) {
    const state = Number.parseInt(row[stateIndex] ?? '', 10);
    if (Number.isFinite(state) && state !== sequence[sequence.length - 1]) sequence.push(state);
  }
  return sequence;
}

// One point if the log starts in a pre-flight state, one per recorded transition that is a
// normal flight transition, minus one per state code the map has no name for.
function scoreStateProfile(stateProfile: StateEventProfile, sequence: number[]): number {
  if (sequence.length === 0) return 0;
  let score = stateProfile.initialStates?.includes(sequence[0]) ? 1 : 0;
  const transitions = new Set((stateProfile.flightTransitions ?? []).map(([from, to]) => `${from}>${to}`));
  for (let index = 1; index < sequence.length; index += 1) {
    if (transitions.has(`${sequence[index - 1]}>${sequence[index]}`)) score += 1;
  }
  for (const state of new Set(sequence)) {
    if (stateProfile.stateNames[state] === undefined) score -= 1;
  }
  return score;
}

/**
 * Picks the state map for one log: the profile's own `state`, or one of its `stateVariants`
 * when an older firmware's state machine explains the recorded states better.
 */
export function resolveStateProfile(profile: EventProfile | null, sequence: number[]): StateEventProfile | null {
  if (!profile?.state) return null;
  let best = profile.state;
  let bestScore = scoreStateProfile(best, sequence);
  for (const variant of profile.stateVariants ?? []) {
    const score = scoreStateProfile(variant, sequence);
    if (score > bestScore) {
      best = variant;
      bestScore = score;
    }
  }
  return best;
}
