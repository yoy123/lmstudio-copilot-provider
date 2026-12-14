const assert = require('node:assert/strict');
const { beforeEach, afterEach, test } = require('node:test');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { buildSync } = require('esbuild');
const manifest = require('../package.json');

// Bundle the real TypeScript in memory; only the VS Code host is mocked.
// Nothing reads user settings, calls a CLI, loads a model, or contacts a server.
const defaults = Object.fromEntries(manifest.contributes.configuration.flatMap(section =>
  Object.entries(section.properties).map(([key, value]) => [key.split('.').pop(), value.default])
));
let settings;
let configuredScopes;
const logs = [];
const vscode = {
  version: '1.143.1',
  workspace: {
    getConfiguration: () => ({
      get: (key, fallback) => settings[key] ?? fallback,
      inspect: key => ({
        defaultValue: defaults[key],
        globalValue: configuredScopes.global[key],
        workspaceValue: configuredScopes.workspace[key],
        workspaceFolderValue: configuredScopes.folder[key],
        globalLanguageValue: undefined,
        workspaceLanguageValue: undefined,
        workspaceFolderLanguageValue: undefined,
      }),
    }),
  },
  EventEmitter: class {
    event = () => ({ dispose() {} });
    fire() {}
    dispose() {}
  },
  LanguageModelTextPart: class { constructor(value) { this.value = value; } },
  LanguageModelToolCallPart: class {
    constructor(callId, name, input) { Object.assign(this, { callId, name, input }); }
  },
  LanguageModelToolResultPart: class {},
  LanguageModelDataPart: class {
    static json(value, mimeType) {
      return Object.assign(new this(), { data: Buffer.from(JSON.stringify(value)), mimeType });
    }
  },
  LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
};

function loadSource(filename) {
  const entry = path.resolve(__dirname, '../src', filename);
  const bundle = buildSync({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs',
    external: ['vscode'], write: false, logLevel: 'silent',
  }).outputFiles[0].text;
  const module = { exports: {} };
  const realRequire = createRequire(entry);
  const execute = vm.runInThisContext(`(function(require, module, exports) {${bundle}\n})`, { filename: entry });
  execute(id => id === 'vscode' ? vscode : realRequire(id), module, module.exports);
  return module.exports;
}

const { LMStudioClient } = loadSource('lmstudio-client.ts');
const { LMStudioProvider } = loadSource('lmstudio-provider.ts');
const { resolveToolName, explicitlyRequestedTool, parseStandaloneCall } = loadSource('tool-call-validation.ts');
const logger = {
  verbose(message) { logs.push(['verbose', message]); },
  warn(message) { logs.push(['warning', message]); },
  error(message) { logs.push(['error', message]); },
};
const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
const originalFetch = global.fetch;

beforeEach(() => {
  settings = { ...defaults };
  configuredScopes = { global: {}, workspace: {}, folder: {} };
  logs.length = 0;
  vscode.version = '1.143.1';
});
afterEach(() => { global.fetch = originalFetch; });

async function startedServerArgs(serverUrl) {
  settings.serverUrl = serverUrl;
  const client = new LMStudioClient(logger);
  let startedArgs;
  client.checkConnection = async () => false;
  client.resolveCliPath = async () => 'lms';
  client.execLms = async () => ({ stdout: '', stderr: '', exitCode: 0 });
  client.execLmsJson = async () => ({ running: false });
  client.spawnDetachedLms = async args => { startedArgs = args; return true; };
  client.waitForConnection = async () => true;
  assert.equal(await client.ensureServerRunning(), true);
  return startedArgs;
}

test('server startup leaves the port unspecified when the server URL omits it', async () => {
  assert.deepEqual(await startedServerArgs('http://localhost'), ['server', 'start']);
});

test('server startup uses an explicitly configured URL port', async () => {
  assert.deepEqual(await startedServerArgs('http://localhost:5678'), ['server', 'start', '--port', '5678']);
});

function model(max_context_length, id = 'test-model') {
  return { id, object: 'model', owned_by: 'test', loaded: true, max_context_length };
}

async function providerFor(installed, live = []) {
  const provider = new LMStudioProvider({
    getInstalledModels: async () => installed,
    getModels: async () => live,
  }, {}, logger);
  await provider.refreshModels();
  return provider;
}

function sse(events, splitAt = 0) {
  const bytes = Buffer.from(events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join(''));
  return new ReadableStream({ start(controller) {
    if (splitAt) {
      for (let i = 0; i < bytes.length; i += splitAt) controller.enqueue(bytes.subarray(i, i + splitAt));
    } else controller.enqueue(bytes);
    controller.close();
  } });
}

async function collect(stream) {
  const parts = [];
  for await (const part of stream) parts.push(part);
  return parts;
}

test('model context sizes are not all clamped to 128K', async () => {
  const provider = await providerFor([model(1048576, 'large'), model(262144, 'medium'), model(8192, 'small')]);
  const info = provider.provideLanguageModelChatInformation({}, token);
  assert.deepEqual(Object.fromEntries(info.map(m => [m.id, m.maxInputTokens])), {
    large: 1040384, medium: 253952, small: 7168,
  });
  assert.deepEqual(Object.fromEntries(info.map(m => [m.id, m.maxOutputTokens])), {
    large: 8192, medium: 8192, small: 1024,
  });
});

