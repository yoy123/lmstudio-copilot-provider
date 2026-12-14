import { randomUUID } from 'node:crypto';
import { explicitlyRequestedTool, resolveToolName, parseStandaloneCall, validatedArguments } from './tool-call-validation';
import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as os from 'os';
import * as path from 'path';
import { Logger } from './logger';
import {
  LMStudioConfig,
  LMStudioLocalModel,
  LMStudioModel,
  LMStudioRawModel,
  ModelsResponse,
  ChatMessage,
  ChatMessageContentPart,
  ChatCompletionRequest,
  ChatCompletionChunk,
  ChatCompletionResponse,
  ChatTool,
  ToolCall,
  getConfig,
} from './types';

// ────────────────────────────────────────────────────────────────────────────
// Stream parts — what we yield back to the provider
// ────────────────────────────────────────────────────────────────────────────

export type StreamPart =
  | { text: string }
  | { toolCall: ToolCall }
  | { usage: { prompt_tokens: number; completion_tokens: number } };

interface ThinkState {
  tag: string | null;
  pending: string;
}

interface GemmaChannelState {
  insideThought: boolean;
  pending: string;
}

/**
 * Low-level HTTP streaming client for LM Studio's OpenAI-compatible API.
 *
 * Design principles (from studying VS Code's LanguageModelChatProvider API):
 *   - Stream text to the caller immediately — no unnecessary buffering.
 *   - Buffer ONLY when we see the start of a <tool_call> tag.
 *   - Once a tool call is yielded, suppress all further text in that turn
 *     (models often append filler like "I'm ready to help!" after tool calls).
 *   - Strip <think>…</think> reasoning traces statefully across SSE chunks.
 *   - Handle 3 tool-call formats: OpenAI delta.tool_calls, XML <tool_call>,
 *     and legacy <|channel|>…<|message|> format.
 */
export class LMStudioClient {
  private abortControllers = new Map<string, AbortController>();
  private modelLoadPromises = new Map<string, Promise<boolean>>();
  private resolvedCliPath: string | null | undefined;
  private modelEndpoint: { serverUrl: string; path: string } | undefined;

  constructor(private logger: Logger) {}

  private log(msg: string): void {
    this.logger.verbose(`[Client] ${msg}`);
  }

  private warn(msg: string): void {
    this.logger.warn(`[Client] ${msg}`);
  }

  private error(msg: string): void {
    this.logger.error(`[Client] ${msg}`);
  }

  private getConfig(): LMStudioConfig {
    return getConfig();
  }

  private getCliPathSetting(): string {
    const config = vscode.workspace.getConfiguration('lmstudio-copilot');
    return config.get<string>('cliPath', 'lms').trim() || 'lms';
  }

