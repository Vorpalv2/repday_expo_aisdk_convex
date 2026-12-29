import { authorizePush, readPushBody } from '../../../lib/server/webPush';
import {
  reminderScheduleRequestSchema,
  scheduleWorkoutReminder,
  sendTestWorkoutReminder,
} from '../../../lib/server/workoutReminders';

export async function POST(request: Request) {
  const uid = await authorizePush(request);
  if (uid instanceof Response) return uid;

  let parsed;
  try {
    parsed = reminderScheduleRequestSchema.parse(await readPushBody(request));
  } catch {
    return Response.json({ error: 'Invalid workout reminder settings.' }, { status: 400 });
  }

  try {
    if (parsed.action === 'test') {
      const result = await sendTestWorkoutReminder(uid, parsed.deviceId);
      return Response.json({ ok: true, sent: result.sent });
    }

    if (!parsed.config) {
      return Response.json({ error: 'Reminder configuration is required.' }, { status: 400 });
    }

    const result = await scheduleWorkoutReminder(uid, {
      config: parsed.config,
      timeZone: parsed.timeZone || 'Asia/Kolkata',
      weeklyPlan: parsed.weeklyPlan,
      splitNames: parsed.splitNames,
      rearmOnlyIfMissing: parsed.action === 'rearm',
    });
    return Response.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not update workout reminders.';
    return Response.json({ error: message }, { status: 503 });
  }
}