test('explicit smaller input cap is respected', async () => {
  settings.maxInputTokens = 65536;
  const provider = await providerFor([model(1048576)]);
  assert.equal(provider.provideLanguageModelChatInformation({}, token)[0].maxInputTokens, 65536);
});

test('missing, zero, negative and NaN model limits use the 32K fallback', async () => {
  for (const limit of [undefined, 0, -1, NaN]) {
    const provider = await providerFor([model(limit)]);
    assert.equal(provider.provideLanguageModelChatInformation({}, token)[0].maxInputTokens, 28672);
  }
});

test('unknown limits also respect a smaller user cap', async () => {
  settings.maxInputTokens = 8192;
  const provider = await providerFor([model(undefined)]);
  assert.equal(provider.provideLanguageModelChatInformation({}, token)[0].maxInputTokens, 8192);
});

test('live metadata does not erase a known installed context limit', async () => {
  const provider = await providerFor([model(262144)], [model(undefined)]);
  assert.equal(provider.provideLanguageModelChatInformation({}, token)[0].maxInputTokens, 253952);
});

test('a smaller live context takes precedence over installed metadata', async () => {
  const provider = await providerFor([model(1048576)], [model(16384)]);
  const info = provider.provideLanguageModelChatInformation({}, token)[0];
  assert.equal(info.maxInputTokens, 14336);
  assert.equal(info.maxOutputTokens, 2048);
});

test('model switching recalculates both input and output limits', async () => {
  const provider = await providerFor([model(1048576, 'large'), model(8192, 'small')]);
  const info = Object.fromEntries(provider.provideLanguageModelChatInformation({}, token).map(item => [item.id, item]));
  assert.equal(info.large.maxInputTokens, 1040384);
  assert.equal(info.small.maxInputTokens, 7168);
  assert.equal(info.small.maxOutputTokens, 1024);
});

test('API discovery uses the smallest valid loaded-instance context', async () => {
  global.fetch = async () => Response.json({ models: [{
    key: 'test-model', max_context_length: 1048576,
    loaded_instances: [{ config: { context_length: 65536 } }, { context_length: 16384 }, { context_length: 0 }],
  }] });
  const models = await new LMStudioClient(logger).getModels();
  assert.equal(models[0].max_context_length, 1048576);
  assert.equal(models[0].loaded_context_length, 16384);
  assert.equal(models[0].loaded, true);
});

test('model discovery falls back to OpenAI endpoints and local readiness skips the LM Studio CLI', async () => {
  settings.serverUrl = 'http://127.0.0.1:8080/';
  settings.apiKey = 'test-key';
  const requests = [];
  global.fetch = async (url, init) => {
    requests.push([url, init.headers.Authorization]);
    if (!url.endsWith('/v1/models') || url.includes('/api/')) return new Response('', { status: 404 });
    return Response.json({ data: [model(8192)] });
  };
  const client = new LMStudioClient(logger);
  client.execLms = async () => { throw new Error('LM Studio CLI must not be used'); };
  assert.equal((await client.getModels())[0].id, 'test-model');
  assert.equal(await client.checkConnection(), true);
  assert.equal(await client.ensureModelLoaded('test-model'), true);
  assert.deepEqual(requests.slice(0, 3).map(([url]) => url), [
    'http://127.0.0.1:8080/api/v1/models',
    'http://127.0.0.1:8080/api/v0/models',
    'http://127.0.0.1:8080/v1/models',
  ]);
  assert.ok(requests.every(([, authorization]) => authorization === ['Bearer', settings.apiKey].join(' ')));
});

test('Strata context_length and meta.n_ctx reach the advertised context budget', async () => {
  for (const metadata of [
    { context_length: 131072, meta: { n_ctx: 131072 } },
    { meta: { n_ctx: 131072 } },
    { context_length: 0, meta: { n_ctx: 131072 } },
    { context_length: 'invalid', meta: { n_ctx: 131072 } },
  ]) {
    global.fetch = async url => url.includes('/api/')
      ? new Response('', { status: 404 })
      : Response.json({ data: [{
        id: 'iq3_s', object: 'model', owned_by: 'strata',
        status: { value: 'loaded' },
        architecture: { input_modalities: ['text'], output_modalities: ['text'] },
        ...metadata,
      }] });
    const live = await new LMStudioClient(logger).getModels();
    assert.equal(live[0].loaded_context_length, 131072);
    const provider = await providerFor([], live);
    const info = provider.provideLanguageModelChatInformation({}, token)[0];
    assert.equal(info.maxInputTokens, 122880);
    assert.equal(info.maxOutputTokens, 8192);
  }
});

