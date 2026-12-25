// A GET with a body, which fetch does not send.
import { request } from 'node:http';

export function getWithBody(
  url: string,
  contentType: string,
  body: string,
): Promise<{ status: number; text: string }> {
  return new Promise((done, reject) => {
    const sent = request(
      url,
      {
        method: 'GET',
        headers: { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(body) },
        signal: AbortSignal.timeout(30_000),
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (text += chunk));
        response.on('end', () => {
          done({ status: response.statusCode ?? 0, text });
        });
        response.on('error', reject);
      },
    );
    sent.on('error', reject);
    sent.end(body);
  });
}
