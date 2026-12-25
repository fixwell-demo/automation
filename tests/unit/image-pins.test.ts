// The same images are pinned in the local stack, the deploy stack and the deploy Dockerfile:
// a bump has to change all of them.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { ROOT } from '../integration/env.ts';

const OWN_IMAGE = 'ghcr.io/fixwell-demo/automation:${IMAGE_TAG:?}';

const references = (file: string, instruction: RegExp): string[] =>
  [...readFileSync(join(ROOT, file), 'utf8').matchAll(instruction)].map((match) => match[1] ?? '');

const composeImages = (file: string): string[] => references(file, /^\s*image:\s*(\S+)/gm);

const local = composeImages('compose.yml');
const deploy = composeImages('deploy/compose.yml');
const dockerfile = references('deploy/Dockerfile', /^FROM\s+(\S+)/gm);

/** The distinct references to one repository, e.g. `n8nio/n8n`. */
const pins = (images: string[], repository: string): string[] => [
  ...new Set(images.filter((image) => image.startsWith(`${repository}:`))),
];

const tag = (image: string | undefined): string | undefined => /:([^:@]+)@/.exec(image ?? '')?.[1];

describe('image pins', () => {
  it('builds the deployed image on the n8n of the local stack', () => {
    expect(pins(local, 'n8nio/n8n')).toHaveLength(1);
    expect(dockerfile).toEqual(pins(local, 'n8nio/n8n'));
  });

  it.each(['n8nio/runners', 'postgres'])('uses one %s reference in both stacks', (repository) => {
    expect(pins(local, repository)).toHaveLength(1);
    expect(pins(deploy, repository)).toEqual(pins(local, repository));
  });

  it('keeps the runners at the version of n8n', () => {
    const [n8n] = pins(local, 'n8nio/n8n');
    const [runners] = pins(local, 'n8nio/runners');

    expect(tag(n8n)).toBeDefined();
    expect(tag(runners)).toBe(tag(n8n));
  });

  it('runs the mail server locally only: the deployment never ships it', () => {
    expect(pins(local, 'greenmail/standalone')).toHaveLength(1);
    expect(pins([...deploy, ...dockerfile], 'greenmail/standalone')).toEqual([]);
  });

  it('pins every image by digest, except the one built here', () => {
    expect(deploy).toContain(OWN_IMAGE);
    const external = [...local, ...deploy, ...dockerfile].filter((image) => image !== OWN_IMAGE);

    expect(external.filter((image) => !/@sha256:[0-9a-f]{64}$/.test(image))).toEqual([]);
  });
});
