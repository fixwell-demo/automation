// A DNS server on the loopback address that answers TXT queries from a map, so that no test asks
// real DNS. UDP only, no EDNS, no compression and no truncation: tests keep answers under 512
// bytes, the size RFC 1035 allows without them.
import { createSocket } from 'node:dgram';

/**
 * `txt` holds TXT records: a string is split into DNS strings of at most 255 bytes, an array gives
 * the strings of one record. A name that is not in the zone does not exist.
 */
export type Answer =
  { txt: (string | string[])[] } | { cname: string } | 'servfail' | 'nxdomain' | 'silent';

/** Keyed by lower-cased name and type, such as "example.com TXT". */
export type Zone = Record<string, Answer>;

export interface FakeDns {
  port: number;
  close: () => Promise<void>;
}

const TXT = 16;
const CNAME = 5;
const SERVFAIL = 2;
const NXDOMAIN = 3;

const encodeName = (name: string): Buffer =>
  Buffer.concat([
    ...name.split('.').map((label) => Buffer.from([label.length, ...Buffer.from(label)])),
    Buffer.from([0]),
  ]);

const uint16 = (value: number): Buffer => Buffer.from([value >> 8, value & 0xff]);

function resourceRecord(name: string, type: number, data: Buffer): Buffer {
  // Class IN, then a TTL of zero.
  const fixed = [uint16(type), uint16(1), Buffer.alloc(4), uint16(data.length)];
  return Buffer.concat([encodeName(name), ...fixed, data]);
}

function txtData(record: string | string[]): Buffer {
  const strings = Array.isArray(record) ? record : (record.match(/[\s\S]{1,255}/g) ?? ['']);
  return Buffer.concat(
    strings.map((text) => {
      const bytes = Buffer.from(text, 'latin1');
      return Buffer.concat([Buffer.from([bytes.length]), bytes]);
    }),
  );
}

interface Response {
  code: number;
  records: Buffer[];
}

function resolve(zone: Zone, name: string): Response | undefined {
  const answer = zone[`${name} TXT`];
  if (answer === 'silent') return undefined;
  if (answer === 'servfail') return { code: SERVFAIL, records: [] };
  if (answer === undefined || answer === 'nxdomain') return { code: NXDOMAIN, records: [] };
  if ('txt' in answer) {
    return { code: 0, records: answer.txt.map((r) => resourceRecord(name, TXT, txtData(r))) };
  }
  // As a real server does: the alias, followed by what its target holds.
  const target = zone[`${answer.cname} TXT`];
  const records =
    typeof target === 'object' && 'txt' in target
      ? target.txt.map((r) => resourceRecord(answer.cname, TXT, txtData(r)))
      : [];
  return { code: 0, records: [resourceRecord(name, CNAME, encodeName(answer.cname)), ...records] };
}

/** The reply to a query, or undefined to stay silent. */
function reply(zone: Zone, query: Buffer): Buffer | undefined {
  const labels: string[] = [];
  let offset = 12;
  while (offset < query.length && query[offset] !== 0) {
    const length = query.readUInt8(offset);
    labels.push(query.toString('latin1', offset + 1, offset + 1 + length));
    offset += 1 + length;
  }
  const question = query.subarray(12, offset + 5);
  const type = query.readUInt16BE(offset + 1);
  const found = resolve(zone, labels.join('.').toLowerCase());
  if (found === undefined) return undefined;
  const records = type === TXT ? found.records : [];
  // A response, authoritative, with the query's "recursion desired" bit and recursion available.
  const flags = 0x8480 | (query.readUInt16BE(2) & 0x0100) | found.code;
  const counts = [uint16(1), uint16(records.length), uint16(0), uint16(0)];
  return Buffer.concat([query.subarray(0, 2), uint16(flags), ...counts, question, ...records]);
}

export function startFakeDns(zone: Zone): Promise<FakeDns> {
  const socket = createSocket('udp4');
  socket.on('message', (query, from) => {
    const response = reply(zone, query);
    if (response !== undefined) socket.send(response, from.port, from.address);
  });
  return new Promise((done, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => {
      done({
        port: socket.address().port,
        close: () =>
          new Promise((closed) => {
            socket.close(() => {
              closed();
            });
          }),
      });
    });
  });
}
