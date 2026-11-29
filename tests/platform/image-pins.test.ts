// Every container image is pinned once: compose, the queue overlay and the Fly images must name the same tag
// and digest, so the local stack, CI and the hosted demo run the same build. To upgrade an image, change
// every reference this test lists for it in one commit.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '../..');
const FILES = [
  'compose.yaml',
  'compose.queue.yaml',
  'Dockerfile',
  'deploy/n8n.Dockerfile',
  'deploy/postgres.Dockerfile',
  'deploy/mail.fly.toml',
];

/** `image: x`, `image = "x"` and `FROM x [AS stage]` references, with the file each came from. */
function imageRefs(): { file: string; repo: string; ref: string }[] {
  const pattern = /^\s*(?:image:\s*|image\s*=\s*"|FROM\s+)([a-z0-9./_-]+):([\w.-]+)(@sha256:[0-9a-f]{64})?/gm;
  return FILES.flatMap((file) =>
    [...readFileSync(join(root, file), 'utf8').matchAll(pattern)].map(([, repo = '', tag, digest]) => ({
      file,
      repo,
      ref: `${repo}:${tag}${digest ?? ''}`,
    })),
  );
}

describe('image pins', () => {
  const refs = imageRefs();
  const byRepo = Map.groupBy(refs, (r) => r.repo);

  it('finds the images the stack and the Fly apps run', () => {
    expect([...byRepo.keys()].sort()).toEqual(['axllent/mailpit', 'n8nio/n8n', 'node', 'postgres', 'redis']);
    expect(byRepo.get('n8nio/n8n')?.map((r) => r.file)).toEqual([
      'compose.yaml',
      'compose.yaml',
      'compose.queue.yaml',
      'compose.queue.yaml',
      'deploy/n8n.Dockerfile',
    ]);
  });

  it('names each image by one tag and digest everywhere', () => {
    for (const [repo, uses] of byRepo) {
      const distinct = new Set(uses.map((u) => u.ref));
      expect([...distinct], `${repo} in ${uses.map((u) => u.file).join(', ')}`).toHaveLength(1);
    }
  });

  it('pins every pulled image by digest', () => {
    // The Node base is a build input for the sandbox image and is pinned to a minor release by tag.
    for (const r of refs.filter((r) => r.repo !== 'node')) expect(r.ref, r.file).toMatch(/@sha256:/);
  });
});