test('compatible context aliases preserve native precedence and reject invalid limits', async () => {
  global.fetch = async () => Response.json({ data: [
    { ...model(262144), loaded_context_length: 16384, context_length: 131072, meta: { n_ctx: 65536 } },
    { ...model(undefined, 'alias'), context_length: 131072, meta: { n_ctx: 65536 } },
    { ...model(undefined, 'invalid'), context_length: -1, meta: { n_ctx: '131072' } },
  ] });
  const live = await new LMStudioClient(logger).getModels();
  assert.equal(live[0].loaded_context_length, 16384);
  assert.equal(live[0].max_context_length, 262144);
  assert.equal(live[1].loaded_context_length, 131072);
  assert.equal(live[2].loaded_context_length, undefined);
  const provider = await providerFor([], live);
  assert.deepEqual(provider.provideLanguageModelChatInformation({}, token).map(m => m.maxInputTokens).sort((a, b) => a - b),
    [14336, 28672, 122880]);
});

test('discovery rejects invalid responses and accepts empty legacy model lists', async () => {
  const paths = [];
  global.fetch = async url => {
    paths.push(new URL(url).pathname);
    if (paths.length === 1) return Response.json({ error: 'not a model list' });
    return Response.json({ data: [] });
  };
  const client = new LMStudioClient(logger);
  assert.deepEqual(await client.getModels(), []);
  assert.deepEqual(paths, ['/api/v1/models', '/api/v0/models']);
});

test('discovery reports failure after all endpoints fail', async () => {
  const paths = [];
  global.fetch = async url => {
    paths.push(new URL(url).pathname);
    if (paths.length === 1) throw new TypeError('fetch failed');
    return new Response('', { status: 404 });
  };
  const client = new LMStudioClient(logger);
  assert.equal(await client.checkConnection(), false);
  assert.deepEqual(paths, ['/api/v1/models', '/api/v0/models', '/v1/models']);
});

test('native local servers retain CLI model loading', async () => {
  global.fetch = async () => Response.json({ models: [{ key: 'test-model' }] });
  const client = new LMStudioClient(logger);
  let loaded = false;
  client.getLoadedModelIds = async () => new Set();
  client.execLms = async args => { loaded = args[0] === 'load'; return { exitCode: 0 }; };
  assert.equal(await client.ensureModelLoaded('test-model'), true);
  assert.equal(loaded, true);
});

test('empty-choice usage survives byte-split SSE and is emitted once', async () => {
  const client = new LMStudioClient(logger);
  const usage = { prompt_tokens: 321, completion_tokens: 12 };
  const parts = await collect(client.processSSEStream(sse([
    { choices: [{ delta: { content: 'Hello' } }] },
    { choices: [], usage }, '[DONE]',
  ], 1)));
  assert.deepEqual(parts, [{ text: 'Hello' }, { usage }]);
});

test('streams without usage keep working without fabricated counts', async () => {
  const client = new LMStudioClient(logger);
  assert.deepEqual(await collect(client.processSSEStream(sse([
    { choices: [{ delta: { content: 'Hello' } }] }, '[DONE]',
  ]))), [{ text: 'Hello' }]);
});

test('malformed usage does not overwrite the last valid usage', async () => {
  const usage = { prompt_tokens: 5, completion_tokens: 0 };
  const parts = await collect(new LMStudioClient(logger).processSSEStream(sse([
    { choices: [], usage },
    { choices: [], usage: { prompt_tokens: 'invalid', completion_tokens: 2 } }, '[DONE]',
  ])));
  assert.deepEqual(parts, [{ usage }]);
});

test('tool calls and final usage both survive streaming', async () => {
  const usage = { prompt_tokens: 30, completion_tokens: 8 };
  const parts = await collect(new LMStudioClient(logger).processSSEStream(sse([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'read_file', arguments: '{"path":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }] } }] },
    { choices: [], usage }, '[DONE]',
  ]), false, new Set(['read_file'])));
  assert.equal(parts[0].toolCall.function.arguments, '{"path":"README.md"}');
  assert.equal(parts.filter(p => p.toolCall).length, 1);
  assert.deepEqual(parts.at(-1), { usage });
});

test('chat requests opt into streaming usage', async () => {
  let request;
  global.fetch = async (_url, init) => {
    request = JSON.parse(init.body);
    return new Response(sse(['[DONE]']));
  };
  await collect(new LMStudioClient(logger).streamChatCompletionWithTools('test-model', [{ role: 'user', content: 'Hello' }]));
  assert.deepEqual(request.stream_options, { include_usage: true });
});

test('chat requests refresh context limits after lazy-loading an unloaded model', async () => {
  let sentOptions;
  const provider = new LMStudioProvider({
    ensureModelLoaded: async () => true,
    getInstalledModels: async () => [model(32768)],
    getModels: async () => [model(32768)],
    async *streamChatCompletionWithTools(_modelId, _messages, options) {
      sentOptions = options;
      yield { text: 'Ready' };
    },
  }, {}, logger);
  const parts = [];

  await provider.provideLanguageModelChatResponse({
    ...model(8192),
    lmstudioModelId: 'test-model',
    maxInputTokens: 4096,
    maxOutputTokens: 4096,
    isLoaded: false,
    isUserSelectable: true,
    name: 'test-model',
    family: 'lmstudio',
    version: '1.0.0',
    capabilities: { toolCalling: true },
  }, [], { modelOptions: { maxOutputTokens: 20000 } }, { report: part => parts.push(part) }, token);

  assert.equal(sentOptions.maxTokens, 4096);
  assert.equal(parts[0].value, 'Ready');
});

