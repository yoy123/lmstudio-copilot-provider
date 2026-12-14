const assert = require('node:assert/strict');
const { beforeEach, test } = require('node:test');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { buildSync } = require('esbuild');
const manifest = require('../package.json');

const defaults = Object.fromEntries(manifest.contributes.configuration.flatMap(section =>
  Object.entries(section.properties).map(([key, value]) => [key.split('.').pop(), value.default])
));
let settings;
let terminals;
let executions;
let fallbacks;
let integrationAvailable;
let completion;
let exitCode;
let source;
let holdOutputUntilDisposed;
const endListeners = new Set();
const logs = [];
const vscode = {
  workspace: {
    workspaceFolders: [{ uri: { fsPath: '/workspace' } }],
    getConfiguration: () => ({ get: (key, fallback) => settings[key] ?? fallback }),
  },
  LanguageModelTextPart: class { constructor(value) { this.value = value; } },
  LanguageModelToolResult: class { constructor(content) { this.content = content; } },
  window: {
    get terminals() { return terminals.filter(terminal => !terminal.disposed); },
    onDidEndTerminalShellExecution(listener) {
      endListeners.add(listener);
      return { dispose() { endListeners.delete(listener); } };
    },
    onDidChangeTerminalShellIntegration() { return { dispose() {} }; },
    createTerminal(options) {
      let closeReader;
      const closed = new Promise(resolve => { closeReader = resolve; });
      const terminal = {
        name: options.name, creationOptions: options, shown: 0, disposed: false,
        show() { this.shown++; },
        dispose() { this.disposed = true; closeReader(); },
      };
      if (integrationAvailable) {
        terminal.shellIntegration = {
          cwd: { fsPath: options.cwd },
          executeCommand(command) {
            executions.push(command);
            const execution = { async *read() {
              yield 'command output\n';
              if (holdOutputUntilDisposed) await closed;
            } };
            setImmediate(() => {
              if (completion === 'cancel') source.cancel();
              if (completion === 'end') {
                for (const listener of endListeners) listener({ execution, exitCode });
              }
            });
            return execution;
          },
        };
      }
      terminals.push(terminal);
      return terminal;
    },
  },
};
const cp = {
  exec(command, options, callback) {
    fallbacks.push({ command, options });
    setImmediate(() => callback(null, 'fallback stdout\n', 'fallback stderr\n'));
    return { kill() {} };
  },
};
const entry = path.resolve(__dirname, '../src/tools/terminal-tool.ts');
const bundle = buildSync({
  entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs',
  external: ['vscode'], write: false, logLevel: 'silent',
}).outputFiles[0].text;
const loaded = { exports: {} };
const realRequire = createRequire(entry);
const execute = vm.runInThisContext(`(function(require, module, exports, setTimeout) {${bundle}\n})`, { filename: entry });
execute(
  id => id === 'vscode' ? vscode : id === 'child_process' ? cp : realRequire(id),
  loaded,
  loaded.exports,
  // Only accelerate the shell-integration discovery timeout, not command timeouts.
  (callback, milliseconds) => setTimeout(callback, milliseconds === 10000 ? 0 : milliseconds),
);
const { createTerminalTool } = loaded.exports;
const logger = {
  verbose(message) { logs.push(message); },
  warn(message) { logs.push(message); },
};

beforeEach(() => {
  settings = { ...defaults };
  terminals = [];
  executions = [];
  fallbacks = [];
  integrationAvailable = true;
  completion = 'end';
  exitCode = 0;
  holdOutputUntilDisposed = false;
  endListeners.clear();
  logs.length = 0;
  const listeners = new Set();
  source = {
    token: {
      isCancellationRequested: false,
      onCancellationRequested(listener) {
        listeners.add(listener);
        return { dispose() { listeners.delete(listener); } };
      },
    },
    cancel() {
      this.token.isCancellationRequested = true;
      for (const listener of listeners) listener();
    },
  };
});

async function invoke(command = 'test-command') {
  const result = await createTerminalTool(logger).invoke({ input: { command } }, source.token);
  return result.content[0].value;
}

test('the default visible terminal is shown and reused for the same working directory', async () => {
  assert.match(await invoke(), /exit_code: 0/);
  await invoke('second-command');
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0].shown, 2);
  assert.equal(terminals[0].disposed, false);
  assert.deepEqual(executions, ['test-command', 'second-command']);
});

test('hidden calls never show or reuse the visible terminal and preserve nonzero exit output', async () => {
  await invoke('visible-command');
  settings.terminalToolHidden = true;
  exitCode = 7;
  const output = await invoke('hidden-command');
  assert.match(output, /exit_code: 7/);
  assert.match(output, /command output/);
  assert.equal(terminals.length, 2);
  assert.equal(terminals[0].disposed, false);
  assert.equal(terminals[0].shown, 1);
  assert.equal(terminals[1].creationOptions.hideFromUser, true);
  assert.equal(terminals[1].creationOptions.isTransient, true);
  assert.equal(terminals[1].shown, 0);
  assert.equal(terminals[1].disposed, true);
});

test('parallel hidden calls use separate terminals and dispose both', async () => {
  settings.terminalToolHidden = true;
  const results = await Promise.all([invoke('one'), invoke('two')]);
  assert.ok(results.every(result => result.includes('exit_code: 0')));
  assert.equal(terminals.length, 2);
  assert.ok(terminals.every(terminal => terminal.shown === 0 && terminal.disposed));
  assert.equal(endListeners.size, 0);
});

for (const hidden of [false, true]) {
  test(`shell fallback cleans up its unused ${hidden ? 'hidden' : 'visible'} terminal`, async () => {
    settings.terminalToolHidden = hidden;
    integrationAvailable = false;
    const output = await invoke();
    assert.match(output, /fallback stdout/);
    assert.match(output, /fallback stderr/);
    assert.match(output, /exit_code: 0/);
    assert.equal(fallbacks.length, 1);
    assert.equal(fallbacks[0].options.cwd, '/workspace');
    assert.equal(executions.length, 0);
    assert.equal(terminals[0].shown, hidden ? 0 : 1);
    assert.equal(terminals[0].disposed, true);
    assert.ok(logs.some(message => message.includes('using shell fallback execution')));
  });
}

for (const outcome of ['cancel', 'timeout']) {
  test(`hidden terminal is disposed on command ${outcome} even while its output reader is blocked`, { timeout: 1000 }, async () => {
    settings.terminalToolHidden = true;
    settings.terminalToolTimeout = 10;
    completion = outcome;
    holdOutputUntilDisposed = true;
    const output = await invoke();
    assert.match(output, outcome === 'cancel' ? /Command cancelled/ : /Command timed out after 10 ms/);
    assert.equal(terminals[0].shown, 0);
    assert.equal(terminals[0].disposed, true);
    assert.equal(endListeners.size, 0);
  });
}

test('disabled and already-cancelled hidden calls do not create terminals or execute commands', async () => {
  settings.terminalToolHidden = true;
  settings.enableTerminalTool = false;
  assert.match(await invoke(), /disabled/);
  settings.enableTerminalTool = true;
  source.cancel();
  assert.match(await invoke(), /Cancelled/);
  assert.equal(terminals.length, 0);
  assert.equal(executions.length, 0);
  assert.equal(fallbacks.length, 0);
});
