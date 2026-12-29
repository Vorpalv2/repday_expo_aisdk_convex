export type RestPushOptions = {
  uid: string | null;
  deadline: number | null;
  keepSubscription?: boolean;
};

export type RestPushController = {
  enabled: boolean;
  busy: boolean;
  testing: boolean;
  status: string;
  hasSubscription: boolean;
  unsupportedReason: string;
  toggle: () => Promise<void>;
  sendTest: () => Promise<void>;
  ensurePushSubscription: () => Promise<{ ok: boolean; error?: string }>;
};
