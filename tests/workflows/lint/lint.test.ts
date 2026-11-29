import { describe, expect, it } from 'vitest';
import { publishOrderViolations, workflowDependencies } from '../../../n8n/bootstrap/publish-order.mjs';
import { readWorkflows, type Workflow } from '../../../n8n/tools/workflow-json.js';
import { RULES } from './rules.js';

const workflows = readWorkflows();

describe('workflow lint', () => {
  for (const rule of RULES) {
    it(`${rule.id}: ${rule.description}`, () => {
      expect(rule.check(workflows)).toEqual([]);
    });
  }
});

// Each rule must also catch the thing it is for.
function wf(partial: Partial<Workflow> & { id: string }): Workflow {
  return {
    name: partial.id,
    nodes: [],
    connections: {},
    settings: { errorWorkflow: 'ops-error-handler' },
    active: false,
    meta: { templateCredsSetupCompleted: true },
    tags: [],
    ...partial,
  } as Workflow;
}
const node = (
  name: string,
  type: string,
  position: [number, number],
  parameters: Record<string, unknown> = {},
) => ({
  id: name,
  name,
  type,
  typeVersion: 1,
  position,
  parameters,
});
const rule = (id: string) => RULES.find((r) => r.id === id)?.check ?? (() => ['missing rule']);