function makeTool(name, description = name, inputSchema = { type: 'object', properties: {} }) {
  return { name, description, inputSchema };
}

function toolImageMessages(data, mimeType = 'image/png') {
  return [
    { role: 2, content: [new vscode.LanguageModelToolCallPart('image-call', 'view', { path: 'shot.png' })] },
    { role: 1, content: [{ callId: 'image-call', content: [
      new vscode.LanguageModelTextPart('Viewed image file successfully.'),
      { mimeType, data },
    ] }] },
  ];
}

test('image byte representations round-trip through both user and tool messages', () => {
  const provider = new LMStudioProvider({}, {}, logger);
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const padded = Buffer.concat([Buffer.from([0]), bytes, Buffer.from([0])]);
  const base64 = bytes.toString('base64');
  const forms = [
    bytes, new Uint8Array(bytes), new Uint8Array(bytes).buffer,
    new DataView(padded.buffer, padded.byteOffset + 1, bytes.length),
    [...bytes], base64, `data:image/png;base64,${base64}`,
    { buffer: new Uint8Array(bytes) }, { type: 'Buffer', data: [...bytes] },
    Object.fromEntries([...bytes].map((value, index) => [index, value])),
  ];
  for (const data of forms) {
    const toolMessages = provider.convertMessages(toolImageMessages(data), true);
    assert.deepEqual(toolMessages.map(m => m.role), ['assistant', 'tool', 'user']);
    assert.equal(toolMessages[1].tool_call_id, 'image-call');
    assert.match(toolMessages[1].content, /Viewed image file successfully/);
    assert.ok(!toolMessages[1].content.includes(base64));
    const toolImage = toolMessages[2].content.find(p => p.type === 'image_url');
    const userMessages = provider.convertMessages([{ role: 1, content: [{ mimeType: 'image/png', data }] }], true);
    assert.equal(toolImage.image_url.url, `data:image/png;base64,${base64}`);
    assert.deepEqual(userMessages[0].content[0], toolImage);
  }
});

test('tool images and accompanying content follow all consecutive tool replies', () => {
  const provider = new LMStudioProvider({}, {}, logger);
  const image = { mimeType: 'image/png', data: Buffer.from('image') };
  const messages = [
    { role: 2, content: ['first', 'second', 'third'].map(id => new vscode.LanguageModelToolCallPart(id, 'view', {})) },
    { role: 1, content: [
      { callId: 'first', content: [image] },
      new vscode.LanguageModelTextPart('Accompanying text'),
    ] },
    { role: 1, content: [
      { callId: 'second', content: [image] },
      { callId: 'third', content: ['Plain result'] },
    ] },
    { role: 2, content: [new vscode.LanguageModelTextPart('Next response')] },
  ];
  const converted = provider.convertMessages(messages, true);
  assert.deepEqual(converted.map(m => m.role), ['assistant', 'tool', 'tool', 'tool', 'user', 'assistant']);
  assert.deepEqual(converted.slice(1, 4).map(m => m.tool_call_id), ['first', 'second', 'third']);
  assert.equal(converted[3].content, 'Plain result');
  assert.equal(converted[4].content.filter(p => p.type === 'image_url').length, 2);
  const labels = converted[4].content.filter(p => p.type === 'text').map(p => p.text).join(' ');
  assert.match(labels, /first/);
  assert.match(labels, /second/);
  assert.match(labels, /Accompanying text/);
});

test('unsupported and malformed images yield explicit notes without binary text', () => {
  const provider = new LMStudioProvider({}, {}, logger);
  const base64 = Buffer.from('binary image payload').toString('base64');
  const omitted = provider.convertMessages(toolImageMessages(base64), false);
  assert.deepEqual(omitted.map(m => m.role), ['assistant', 'tool']);
  assert.match(omitted[1].content, /does not support image input/);
  assert.ok(!JSON.stringify(omitted).includes(base64));
  for (const data of ['%%%invalid%%%', '', { type: 'Buffer', data: [256] }, { 0: 1, 2: 3 }]) {
    const invalid = provider.convertMessages(toolImageMessages(data), true);
    assert.match(invalid[1].content, /could not decode/);
    assert.equal(invalid.length, 2);
  }
  assert.ok(logs.some(([level, message]) => level === 'warning' && message.includes('could not decode')));
  assert.ok(!provider.extractToolResultText([{ mimeType: 'image/png', data: base64 }]).includes(base64));
});

test('text-only tool replies are unchanged and do not acquire companion messages', () => {
  const provider = new LMStudioProvider({}, {}, logger);
  assert.deepEqual(provider.convertMessages([{ role: 1, content: [
    { callId: 'one', content: [new vscode.LanguageModelTextPart('Text'), ' plus ', { result: 42 }] },
  ] }], true), [{ role: 'tool', tool_call_id: 'one', content: 'Text plus {"result":42}' }]);
});

