// Code nodes inline tested code from src/code-nodes/ (between `// <library ...>` markers) and prompt packs from
// prompts/ (between "synced from" markers). This fails if a workflow's copy has drifted from its source, if a
// block carries a function the node never uses, or if the generated code does not parse.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { BEGIN, buildLibrary, declaredIn, END_MARKER, syncJsCode } from '../../n8n/tools/code-library.js';
import { readWorkflows } from '../../n8n/tools/workflow-json.js';

const root = join(import.meta.dirname, '../..');
const PACKS =
  /\/\/ ---- synced from (prompts\/\S+) \(edit the source, not this block\) ----\n([\s\S]*?)\n\/\/ ---- end of synced code ----/g;

type CodeNode = { workflow: string; node: string; js: string };
const nodes: CodeNode[] = [];
for (const wf of readWorkflows()) {
  for (const node of wf.nodes) {
    const js = node.parameters.jsCode;
    if (js !== undefined) nodes.push({ workflow: wf.id, node: node.name, js });
  }
}
const withLibrary = nodes.filter((n) => BEGIN.test(n.js));
const withPacks = nodes.filter((n) => new RegExp(PACKS.source).test(n.js));

describe('Code-node library blocks match their source', () => {
  it('finds the library blocks', () => {
    expect(withLibrary.length).toBeGreaterThan(20);
  });
  for (const n of withLibrary) {
    it(`${n.workflow} / ${n.node}`, () => {
      expect(syncJsCode(n.js), 'stale: run npm run code-nodes:sync').toBe(n.js);
      // The block parses as part of the node's code.
      expect(() => new Script(`(async function () {\n${n.js}\n})`)).not.toThrow();
      // Every function or constant in the block is used by the node or by another kept declaration.
      const begin = BEGIN.exec(n.js) as RegExpExecArray;
      const end = n.js.indexOf(END_MARKER, begin.index);
      const block = n.js.slice(begin.index, end);
      const outside = n.js.slice(0, begin.index) + n.js.slice(end);
      for (const name of declaredIn(block)) {
        const re = new RegExp(`\\b${name.replace(/\$/g, '\\$')}\\b`, 'g');
        const uses = (outside.match(re)?.length ?? 0) + (block.match(re)?.length ?? 0) - 1;
        expect(uses, `${name} is shipped but never used`).toBeGreaterThan(0);
      }
    });
  }
});

describe('prompt packs pasted into Code nodes match prompts/', () => {
  it('finds the prompt-pack blocks', () => {
    expect(withPacks.length).toBeGreaterThan(3);
  });
  for (const n of withPacks) {
    for (const m of n.js.matchAll(PACKS)) {
      it(`${n.workflow} / ${n.node} / ${m[1]}`, () => {
        const packs = JSON.parse((m[2] as string).replace(/^const PACKS = /, '').replace(/;$/, '')) as Record<
          string,
          string
        >;
        for (const [name, text] of Object.entries(packs)) {
          expect(text, `${name} is stale`).toBe(readFileSync(join(root, 'prompts', `${name}.md`), 'utf8'));
        }
      });
    }
  }
});

