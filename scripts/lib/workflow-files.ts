// The on-disk form of a workflow: only the versionable keys, in a deterministic order.

export interface NormalizedWorkflow {
  id: string;
  name: string;
  nodes: unknown[];
  connections: Record<string, unknown>;
  settings: Record<string, unknown>;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  return isObject(value) ? sortObject(value) : value;
}

function sortObject(value: Record<string, unknown>): Record<string, unknown> {
  // Code-unit order, so the result does not depend on the locale of the machine.
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortKeys(value[key])]),
  );
}

export function normalizeWorkflow(raw: unknown): NormalizedWorkflow {
  if (!isObject(raw)) throw new Error('workflow must be a JSON object');
  const { id, name, nodes, connections, settings } = raw;
  if (typeof id !== 'string') throw new Error('missing or ill-typed key "id"');
  if (typeof name !== 'string') throw new Error('missing or ill-typed key "name"');
  if (!Array.isArray(nodes)) throw new Error('missing or ill-typed key "nodes"');
  if (!isObject(connections)) throw new Error('missing or ill-typed key "connections"');
  if (!isObject(settings)) throw new Error('missing or ill-typed key "settings"');
  return {
    id,
    name,
    nodes: nodes.map(sortKeys),
    connections: sortObject(connections),
    settings: sortObject(settings),
  };
}

export function serializeWorkflow(workflow: NormalizedWorkflow): string {
  return `${JSON.stringify(workflow, null, 2)}\n`;
}

export function workflowFileName(name: string): string {
  const slug = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part !== '')
    .join('-');
  if (slug === '') throw new Error('workflow name has no letters or digits');
  return `${slug}.json`;
}
