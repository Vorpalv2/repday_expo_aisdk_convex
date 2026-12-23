import { z } from 'zod';
import {
  authorizePush,
  deviceIdSchema,
  deviceKey,
  pushConfig,
  pushRedis,
  readPushBody,
  REMOVE_EXPIRED_SUBSCRIPTION,
  sendTestPush,
  subscriptionSchema,
} from '../../../lib/server/webPush';

export async function POST(request: Request) {
  const uid = await authorizePush(request);
  if (uid instanceof Response) return uid;
  if (!pushConfig()) return Response.json({ error: 'Rest alerts are not configured yet.' }, { status: 503 });

  let body: { deviceId: string };
  try {
    body = z.object({ deviceId: deviceIdSchema }).parse(await readPushBody(request));
  } catch {
    return Response.json({ error: 'Invalid device.' }, { status: 400 });
  }

  const redis = pushRedis()!;
  const key = deviceKey(uid, body.deviceId);
  const stored = await redis.hget<string>(key, 'subscription');
  if (!stored) {
    return Response.json({ error: 'Turn rest alerts off and enable them again on this device.' }, { status: 409 });
  }

  let subscription: z.infer<typeof subscriptionSchema>;
  try {
    subscription = subscriptionSchema.parse(JSON.parse(stored));
  } catch {
    return Response.json({ error: 'Saved notification subscription is invalid. Turn alerts off and re-enable.' }, { status: 409 });
  }

  try {
    const response = await sendTestPush(subscription);
    if (response.status === 404 || response.status === 410) {
      await redis.eval(REMOVE_EXPIRED_SUBSCRIPTION, [key], [stored]);
      return Response.json({ error: 'This device’s notification token expired. Turn rest alerts off and enable them again.' }, { status: 410 });
    }
    if (!response.ok) {
      console.error('[rest-push] test push rejected', response.status);
      return Response.json({ error: `Push service rejected the test alert (HTTP ${response.status}).` }, { status: 502 });
    }
    return Response.json({ ok: true, status: response.status });
  } catch (error) {
    const detail = error instanceof Error ? error.message.slice(0, 120) : 'unknown error';
    console.error('[rest-push] test push error', detail);
    return Response.json({ error: `Could not send the test alert (${detail}).` }, { status: 503 });
  }
}
