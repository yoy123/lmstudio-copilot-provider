import { randomUUID } from 'node:crypto';
import Ajv from 'ajv';
import Ajv2019 from 'ajv/dist/2019';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import type { ChatTool, ToolCall } from './types';

function aliases(name: string): Set<string> {
  const normalized = name.toLowerCase().replace(/-/g, '_');
  const result = new Set<string>([normalized]);
  const prefixes = ['mcp_', 'copilot_', 'vscode_'];

  // VS Code/Copilot can expose a tool as "readFile" while the model refers
  // to the same function as "copilot_readFile" or "mcp_readFile". Strip only
  // known transport namespaces and require a unique registered match below.
  let current = normalized;
  let changed = true;
  while (changed) {
    changed = false;
    for (const prefix of prefixes) {
      if (current.startsWith(prefix) && current.length > prefix.length) {
        current = current.slice(prefix.length);
        result.add(current);
        changed = true;
        break;
      }
    }
  }
  return result;
}

export function resolveToolName(name: string, names: readonly string[]): string | undefined {
  if (names.includes(name)) return name;
  const requested = aliases(name);
  const matches = names.filter(candidate => {
    const candidateAliases = aliases(candidate);
    return [...requested].some(value => candidateAliases.has(value));
  });
  return matches.length === 1 ? matches[0] : undefined;
}

// An exact, imperative request is different from a mention, example or tool result.
export function explicitlyRequestedTool(text: string, names: readonly string[]): string | undefined {
  const prompt = text.replace(/^(?:\s*<(?:current_datetime|file_path)>[\s\S]*?<\/(?:current_datetime|file_path)>\s*)+/, '').trim();
  if (/\b(?:do not|don't|never|without)\s+(?:actually\s+)?(?:use|call|invoke|run|execute)\b/i.test(prompt)) return undefined;
  if (/\b(?:example|syntax|documentation|explain|simulate|hypothetical)\b/i.test(prompt)) return undefined;
  const match = /^(?:please\s+)?(?:use|call|invoke|run)\s+(?:the\s+)?`?([\w:-]+)`?(?=\s|[.,(]|$)/i.exec(prompt);
  return match ? resolveToolName(match[1], names) : undefined;
}

const options = {strictSchema: true, strictTypes: false as const, strictRequired: false, allowUnionTypes: true, allErrors: false, ownProperties: true, addUsedSchema: false};
const draft7 = new Ajv(options);
const draft2019 = new Ajv2019(options);
const draft2020 = new Ajv2020(options);
for (const instance of [draft7, draft2019, draft2020]) addFormats(instance);

export function validatedArguments(tool: ChatTool, raw: string): Record<string, unknown> {
  const args: unknown = JSON.parse(raw);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be a JSON object');
  const schema = tool.function.parameters ?? {type: 'object'};
  const dialect = String(schema.$schema ?? '');
  const validator = dialect.includes('2020-12') ? draft2020 : dialect.includes('2019-09') ? draft2019 : draft7;
  const validate = validator.compile(schema);
  if (!validate(args)) throw new Error('Arguments do not satisfy the registered tool input schema');
  return args as Record<string, unknown>;
}

export function parseStandaloneCall(text: string, names: readonly string[], allowBare: boolean): ToolCall | undefined {
  const trimmed = text.trim().replace(/^assistant\s*\n/, '').trim();
  const wrapped = /^<tool_call>\s*([\s\S]*?)\s*<\/tool_call>$/.exec(trimmed);
  if (!wrapped && !allowBare) return undefined;
  try {
    const obj = JSON.parse(wrapped ? wrapped[1] : trimmed);
    if (!obj || typeof obj.name !== 'string' || !obj.arguments || typeof obj.arguments !== 'object' || Array.isArray(obj.arguments)) return undefined;
    if (Object.keys(obj).some(key => key !== 'name' && key !== 'arguments')) return undefined;
    const name = resolveToolName(obj.name, names);
    if (!name) return undefined;
    return {id: 'call_' + randomUUID(), type: 'function', function: {name, arguments: JSON.stringify(obj.arguments)}};
  } catch {
    return undefined;
  }
}
