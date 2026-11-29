// The bootstrap publisher's own report: a manifest workflow the import does not contain is skipped and named
// as missing from the import (a packaging error to look at), not taken for work in progress.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const publisher = join(import.meta.dirname, '../../n8n/bootstrap/publish.mjs');

describe('bootstrap publish', () => {
  it('names the manifest workflows missing from the import', () => {
    const dir = mkdtempSync(join(tmpdir(), 'publish-'));
    const manifest = join(dir, 'manifest.json');
    writeFileSync(manifest, JSON.stringify({ publishOrder: [{ tier: 'shared', workflows: ['sub-gone'] }] }));
    const imported = mkdtempSync(join(tmpdir(), 'imported-'));
    const run = spawnSync(process.execPath, [publisher, manifest, imported], { encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(run.stderr).toContain(
      '[publish] manifest workflows missing from the import, not published: sub-gone',
    );
  });
});
