function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const ONE_YEAR_SECONDS = 31536000;

export function buildEmptySplashPayload(): Uint8Array {
  return new Uint8Array(0);
}

export function handleSplashJson(json: Record<string, unknown>): boolean {
  if (!isRecord(json.data)) {
    return false;
  }
  const data = json.data;
  data.max_time = 0;
  data.min_interval = ONE_YEAR_SECONDS;
  data.pull_interval = ONE_YEAR_SECONDS;
  data.show = [];
  data.list = [];
  data.event_list = [];
  if ('keep_ids' in data) {
    data.keep_ids = [];
  }
  return true;
}
