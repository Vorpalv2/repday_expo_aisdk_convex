import assert from 'node:assert/strict';
import test from 'node:test';
import { computePersonalBests } from '../lib/personalBests';
import type { WorkoutRecord } from '../backend/contracts';

const makeWorkout = (
  id: string,
  startedAt: number,
  moves: WorkoutRecord['session']['moves'],
): WorkoutRecord => ({
  id,
  name: 'Pull B',
  startedAt,
  duration: 3600,
  volume: 1000,
  sets: moves.reduce((sum, m) => sum + m.sets.filter(s => s.done).length, 0),
  exercises: moves.length,
  session: {
    id: 'pull-b',
    name: 'Pull B',
    description: '',
    accent: '#fff',
    moves,
  },
});

test('picks heaviest completed set with its reps and total completed sets in that session', () => {
  const history = [
    makeWorkout('w1', Date.parse('2026-12-04T10:00:00Z'), [
      {
        key: 'm1',
        name: 'Lever T Bar Row',
        sets: [
          { weight: '20', reps: '12', done: true },
          { weight: '25', reps: '10', done: true },
          { weight: '25', reps: '8', done: true },
        ],
      },
    ]),
    makeWorkout('w2', Date.parse('2026-12-11T10:00:00Z'), [
      {
        key: 'm1',
        name: '  lever t bar row ',
        sets: [
          { weight: '25', reps: '12', done: true },
          { weight: '27.5', reps: '8', done: true },
          { weight: '27.5', reps: '10', done: true },
          { weight: '30', reps: '6', done: false },
        ],
      },
    ]),
  ];

  const bests = computePersonalBests(history);
  assert.deepEqual(bests.get('lever t bar row'), {
    weight: 27.5,
    reps: 10,
    sets: 3,
    startedAt: Date.parse('2026-12-11T10:00:00Z'),
  });
});

test('breaks ties by reps, then completed sets in that session, then most recent workout', () => {
  const older = Date.parse('2026-12-01T10:00:00Z');
  const middle = Date.parse('2026-12-05T10:00:00Z');
  const newer = Date.parse('2026-12-10T10:00:00Z');

  const history = [
    makeWorkout('w1', older, [
      {
        key: 'm1',
        name: 'One Arm Bent Over Row',
        sets: [
          { weight: '20', reps: '8', done: true },
          { weight: '20', reps: '10', done: true },
        ],
      },
    ]),
    makeWorkout('w2', middle, [
      {
        key: 'm1',
        name: 'One Arm Bent Over Row',
        sets: [
          { weight: '20', reps: '10', done: true },
          { weight: '20', reps: '10', done: true },
          { weight: '20', reps: '10', done: true },
        ],
      },
    ]),
    makeWorkout('w3', newer, [
      {
        key: 'm1',
        name: 'One Arm Bent Over Row',
        sets: [
          { weight: '20', reps: '10', done: true },
          { weight: '17.5', reps: '12', done: true },
          { weight: '17.5', reps: '12', done: true },
        ],
      },
    ]),
  ];

  const bests = computePersonalBests(history);
  assert.deepEqual(bests.get('one arm bent over row'), {
    weight: 20,
    reps: 10,
    sets: 3,
    startedAt: newer,
  });
});

test('skips exercises with only incomplete sets and supports bodyweight exercises', () => {
  const ts = Date.parse('2026-12-11T10:00:00Z');
  const history = [
    makeWorkout('w1', ts, [
      {
        key: 'm1',
        name: 'Cable Pushdown',
        sets: [{ weight: '25', reps: '12', done: false }],
      },
      {
        key: 'm2',
        name: 'Pull Up',
        sets: [
          { weight: '0', reps: '8', done: true },
          { weight: '0', reps: '10', done: true },
        ],
      },
    ]),
  ];

  const bests = computePersonalBests(history);
  assert.equal(bests.get('cable pushdown'), undefined);
  assert.deepEqual(bests.get('pull up'), {
    weight: 0,
    reps: 10,
    sets: 2,
    startedAt: ts,
  });
});
