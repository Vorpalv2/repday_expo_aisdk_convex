import type { RestPushController, RestPushOptions } from './restPushTypes';

// Native apps continue using expo-notifications.
export function useRestPush(_options: RestPushOptions): RestPushController {
  return { enabled: false, busy: false, testing: false, status: '', toggle: async () => {}, sendTest: async () => {} };
}
