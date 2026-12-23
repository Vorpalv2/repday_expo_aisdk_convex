import assert from 'node:assert/strict';
import test from 'node:test';
import { isRestDay, restDayKey, scheduledSessionIdForDayKey, swapAdjacentScheduleOverrides } from '../lib/restDays';

test('rest override applies to one date and preserves the recurring split', () => {
  const plan = {4: 'pull-b', 6: null};
  const today = new Date('2026-10-16T08:00:00Z');
  const overrides = { '2026-10-16': true };
  assert.equal(isRestDay(today, 'Asia/Kolkata', plan, overrides), true);
  assert.equal(isRestDay(new Date('2026-10-23T08:00:00Z'), 'Asia/Kolkata', plan, overrides), false);
  assert.equal(isRestDay(today, 'Asia/Kolkata', plan, { '2026-10-16': false }), false);
  assert.equal(isRestDay(new Date('2026-10-18T08:00:00Z'), 'Asia/Kolkata', plan, {}), true);
  assert.deepEqual(plan, {4: 'pull-b', 6: null});
});

test('date boundaries use the account time zone', () => {
  const instant = new Date('2026-10-15T20:00:00Z');
  assert.equal(restDayKey(instant, 'Asia/Kolkata'), '2026-10-16');
  assert.equal(restDayKey(instant, 'America/New_York'), '2026-10-15');
  assert.equal(isRestDay(instant, 'Asia/Kolkata', {4: null}, {}), true);
});

test('date-specific schedule overrides swap adjacent days without changing the weekly plan', () => {
  const plan = {4: 'legs', 5: null};
  const overrides = {'2026-10-16': null, '2026-10-17': 'legs'};
  assert.equal(scheduledSessionIdForDayKey('2026-10-16', plan, overrides), null);
  assert.equal(scheduledSessionIdForDayKey('2026-10-17', plan, overrides), 'legs');
  assert.equal(isRestDay(new Date('2026-10-16T08:00:00Z'), 'Asia/Kolkata', plan, {}, overrides), true);
  assert.equal(isRestDay(new Date('2026-10-17T08:00:00Z'), 'Asia/Kolkata', plan, {'2026-10-17': true}, overrides), false);
  assert.equal(scheduledSessionIdForDayKey('2026-10-23', plan, overrides), 'legs');
  assert.deepEqual(plan, {4: 'legs', 5: null});
});

test('swapping a workout and rest day back restores the recurring plan', () => {
  const plan = {4: 'legs', 5: null};
  const first = swapAdjacentScheduleOverrides('2026-10-16', plan, {}, {});
  assert.deepEqual(first, {'2026-10-16': null, '2026-10-17': 'legs'});
  const restored = swapAdjacentScheduleOverrides('2026-10-16', plan, {}, first);
  assert.deepEqual(restored, {});
  assert.deepEqual(plan, {4: 'legs', 5: null});
});

test('swapping respects a manual rest day without changing the recurring plan', () => {
  const plan = {4: 'legs', 5: 'upper'};
  const overrides = swapAdjacentScheduleOverrides('2026-10-16', plan, {'2026-10-16': true}, {});
  assert.deepEqual(overrides, {'2026-10-16': 'upper', '2026-10-17': null});
  assert.equal(isRestDay(new Date('2026-10-16T08:00:00Z'), 'Asia/Kolkata', plan, {'2026-10-16': true}, overrides), false);
  assert.equal(isRestDay(new Date('2026-10-17T08:00:00Z'), 'Asia/Kolkata', plan, {}, overrides), true);
});

test('automatic rest fills missed dates, skipping workouts and manual choices', async () => {
  const { fillAutomaticRestDays } = await import('../lib/restDays');
  const original = { '2026-10-12': true, '2026-10-13': false };
  const result = fillAutomaticRestDays({today:'2026-10-16',nextDate:'2026-10-10',restDays:original,completedDates:new Set(['2026-10-11']),activeDate:null});
  assert.deepEqual(result.restDays, {'2026-10-10':'auto','2026-10-12':true,'2026-10-13':false,'2026-10-14':'auto','2026-10-15':'auto'});
  assert.equal(result.nextDate,'2026-10-16');
  assert.deepEqual(original, {'2026-10-12':true,'2026-10-13':false});
  assert.equal(isRestDay(new Date('2026-10-15T08:00:00Z'),'Asia/Kolkata',{},result.restDays),true);
});

test('unfinished workout blocks processing until completed or discarded', async () => {
  const { fillAutomaticRestDays } = await import('../lib/restDays');
  const args={today:'2026-10-16',nextDate:'2026-10-14',restDays:{},completedDates:new Set<string>(),activeDate:'2026-10-14'};
  const protectedResult=fillAutomaticRestDays(args);
  assert.deepEqual(protectedResult,{restDays:{},nextDate:'2026-10-14'});
  const finished=fillAutomaticRestDays({...args,activeDate:null,completedDates:new Set(['2026-10-14'])});
  assert.deepEqual(finished.restDays,{'2026-10-15':'auto'});
  const discarded=fillAutomaticRestDays({...args,activeDate:null});
  assert.deepEqual(discarded.restDays,{'2026-10-14':'auto','2026-10-15':'auto'});
});

test('first use starts today, midnight advances and repeated checks do nothing', async () => {
  const { fillAutomaticRestDays } = await import('../lib/restDays');
  const first=fillAutomaticRestDays({today:'2026-11-01',nextDate:null,restDays:{},completedDates:new Set<string>(),activeDate:null});
  assert.deepEqual(first,{restDays:{},nextDate:'2026-11-01'});
  const same=fillAutomaticRestDays({...first,today:'2026-11-01',completedDates:new Set<string>(),activeDate:null});
  assert.equal(same.restDays,first.restDays);
  const next=fillAutomaticRestDays({...first,today:'2026-11-02',completedDates:new Set<string>(),activeDate:null});
  assert.deepEqual(next.restDays,{'2026-11-01':'auto'});
});


test('repair only automatic entries before tracking and clamp an old cursor',async()=>{
  const { fillAutomaticRestDays } = await import('../lib/restDays');
  const result=fillAutomaticRestDays({today:'2026-10-16',nextDate:'2026-10-12',trackingStartDate:'2026-10-16',restDays:{'2026-10-13':true,'2026-10-14':false,'2026-10-15':'auto'},completedDates:new Set<string>(),activeDate:null});
  assert.deepEqual(result,{restDays:{'2026-10-13':true,'2026-10-14':false,'2026-10-15':false},nextDate:'2026-10-16'});
  assert.equal(isRestDay(new Date('2026-10-15T08:00:00Z'),'Asia/Kolkata',{3:'push'},result.restDays),false);
  const next=fillAutomaticRestDays({...result,today:'2026-10-17',trackingStartDate:'2026-10-16',completedDates:new Set<string>(),activeDate:null});
  assert.equal(next.restDays['2026-10-16'],'auto');
});

test('partial weekly history on a fresh device preserves earlier automatic rest days when trackingStartDate is account start', async () => {
  const { fillAutomaticRestDays } = await import('../lib/restDays');
  // Monday (2026-12-21) was auto-rest; fresh browser only loaded Tue (22) & Wed (23).
  const existing = { '2026-12-21': 'auto' as const };
  const result = fillAutomaticRestDays({
    today: '2026-12-23',
    nextDate: '2026-12-23',
    trackingStartDate: '2026-01-15',
    restDays: existing,
    completedDates: new Set(['2026-12-22', '2026-12-23']),
    activeDate: null,
  });
  assert.equal(result.restDays, existing);
  assert.equal(result.restDays['2026-12-21'], 'auto');
});
