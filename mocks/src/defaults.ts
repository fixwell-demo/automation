// What the mock answers out of the box: the success responses of the services the workflows call.
import type { RuleInput } from './app.ts';

const classification = {
  service_type: 'plumbing',
  urgency: 'soon',
  summary: 'Demo classification from the mock',
};

export const defaultRules: RuleInput[] = [
  {
    service: 'anthropic',
    method: 'POST',
    path: '/v1/messages',
    body: {
      id: 'msg_mock',
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-5-5',
      content: [{ type: 'text', text: JSON.stringify(classification) }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  },
  {
    service: 'hubspot',
    method: 'POST',
    path: '/crm/v3/objects/contacts/batch/upsert',
    body: { status: 'COMPLETE', results: [{ id: '9001', properties: {}, new: true }] },
  },
  {
    service: 'hubspot',
    method: 'POST',
    path: '/crm/v3/objects/deals',
    status: 201,
    body: { id: '7001', properties: {} },
  },
  {
    service: 'slack',
    method: 'POST',
    path: '/api/chat.postMessage',
    body: { ok: true, channel: 'C0000000001', ts: '1766570000.000100' },
  },
  {
    service: 'ops-app',
    method: 'POST',
    path: '/api/webhooks/automation',
    status: 202,
    body: { status: 'accepted' },
  },
  // The Google APIs of the nightly report.
  {
    service: 'google-oauth',
    method: 'POST',
    path: '/token',
    body: {
      access_token: 'mock-access-token',
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'https://www.googleapis.com/auth/spreadsheets',
    },
  },
  // No path: the one of an append holds the spreadsheet id and the range, and a rule matches a
  // path only as a whole.
  {
    service: 'google-sheets',
    method: 'POST',
    body: {
      spreadsheetId: 'mock-spreadsheet-id',
      tableRange: 'Daily!A1:K1',
      updates: {
        spreadsheetId: 'mock-spreadsheet-id',
        updatedRange: 'Daily!A2:K2',
        updatedRows: 1,
        updatedColumns: 11,
        updatedCells: 11,
      },
    },
  },
];