test('outgoing requests use refreshed vision capability and do not count base64 as text', async () => {
  const bytes = Buffer.alloc(256 * 1024, 42);
  const client = new LMStudioClient(logger);
  let vision = true;
  client.ensureModelLoaded = async () => true;
  client.getInstalledModels = async () => [];
  client.getModels = async () => [{ ...model(65536), capabilities: { vision } }];
  let request;
  global.fetch = async (_url, init) => {
    request = JSON.parse(init.body);
    return new Response(sse(['[DONE]']));
  };
  const provider = new LMStudioProvider(client, {}, logger);
  const messages = toolImageMessages(bytes.toString('base64'));
  await provider.provideLanguageModelChatResponse({
    id: 'test-model', lmstudioModelId: 'test-model', capabilities: { imageInput: false },
  }, messages, {}, { report() {} }, token);
  const reply = request.messages.find(m => m.role === 'tool');
  assert.ok(reply.content.length < 200);
  const image = request.messages.at(-1).content.find(p => p.type === 'image_url');
  assert.equal(image.image_url.url, `data:image/png;base64,${bytes.toString('base64')}`);
  assert.ok(provider.estimateChatMessagesTokens(request.messages) < 5000);
  const count = await provider.provideTokenCount({ capabilities: { imageInput: true } }, messages[1], token);
  assert.ok(count >= 4000 && count < 5000, `Unexpected tool image token estimate: ${count}`);
  vision = false;
  await provider.provideLanguageModelChatResponse({
    id: 'test-model', lmstudioModelId: 'test-model', capabilities: { imageInput: true },
  }, messages, {}, { report() {} }, token);
  assert.equal(request.messages.at(-1).role, 'tool');
  assert.match(request.messages.at(-1).content, /does not support image input/);
  assert.ok(!JSON.stringify(request.messages).includes(bytes.toString('base64')));
});

async function convertedTools(tools, { maxInputTokens = 10000, maxTools = 20, messages = [], openaiMessages = [] } = {}) {
  settings.maxTools = maxTools;
  const provider = new LMStudioProvider({}, {}, logger);
  return provider.convertTools(tools, messages, openaiMessages, { maxInputTokens });
}

test('zero removes the tool-count cap while the token budget still limits large collections', async () => {
  const tools = Array.from({ length: 96 }, (_, index) =>
    makeTool(`mcp_tool_${index}`, `tool description ${index}`));
  const selected = await convertedTools(tools, { maxInputTokens: 10000, maxTools: 0 });
  assert.ok(selected.length > 32);
  assert.ok(selected.length <= tools.length);
  assert.ok(logs.some(([, message]) => message.includes('count limit=unlimited')));

  logs.length = 0;
  const smallContext = await convertedTools(tools, { maxInputTokens: 300, maxTools: 0 });
  assert.ok(smallContext.length < tools.length);
  assert.ok(logs.some(([, message]) => message.includes('available=96') && message.includes('excluded=')));
});

test('positive maxTools limits ordinary tools but keeps a tool used in the conversation', async () => {
  const usedCall = new vscode.LanguageModelToolCallPart('call-1', 'required_tool', {});
  const messages = [{ role: 2, content: [usedCall] }];
  const tools = [
    makeTool('required_tool'),
    makeTool('other_tool'),
    makeTool('third_tool'),
  ];
  const selected = await convertedTools(tools, { maxInputTokens: 10000, maxTools: 1, messages });
  assert.deepEqual(selected.map(item => item.function.name), ['required_tool']);
});

test('tool selection favors current user-task relevance within the schema budget', async () => {
  const tools = [
    makeTool('weather_lookup', 'fetch current weather forecast'),
    makeTool('file_reader', 'read a file from the workspace'),
  ];
  const messages = [{ role: 1, content: [new vscode.LanguageModelTextPart('Please inspect the workspace file')] }];
  const selected = await convertedTools(tools, { maxInputTokens: 10000, maxTools: 1, messages });
  assert.deepEqual(selected.map(item => item.function.name), ['file_reader']);
});

test('incompatible MCP schemas are excluded and diagnostics identify available server metadata', async () => {
  const brokenTool = Object.assign(makeTool('broken_tool', 'broken', {
    type: 'object',
    properties: { value: { $ref: '#/$defs/missing' } },
  }), { serverName: 'mcp-server-a' });
  const selected = await convertedTools([brokenTool], { maxInputTokens: 10000 });
  assert.deepEqual(selected, []);
  assert.ok(logs.some(([, message]) =>
    message.includes('MCP server "mcp-server-a"') && message.includes('tool "broken_tool"')));
});

test('workspace maxTools overrides are reported without changing the configured value', async () => {
  configuredScopes.global.maxTools = 32;
  configuredScopes.workspace.maxTools = 0;
  settings.maxTools = 0;
  await convertedTools([makeTool('one')], { maxInputTokens: 10000, maxTools: 0 });
  assert.ok(logs.some(([, message]) =>
    message.includes('"user":32') && message.includes('"workspace":0') && message.includes('effective=0')));
});

