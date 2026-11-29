// @ts-check
// The publish-order rule: a workflow goes live only after every workflow it calls and its error workflow.
// Plain dependency-free ESM, so bootstrap can load it inside the stock n8n image and the workflow lint
// (tests/workflows/lint) applies exactly the same rule to the committed files.

/**
 * The fields of a workflow export this rule reads.
 * @typedef {{
 *   id: string,
 *   nodes?: { parameters?: { workflowId?: unknown } }[],
 *   settings?: { errorWorkflow?: unknown },
 * }} WorkflowRefs
 */

/** @param {{ publishOrder: { workflows: string[] }[] }} manifest */
export function manifestOrder(manifest) {
  return manifest.publishOrder.flatMap((tier) => tier.workflows);
}

/**
 * Fixed workflow ids a workflow depends on: Execute Workflow and agent-tool targets, and its error workflow.
 * A target given as an expression (`=...`) is chosen at run time and has no static order.
 * @param {WorkflowRefs} wf
 * @returns {string[]}
 */
export function workflowDependencies(wf) {
  /** @type {Set<string>} */
  const deps = new Set();
  for (const node of wf.nodes ?? []) {
    const ref = node.parameters?.workflowId;
    const target = ref && typeof ref === 'object' && 'value' in ref ? ref.value : ref;
    if (typeof target === 'string' && target && !target.startsWith('=')) deps.add(target);
  }
  const errorWorkflow = wf.settings?.errorWorkflow;
  if (typeof errorWorkflow === 'string' && errorWorkflow) deps.add(errorWorkflow);
  deps.delete(wf.id);
  return [...deps];
}

/**
 * Every caller that `order` publishes before one of its callees. A workflow missing from `order` counts as
 * published first. Callees outside `workflows` are not judged here: their absence is a catalogue question.
 * @param {WorkflowRefs[]} workflows
 * @param {string[]} order
 * @returns {{ caller: string, callee: string }[]}
 */
export function publishOrderViolations(workflows, order) {
  const position = new Map(order.map((id, i) => [id, i]));
  const ids = new Set(workflows.map((wf) => wf.id));
  return workflows.flatMap((wf) =>
    workflowDependencies(wf)
      .filter((dep) => ids.has(dep) && (position.get(dep) ?? Infinity) > (position.get(wf.id) ?? -1))
      .map((callee) => ({ caller: wf.id, callee })),
  );
}