describe('the library build explains what it cannot carry', () => {
  /** A throwaway src/code-nodes with the given modules; returns a build function for one marker. */
  const library = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'code-nodes-'));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, `${name}.ts`), text);
    return (modules: string[], uses: string) => buildLibrary(modules, uses, dir);
  };

  it('keeps what the node uses and what that uses, dependencies first, with only the builtins needed', () => {
    const build = library({
      a: "import { createHash, randomUUID } from 'node:crypto';\nimport { helper } from './b.js';\n\n/** Doc. */\nexport function used(x: string): string {\n  return helper(x) + createHash('sha256').digest('hex');\n}\n\nexport function unused(): string {\n  return randomUUID();\n}\n",
      b: 'export const helper = (x: string) => x.trim();\n',
    });
    const block = build(['a'], 'return used($json.x);');
    expect(block.split('\n')[0]).toMatch(/^\/\/ <library a> used, generated from src\/code-nodes\/a\.ts\. /);
    expect(block).toContain("const { createHash } = require('crypto');");
    expect(block.indexOf('const helper')).toBeLessThan(block.indexOf('function used'));
    expect(block).toContain('/** Doc. */\nfunction used(x) {');
    expect(block).not.toContain('unused');
  });

  it.each([
    [
      'a default import',
      "import x from './b.js';\nexport const y = 1;\n",
      /a\.ts:1: unsupported import or re-export: import x from/,
    ],
    [
      'a namespace import',
      "import * as b from './b.js';\nexport const y = 1;\n",
      /a\.ts:1: unsupported import/,
    ],
    ['a re-export', "export * from './b.js';\n", /a\.ts:1: unsupported import or re-export: export \* from/],
    ['a named re-export', "\nexport { y } from './b.js';\n", /a\.ts:2: unsupported import or re-export/],
    [
      'another builtin',
      "import { readFileSync } from 'node:fs';\nexport const y = 1;\n",
      /a\.ts:1: only sibling modules and node:crypto may be imported \(found 'node:fs'\)/,
    ],
    [
      'a class',
      'export const y = 1;\n\nexport class Thing {}\n',
      /a\.ts:3: top-level statement outside a declaration: export class Thing \{\}/,
    ],
    [
      'a top-level call',
      'export const y = 1;\nconsole.log(y);\n',
      /a\.ts:2: top-level statement outside a declaration: console\.log/,
    ],
    [
      'a top-level call after a declaration on the same line',
      'export const y = 1; console.log(y);\n',
      /a\.ts:1: top-level statement outside a declaration: console\.log\(y\);/,
    ],
    [
      'two declarations on one line',
      'export const y = 1; export const z = 2;\n',
      /a\.ts:1: z starts on the line where the previous statement ends/,
    ],
    [
      'two names in one declaration',
      'export const y = 1,\n  z = 2;\n',
      /a\.ts:1: declare one name per statement \(found y, z\)/,
    ],
    ['an enum', 'export enum Mode {\n  A,\n}\n', /a\.ts:1: enums and namespaces cannot be type-stripped/],
    [
      'URL',
      '// new URL( in a comment is fine\nexport const u = (s: string) => new URL(s).host;\n',
      /a\.ts:2: URL, URLSearchParams, fetch and process are not available in n8n Code nodes \(found 'new URL\('\)/,
    ],
    [
      'a side-effect import',
      "import './b.js';\nexport const y = 1;\n",
      /a\.ts:1: side-effect imports are not supported: import '\.\/b\.js'/,
    ],
    [
      'an aliased builtin',
      "import { createHash as digest } from 'node:crypto';\nexport const h = () => digest('sha256');\n",
      /a\.ts:1: import createHash under its own name \(found createHash as digest\)/,
    ],
    [
      'an aliased sibling',
      "import { y as other } from './b.js';\nexport const z = () => other;\n",
      /a\.ts:1: import y under its own name \(found y as other\)/,
    ],
    [
      'a name declared twice',
      'export const y = 1;\nexport function y2() {}\nexport function y() {}\n',
      /a\.ts: declares 'y' twice/,
    ],
  ])('refuses %s, naming the file and line', (_what, source, message) => {
    const build = library({ a: source, b: 'export const y = 2;\n' });
    expect(() => build(['a'], 'y')).toThrow(message);
  });

  it('refuses two modules that declare the same name', () => {
    const build = library({ a: 'export const same = 1;\n', b: 'export const same = 2;\n' });
    expect(() => build(['a', 'b'], 'same')).toThrow(
      "'same' is declared in both src/code-nodes/a.ts and src/code-nodes/b.ts",
    );
  });

  it('keeps string, template and regex literals exactly as written while it strips the types around them', () => {
    const build = library({
      a: "export const spaced = (x: string): string =>\n  'a  b' + `c   d  e` + x.replace(/  +/g, ' ');\n",
    });
    expect(build(['a'], 'spaced(x)')).toContain(
      "const spaced = (x) =>\n  'a  b' + `c   d  e` + x.replace(/  +/g, ' ');",
    );
  });

  it('keeps every line of a multiline template as written, blank and whitespace-only ones included', () => {
    const template = '`first\n   \n\n  \t\nlast  `';
    const build = library({
      a: `export const page = (x: string): string =>\n  ${template} + x;\n`,
    });
    expect(build(['a'], 'page(x)')).toContain(`const page = (x) =>\n  ${template} + x;`);
  });

  it('refuses an import cycle and names it', () => {
    const build = library({
      a: "import { b } from './b.js';\nexport const a = () => b();\n",
      b: "import { a } from './a.js';\nexport const b = () => a();\n",
    });
    expect(() => build(['a'], 'a()')).toThrow('import cycle in src/code-nodes: a.ts -> b.ts -> a.ts');
  });

  it('refuses a marker that names no module', () => {
    const build = library({});
    expect(() => build(['missing'], 'x')).toThrow('src/code-nodes/missing.ts: no such library module');
  });
});