for (const [version, supported] of [['1.104.0', false], ['1.139.9', false], ['1.140.0', true], ['1.143.1', true], ['1.144.0-insider', true], ['2.0.0', true]]) {
  test(`usage data is ${supported ? 'reported' : 'suppressed'} on VS Code ${version}`, async () => {
    vscode.version = version;
    const usage = { prompt_tokens: 99, completion_tokens: 7 };
    const provider = new LMStudioProvider({
      ensureModelLoaded: async () => true,
      getInstalledModels: async () => [],
      getModels: async () => [],
      async *streamChatCompletionWithTools() { yield { text: 'OK' }; yield { usage }; },
    }, {}, logger);
    const parts = [];
    await provider.provideLanguageModelChatResponse({ lmstudioModelId: 'test-model', isLoaded: true }, [], {}, { report: p => parts.push(p) }, token);
    assert.equal(parts[0].value, 'OK');
    assert.equal(parts.length, supported ? 2 : 1);
    if (supported) {
      assert.equal(parts[1].mimeType, 'usage');
      assert.deepEqual(JSON.parse(Buffer.from(parts[1].data).toString()), usage);
    }
  });
}
test('large configured output cannot consume half a 128K window', async () => {
  settings.maxOutputTokens = 100000;
  const provider = await providerFor([model(128000)]);
  const info = provider.provideLanguageModelChatInformation({}, token)[0];
  assert.equal(info.maxOutputTokens, 16000);
  assert.equal(info.maxInputTokens, 112000);
});

test('legacy API loaded context and explicit unloaded state are honored', async () => {
  global.fetch = async url => url.endsWith('/api/v1/models')
    ? new Response('', { status: 404 })
    : Response.json({ data: [
      { ...model(262144), loaded: undefined, state: 'loaded', loaded_context_length: 32768 },
      { ...model(262144, 'unloaded'), loaded: undefined, state: 'not-loaded' },
      { id: 'embedding', type: 'embeddings' },
    ] });
  const live = await new LMStudioClient(logger).getModels();
  assert.equal(live.length, 2);
  const provider = await providerFor([], live);
  const info = Object.fromEntries(provider.provideLanguageModelChatInformation({}, token).map(m => [m.id, m]));
  assert.equal(info['test-model'].maxInputTokens, 28672);
  assert.equal(info['test-model'].isLoaded, true);
  assert.equal(info.unloaded.isLoaded, false);
});

test('v1 API listing does not mark unloaded models as loaded', async () => {
  global.fetch = async () => Response.json({ models: [{ key: 'test-model', max_context_length: 262144, loaded_instances: [] }] });
  const live = await new LMStudioClient(logger).getModels();
  const provider = await providerFor([], live);
  assert.equal(provider.provideLanguageModelChatInformation({}, token)[0].isLoaded, false);
});

test('already-loaded model context is refreshed after server-side reload', async () => {
  let sent;
  const provider = new LMStudioProvider({
    ensureModelLoaded: async () => true,
    getInstalledModels: async () => [model(262144)],
    getModels: async () => [{ ...model(262144), loaded_context_length: 16384 }],
    async *streamChatCompletionWithTools(_id, _messages, options) { sent = options; yield { text: 'OK' }; },
  }, {}, logger);
  await provider.provideLanguageModelChatResponse({
    lmstudioModelId: 'test-model', isLoaded: true, maxInputTokens: 253952, maxOutputTokens: 8192,
  }, [], {}, { report() {} }, token);
  assert.equal(sent.maxTokens, 2048);
});


