// Builds the plain-JavaScript block that is pasted into an n8n Code node from the TypeScript modules in
// src/code-nodes/. Those modules are pure functions with unit tests; n8n's Code node can neither import files
// nor run TypeScript, so the build:
//   * parses each module (the oxc parser rolldown ships) and reads its top-level statements;
//   * resolves sibling imports ('./gsm7.js') and orders dependencies first;
//   * turns `import { x } from 'node:crypto'` into `const { x } = require('crypto')` (allowed builtin);
//   * strips types with Node's built-in type stripper, which blanks them in place, so comments and every
//     literal survive byte for byte, and drops `export`;
//   * keeps only the top-level functions and constants the node's own code uses, plus what those use in
//     turn, so a Code node carries a few readable functions rather than a whole module;
//   * refuses two modules that declare the same top-level name, since they share one function scope.
//
// So library modules are stricter than ordinary TypeScript, and the build says which file and line breaks a
// rule: imports only as `import { a } from './sibling.js'` or from 'node:crypto' (and `import type`), each
// name under its own name, no side-effect imports, no re-exports, only function, const and let declarations at the top level (one name each, each on its own
// line), no enums or namespaces, and no URL, URLSearchParams, fetch or process, which the Code node sandbox
// does not have. A marker names the modules that declare the code it needs.
//
// It also refreshes prompt packs pasted as `const PACKS = {...}` between "synced from prompts/..." markers.
import { existsSync, readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { parseAst } from 'rolldown/parseAst';

const LIBRARY_DIR = join(import.meta.dirname, '../../src/code-nodes');
const ROOT = join(import.meta.dirname, '../..');

/** Marker lines around the generated block inside a Code node's jsCode. */
export const BEGIN = /^\/\/ <library ([a-z0-9 -]+)>.*$/m;
export const END_MARKER = '// </library>';

type Chunk = { name: string; text: string; refs: Set<string> };
type Module = { name: string; deps: string[]; builtins: string[]; chunks: Chunk[] };

const IDENT = /[A-Za-z_$][\w$]*/g;
const DECL = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|^(?:const|let)\s+([A-Za-z_$][\w$]*)/;

/** An error that names the library module (and the line, when there is one) a Code node build failed on. */
function moduleError(module: string, message: string, line?: number): Error {
  return new Error(`src/code-nodes/${module}.ts${line ? `:${line}` : ''}: ${message}`);
}

type Statement = ReturnType<typeof parseAst>['body'][number];
type Span = { start: number; end: number };

const isComment = (line: string) => /^\s*(\/\/|\/\*|\*)/.test(line);

function loadModule(name: string, dir: string): Module {
  const file = join(dir, `${name}.ts`);
  if (!existsSync(file)) throw moduleError(name, 'no such library module (check the <library ...> marker)');
  const source = readFileSync(file, 'utf8');
  const lineAt = (pos: number) => source.slice(0, pos).split('\n').length;
  const text = (n: Span) => source.slice(n.start, n.end).split('\n')[0]?.trim() ?? '';
  const fail = (message: string, n: Span) => moduleError(name, message, lineAt(n.start));
  let body: Statement[];
  try {
    body = parseAst(source, { lang: 'ts' }, `${name}.ts`).body;
  } catch (err) {
    throw moduleError(name, `does not parse: ${err instanceof Error ? err.message : String(err)}`);
  }
  const code = source.replace(/^\s*(\/\/|\*).*$/gm, '');
  const missing = /\bnew URL\(|\bURLSearchParams\b|\bfetch\(|\bprocess\./.exec(code);
  if (missing) {
    throw moduleError(
      name,
      `URL, URLSearchParams, fetch and process are not available in n8n Code nodes (found '${missing[0]}')`,
      code.slice(0, missing.index).split('\n').length,
    );
  }

  const deps: string[] = [];
  const builtins: string[] = [];
  const declarations: Array<{ name: string; from: number; node: Span }> = [];
  let previousEnd: number | undefined;
  for (const st of body) {
    const sameLine = previousEnd !== undefined && lineAt(st.start) === lineAt(previousEnd);
    previousEnd = st.end;
    if (st.type === 'ImportDeclaration') {
      if (st.importKind === 'type') continue;
      const from = st.source.value;
      if (st.specifiers.length === 0)
        throw fail(`side-effect imports are not supported: ${text(st)} (import the names the code uses)`, st);
      for (const x of st.specifiers) {
        if (x.type !== 'ImportSpecifier' || x.importKind === 'type') continue;
        const imported = x.imported.type === 'Identifier' ? x.imported.name : x.imported.value;
        if (imported !== x.local.name)
          throw fail(`import ${imported} under its own name (found ${imported} as ${x.local.name})`, st);
      }
      const named = st.specifiers.every((x) => x.type === 'ImportSpecifier');
      if (!named || (!from.startsWith('./') && from !== 'node:crypto'))
        throw fail(
          named
            ? `only sibling modules and node:crypto may be imported (found '${from}')`
            : `unsupported import or re-export: ${text(st)} (use import { a, b } from './module.js', and point the marker at the module that declares the code)`,
          st,
        );
      if (from === 'node:crypto')
        for (const x of st.specifiers)
          if (x.type === 'ImportSpecifier' && x.importKind !== 'type') builtins.push(x.local.name);
      if (
        from.startsWith('./') &&
        st.specifiers.some((x) => x.type === 'ImportSpecifier' && x.importKind !== 'type')
      )
        deps.push(from.replace(/^\.\//, '').replace(/\.js$/, ''));
      continue;
    }
    const exported = st.type === 'ExportNamedDeclaration' ? st : undefined;
    const decl = exported ? exported.declaration : st;
    if (exported && exported.exportKind === 'type') continue; // erased by type stripping
    if (!decl || st.type === 'ExportAllDeclaration' || st.type === 'ExportDefaultDeclaration')
      throw fail(
        `unsupported import or re-export: ${text(st)} (use import { a, b } from './module.js', and point the marker at the module that declares the code)`,
        st,
      );
    if (
      decl.type === 'TSTypeAliasDeclaration' ||
      decl.type === 'TSInterfaceDeclaration' ||
      decl.type === 'TSDeclareFunction'
    )
      continue;
    if (decl.type === 'TSEnumDeclaration' || decl.type === 'TSModuleDeclaration')
      throw fail('enums and namespaces cannot be type-stripped; use unions and objects', st);
    let declared: string;
    if (decl.type === 'FunctionDeclaration' && decl.id) declared = decl.id.name;
    else if (decl.type === 'VariableDeclaration' && (decl.kind === 'const' || decl.kind === 'let')) {
      const ids = decl.declarations.map((d) => (d.id.type === 'Identifier' ? d.id.name : text(d.id)));
      const [only] = decl.declarations;
      if (decl.declarations.length !== 1 || only?.id.type !== 'Identifier')
        throw fail(`declare one name per statement (found ${ids.join(', ')})`, st);
      declared = only.id.name;
    } else
      throw fail(
        `top-level statement outside a declaration: ${text(st)} (Code nodes carry only function, async function, const and let declarations)`,
        st,
      );
    if (sameLine)
      throw fail(
        `${declared} starts on the line where the previous statement ends; put each top-level declaration on its own line`,
        st,
      );
    declarations.push({ name: declared, from: decl.start, node: st });
  }

  const stripped = dropTypeDocComments(source, stripTypeScriptTypes(source, { mode: 'strip' }));
  return { name, deps, builtins, chunks: declarations.map((d) => chunkOf(source, stripped, d)) };
}

/**
 * One declaration as the Code node carries it: the comment lines directly above it, then the declaration
 * itself without `export` (plus a trailing comment on its last line). The type stripper keeps every position,
 * so the source and the stripped text are cut at the same offsets.
 */
function chunkOf(source: string, stripped: string, d: { name: string; from: number; node: Span }): Chunk {
  const lineStart = (pos: number) => source.lastIndexOf('\n', pos - 1) + 1;
  let end = source.indexOf('\n', d.node.end);
  if (end < 0) end = source.length;
  if (!/^\s*(\/\/.*)?$/.test(source.slice(d.node.end, end))) end = d.node.end;
  let first = lineStart(d.node.start);
  for (;;) {
    const above = lineStart(first - 1);
    const line = stripped.slice(above, first - 1);
    if (first === 0 || !line.trim() || !isComment(line)) break;
    first = above;
  }
  const lead = tidy(
    source.slice(first, lineStart(d.node.start)),
    stripped.slice(first, lineStart(d.node.start)),
  );
  const declaration = tidy(source.slice(d.from, end), stripped.slice(d.from, end));
  return {
    name: d.name,
    text: [lead, declaration].filter(Boolean).join('\n'),
    refs: identifiers(stripComments(declaration)),
  };
}

function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

function identifiers(code: string): Set<string> {
  return new Set(code.match(IDENT) ?? []);
}

/**
 * Strip mode keeps every line in place, so a line that had code and is now blank was a type declaration.
 * The comment lines directly above such a block documented the type; drop them too.
 */
function dropTypeDocComments(source: string, stripped: string): string {
  const src = source.split('\n');
  const out = stripped.split('\n');
  for (let i = 0; i < out.length; i += 1) {
    const wasType = (src[i] ?? '').trim() !== '' && (out[i] ?? '').trim() === '';
    const startsBlock =
      wasType && (i === 0 || !((src[i - 1] ?? '').trim() !== '' && (out[i - 1] ?? '').trim() === ''));
    if (!startsBlock) continue;
    for (let j = i - 1; j >= 0 && isComment(out[j] ?? '') && (out[j] ?? '').trim() !== ''; j -= 1)
      out[j] = ' '.repeat((out[j] ?? '').length);
  }
  return out.join('\n');
}

/**
 * Removes what type stripping left behind, and nothing else: `original` and `stripped` are the same text
 * before and after stripping, position for position, so a position the stripper changed held a type. A line
 * the stripper did not change is kept exactly as written (indentation, and every line of a string, template or
 * regex literal, blank and whitespace-only ones included). On a line it changed, a run of spaces that covers a
 * stripped position becomes one space (none before a closing bracket, comma, semicolon or `?`, none at the end
 * of the line); runs that cover none, such as those inside literals, stay. A line the stripper emptied goes
 * when the line before it is blank, so a stripped type leaves at most one blank line.
 */
function tidy(original: string, stripped: string): string {
  const src = original.split('\n');
  const out: string[] = [];
  for (const [i, line] of stripped.split('\n').entries()) {
    const was = src[i] ?? '';
    if (line === was) {
      out.push(line);
      continue;
    }
    const strippedIn = (from: number, to: number) =>
      [...line.slice(from, to)].some((ch, k) => ch !== was[from + k]);
    const tidied = line.replace(/ +/g, (run, at: number) => {
      if (!strippedIn(at, at + run.length)) return run;
      const next = line[at + run.length];
      if (next === undefined) return '';
      if (run.length < 2 || at === 0) return run;
      return /[),;\]?]/.test(next) ? '' : ' ';
    });
    if (tidied.trim()) out.push(tidied);
    else if (out.length > 0 && (out[out.length - 1] ?? '').trim()) out.push('');
  }
  return out.join('\n').trim();
}

/** Loads a marker's modules and the sibling modules they import, dependencies first. */
function loadAll(modules: string[], dir: string): Module[] {
  const ordered: Module[] = [];
  const seen = new Set<string>();
  const visit = (name: string, stack: string[]) => {
    if (seen.has(name)) return;
    if (stack.includes(name))
      throw new Error(
        `import cycle in src/code-nodes: ${[...stack, name].map((m) => `${m}.ts`).join(' -> ')}`,
      );
    const mod = loadModule(name, dir);
    for (const dep of mod.deps) visit(dep, [...stack, name]);
    seen.add(name);
    ordered.push(mod);
  };
  for (const name of modules) visit(name, []);
  // A Code node is one function scope, so every top-level name in the build must be unique.
  const declared = new Map<string, string>();
  for (const mod of ordered) {
    for (const c of mod.chunks) {
      const other = declared.get(c.name);
      if (other === mod.name) throw moduleError(mod.name, `declares '${c.name}' twice`);
      if (other)
        throw new Error(
          `'${c.name}' is declared in both src/code-nodes/${other}.ts and src/code-nodes/${mod.name}.ts, which one Code node cannot carry together`,
        );
      declared.set(c.name, mod.name);
    }
  }
  return ordered;
}

/** The declarations reachable from `roots` through the names each declaration uses. */
function closure(byName: Map<string, Chunk>, roots: string[]): Set<string> {
  const keep = new Set<string>();
  const queue = [...roots];
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    if (keep.has(name)) continue;
    keep.add(name);
    for (const ref of byName.get(name)?.refs ?? []) if (byName.has(ref) && !keep.has(ref)) queue.push(ref);
  }
  return keep;
}

function testFileFor(module: string): string | null {
  const direct = `tests/code-nodes/${module}.test.ts`;
  return existsSync(join(ROOT, direct)) ? direct : null;
}

/** The block for a Code node whose own code (outside the block) is `uses`. */
export function buildLibrary(modules: string[], uses: string, dir = LIBRARY_DIR): string {
  const ordered = loadAll(modules, dir);
  const byName = new Map<string, Chunk>();
  for (const mod of ordered) for (const c of mod.chunks) byName.set(c.name, c);
  const roots = [...identifiers(stripComments(uses))].filter((id) => byName.has(id));
  const keep = closure(byName, roots);
  const kept = ordered.flatMap((mod) => mod.chunks.filter((c) => keep.has(c.name)));
  const used = new Set(kept.flatMap((c) => [...c.refs]));
  const builtins = [...new Set(ordered.flatMap((m) => m.builtins))].filter((b) => used.has(b)).sort();

  const sources = modules.map((m) => `src/code-nodes/${m}.ts`).join(', ');
  const tests = modules.map(testFileFor).filter(Boolean);
  const what = roots.length ? roots.sort().join(', ') : 'nothing';
  const header = `// <library ${modules.join(' ')}> ${what}, generated from ${sources}${tests.length ? ` (tested in ${tests.join(', ')})` : ''}. Edit there, then run npm run code-nodes:sync.`;
  const parts = [header];
  if (builtins.length) parts.push(`const { ${builtins.join(', ')} } = require('crypto');`);
  for (const c of kept) parts.push(c.text);
  parts.push(END_MARKER);
  return parts.join('\n\n');
}

/** The names a generated block declares (used by the sync check to prove nothing unused is shipped). */
export function declaredIn(block: string): string[] {
  return block
    .split('\n')
    .map((l) => DECL.exec(l))
    .filter((m): m is RegExpExecArray => Boolean(m))
    .map((m) => (m[1] ?? m[2]) as string);
}

const PACK_BLOCK =
  /(\/\/ ---- synced from (prompts\/\S+) \(edit the source, not this block\) ----\n)([\s\S]*?)(\n\/\/ ---- end of synced code ----)/g;

function refreshPacks(jsCode: string): string {
  return jsCode.replace(PACK_BLOCK, (_all, open: string, list: string, _body: string, close: string) => {
    const files = list.replace(/^prompts\//, '').split(',');
    const packs = Object.fromEntries(
      files.map((f) => [f.replace(/\.md$/, ''), readFileSync(join(ROOT, 'prompts', f), 'utf8')]),
    );
    return `${open}const PACKS = ${JSON.stringify(packs, null, 2)};${close}`;
  });
}

/** Replaces the library block (and any prompt-pack block) in a Code node's jsCode; null when it has neither. */
export function syncJsCode(jsCode: string, dir = LIBRARY_DIR): string | null {
  const withPacks = refreshPacks(jsCode);
  const begin = BEGIN.exec(withPacks);
  if (!begin) return new RegExp(PACK_BLOCK.source).test(jsCode) ? withPacks : null;
  const end = withPacks.indexOf(END_MARKER, begin.index);
  if (end < 0) throw new Error(`library block for '${begin[1]}' has no ${END_MARKER} line`);
  const modules = (begin[1] ?? '').trim().split(/\s+/);
  const before = withPacks.slice(0, begin.index);
  const after = withPacks.slice(end + END_MARKER.length);
  return before + buildLibrary(modules, before + after, dir) + after;
}
