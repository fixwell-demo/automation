// The only outside calls the proxy makes. Anything not listed here is refused.

interface Route {
  service: string;
  label: string;
  path: string | RegExp;
  /** A query is refused everywhere else. */
  query?: true;
}

export const REAL_BASES: Readonly<Record<string, string>> = {
  anthropic: 'https://api.anthropic.com',
  hubspot: 'https://api.hubapi.com',
  slack: 'https://slack.com',
  'ops-app': 'https://app.fixwelldemo.com',
  'google-oauth': 'https://oauth2.googleapis.com',
  'google-sheets': 'https://sheets.googleapis.com',
};

export const SERVICES: readonly string[] = Object.keys(REAL_BASES);

const ROUTES: readonly Route[] = [
  { service: 'anthropic', label: 'messages', path: '/v1/messages' },
  { service: 'hubspot', label: 'contacts-upsert', path: '/crm/v3/objects/contacts/batch/upsert' },
  { service: 'hubspot', label: 'deals-create', path: '/crm/v3/objects/deals' },
  { service: 'slack', label: 'post-message', path: '/api/chat.postMessage' },
  { service: 'ops-app', label: 'automation-webhook', path: '/api/webhooks/automation' },
  { service: 'google-oauth', label: 'token', path: '/token' },
  {
    service: 'google-sheets',
    label: 'values-append',
    path: /^\/v4\/spreadsheets\/[A-Za-z0-9_-]{1,200}\/values\/[A-Za-z0-9!%_.'()*~-]{1,300}:append$/,
    query: true,
  },
];

// The upstream might decode or normalise these into a path other than the one checked here.
const TRICKS = /\.\.|\\|%2f|%5c|%2e/i;

/** Matches the request line as sent: nothing is decoded or resolved first. */
export function matchRoute(
  method: string,
  rawUrl: string,
): { service: string; label: string; path: string } | null {
  if (method !== 'POST' || rawUrl.includes('#')) return null;
  // An absolute-form or "//host" line does not match: the service comes after exactly one slash.
  const [, service, target] = /^\/([^/?]+)(\/.*)$/.exec(rawUrl) ?? [];
  if (service === undefined || target === undefined) return null;
  const queryAt = target.indexOf('?');
  const path = queryAt === -1 ? target : target.slice(0, queryAt);
  if (TRICKS.test(path)) return null;
  const route = ROUTES.find(
    (r) =>
      r.service === service &&
      (typeof r.path === 'string' ? r.path === path : r.path.test(path)) &&
      (queryAt === -1 || r.query === true),
  );
  return route === undefined ? null : { service, label: route.label, path: target };
}

/** Throws on anything that would leave a service somewhere other than where it was meant to go. */
export function parseLive(value: string | undefined): Set<string> {
  const names = (value ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  const unknown = names.find((name) => !SERVICES.includes(name));
  if (unknown !== undefined) throw new Error(`EGRESS_LIVE: unknown service "${unknown}"`);
  const live = new Set(names);
  // A token from one side is useless to the other.
  if (live.has('google-oauth') !== live.has('google-sheets')) {
    throw new Error('EGRESS_LIVE: google-oauth and google-sheets must be listed together');
  }
  return live;
}