  private getStartupWaitMs(): number {
    const config = vscode.workspace.getConfiguration('lmstudio-copilot');
    return Math.max(config.get<number>('startupWaitMs', 3000), 0);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async execFileAsync(
    command: string,
    args: string[],
    timeoutMs: number,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return new Promise((resolve) => {
      cp.execFile(command, args, { timeout: timeoutMs }, (error, stdout, stderr) => {
        const rawCode = (error as NodeJS.ErrnoException | null)?.code;
        const code = typeof rawCode === 'number' ? rawCode : error ? 1 : 0;
        resolve({
          stdout: stdout.toString(),
          stderr: stderr.toString(),
          exitCode: code,
        });
      });
    });
  }

  private async resolveCliPath(): Promise<string | null> {
    if (this.resolvedCliPath !== undefined) {
      return this.resolvedCliPath;
    }

    const homeDir = os.homedir();
    const isWindows = process.platform === 'win32';
    const cliName = isWindows ? 'lms.exe' : 'lms';
    const candidates = [...new Set([
      this.getCliPathSetting(),
      process.env.LMSTUDIO_CLI_PATH,
      'lms',
      path.join(homeDir, '.lmstudio', 'bin', cliName),
      process.platform === 'linux' ? path.join(homeDir, '.local', 'bin', cliName) : undefined,
      process.platform === 'darwin' ? path.join('/Applications', 'LM Studio.app', 'Contents', 'Resources', cliName) : undefined,
      isWindows && process.env.LOCALAPPDATA
        ? path.join(process.env.LOCALAPPDATA, 'Programs', 'LM Studio', 'resources', 'bin', cliName)
        : undefined,
      isWindows && process.env.USERPROFILE
        ? path.join(process.env.USERPROFILE, '.lmstudio', 'bin', cliName)
        : undefined,
    ].filter((candidate): candidate is string => Boolean(candidate)))];

    for (const candidate of candidates) {
      const result = await this.execFileAsync(candidate, ['--help'], 5000);
      if (result.exitCode === 0) {
        this.resolvedCliPath = candidate;
        this.log(`Resolved LM Studio CLI path: ${candidate}`);
        return candidate;
      }
    }

    this.resolvedCliPath = null;
    this.log('LM Studio CLI was not found in the configured path, PATH, or common install locations');
    return null;
  }

  private async execLms(
    args: string[],
    timeoutMs: number,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const cliPath = await this.resolveCliPath();
    if (!cliPath) {
      return { stdout: '', stderr: 'LM Studio CLI not found', exitCode: 127 };
    }

    this.log(`CLI: ${cliPath} ${args.join(' ')}`);
    const result = await this.execFileAsync(cliPath, args, timeoutMs);
    if (result.exitCode !== 0) {
      this.error(`CLI command failed (${result.exitCode}): ${result.stderr || result.stdout}`);
    }
    return result;
  }

  private async execLmsJson<T>(args: string[], timeoutMs: number): Promise<T | null> {
    const result = await this.execLms(args, timeoutMs);
    if (result.exitCode !== 0) {
      return null;
    }

    const text = result.stdout.trim();
    if (!text) {
      return null;
    }

    try {
      return JSON.parse(text) as T;
    } catch (error) {
      this.warn(`Failed to parse CLI JSON for "${args.join(' ')}": ${error}`);
      return null;
    }
  }

  private async spawnDetachedLms(args: string[]): Promise<boolean> {
    const cliPath = await this.resolveCliPath();
    if (!cliPath) {
      return false;
    }

    try {
      const child = cp.spawn(cliPath, args, {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      this.log(`Spawned detached CLI process: ${cliPath} ${args.join(' ')}`);
      return true;
    } catch (error) {
      this.error(`Failed to spawn detached CLI process: ${error}`);
      return false;
    }
  }

  private parseServerUrl(): URL | null {
    try {
      return new URL(this.getConfig().serverUrl);
    } catch (error) {
      this.error(`Invalid server URL: ${error}`);
      return null;
    }
  }

  public isLocalServerUrl(): boolean {
    if (this.getConfig().treatAsRemote) {
      return false;
    }

    const url = this.parseServerUrl();
    if (!url) {
      return false;
    }

    return ['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(url.hostname);
  }

  private getLoadedContextLength(model: LMStudioRawModel): number | undefined {
    if (!Array.isArray(model.loaded_instances)) {
      return undefined;
    }

    const contextLengths = model.loaded_instances
      .map((instance) => {
        if (typeof instance.context_length === 'number') {
          return instance.context_length;
        }

        return instance.config?.context_length;
      })
      .filter((contextLength): contextLength is number => typeof contextLength === 'number'
        && Number.isFinite(contextLength)
        && contextLength > 0);

    if (contextLengths.length === 0) {
      return undefined;
    }

    return Math.min(...contextLengths);
  }

  private mapLocalModel(model: LMStudioLocalModel, loaded: boolean): LMStudioModel {
    const maxContextLength =
      typeof model.maxContextLength === 'number'
        ? model.maxContextLength
        : typeof model.max_context_length === 'number'
          ? model.max_context_length
          : undefined;

    return {
      id: model.modelKey,
      object: 'model',
      owned_by: model.publisher || 'unknown',
      loaded,
      type: model.type,
      publisher: model.publisher,
      display_name: model.displayName,
      path: model.path,
      format: model.format,
      paramsString: model.paramsString,
      architecture: model.architecture,
      max_context_length: maxContextLength,
      capabilities: {
        vision: Boolean(model.vision),
        trained_for_tool_use: Boolean(model.trainedForToolUse),
      },
    };
  }

  private async waitForConnection(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.checkConnection()) {
        return true;
      }
      await this.sleep(1000);
    }

    return this.checkConnection();
  }

  private async waitForModelAvailability(modelId: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const models = await this.getModels();
      if (models.some((model) => model.id === modelId)) {
        return true;
      }
      await this.sleep(1500);
    }

    const finalModels = await this.getModels();
    return finalModels.some((model) => model.id === modelId);
  }

  // ── Connection check ──────────────────────────────────────────────────

  private async fetchModels(timeoutMs: number): Promise<ModelsResponse | LMStudioModel[] | undefined> {
    const config = this.getConfig();
    for (const endpoint of ['/api/v1/models', '/api/v0/models', '/v1/models']) {
      const url = `${config.serverUrl.replace(/\/+$/, '')}${endpoint}`;
      this.log(`Fetching models from ${url}...`);
      try {
        const r = await fetch(url, {
          method: 'GET',
          headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {},
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
        const raw = await r.json() as ModelsResponse | LMStudioModel[] | null;
        if (!Array.isArray(raw) && !Array.isArray(raw?.models) && !Array.isArray(raw?.data)) {
          throw new Error('Unexpected models response');
        }
        this.modelEndpoint = { serverUrl: config.serverUrl, path: endpoint };
        return raw;
      } catch (error) {
        this.log(`Failed ${url}: ${error}`);
      }
    }
    this.modelEndpoint = undefined;
    return undefined;
  }

  async checkConnection(): Promise<boolean> {
    return (await this.fetchModels(5000)) !== undefined;
  }

  // ── Model listing ─────────────────────────────────────────────────────

  async getModels(): Promise<LMStudioModel[]> {
    try {
      const raw = await this.fetchModels(this.getConfig().requestTimeout);
      if (raw === undefined) throw new Error('No compatible models endpoint found');
      this.log(`Raw models: ${JSON.stringify(raw).slice(0, 500)}`);

      let models: LMStudioModel[];
      if (Array.isArray(raw)) {
        models = raw;
      } else if (raw.models && Array.isArray(raw.models)) {
        const rawModels = (raw.models as LMStudioRawModel[]).filter(m => m.type !== 'embedding');
        models = rawModels.map((m) => {
          const loadedContextLength = this.getLoadedContextLength(m);
          return {
            id: m.key, object: 'model', owned_by: m.publisher || 'unknown',
            type: m.type, publisher: m.publisher, display_name: m.display_name,
            architecture: m.architecture, max_context_length: m.max_context_length,
            loaded_context_length: loadedContextLength,
            loaded: Array.isArray(m.loaded_instances) ? m.loaded_instances.length > 0 : undefined,
            capabilities: m.capabilities,
          };
        });
        this.log(`Filtered ${raw.models.length} -> ${models.length} LLM models`);
      } else if (raw?.data && Array.isArray(raw.data)) {
        models = raw.data;
      } else {
        this.log(`Unexpected response shape: ${Object.keys(raw)}`);
        models = [];
      }
      models = models.filter(model => !['embedding', 'embeddings'].includes(model.type ?? '')).map(model => ({
        ...model,
        loaded_context_length: [model.loaded_context_length, model.context_length, model.meta?.n_ctx]
          .find(value => typeof value === 'number' && Number.isFinite(value) && value >= 2),
        loaded: model.loaded ?? (model.state === 'loaded' ? true : model.state === 'not-loaded' ? false : undefined),
      }));
      this.log(`Found ${models.length} models: ${models.map(m => m.id).join(', ')}`);
      return models;
    } catch (e) {
      this.error(`Error fetching models: ${e}`);
      return [];
    }
  }

  async getInstalledModels(): Promise<LMStudioModel[]> {
    if (!this.isLocalServerUrl()) {
      this.log('Skipping local `lms ls` because the configured server URL is not local');
      return [];
    }

    const rawModels = await this.execLmsJson<LMStudioLocalModel[]>(['ls', '--json'], this.getConfig().requestTimeout);
    if (!Array.isArray(rawModels)) {
      return [];
    }

    const loadedIds = await this.getLoadedModelIds();
    const deduped = new Map<string, LMStudioModel>();

    for (const rawModel of rawModels) {
      if (!rawModel?.modelKey || rawModel.type === 'embedding') {
        continue;
      }

      if (deduped.has(rawModel.modelKey)) {
        continue;
      }

      deduped.set(rawModel.modelKey, this.mapLocalModel(rawModel, loadedIds.has(rawModel.modelKey)));
    }

    const models = Array.from(deduped.values());
    this.log(`Found ${models.length} installed LM Studio model(s)`);
    return models;
  }

  async getLoadedModelIds(): Promise<Set<string>> {
    if (!this.isLocalServerUrl()) {
      this.log('Skipping local `lms ps` because the configured server URL is not local');
      const liveModels = await this.getModels();
      return new Set(liveModels.filter((model) => model.loaded !== false).map((model) => model.id));
    }

    const rawModels = await this.execLmsJson<LMStudioLocalModel[]>(['ps', '--json'], this.getConfig().requestTimeout);
    if (!Array.isArray(rawModels)) {
      return new Set<string>();
    }

    return new Set(
      rawModels
        .map((model) => model.modelKey)
        .filter((modelKey): modelKey is string => Boolean(modelKey)),
    );
  }

  async ensureServerRunning(): Promise<boolean> {
    if (await this.checkConnection()) {
      return true;
    }

    if (!this.isLocalServerUrl()) {
      this.log('Skipping CLI auto-start because the configured server URL is not local');
      return false;
    }

    const cliPath = await this.resolveCliPath();
    if (!cliPath) {
      return false;
    }

    await this.execLms(['daemon', 'up', '--json'], 15000);

    const serverStatus = await this.execLmsJson<{ running?: boolean; port?: number }>(['server', 'status', '--json'], 5000);
    if (!serverStatus?.running) {
      const url = this.parseServerUrl();
      const args = ['server', 'start'];
      if (url?.port) {
        args.push('--port', url.port);
      }
      if (url && !['localhost', '127.0.0.1'].includes(url.hostname)) {
        args.push('--bind', url.hostname);
      }

      const spawned = await this.spawnDetachedLms(args);
      if (!spawned) {
        return false;
      }
    }

    const timeoutMs = Math.max(this.getStartupWaitMs(), 1000) + 15000;
    return this.waitForConnection(timeoutMs);
  }

  async stopServer(): Promise<boolean> {
    if (!this.isLocalServerUrl()) {
      this.log('Skipping local CLI stop because the configured server URL is not local');
      return false;
    }

    const result = await this.execLms(['server', 'stop'], 30000);
    if (result.exitCode !== 0) {
      return false;
    }

    await this.sleep(1000);
    return !(await this.checkConnection());
  }

  async ensureModelLoaded(modelId: string): Promise<boolean> {
    const existingLoadPromise = this.modelLoadPromises.get(modelId);
    if (existingLoadPromise) {
      this.log(`Waiting for in-flight model load: ${modelId}`);
      return existingLoadPromise;
    }

    const loadPromise = this.ensureModelLoadedInternal(modelId)
      .finally(() => {
        this.modelLoadPromises.delete(modelId);
      });

    this.modelLoadPromises.set(modelId, loadPromise);
    return loadPromise;
  }

  private async ensureModelLoadedInternal(modelId: string): Promise<boolean> {
    if (!this.isLocalServerUrl()) {
      const serverReady = await this.checkConnection();
      if (!serverReady) {
        this.error(`Cannot load model ${modelId} because the LM Studio server is unavailable`);
        return false;
      }

      return this.waitForModelAvailability(modelId, Math.max(this.getConfig().requestTimeout, 10 * 60 * 1000));
    }

    const serverReady = await this.ensureServerRunning();
    if (!serverReady) {
      this.error(`Cannot load model ${modelId} because the LM Studio server is unavailable`);
      return false;
    }

    if (this.modelEndpoint?.serverUrl === this.getConfig().serverUrl && this.modelEndpoint.path === '/v1/models') {
      return this.waitForModelAvailability(modelId, Math.max(this.getConfig().requestTimeout, 10 * 60 * 1000));
    }

    const loadedModelIds = await this.getLoadedModelIds();
    if (!loadedModelIds.has(modelId)) {
      this.log(`Loading model on demand: ${modelId}`);
      const loadResult = await this.execLms(['load', modelId, '-y'], Math.max(this.getConfig().requestTimeout, 10 * 60 * 1000));
      if (loadResult.exitCode !== 0) {
        return false;
      }
    }

    return this.waitForModelAvailability(modelId, Math.max(this.getConfig().requestTimeout, 10 * 60 * 1000));
  }

  private extractMessageText(content: string | ChatMessageContentPart[] | null): string {
    if (!content) {
      return '';
    }

    if (typeof content === 'string') {
      return content;
    }

    return content
      .filter((part): part is Extract<ChatMessageContentPart, { type: 'text' }> => part.type === 'text')
      .map((part) => part.text)
      .join('');
  }

  async getInlineCompletion(
    modelId: string,
    prefix: string,
    suffix: string,
    options: {
      languageId?: string;
      maxTokens?: number;
      temperature?: number;
      timeoutMs?: number;
    } = {},
    token?: vscode.CancellationToken,
  ): Promise<string | null> {
    const config = this.getConfig();
    const timeoutMs = Math.min(
      Math.max(options.timeoutMs ?? config.requestTimeout, 1000),
      30000,
    );
    const maxTokens = Math.max(1, Math.floor(options.maxTokens ?? 96));
    const temperature = Number.isFinite(options.temperature) ? options.temperature : 0.2;

    const requestBody: ChatCompletionRequest = {
      model: modelId,
      stream: false,
      max_tokens: maxTokens,
      temperature,
      enable_thinking: false,
      reasoning_effort: 'none',
      messages: [
        {
          role: 'system',
          content: [
            'You are an inline code completion engine.',
            'Return only the code to insert at the cursor.',
            'Do not explain your answer.',
            'Do not wrap the output in markdown fences.',
          ].join('\n'),
        },
        {
          role: 'user',
          content: [
            `Language: ${options.languageId ?? 'unknown'}`,
            'Complete the code at <cursor>.',
            'Return only the inserted text.',
            '',
            '<before>',
            prefix,
            '</before>',
            '',
            '<after>',
            suffix,
            '</after>',
          ].join('\n'),
        },
      ],
    };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const cancelDisposable = token?.onCancellationRequested(() => controller.abort());

    try {
      const response = await fetch(`${config.serverUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      if (!response.ok) {
        const responseText = await response.text();
        this.warn(`Inline completion request failed (${response.status}): ${responseText.slice(0, 300)}`);
        return null;
      }

      const payload = await response.json() as ChatCompletionResponse;
      const firstChoice = payload.choices?.[0];
      if (!firstChoice) {
        return null;
      }

      const text = this.extractMessageText(firstChoice.message.content)
        .replace(/\r\n/g, '\n')
        .replace(/<\|(endoftext|im_end|end_of_turn|eot_id)\|>/g, '')
        .trimEnd();

      return text.length > 0 ? text : null;
    } catch (error) {
      if (controller.signal.aborted) {
        return null;
      }

      this.warn(`Inline completion request error: ${error}`);
      return null;
    } finally {
      clearTimeout(timeout);
      cancelDisposable?.dispose();
    }
  }

  // ── Streaming chat completion ─────────────────────────────────────────

  async *streamChatCompletionWithTools(
    modelId: string,
    messages: ChatMessage[],
    options: {
      temperature?: number;
      maxTokens?: number;
      topP?: number;
      stop?: string[];
      tools?: ChatTool[];
    } = {},
    requestId?: string,
  ): AsyncGenerator<StreamPart, void, unknown> {
    const config = this.getConfig();
    const ac = new AbortController();
    if (requestId) this.abortControllers.set(requestId, ac);

    const normalizedMessages = this.normalizeOutgoingMessages(messages);

    const body: ChatCompletionRequest = {
      model: modelId,
      messages: normalizedMessages,
      stream: true,
      temperature: options.temperature ?? 0.7,
      max_tokens: options.maxTokens ?? 32663,
      top_p: options.topP ?? 1,
      stop: options.stop,
      // Ask LM Studio to include token usage in the final stream chunk so we can
      // report accurate context accounting back to VS Code.
      stream_options: { include_usage: true },
    };
    const clientConfig = vscode.workspace.getConfiguration('lmstudio-copilot');
    const enableThinking = clientConfig.get<boolean>('enableThinking', true);
    if (!enableThinking) {
      body.enable_thinking = false;
      this.log('enable_thinking=false (user setting)');
    }

    const reasoningEffort = clientConfig.get<string>('reasoningEffort', 'default');
    if (reasoningEffort !== 'default') {
      body.reasoning_effort = reasoningEffort as 'none' | 'low' | 'medium' | 'high';
      this.log(`reasoning_effort=${reasoningEffort} (user setting)`);
    } else if (!enableThinking) {
      body.reasoning_effort = 'none';
      this.log("reasoning_effort=none (derived from enableThinking=false)");
    }
    let structuredTool: ChatTool | undefined;
    if (options.tools?.length) {
      body.tools = options.tools;

      const lastUserMessage = normalizedMessages.at(-1);
      const lastUserText = lastUserMessage?.role !== 'user' || normalizedMessages.at(-2)?.role === 'tool' ? '' :
        typeof lastUserMessage.content === 'string' ? lastUserMessage.content :
        Array.isArray(lastUserMessage.content) ? lastUserMessage.content
          .filter((part): part is Extract<ChatMessageContentPart, { type: 'text' }> => part.type === 'text')
          .map(part => part.text).join(' ') : '';
      const name = explicitlyRequestedTool(lastUserText, options.tools.map(tool => tool.function.name));
      const namedTool = options.tools.find(tool => tool.function.name === name);
      if (namedTool && /ui[-_]?tars/i.test(modelId)) {
        // Use the supported JSON-schema response interface rather than guessing
        // whether ordinary model prose represents an executable tool call.
        structuredTool = namedTool;
        delete body.tools;
        body.response_format = {
          type: 'json_schema',
          json_schema: { name: 'tool_arguments', strict: true,
            schema: namedTool.function.parameters ?? { type: 'object' } },
        };
        body.temperature = 0;
        body.messages = [
          { role: 'system', content: `Return only the JSON arguments for the requested function "${name}". Use the exact values requested by the user. Do not invent missing information or describe the action. Function definition: ${JSON.stringify(namedTool.function)}` },
          ...normalizedMessages,
        ];
        this.log(`Structured arguments for explicitly requested tool: ${name}`);
      } else {
        body.tool_choice = 'auto';
        if (namedTool) {
          body.tools = [namedTool];
          body.tool_choice = 'required';
        }
      }
      this.log(`Request includes ${options.tools.length} tools`);
    }

    this.log(`POST ${config.serverUrl}/v1/chat/completions`);
    try {
      const resp = await fetch(`${config.serverUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      if (!resp.ok) throw new Error(`LM Studio API error: ${resp.status} - ${await resp.text()}`);
      if (!resp.body) throw new Error('No response body');

      const gemmaChannelTransformEnabled = clientConfig.get<boolean>('gemmaChannelThinkingTransform', true)
        && /gemma/i.test(modelId);
      if (gemmaChannelTransformEnabled) {
        this.log(`Gemma channel-thinking transform enabled for model: ${modelId}`);
      }

      const allowedToolNames = new Set(body.tools?.map(tool => tool.function.name) ?? []);
      if (structuredTool) {
        let output = '';
        let usage: Extract<StreamPart, { usage: unknown }> | undefined;
        for await (const part of this.processSSEStream(resp.body, false, new Set(), false, true)) {
          if ('text' in part) output += part.text;
          if ('usage' in part) usage = part;
        }
        const args = validatedArguments(structuredTool, output.trim());
        yield { toolCall: { id: 'call_' + randomUUID(), type: 'function', function: {
          name: structuredTool.function.name, arguments: JSON.stringify(args),
        } } };
        if (usage) yield usage;
      } else {
        for await (const part of this.processSSEStream(resp.body, gemmaChannelTransformEnabled, allowedToolNames, body.tool_choice === 'required')) {
          if ('toolCall' in part) {
            const tool = body.tools?.find(t => t.function.name === part.toolCall.function.name);
            if (!tool) continue;
            validatedArguments(tool, part.toolCall.function.arguments);
          }
          yield part;
        }
      }
    } finally {
      if (requestId) this.abortControllers.delete(requestId);
    }
  }

  /** Legacy convenience wrapper — yields raw text only. */
  async *streamChatCompletion(
    modelId: string,
    messages: ChatMessage[],
    options: { temperature?: number; maxTokens?: number; topP?: number; stop?: string[] } = {},
    requestId?: string,
  ): AsyncGenerator<string, void, unknown> {
    for await (const part of this.streamChatCompletionWithTools(modelId, messages, options, requestId)) {
      if ('text' in part) yield part.text;
    }
  }

  cancelRequest(requestId: string): void {
    const c = this.abortControllers.get(requestId);
    if (c) { c.abort(); this.abortControllers.delete(requestId); }
  }

  // ====================================================================
  //  PRIVATE — SSE stream processing
  // ====================================================================

  private async *processSSEStream(
    body: ReadableStream<Uint8Array>,
    gemmaChannelTransformEnabled = false,
    allowedToolNames: ReadonlySet<string> = new Set<string>(),
    allowBare = false,
    rawJson = false,
  ): AsyncGenerator<StreamPart, void, unknown> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const thinkState: ThinkState = { tag: null, pending: '' };
    const gemmaState: GemmaChannelState = { insideThought: false, pending: '' };
    const nativeCalls = new Map<number, { id: string; name: string; args: string }>();
    let buffer = '', text = '';
    let finished = false;
    let truncated = false;
    let usage: { prompt_tokens: number; completion_tokens: number } | undefined;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, {stream: true});
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim().startsWith('data:')) continue;
          const data = line.trim().slice(5).trim();
          if (data === '[DONE]') { finished = true; continue; }
          let chunk: ChatCompletionChunk;
          try { chunk = JSON.parse(data); } catch { continue; }
          if (typeof chunk.usage?.prompt_tokens === 'number' && typeof chunk.usage?.completion_tokens === 'number') {
            usage = {prompt_tokens: chunk.usage.prompt_tokens, completion_tokens: chunk.usage.completion_tokens};
          }
          const choice = chunk.choices?.[0];
          if (!choice) continue;
          if (choice.finish_reason === 'length' || choice.finish_reason === 'content_filter') truncated = true;
          if (choice.finish_reason === 'stop' || choice.finish_reason === 'tool_calls') finished = true;
          for (const tc of choice.delta?.tool_calls ?? []) {
            const current = nativeCalls.get(tc.index) ?? {id: '', name: '', args: ''};
            if (tc.id) current.id = tc.id;
            if (tc.function?.name) current.name += tc.function.name;
            if (tc.function?.arguments) current.args += tc.function.arguments;
            nativeCalls.set(tc.index, current);
          }
          const raw = choice.delta?.content;
          if (!raw) continue;
          let clean = rawJson ? raw : this.filterText(raw, thinkState);
          if (!rawJson && gemmaChannelTransformEnabled) clean = this.filterGemmaChannelContent(clean, gemmaState);
          if (allowedToolNames.size || rawJson) text += clean;
          else if (clean) yield {text: clean};
        }
      }
      if (rawJson) {
        if (!finished || truncated) throw new Error('Incomplete structured tool arguments');
        if (text) yield {text};
      } else if (finished && !truncated && nativeCalls.size && allowedToolNames.size) {
        for (const tc of nativeCalls.values()) {
          const name = resolveToolName(tc.name, [...allowedToolNames]);
          if (tc.id && name) yield {toolCall: {id: tc.id, type: 'function', function: {name, arguments: tc.args}}};
        }
      } else if (text) {
        const call = finished && !truncated ? parseStandaloneCall(text, [...allowedToolNames], allowBare) : undefined;
        if (call) yield {toolCall: call};
        else yield {text};
      }
      if (usage) yield {usage};
    } finally {
      reader.releaseLock();
    }
  }

  // ── Text filtering ────────────────────────────────────────────────────

  /**
   * Strip reasoning tags from streamed text with cross-chunk state.
   * Supports <think>, <thinking>, <reasoning>, and <reflection> blocks.
   */
  private filterText(raw: string, state: ThinkState): string {
    const tags = ['think', 'thinking', 'reasoning', 'reflection'];
    let buf = state.pending + raw;
    state.pending = '';

    let out = '';
    let i = 0;

    while (i < buf.length) {
      if (state.tag) {
        const closeTag = `</${state.tag}>`;
        const close = buf.indexOf(closeTag, i);
        if (close === -1) {
          const keep = Math.max(closeTag.length - 1, 0);
          state.pending = buf.slice(Math.max(i, buf.length - keep));
          return out.replace(/<\|(startofstream|endofstream|im_start|im_end|endoftext|end_of_turn|eot_id)\|>/g, '');
        }
        i = close + closeTag.length;
        if (buf[i] === '\n') i++;
        state.tag = null;
        continue;
      }

      let bestTag: string | null = null;
      let bestIdx = -1;
      let bestOpenLen = 0;

      for (const tag of tags) {
        const open = `<${tag}>`;
        const idx = buf.indexOf(open, i);
        if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
          bestIdx = idx;
          bestTag = tag;
          bestOpenLen = open.length;
        }
      }

      if (bestIdx === -1 || !bestTag) {
        out += buf.slice(i);
        break;
      }

      out += buf.slice(i, bestIdx);
      i = bestIdx + bestOpenLen;
      state.tag = bestTag;
    }

    // Keep trailing partial delimiter for the next chunk to avoid leaking fragment tokens.
    const partial = out.match(/<[\/a-zA-Z_-]*$/);
    if (!state.tag && partial && partial.index !== undefined) {
      out = out.slice(0, partial.index);
      state.pending = partial[0];
    }

    return out.replace(/<\|(startofstream|endofstream|im_start|im_end|endoftext|end_of_turn|eot_id)\|>/g, '');
  }

  /**
   * Gemma-only channel filter with cross-chunk pending support.
   * Hides thought/analysis channels while preserving function-call channels.
   */
  private filterGemmaChannelContent(raw: string, state: GemmaChannelState): string {
    const channelTokenRe = /(<channel\|>)|(<\|channel\|>|<\|channel>)\s*([^\n<]*)/gi;
    let buf = state.pending + raw;
    state.pending = '';

    let cursor = 0;
    let output = '';

    for (const match of buf.matchAll(channelTokenRe)) {
      const matchText = match[0] ?? '';
      const index = match.index ?? 0;

      const before = buf.slice(cursor, index);
      if (!state.insideThought) {
        output += before;
      }

      const isMalformedClose = Boolean(match[1]);
      const rawLabel = (isMalformedClose ? '' : match[3] ?? '').trim();
      const label = rawLabel.toLowerCase();

      // Preserve function channels so downstream legacy tool parser can still decode calls.
      if (isMalformedClose) {
        state.insideThought = false;
      } else if (label.startsWith('to=functions/')) {
        state.insideThought = false;
        output += matchText;
      } else if (
        label === 'thought'
        || label === 'thinking'
        || label === 'analysis'
        || label === 'reasoning'
        || label === 'reflection'
        || label === 'commentary'
      ) {
        state.insideThought = true;
      } else if (
        label === 'final'
        || label === 'assistant'
        || label === 'response'
        || label === 'answer'
      ) {
        state.insideThought = false;
      }

      cursor = index + matchText.length;
    }

    const tail = buf.slice(cursor);
    if (!state.insideThought) {
      output += tail;
    }

    // If a channel token starts but is incomplete, hold it for the next SSE chunk.
    const partial = buf.match(/<\|?[a-zA-Z_]*$/);
    if (partial && partial.index !== undefined && partial.index + partial[0].length === buf.length) {
      state.pending = partial[0];
      if (!state.insideThought && output.endsWith(partial[0])) {
        output = output.slice(0, -partial[0].length);
      }
    }

    return output;
  }

  // ── Tool-call parsers ─────────────────────────────────────────────────

  private normalizeOutgoingMessages(messages: ChatMessage[]): ChatMessage[] {
    return messages
      .map((m) => {
        const sanitized = this.sanitizeOutgoingContent(m.content);
        const empty = this.isContentEmpty(sanitized);

        if (m.role === 'assistant' && m.tool_calls?.length) {
          return { ...m, content: empty ? null : sanitized };
        }

        // Drop messages that are empty (unless it's an assistant with tool_calls)
        if (empty) return null;

        return { ...m, content: sanitized };
      })
      .filter((m): m is ChatMessage => m !== null);
  }

  private isContentEmpty(content: string | ChatMessageContentPart[] | null): boolean {
    if (!content) return true;
    if (typeof content === 'string') return content.trim().length === 0;
    if (Array.isArray(content)) {
      if (content.length === 0) return true;
      return content.every(part => part.type === 'text' && part.text.trim().length === 0);
    }
    return false;
  }

  private sanitizeOutgoingContent(content: string | ChatMessageContentPart[] | null): string | ChatMessageContentPart[] | null {
    if (content === null) return null;
    if (Array.isArray(content)) {
      return content
        .map(part => {
          if (part.type === 'text') {
            const cleaned = part.text
              .replace(/<\|(startofstream|endofstream|im_start|im_end|endoftext|end_of_turn|eot_id)\|>/g, '')
              .replace(/<\/?(tool_response|tool_call)>/g, '')
              .trim();
            return { ...part, text: cleaned };
          }
          return part;
        })
        .filter(part => part.type !== 'text' || part.text.length > 0);
    }
    return content
      .replace(/<\|(startofstream|endofstream|im_start|im_end|endoftext|end_of_turn|eot_id)\|>/g, '')
      .replace(/<\/?(tool_response|tool_call)>/g, '')
      .trim();
  }

}