describe('lint rules catch violations', () => {
  it('overlapping sticky notes and a node across a note edge', () => {
    const note = (name: string, x: number) =>
      node(name, 'n8n-nodes-base.stickyNote', [x, 0], { width: 400, height: 300, content: '## Stage' });
    const w = wf({
      id: 'x',
      nodes: [note('Note: one', 0), note('Note: two', 380), node('Inside', 'n8n-nodes-base.code', [40, 40])],
    });
    expect(rule('sticky-layout')([w])).toEqual(["x: notes 'Note: one' and 'Note: two' overlap"]);
    const across = wf({
      id: 'y',
      nodes: [note('Note: one', 0), node('Across', 'n8n-nodes-base.code', [350, 40])],
    });
    expect(rule('sticky-layout')([across])).toEqual(["y/Across: straddles the edge of 'Note: one'"]);
  });

  it('duplicate webhook paths', () => {
    const hook = (id: string) =>
      wf({
        id,
        nodes: [node('Receive', 'n8n-nodes-base.webhook', [0, 0], { httpMethod: 'POST', path: 'a/b' })],
      });
    expect(rule('unique-webhook-paths')([hook('x'), hook('y')])).toHaveLength(1);
  });

  it("sub-workflow inputs set to the text ''", () => {
    const w = wf({
      id: 'x',
      nodes: [
        node('Verify signature', 'n8n-nodes-base.executeWorkflow', [0, 0], {
          workflowInputs: { value: { client_id: "''", tenant_id: '={{ $json.tenant_id }}', url: '' } },
        }),
      ],
    });
    expect(rule('no-quoted-empty-inputs')([w])).toHaveLength(1);
  });

  it('missing errorWorkflow', () => {
    expect(rule('error-workflow')([wf({ id: 'x', settings: {} })])).toHaveLength(1);
  });

  it('default node names', () => {
    const w = wf({
      id: 'x',
      nodes: [
        node('HTTP Request3', 'n8n-nodes-base.httpRequest', [0, 0]),
        node('Code', 'n8n-nodes-base.code', [200, 0]),
        node('Fetch job', 'n8n-nodes-base.httpRequest', [400, 0]),
      ],
    });
    expect(rule('named-nodes')([w])).toHaveLength(2);
  });

  it('messaging endpoints outside sub-send-sms', () => {
    const w = wf({
      id: 'x',
      nodes: [
        node('Text customer', 'n8n-nodes-base.httpRequest', [0, 0], {
          url: '={{ $json.base }}/conversations/messages',
        }),
      ],
    });
    expect(rule('single-carrier-path')([w])).toHaveLength(1);
    expect(rule('single-carrier-path')([{ ...w, id: 'sub-send-sms' }])).toHaveLength(0);
  });

  it('inline secrets and auth headers', () => {
    const w = wf({
      id: 'x',
      nodes: [
        node('Call API', 'n8n-nodes-base.httpRequest', [0, 0], {
          headerParameters: { parameters: [{ name: 'Authorization', value: 'x' }] },
        }),
        node('Call model', 'n8n-nodes-base.code', [200, 0], {
          jsCode: `const k = '${['sk', 'ant', 'api03', 'abcdefghijklmnop'].join('-')}'`,
        }),
      ],
    });
    expect(rule('no-inline-secrets')([w])).toHaveLength(2);
  });

  it('vendor calls without the tenant header', () => {
    const w = wf({
      id: 'x',
      nodes: [
        node('Fetch job', 'n8n-nodes-base.httpRequest', [0, 0], {
          url: '={{ $json.config.settings.vendor_base_urls.servicem8 }}/api_1.0/job.json',
        }),
      ],
    });
    expect(rule('tenant-header')([w])).toHaveLength(1);
  });

  it('backwards connections that are not loops', () => {
    const w = wf({
      id: 'x',
      nodes: [node('A', 'n8n-nodes-base.noOp', [400, 0]), node('B', 'n8n-nodes-base.noOp', [200, 0])],
      connections: { A: { main: [[{ node: 'B', type: 'main', index: 0 }]] } },
    });
    expect(rule('left-to-right')([w])).toHaveLength(1);
    const loop = {
      ...w,
      connections: { ...w.connections, B: { main: [[{ node: 'A', type: 'main', index: 0 }]] } },
    };
    expect(rule('left-to-right')([loop])).toHaveLength(0);
  });

  it('unnormalised files', () => {
    expect(
      rule('normalised')([wf({ id: 'x', pinData: {}, active: true } as never)]).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('workflows without sticky notes', () => {
    const nodes = ['A', 'B', 'C', 'D'].map((n, i) => node(n, 'n8n-nodes-base.noOp', [i * 200, 0]));
    expect(rule('sticky-notes')([wf({ id: 'x', nodes })])).toHaveLength(1);
  });
});

describe('publish order', () => {
  const callTo = (target: string) =>
    node(`Call ${target}`, 'n8n-nodes-base.executeWorkflow', [0, 0], {
      workflowId: { __rl: true, mode: 'id', value: target },
    });
  const caller = wf({ id: 'caller', nodes: [callTo('sub-send-sms')] });
  const callee = wf({ id: 'sub-send-sms' });
  const handler = wf({ id: 'ops-error-handler', settings: {} });

  it('flags a caller published before its callee', () => {
    expect(publishOrderViolations([caller, callee], ['caller', 'sub-send-sms'])).toEqual([
      { caller: 'caller', callee: 'sub-send-sms' },
    ]);
    expect(publishOrderViolations([caller, callee], ['sub-send-sms', 'caller'])).toEqual([]);
  });

  it('counts the error workflow and fixed targets, not expressions or the workflow itself', () => {
    const w = wf({
      id: 'caller',
      nodes: [callTo('tool-handoff'), callTo('={{ $json.target }}'), callTo('caller')],
    });
    expect(workflowDependencies(w).sort()).toEqual(['ops-error-handler', 'tool-handoff']);
    expect(publishOrderViolations([handler, w], ['caller', 'ops-error-handler'])).toEqual([
      { caller: 'caller', callee: 'ops-error-handler' },
    ]);
  });

  it('treats a workflow missing from the order as published first', () => {
    expect(publishOrderViolations([caller, callee], ['sub-send-sms'])).toHaveLength(1);
  });

  it('leaves callees that were not imported to the catalogue check', () => {
    expect(publishOrderViolations([caller], ['caller', 'sub-send-sms'])).toEqual([]);
  });
});
