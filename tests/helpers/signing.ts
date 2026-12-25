import { createHmac, randomUUID } from 'node:crypto';

// The delivery signature described in contracts/inquiry.created.json.

export function sign(secret: string, timestamp: number | string, rawBody: string): string {
  const digest = createHmac('sha256', secret)
    .update(`${String(timestamp)}.${rawBody}`)
    .digest('hex');
  return `sha256=${digest}`;
}

export function signedHeaders(options: {
  secret: string;
  event: string;
  rawBody: string;
  timestamp?: number;
  deliveryId?: string;
}): Record<string, string> {
  const { secret, event, rawBody } = options;
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  return {
    'Content-Type': 'application/json',
    'X-Fixwell-Event': event,
    'X-Fixwell-Delivery': options.deliveryId ?? randomUUID(),
    'X-Fixwell-Timestamp': String(timestamp),
    'X-Fixwell-Signature': sign(secret, timestamp, rawBody),
  };
}