test('an explicit standalone JSON tool call can be accepted in required mode', async () => {
  const parts = await collect(new LMStudioClient(logger).processSSEStream(sse([
    { choices: [{ delta: { content: 'assistant\n{"name":"lookup_color","arguments":{"item":"beta"}}' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]',
  ]), false, new Set(['lookup_color']), true));
  assert.equal(parts.filter(p => p.text).length, 0);
  assert.equal(parts.filter(p => p.toolCall).length, 1);
  assert.equal(parts[0].toolCall.function.arguments, '{"item":"beta"}');
});

test('normal text and quoted or malformed function syntax remain text', async () => {
  for (const output of [
    '{"name":"lookup_color","arguments":{"item":"beta"}}',
    'Example: <tool_call>{"name":"lookup_color","arguments":{"item":"alpha"}}</tool_call>',
    '```json\n{"name":"lookup_color","arguments":{"item":"alpha"}}\n```',
    '<lookup_color item="alpha">',
    '{"type":"function","function":{"name":"lookup_color","parameters":{"item":"alpha"}}}',
  ]) {
    const parts = await collect(new LMStudioClient(logger).processSSEStream(sse([
      { choices: [{ delta: { content: output } }] }, '[DONE]',
    ]), false, new Set(['lookup_color'])));
    assert.deepEqual(parts, [{text: output}]);
  }
});

test('standalone Qwen XML tool protocol is retained', async () => {
  const parts = await collect(new LMStudioClient(logger).processSSEStream(sse([
    {choices: [{delta: {content: '<tool_call>\n{"name":"lookup_color","arguments":{"item":"alpha"}}\n</tool_call>'}}]},
    '[DONE]',
  ], 1), false, new Set(['lookup_color'])));
  assert.equal(parts.length, 1);
  assert.equal(parts[0].toolCall.function.name, 'lookup_color');
  assert.deepEqual(JSON.parse(parts[0].toolCall.function.arguments), {item:'alpha'});
});

test('never promotes an unavailable textual function name to an executable tool call', async () => {
  const parts = await collect(new LMStudioClient(logger).processSSEStream(sse([
    { choices: [{ delta: { content: '{"name":"not_allowed","arguments":{"x":1}}' } }] }, '[DONE]',
  ]), false, new Set(['lookup_color'])));
  assert.equal(parts.filter(p => p.toolCall).length, 0);
  assert.equal(parts.filter(p => p.text).length, 1);
});


test('explicitly named tool uses LM Studio required mode and advertises only that tool', async () => {
  let request;
  global.fetch = async (_url, init) => {
    request = JSON.parse(init.body);
    return new Response(sse(['[DONE]']));
  };
  const client = new LMStudioClient(logger);
  const tools = [
    { type: 'function', function: { name: 'lookup_color', description: 'color', parameters: { type: 'object' } } },
    { type: 'function', function: { name: 'lookup_size', description: 'size', parameters: { type: 'object' } } },
  ];
  await collect(client.streamChatCompletionWithTools(
    'test-model',
    [{ role: 'user', content: 'Use lookup_color for item alpha.' }],
    { tools },
  ));
  assert.equal(request.tool_choice, 'required');
  assert.equal(request.tools.length, 1);
  assert.equal(request.tools[0].function.name, 'lookup_color');
  assert.equal(request.messages[0].role, 'user');
});

test('generic tool request keeps automatic tool choice and full tool set', async () => {
  let request;
  global.fetch = async (_url, init) => {
    request = JSON.parse(init.body);
    return new Response(sse(['[DONE]']));
  };
  const client = new LMStudioClient(logger);
  const tools = [
    { type: 'function', function: { name: 'lookup_color', description: 'color', parameters: { type: 'object' } } },
    { type: 'function', function: { name: 'lookup_size', description: 'size', parameters: { type: 'object' } } },
  ];
  await collect(client.streamChatCompletionWithTools(
    'test-model',
    [{ role: 'user', content: 'Use an appropriate tool to inspect item alpha.' }],
    { tools },
  ));
  assert.equal(request.tool_choice, 'auto');
  assert.equal(request.tools.length, 2);
});

test('ambiguous repeated bare calls are rejected instead of executing the first', async () => {
  const text = [
    '{"name":"lookup_color","arguments":{"item":"alpha"}}',
    '{"name":"lookup_color","arguments":{"item":"beta"}}',
  ].join('\n');
  const parts = await collect(new LMStudioClient(logger).processSSEStream(sse([
    { choices: [{ delta: { content: text } }] }, '[DONE]',
  ]), false, new Set(['lookup_color'])));
  const calls = parts.filter(p => p.toolCall);
  assert.equal(calls.length, 0);
  assert.equal(parts[0].text, text);
});


test('explicitly named tool survives maxTools pruning', async () => {
  const tools = [
    makeTool('first_tool', 'ordinary tool'),
    makeTool('playwright_browser_navigate', 'navigate a browser to a URL'),
    makeTool('third_tool', 'ordinary tool'),
  ];
  const messages = [{
    role: 1,
    content: [new vscode.LanguageModelTextPart('Use playwright_browser_navigate to open google.com')],
  }];
  const selected = await convertedTools(tools, { maxInputTokens: 10000, maxTools: 1, messages });
  assert.deepEqual(selected.map(item => item.function.name), ['playwright_browser_navigate']);
});


test('mcp-prefixed tool is selected when user names its short alias', async () => {
  const tools = [
    makeTool('ordinary_tool'),
    makeTool('mcp_playwright_browser_navigate', 'navigate browser'),
  ];
  const messages = [{
    role: 1,
    content: [new vscode.LanguageModelTextPart('Use playwright_browser_navigate to open google.com')],
  }];
  const selected = await convertedTools(tools, { maxInputTokens: 10000, maxTools: 1, messages });
  assert.deepEqual(selected.map(item => item.function.name), ['mcp_playwright_browser_navigate']);
});

test('short tool alias forces canonical mcp-prefixed function', async () => {
  let request;
  global.fetch = async (_url, init) => {
    request = JSON.parse(init.body);
    return new Response(sse(['[DONE]']));
  };
  const client = new LMStudioClient(logger);
  const tools = [{
    type: 'function',
    function: { name: 'mcp_playwright_browser_navigate', description: 'navigate', parameters: { type: 'object' } },
  }];
  await collect(client.streamChatCompletionWithTools(
    'test-model',
    [{ role: 'user', content: 'Use playwright_browser_navigate to open google.com' }],
    { tools },
  ));
  assert.equal(request.tool_choice, 'required');
  assert.equal(request.tools.length, 1);
  assert.equal(request.tools[0].function.name, 'mcp_playwright_browser_navigate');
});

test('textual short alias is canonicalized before becoming a tool call', async () => {
  const parts = await collect(new LMStudioClient(logger).processSSEStream(sse([
    { choices: [{ delta: { content: '{"name":"playwright_browser_navigate","arguments":{"url":"https://www.google.com"}}' } }] },
    '[DONE]',
  ]), false, new Set(['mcp_playwright_browser_navigate']), true));
  assert.equal(parts.length, 1);
  assert.equal(parts[0].toolCall.function.name, 'mcp_playwright_browser_navigate');
});

test('hyphenated tool ID survives pruning when requested using an underscore alias', async () => {
  const tools = [makeTool('other_tool'), makeTool('playwright-browser_navigate'), makeTool('playwright-browser_navigate_back')];
  const messages = [{role:1,content:[new vscode.LanguageModelTextPart('<current_datetime>2026-12-05</current_datetime>\nUse the playwright_browser_navigate tool to open a page.')]}];
  const selected = await convertedTools(tools, {maxTools:1,messages});
  assert.deepEqual(selected.map(t => t.function.name), ['playwright-browser_navigate']);
});

test('UI-TARS named request uses constrained arguments and reports the exact registered tool ID', async () => {
  let request;
  global.fetch = async (_url, init) => {
    request = JSON.parse(init.body);
    return new Response(sse([
      {choices:[{delta:{content:'{"item":"alpha"}'},finish_reason:'stop'}]},
      {choices:[],usage:{prompt_tokens:100,completion_tokens:8}},'[DONE]',
    ],1));
  };
  const tool = {type:'function',function:{name:'mcp_lookup-color',parameters:{type:'object',properties:{item:{type:'string'}},required:['item'],additionalProperties:false}}};
  const parts = await collect(new LMStudioClient(logger).streamChatCompletionWithTools('ui-tars-1.5-7b',[{role:'user',content:'Use lookup_color for item alpha.'}],{tools:[tool]}));
  assert.equal(request.tools, undefined);
  assert.equal(request.response_format.type,'json_schema');
  assert.equal(parts[0].toolCall.function.name,'mcp_lookup-color');
  assert.equal(parts[0].toolCall.function.arguments,'{"item":"alpha"}');
  assert.equal(parts[1].usage.completion_tokens,8);
});

test('invalid constrained tool arguments fail closed', async () => {
  global.fetch = async () => new Response(sse([{choices:[{delta:{content:'{"item":42}'},finish_reason:'stop'}]},'[DONE]']));
  const tool={type:'function',function:{name:'lookup_color',parameters:{type:'object',properties:{item:{type:'string'}},required:['item']}}};
  await assert.rejects(collect(new LMStudioClient(logger).streamChatCompletionWithTools('ui-tars-1.5-7b',[{role:'user',content:'Use lookup_color for item alpha.'}],{tools:[tool]})),/registered tool input schema/);
});

test('mentions, examples, negations, and tool-result followups do not force a tool', async () => {
  const tools=[{type:'function',function:{name:'lookup_color',parameters:{type:'object'}}}];
  for(const messages of [
    [{role:'user',content:'Explain lookup_color.'}],
    [{role:'user',content:'Use lookup_color as an example.'}],
    [{role:'user',content:'Do not call lookup_color.'}],
    [{role:'user',content:'Use lookup_color for item alpha.'},{role:'tool',content:'blue'}],
  ]) {
    let request;
    global.fetch=async (_url,init)=>{request=JSON.parse(init.body);return new Response(sse(['[DONE]']));};
    await collect(new LMStudioClient(logger).streamChatCompletionWithTools('ui-tars-1.5-7b',messages,{tools}));
    assert.equal(request.response_format,undefined);
    assert.equal(request.tool_choice,'auto');
  }
});


test('Copilot namespace aliases resolve to the exact registered tool ID', () => {
  assert.equal(resolveToolName('copilot_readFile', ['readFile']), 'readFile');
  assert.equal(resolveToolName('mcp_readFile', ['readFile']), 'readFile');
  assert.equal(resolveToolName('vscode_readFile', ['readFile']), 'readFile');
  assert.equal(resolveToolName('playwright_browser_navigate', ['mcp_playwright-browser_navigate']), 'mcp_playwright-browser_navigate');
});

test('explicit request accepts Copilot namespace alias for a registered tool', () => {
  assert.equal(
    explicitlyRequestedTool('Use copilot_readFile to read package.json.', ['readFile', 'list_bash']),
    'readFile',
  );
});

test('namespace alias resolution fails closed when the registered match is ambiguous', () => {
  assert.equal(resolveToolName('copilot_readFile', ['readFile', 'mcp_readFile']), undefined);
});

test('standalone model call canonicalizes Copilot namespace alias', () => {
  const call = parseStandaloneCall(
    '{"name":"copilot_readFile","arguments":{"path":"package.json"}}',
    ['readFile'],
    true,
  );
  assert.equal(call.function.name, 'readFile');
  assert.equal(call.function.arguments, '{"path":"package.json"}');
});
