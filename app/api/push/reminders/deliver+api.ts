import { verifyQStashDelivery } from '../../../../lib/server/webPush';
import { deliverWorkoutReminder, reminderDeliverySchema } from '../../../../lib/server/workoutReminders';

export async function POST(request: Request) {
  const raw = await request.text();
  if (raw.length > 5000 || !(await verifyQStashDelivery(request, raw, '/api/push/reminders/deliver'))) {
    return new Response('Invalid signature', { status: 401 });
  }

  let delivery;
  try {
    delivery = reminderDeliverySchema.parse(JSON.parse(raw));
  } catch {
    return new Response('Invalid delivery', { status: 400 });
  }

  try {
    const result = await deliverWorkoutReminder(delivery);
    return new Response(result.body, { status: result.status });
  } catch (error) {
    console.error('[workout-reminder] deliver error', error instanceof Error ? error.message : 'unknown');
    return new Response('Delivery failed', { status: 503 });
  }
}
