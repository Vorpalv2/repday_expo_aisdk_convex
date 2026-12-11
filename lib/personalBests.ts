import type { WorkoutRecord } from '../backend/contracts';

export type PersonalBest = {
  weight: number;
  reps: number;
  sets: number;
  startedAt: number;
};

const normalizeExerciseName = (name: string) => name.trim().toLowerCase();

function isBetterPersonalBest(candidate: PersonalBest, current?: PersonalBest): boolean {
  if (!current) return true;
  if (candidate.weight !== current.weight) return candidate.weight > current.weight;
  if (candidate.reps !== current.reps) return candidate.reps > current.reps;
  if (candidate.sets !== current.sets) return candidate.sets > current.sets;
  return candidate.startedAt > current.startedAt;
}

export function computePersonalBests(history: WorkoutRecord[]): Map<string, PersonalBest> {
  const bests = new Map<string, PersonalBest>();

  for (const workout of history) {
    const perExercise = new Map<string, { weight: number; reps: number; sets: number }>();

    for (const move of workout.session.moves) {
      const key = normalizeExerciseName(move.name);
      if (!key) continue;

      for (const set of move.sets) {
        if (!set.done) continue;
        const weight = Number(set.weight);
        if (!Number.isFinite(weight)) continue;
        const parsedReps = Number(set.reps);
        const reps = Number.isFinite(parsedReps) && parsedReps > 0 ? parsedReps : 0;

        const existing = perExercise.get(key);
        if (!existing) {
          perExercise.set(key, { weight, reps, sets: 1 });
        } else {
          const betterSet = weight > existing.weight || (weight === existing.weight && reps > existing.reps);
          perExercise.set(key, {
            weight: betterSet ? weight : existing.weight,
            reps: betterSet ? reps : existing.reps,
            sets: existing.sets + 1,
          });
        }
      }
    }

    for (const [key, entry] of perExercise.entries()) {
      const candidate: PersonalBest = { ...entry, startedAt: workout.startedAt };
      if (isBetterPersonalBest(candidate, bests.get(key))) {
        bests.set(key, candidate);
      }
    }
  }

  return bests;
}
