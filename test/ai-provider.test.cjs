const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const {
  OpenAiProvider,
  aiModels,
  isAiModel,
  modelSupportsVision,
  providers,
  selectWorkspaceModel,
} = require('../dist/backend/providers/index.cjs');
const { ProviderKeyStore } = require('../dist/backend/providers/keys/provider-key-store.cjs');
const { ChatSession } = require('../dist/backend/chat/chat-session.cjs');
const { parseChatSettings } = require('../dist/backend/app/ipc/ipc-validation.cjs');

const headers = { 'Content-Type': 'text/event-stream; charset=utf-8' };
const baiduFree = 'openrouter:baidu/ernie-5.5-flash-preview:free';
const nemotronOrFree = 'openrouter:nvidia/nemotron-3.5-super-vl:free';

test('routes OpenRouter models to OpenRouter endpoint, handles SSE comments and reasoning deltas', async () => {
  const seen = [];
  const provider = new OpenAiProvider(async (url, options) => {
    seen.push({ url, headers: options.headers, body: JSON.parse(options.body) });
    const stream =
      ': OPENROUTER PROCESSING\n\n' +
      'data: ' + JSON.stringify({ choices: [{ delta: { content: null, reasoning_content: 'thinking...' } }] }) + '\n\n' +
      'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Hello from Baidu' } }] }) + '\n\n' +
      'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n' +
      'data: [DONE]\n\n';
    return new Response(stream, { headers });
  });

  const chunks = [];
  for await (const delta of provider.stream({
    model: baiduFree,
    messages: [{ role: 'user', content: 'Hi' }],
    apiKey: 'or-test-key',
    signal: new AbortController().signal,
  })) {
    chunks.push(delta);
  }

  assert.equal(chunks.join(''), 'Hello from Baidu');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, providers.openrouter.endpoint);
  assert.equal(seen[0].headers['X-Title'], 'AI-Bava-Coder-2');
  assert.equal(seen[0].body.model, 'baidu/ernie-5.5-flash-preview:free');
  assert.equal(Object.hasOwn(seen[0].body, 'chat_template_kwargs'), false);
});

test('supports OpenRouter tool calls, 402 quota errors, and workspace model selection', async () => {
  const tools = [{ type: 'function', function: { name: 'list_directory', description: 'List files', parameters: {} } }];
  const toolProvider = new OpenAiProvider(async () => new Response(
    'data: ' + JSON.stringify({
      choices: [{
        delta: { tool_calls: [{ index: 0, id: 'call_or_1', type: 'function', function: { name: 'list_directory', arguments: '{"path":"."}' } }] },
        finish_reason: 'tool_calls',
      }],
    }) + '\n\ndata: [DONE]\n\n',
    { headers },
  ));
  const gen = toolProvider.streamTools({
    model: baiduFree,
    messages: [{ role: 'user', content: 'List files' }],
    apiKey: 'or-test-key',
    signal: new AbortController().signal,
    tools,
  });
  let calls = [];
  while (true) {
    const next = await gen.next();
    if (next.done) { calls = next.value; break; }
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].function.name, 'list_directory');

  const quotaProvider = new OpenAiProvider(async () => new Response('{}', { status: 402 }));
  await assert.rejects(quotaProvider.stream({
    model: nemotronOrFree,
    messages: [{ role: 'user', content: 'Hi' }],
    apiKey: 'or-test-key',
    signal: new AbortController().signal,
  }).next(), (err) => err.code === 'provider_quota' && /OpenRouter/.test(err.message));

  assert.equal(isAiModel(baiduFree), true);
  assert.equal(aiModels.includes(nemotronOrFree), true);
  assert.equal(selectWorkspaceModel(baiduFree, true), baiduFree);
  assert.equal(selectWorkspaceModel(nemotronOrFree, true), nemotronOrFree);
  assert.equal(selectWorkspaceModel('nvidia/nemotron-3.5-lightning-30b-a3b', true), 'nvidia/nemotron-3.5-super-vl-120b-a12b');
  assert.equal(modelSupportsVision(baiduFree), false);
  assert.equal(modelSupportsVision(nemotronOrFree), true);
  assert.deepEqual(parseChatSettings({ mode: 'coding', model: baiduFree }), { mode: 'coding', model: baiduFree });
});

test('ProviderKeyStore stores independent NVIDIA and OpenRouter keys and ChatSession requests matching provider key', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-bava-keys-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const prevPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  t.after(() => { if (prevPlatform) Object.defineProperty(process, 'platform', prevPlatform); });

  const encryption = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value) => Buffer.from('enc:' + value, 'utf8'),
    decryptStringAsync: async (buf) => ({ result: buf.toString('utf8').replace(/^enc:/, '') }),
  };

  const keys = new ProviderKeyStore(dir, encryption);
  await keys.for('nvidia').replace('nvapi-123');
  await keys.for('openrouter').replace('sk-or-456');

  const statuses = await keys.statuses();
  assert.equal(statuses.nvidia.saved, true);
  assert.equal(statuses.openrouter.saved, true);
  assert.equal(await keys.read('nvidia'), 'nvapi-123');
  assert.equal(await keys.read('openrouter'), 'sk-or-456');

  await keys.for('openrouter').remove();
  const requestedProviders = [];
  const session = new ChatSession(new OpenAiProvider(async () => new Response('', { status: 500 })), async (p) => {
    requestedProviders.push(p);
    return keys.read(p);
  });
  const res = await session.start(
    { id: '11111111-1111-4111-8111-111111111111', content: 'Hi' },
    { mode: 'ai', model: baiduFree },
    () => {},
  );
  assert.deepEqual(requestedProviders, ['openrouter']);
  assert.equal(res.status, 'error');
  assert.match(res.message, /Add an OpenRouter API key/);
});

test('testProviderConnection discovers models with free/tools/vision flags and ProviderCatalogStore persists them', async (t) => {
  const { ProviderCatalogStore } = require('../dist/backend/providers/catalog/provider-catalog-store.cjs');
  const { testProviderConnection } = require('../dist/backend/providers/index.cjs');

  const openRouterDiscovery = await testProviderConnection('openrouter', 'sk-or-valid', AbortSignal.timeout(5000), async (url) => {
    if (url.endsWith('/auth/key')) return Response.json({ data: { label: 'test' } });
    return Response.json({
      data: [
        { id: 'openrouter/auto', name: 'Auto' },
        { id: 'baidu/ernie-5.5-flash-preview:free', name: 'Baidu ERNIE 5.5 Flash', pricing: { prompt: '0', completion: '0' }, supported_parameters: ['tools', 'temperature'], architecture: { input_modalities: ['text'], output_modalities: ['text'] }, context_length: 1048576 },
        { id: 'qwen/qwen3-vl-plus', name: 'Qwen 3 VL', pricing: { prompt: '0.000001', completion: '0.000002' }, supported_parameters: ['tools'], architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } },
        { id: 'black-forest-labs/flux', name: 'Flux', pricing: { prompt: '0', completion: '0' }, architecture: { input_modalities: ['text'], output_modalities: ['image'] } },
      ],
    });
  });

  assert.equal(openRouterDiscovery.total, 2);
  assert.equal(openRouterDiscovery.freeCount, 1);
  assert.equal(openRouterDiscovery.toolCount, 2);
  assert.equal(openRouterDiscovery.models[0].free, true);
  assert.equal(openRouterDiscovery.models[1].free, false);
  const ernie = openRouterDiscovery.models.find((m) => m.id === 'openrouter:baidu/ernie-5.5-flash-preview:free');
  assert.ok(ernie && ernie.free === true && ernie.tools === true && ernie.vision === false);
  const qwen = openRouterDiscovery.models.find((m) => m.id === 'openrouter:qwen/qwen3-vl-plus');
  assert.ok(qwen && qwen.free === false && qwen.vision === true);

  await assert.rejects(
    testProviderConnection('openrouter', 'sk-or-bad', AbortSignal.timeout(5000), async () => Response.json({ error: { code: 'invalid' } }, { status: 401 })),
    (err) => err.code === 'provider_auth',
  );

  const nvidiaDiscovery = await testProviderConnection('nvidia', 'nvapi-valid', AbortSignal.timeout(5000), async () => Response.json({
    data: [
      { id: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
      { id: 'nvidia/nv-embedqa-e5-v5' },
      { id: 'meta/llama-3.3-70b-instruct' },
    ],
  }));
  assert.equal(nvidiaDiscovery.total, 2);
  assert.equal(nvidiaDiscovery.models.some((m) => m.id === 'meta/llama-3.3-70b-instruct' && m.tools === true), true);

  const dir = await mkdtemp(join(tmpdir(), 'ai-bava-cat-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const catalogPath = join(dir, 'provider-models.json');
  const store = new ProviderCatalogStore(catalogPath);
  await Promise.all([
    store.saveProvider('openrouter', openRouterDiscovery.models, 12345),
    store.saveProvider('nvidia', nvidiaDiscovery.models, 67890),
  ]);

  const reloaded = new ProviderCatalogStore(catalogPath);
  await reloaded.load();
  assert.equal(reloaded.connections().openrouter.total, 2);
  assert.equal(reloaded.connections().nvidia.total, 2);
  assert.equal(reloaded.resolve('openrouter:qwen/qwen3-vl-plus').vision, true);
  assert.equal(reloaded.workspaceMap()['meta/llama-3.3-70b-instruct'], 'meta/llama-3.3-70b-instruct');
  assert.equal(reloaded.workspaceMap()['nvidia/nemotron-3.5-lightning-30b-a3b'], 'nvidia/nemotron-3.5-super-vl-120b-a12b');
});

test('retries OpenRouter 429 up to 5 times, honors X-RateLimit-Reset, emits retry status, and classifies rate-limit vs daily quota safely', async () => {
  const tools = [{ type: 'function', function: { name: 'list_directory', description: 'List files', parameters: {} } }];
  let attempts = 0;
  const statuses = [];
  const retrying = new OpenAiProvider(async () => {
    attempts++;
    if (attempts <= 5) {
      return Response.json(
        { error: { code: 429, message: 'Provider returned error', metadata: { raw: 'upstream temporarily rate-limited' } } },
        { status: 429 },
      );
    }
    return new Response(
      'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Recovered after 429' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
      { headers },
    );
  }, 10_000, undefined, { rateLimitBaseMs: 2, transientBaseMs: 2 });

  const chunks = [];
  for await (const delta of retrying.streamTools({
    model: baiduFree,
    messages: [{ role: 'user', content: 'Hi' }],
    apiKey: 'or-test-key',
    signal: new AbortController().signal,
    tools,
    onProgress: (progress) => { if (progress.statusText) statuses.push(progress.statusText); },
  })) {
    chunks.push(delta);
  }
  assert.equal(attempts, 6);
  assert.equal(chunks.join(''), 'Recovered after 429');
  assert.equal(statuses.length, 5);
  assert.match(statuses[0], /OpenRouter rate limit — retrying in \d+s \(attempt 1\/5\)/);

  let resetAttempts = 0;
  const withResetHeader = new OpenAiProvider(async () => {
    resetAttempts++;
    if (resetAttempts === 1) {
      return new Response(JSON.stringify({ error: { message: 'Rate limit exceeded: free-models-per-min' } }), {
        status: 429,
        headers: { 'X-RateLimit-Reset': String(Date.now() + 25) },
      });
    }
    return new Response(
      'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Reset ok' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
      { headers },
    );
  });
  const resetChunks = [];
  for await (const delta of withResetHeader.streamTools({
    model: baiduFree,
    messages: [{ role: 'user', content: 'Hi' }],
    apiKey: 'or-test-key',
    signal: new AbortController().signal,
    tools,
  })) {
    resetChunks.push(delta);
  }
  assert.equal(resetAttempts, 2);
  assert.equal(resetChunks.join(''), 'Reset ok');

  let dailyAttempts = 0;
  const dailyQuota = new OpenAiProvider(async () => {
    dailyAttempts++;
    return Response.json(
      { error: { message: 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 requests.' } },
      { status: 429 },
    );
  }, 10_000, undefined, { rateLimitBaseMs: 5 });
  await assert.rejects(
    dailyQuota.streamTools({
      model: baiduFree,
      messages: [{ role: 'user', content: 'Hi' }],
      apiKey: 'or-test-key',
      signal: new AbortController().signal,
      tools,
    }).next(),
    (err) => err.code === 'provider_quota' && /daily free or credit limit/i.test(err.message),
  );
  assert.equal(dailyAttempts, 1);

  const exhaustedUpstream = new OpenAiProvider(async () => Response.json(
    { error: { message: 'Provider returned error', metadata: { raw: 'upstream temporarily rate-limited secret-token-xyz' } } },
    { status: 429 },
  ), 10_000, undefined, { rateLimitBaseMs: 2 });
  await assert.rejects(
    exhaustedUpstream.streamTools({
      model: baiduFree,
      messages: [{ role: 'user', content: 'Hi' }],
      apiKey: 'or-test-key',
      signal: new AbortController().signal,
      tools,
    }).next(),
    (err) => err.code === 'provider_rate_limit' && /upstream provider hit a temporary rate limit/i.test(err.message) && !err.message.includes('secret-token-xyz'),
  );
});

test('ProviderRegistryStore adds preset/custom HTTPS providers, stores encrypted keys, discovers Gemini/OpenAI models, and routes ChatSession', async (t) => {
  const { ProviderRegistryStore } = require('../dist/backend/providers/registry/provider-registry-store.cjs');
  const { ProviderCatalogStore } = require('../dist/backend/providers/catalog/provider-catalog-store.cjs');
  const { testProviderConnection, isValidModelId } = require('../dist/backend/providers/index.cjs');

  const dir = await mkdtemp(join(tmpdir(), 'ai-bava-dyn-prov-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const prevPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  t.after(() => { if (prevPlatform) Object.defineProperty(process, 'platform', prevPlatform); });

  const encryption = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value) => Buffer.from('enc:' + value, 'utf8'),
    decryptStringAsync: async (buf) => ({ result: buf.toString('utf8').replace(/^enc:/, '') }),
  };

  const registry = new ProviderRegistryStore(join(dir, 'providers.json'));
  await registry.load();
  assert.deepEqual(registry.list().map((p) => p.id), ['nvidia', 'openrouter']);

  await assert.rejects(
    registry.add({ presetId: 'custom', name: 'Bad HTTP', baseUrl: 'http://api.example.com/v1' }),
    /must use HTTPS/,
  );
  await assert.rejects(
    registry.add({ presetId: 'custom', name: 'Local mDNS', baseUrl: 'https://printer.local/v1' }),
    /public HTTPS/,
  );

  const gemini = await registry.add({
    presetId: 'gemini',
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  });
  assert.equal(gemini.id, 'gemini');
  assert.equal(gemini.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
  assert.equal(gemini.endpoint, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  assert.equal(gemini.modelsEndpoint, 'https://generativelanguage.googleapis.com/v1beta/openai/models');

  const customApi = await registry.add({
    presetId: 'custom',
    name: 'OpenAI Mirror',
    baseUrl: 'https://api.example.org/v1/',
  });
  assert.equal(customApi.id, 'openai-mirror');
  assert.equal(customApi.modelsEndpoint, 'https://api.example.org/v1/models');

  const reloadedRegistry = new ProviderRegistryStore(join(dir, 'providers.json'));
  await reloadedRegistry.load();
  assert.deepEqual(reloadedRegistry.list().map((p) => p.id), ['nvidia', 'openrouter', 'gemini', 'openai-mirror']);

  const keys = new ProviderKeyStore(dir, encryption);
  await keys.for('gemini', gemini.name).replace('AIza-test-gemini');
  const statuses = await keys.statuses(reloadedRegistry.list());
  assert.equal(statuses.gemini.saved, true);
  assert.equal(statuses['openai-mirror'].saved, false);
  assert.equal(await keys.read('gemini', gemini.name), 'AIza-test-gemini');

  const discovery = await testProviderConnection(gemini, 'AIza-test-gemini', AbortSignal.timeout(5000), async (url) => {
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/openai/models');
    return Response.json({
      data: [
        { id: 'models/gemini-2.5-flash', display_name: 'Gemini 2.5 Flash' },
        { id: 'models/text-embedding-004' },
      ],
    });
  });
  assert.equal(discovery.total, 1);
  assert.equal(discovery.models[0].id, 'gemini:models/gemini-2.5-flash');
  assert.equal(discovery.models[0].tools, true);
  assert.equal(discovery.models[0].vision, true);
  assert.equal(isValidModelId('gemini:gemini-2.5-flash'), true);
  assert.equal(isValidModelId('openai:gpt-4.1'), true);

  const catalog = new ProviderCatalogStore(join(dir, 'provider-models.json'));
  await catalog.saveProvider('gemini', discovery.models, 12345);
  const reloadedCatalog = new ProviderCatalogStore(join(dir, 'provider-models.json'));
  await reloadedCatalog.load();
  assert.equal(reloadedCatalog.connections(['nvidia', 'openrouter', 'gemini']).gemini.total, 1);

  const seenRequests = [];
  const runtimeProvider = new OpenAiProvider(
    async (url, options) => {
      seenRequests.push({ url, auth: options.headers.Authorization, body: JSON.parse(options.body) });
      return new Response(
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Gemini ok' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
        { headers },
      );
    },
    10_000,
    (id) => reloadedCatalog.resolve(id),
    undefined,
    (id) => reloadedRegistry.get(id),
  );
  const session = new ChatSession(
    runtimeProvider,
    (providerId = 'nvidia') => keys.read(providerId, reloadedRegistry.get(providerId)?.name),
    undefined,
    undefined,
    (id) => reloadedCatalog.resolve(id),
    (id) => reloadedRegistry.get(id),
  );
  const reply = await session.start(
    { id: '22222222-2222-4222-8222-222222222222', content: 'Hello Gemini' },
    { mode: 'ai', model: 'gemini:models/gemini-2.5-flash' },
    () => {},
  );
  assert.equal(reply.status, 'completed');
  assert.equal(reply.answer, 'Gemini ok');
  assert.equal(seenRequests[0].url, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  assert.equal(seenRequests[0].auth, 'Bearer AIza-test-gemini');
  assert.equal(seenRequests[0].body.model, 'models/gemini-2.5-flash');

  await assert.rejects(reloadedRegistry.remove('nvidia'), /Built-in/);
  await keys.remove('gemini');
  await reloadedCatalog.removeProvider('gemini');
  await reloadedRegistry.remove('gemini');
  assert.equal(await keys.read('gemini'), null);
  assert.equal(reloadedRegistry.get('gemini'), undefined);
});

test('handles Gemini finish_reason stop on tool_calls, synthesizes missing call IDs, and preserves extra_content across AgentCore turns', async () => {
  const { AgentCore, createInspectionRole } = require('../dist/backend/agent/core/agent-core.cjs');
  const { ToolRegistry } = require('../dist/backend/agent/core/tool-registry.cjs');
  const { ProviderRegistryStore } = require('../dist/backend/providers/registry/provider-registry-store.cjs');
  const dir = await mkdtemp(join(tmpdir(), 'ai-bava-gem-tools-'));
  try {
    const registry = new ProviderRegistryStore(join(dir, 'providers.json'));
    const gemini = await registry.add({ presetId: 'gemini', name: 'Google Gemini' });
    const capturedBodies = [];
    const sse = (events) => new Response(
      events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n',
      { headers },
    );
    const provider = new OpenAiProvider(
      async (_url, options) => {
        const body = JSON.parse(options.body);
        capturedBodies.push(body);
        if (capturedBodies.length === 1) {
          return sse([
            {
              choices: [{
                delta: {
                  tool_calls: [{
                    index: 0,
                    id: '',
                    type: 'function',
                    function: { name: 'list_directory', arguments: '{"path":"."}' },
                    extra_content: { google: { thought_signature: 'sig-turn-1' } },
                  }],
                },
                finish_reason: 'stop',
              }],
            },
          ]);
        }
        return sse([
          { choices: [{ delta: { content: 'Audit complete.' }, finish_reason: 'stop' }] },
        ]);
      },
      10_000,
      undefined,
      undefined,
      (id) => registry.get(id),
    );

    const agent = new AgentCore(provider);
    const answer = await agent.run({
      id: '33333333-3333-4333-8333-333333333333',
      model: 'gemini:models/gemini-2.5-flash',
      prompt: 'Audit project',
      input: { role: 'user', content: 'Audit project' },
      apiKey: 'AIza-test-gemini',
      signal: new AbortController().signal,
      limits: { steps: 6, calls: 6, timeoutMs: 10_000, contextBytes: 120_000, readBytes: 64_000 },
      role: createInspectionRole(),
      workspaceAvailable: true,
      onDelta: () => {},
      onEvent: () => {},
      openTools: async () => {
        const tools = new ToolRegistry();
        tools.register({
          definition: {
            type: 'function',
            function: {
              name: 'list_directory',
              description: 'List files',
              parameters: { type: 'object', properties: { path: { type: 'string' } }, additionalProperties: false },
            },
          },
          execute: async () => ({ paths: ['README.md'] }),
        });
        return { registry: tools, close() {} };
      },
    });

    assert.equal(answer, 'Audit complete.');
    assert.equal(capturedBodies.length, 2);
    const assistantMsg = capturedBodies[1].messages.find((m) => m.role === 'assistant');
    assert.ok(assistantMsg);
    assert.equal(assistantMsg.tool_calls[0].id, 'call_1');
    assert.deepEqual(assistantMsg.tool_calls[0].extra_content, { google: { thought_signature: 'sig-turn-1' } });
    const toolMsg = capturedBodies[1].messages.find((m) => m.role === 'tool');
    assert.equal(toolMsg.tool_call_id, 'call_1');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('serializes registry mutations and drops a late refresh for a removed provider', async (t) => {
  const { ProviderRegistryStore } = require('../dist/backend/providers/registry/provider-registry-store.cjs');
  const { ProviderCatalogStore } = require('../dist/backend/providers/catalog/provider-catalog-store.cjs');
  const dir = await mkdtemp(join(tmpdir(), 'ai-bava-provider-race-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const registryPath = join(dir, 'registry.json');
  const catalogPath = join(dir, 'catalog.json');
  const registry = new ProviderRegistryStore(registryPath);
  const catalog = new ProviderCatalogStore(catalogPath);
  const host = 'https://fixture.example/v1';
  const [first, second] = await Promise.all([
    registry.add({ name: 'Custom API', baseUrl: host }),
    registry.add({ name: 'Custom-API', baseUrl: host }),
  ]);
  assert.notEqual(first.id, second.id);
  const model = { id: first.id + ':fixture', apiModel: 'fixture', provider: first.id, label: 'Fixture', tools: true, vision: false };
  await catalog.saveProvider(first.id, [model]);
  const removed = Promise.all([registry.remove(first.id), catalog.removeProvider(first.id)]);
  await Promise.all([removed, catalog.saveProvider(first.id, [model], Date.now(), () => false),
    registry.add({ name: 'New API', baseUrl: host })]);

  const loadedRegistry = new ProviderRegistryStore(registryPath);
  const loadedCatalog = new ProviderCatalogStore(catalogPath);
  await Promise.all([loadedRegistry.load(), loadedCatalog.load()]);
  assert.deepEqual(loadedRegistry.list().filter((p) => !p.builtin).map((p) => p.name), ['Custom-API', 'New API']);
  assert.equal(loadedCatalog.connections([first.id])[first.id], null);
});

test('rejects incompatible selected OpenRouter and Custom models before fetching credentials', async () => {
  const requested = [];
  for (const [model, provider] of [[baiduFree, 'openrouter'], ['fixture:chat-only', 'fixture']]) {
    const spec = { id: model, apiModel: 'chat-only', provider, label: 'Selected Chat', tools: false, vision: false };
    const session = new ChatSession({}, async (id) => requested.push(id), {
      async run() { assert.fail('Incompatible models must not start an agent'); },
    }, undefined, () => spec);
    const result = await session.start({ id: 'fixture', content: 'Inspect this', inspectWorkspace: true },
      { mode: 'ai', model }, () => {}, { path: 'D:\\fixture', onEvent() {} });
    assert.equal(result.code, 'provider_incompatible_model');
    assert.match(result.message, /Selected Chat.*Choose a model/);
  }
  assert.deepEqual(requested, []);
});

test('applies model output caps and retries no-tool requests before accepting terminal SSE at EOF', async () => {
  let attempts = 0;
  const custom = { id: 'custom-openai', name: 'Custom OpenAI', presetId: 'openai', endpoint: 'https://fixture.example/chat' };
  const spec = { id: custom.id + ':fixture', provider: custom.id, apiModel: 'fixture', tools: true, vision: false,
    contextLength: 4000, maxOutputTokens: 512 };
  const request = { model: spec.id, messages: [{ role: 'user', content: 'Hello' }],
    apiKey: 'custom-key', signal: AbortSignal.timeout(5000) };
  const provider = new OpenAiProvider(async (url, options) => {
    assert.equal(url, custom.endpoint);
    const payload = JSON.parse(options.body);
    assert.equal(payload.max_completion_tokens, 512);
    assert.ok(!Object.hasOwn(payload, 'max_tokens'));
    if (++attempts <= 2) return new Response('', { status: attempts === 1 ? 429 : 503, headers: { 'Retry-After': '0' } });
    return new Response('data: {"choices":[{"delta":{"content":"Recovered"},"finish_reason":"stop"}]}\n', { headers });
  }, undefined, () => spec, undefined, () => custom);
  const streamed = [];
  for await (const chunk of provider.stream(request)) streamed.push(chunk);
  assert.deepEqual(streamed, ['Recovered']);
  assert.equal(attempts, 3);

  let badRequests = 0;
  const bad = new OpenAiProvider(async () => {
    badRequests++;
    return Response.json({ error: { message: 'Invalid parameter max_tokens for custom-key. Authorization: Bearer other-private-value' } }, { status: 400 });
  }, undefined, () => spec, undefined, () => custom);
  await assert.rejects(bad.stream(request).next(), (error) => {
    assert.equal(error.code, 'provider_invalid_request');
    assert.match(error.message, /Invalid parameter max_tokens/);
    assert.doesNotMatch(error.message, /custom-key|other-private-value/);
    return true;
  });
  assert.equal(badRequests, 1);
});

test('resolves active provider and live health status for Settings and Chat picker', async () => {
  const { providerOfModelId, resolveProviderHealth } = await import('../dist/frontend/modules/settings/provider-settings.mjs');
  const sampleState = {
    modelCatalog: [
      { id: nvidiaModelsOrFallback(), provider: 'nvidia' },
      { id: baiduFree, provider: 'openrouter' },
    ],
    providerKeys: {
      nvidia: { saved: true, availability: 'available' },
      openrouter: { saved: false, availability: 'available' },
      custom: { saved: true, availability: 'available' },
    },
    providerConnections: {
      nvidia: { total: 10, freeCount: 10, checkedAt: 1000 },
    },
    providerHealth: {
      custom: { status: 'error', checkedAt: 2000, error: 'Unauthorized' },
    },
  };
  assert.equal(providerOfModelId(baiduFree, sampleState), 'openrouter');
  assert.equal(providerOfModelId('custom:my-model'), 'custom');
  assert.equal(providerOfModelId('meta/llama-3.3-70b-instruct'), 'nvidia');
  assert.deepEqual(resolveProviderHealth(sampleState, 'nvidia'), { status: 'connected', checkedAt: 1000 });
  assert.deepEqual(resolveProviderHealth(sampleState, 'openrouter'), { status: 'idle' });
  assert.deepEqual(resolveProviderHealth(sampleState, 'custom'), { status: 'error', checkedAt: 2000, error: 'Unauthorized' });
  function nvidiaModelsOrFallback() {
    return aiModels[0] ?? 'nvidia/nemotron-3.5-flash';
  }
});

test('cleanModelLabel strips provider and capability suffixes for chat pill and lists', async () => {
  const { cleanModelLabel } = await import('../dist/frontend/modules/settings/provider-settings.mjs');
  assert.equal(cleanModelLabel('Gemini 3.8 Flash (Google Gemini · Tools · Vision)', 'Google Gemini'), 'Gemini 3.8 Flash');
  assert.equal(cleanModelLabel('Nemotron 3.5 Lightning 30B (NVIDIA)', 'NVIDIA'), 'Nemotron 3.5 Lightning 30B');
});

test('OpenAiProvider extracts token usage, cached tokens and cost from usage-only SSE frame and sends include_usage', async () => {
  let seenBody;
  const usages = [];
  const provider = new OpenAiProvider(async (_url, init) => {
    seenBody = JSON.parse(String(init.body));
    return new Response(
      'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Done' }, finish_reason: 'stop' }] }) + '\n\n' +
      'data: ' + JSON.stringify({
        choices: [],
        usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 40 }, cost: 0.00045 },
      }) + '\n\n' +
      'data: [DONE]\n\n',
      { headers },
    );
  });
  const chunks = [];
  for await (const delta of provider.streamTools({
    model: baiduFree,
    messages: [{ role: 'user', content: 'Hi' }],
    apiKey: 'or-test-key',
    signal: new AbortController().signal,
    tools: [],
    onUsage: (u) => usages.push(u),
  })) {
    chunks.push(delta);
  }
  assert.equal(chunks.join(''), 'Done');
  assert.deepEqual(seenBody.stream_options, { include_usage: true });
  assert.deepEqual(usages, [{ inputTokens: 120, outputTokens: 30, totalTokens: 150, cachedTokens: 40, costUsd: 0.00045 }]);
});

test('queryProviderLimits fetches OpenRouter key quotas and marks unsupported providers gracefully', async () => {
  const { queryProviderLimits } = require('../dist/backend/providers/catalog/provider-limits.cjs');

  const nvidiaRes = await queryProviderLimits(
    { id: 'nvidia', name: 'NVIDIA', baseUrl: 'https://integrate.api.nvidia.com/v1' },
    async () => 'nvapi-test',
  );
  assert.equal(nvidiaRes.ok, true);
  assert.equal(nvidiaRes.supported, false);
  assert.match(nvidiaRes.summary, /does not provide/);

  const missingKey = await queryProviderLimits(
    { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
    async () => null,
  );
  assert.equal(missingKey.ok, false);
  assert.equal(missingKey.supported, true);
  assert.match(missingKey.error, /Add an OpenRouter API key/);

  let requestedUrl = '';
  let requestedAuth = '';
  const openrouterRes = await queryProviderLimits(
    { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
    async () => 'sk-or-test',
    async (url, init) => {
      requestedUrl = String(url);
      requestedAuth = init?.headers?.Authorization ?? '';
      return new Response(JSON.stringify({
        data: {
          free_model_daily_requests: { limit: 50, used: 12, remaining: 38 },
          is_free_tier: true,
          usage_daily: 0,
          limit: null,
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  );
  assert.equal(requestedUrl, 'https://openrouter.ai/api/v1/key');
  assert.equal(requestedAuth, 'Bearer sk-or-test');
  assert.equal(openrouterRes.ok, true);
  assert.equal(openrouterRes.supported, true);
  assert.match(openrouterRes.summary, /38 remaining \(12 \/ 50 used\)/);
  assert.equal(openrouterRes.details[0].label, 'Free daily requests');
  assert.equal(openrouterRes.details[1].value, 'Free tier');
});

test('normalizeProviderBaseUrl allows loopback HTTP while blocking public HTTP, .local, credentials, query, and hash', () => {
  const { normalizeProviderBaseUrl, providerPresets } = require('../dist/backend/providers/index.cjs');

  assert.equal(normalizeProviderBaseUrl('http://127.0.0.1:11435/v1'), 'http://127.0.0.1:11435/v1');
  assert.equal(normalizeProviderBaseUrl('http://localhost:11435/v1/'), 'http://localhost:11435/v1');
  assert.equal(normalizeProviderBaseUrl('http://[::1]:11435/v1/chat/completions'), 'http://[::1]:11435/v1');
  assert.equal(normalizeProviderBaseUrl('http://127.0.0.1:11435/v1/models'), 'http://127.0.0.1:11435/v1');
  assert.equal(normalizeProviderBaseUrl('https://api.openai.com/v1/'), 'https://api.openai.com/v1');

  assert.throws(() => normalizeProviderBaseUrl('http://api.example.com/v1'), /must use HTTPS/);
  assert.throws(() => normalizeProviderBaseUrl('http://gateway.local:11435/v1'), /must use HTTPS/);
  assert.throws(() => normalizeProviderBaseUrl('https://gateway.local/v1'), /public HTTPS/);
  assert.throws(() => normalizeProviderBaseUrl('http://user:pass@127.0.0.1:11435/v1'), /without credentials/);
  assert.throws(() => normalizeProviderBaseUrl('http://127.0.0.1:11435/v1?token=1'), /without credentials/);
  assert.throws(() => normalizeProviderBaseUrl('http://127.0.0.1:11435/v1#frag'), /without credentials/);

  const connectorPreset = providerPresets.find((p) => p.id === 'bava-connector');
  assert.ok(connectorPreset);
  assert.equal(connectorPreset.name, 'AI Bava Connector');
  assert.equal(connectorPreset.baseUrl, 'http://127.0.0.1:11435/v1');
  assert.match(connectorPreset.placeholder, /bava_\.\.\./);
});

test('AI Bava Connector preset supports loopback discovery with explicit boolean flags, streaming chat, and tool calling', async (t) => {
  const { ProviderRegistryStore } = require('../dist/backend/providers/registry/provider-registry-store.cjs');
  const { ProviderCatalogStore } = require('../dist/backend/providers/catalog/provider-catalog-store.cjs');
  const { testProviderConnection, isValidModelId } = require('../dist/backend/providers/index.cjs');

  const dir = await mkdtemp(join(tmpdir(), 'ai-bava-connector-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const registry = new ProviderRegistryStore(join(dir, 'providers.json'));
  const connector = await registry.add({ presetId: 'bava-connector' });
  assert.equal(connector.id, 'bava-connector');
  assert.equal(connector.name, 'AI Bava Connector');
  assert.equal(connector.baseUrl, 'http://127.0.0.1:11435/v1');
  assert.equal(connector.modelsEndpoint, 'http://127.0.0.1:11435/v1/models');
  assert.equal(connector.endpoint, 'http://127.0.0.1:11435/v1/chat/completions');

  assert.equal(isValidModelId('bava-connector:bava/coder'), true);
  assert.equal(isValidModelId('bava-connector:openrouter:vendor/model:free'), true);

  let seenModelsAuth = '';
  const discovery = await testProviderConnection(connector, 'bava_test_token_123', AbortSignal.timeout(5000), async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:11435/v1/models');
    seenModelsAuth = init?.headers?.Authorization ?? '';
    return Response.json({
      data: [
        { id: 'bava/coder', free: true, tools: true, vision: true, alias_target: 'openrouter:qwen/qwen3-coder:free' },
        { id: 'bava/fast', free: true, tools: false, vision: false },
        { id: 'openrouter:vendor/model:free', free: false, tools: true, vision: false },
      ],
    });
  });

  assert.equal(seenModelsAuth, 'Bearer bava_test_token_123');
  assert.equal(discovery.total, 3);
  assert.equal(discovery.freeCount, 2);
  assert.equal(discovery.toolCount, 2);

  const coder = discovery.models.find((m) => m.id === 'bava-connector:bava/coder');
  assert.ok(coder && coder.apiModel === 'bava/coder' && coder.free === true && coder.tools === true && coder.vision === true);

  const fast = discovery.models.find((m) => m.id === 'bava-connector:bava/fast');
  assert.ok(fast && fast.free === true && fast.tools === false && fast.vision === false);

  const overrideFree = discovery.models.find((m) => m.id === 'bava-connector:openrouter:vendor/model:free');
  assert.ok(overrideFree && overrideFree.free === false && overrideFree.tools === true && overrideFree.vision === false);

  const catalog = new ProviderCatalogStore(join(dir, 'catalog.json'));
  await catalog.saveProvider('bava-connector', discovery.models, 1000);

  const seenRequests = [];
  const runtimeProvider = new OpenAiProvider(
    async (url, options) => {
      seenRequests.push({ url, auth: options.headers.Authorization, body: JSON.parse(options.body) });
      if (seenRequests.length === 1) {
        return new Response(
          'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Connector stream ok' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
          { headers },
        );
      }
      return new Response(
        'data: ' + JSON.stringify({
          choices: [{
            delta: { tool_calls: [{ index: 0, id: 'call_bava_1', type: 'function', function: { name: 'list_directory', arguments: '{"path":"."}' } }] },
            finish_reason: 'tool_calls',
          }],
        }) + '\n\ndata: [DONE]\n\n',
        { headers },
      );
    },
    10_000,
    (id) => catalog.resolve(id),
    undefined,
    (id) => registry.get(id),
  );

  const chunks = [];
  for await (const delta of runtimeProvider.stream({
    model: 'bava-connector:bava/coder',
    messages: [{ role: 'user', content: 'Hello' }],
    apiKey: 'bava_test_token_123',
    signal: new AbortController().signal,
  })) {
    chunks.push(delta);
  }
  assert.equal(chunks.join(''), 'Connector stream ok');
  assert.equal(seenRequests[0].url, 'http://127.0.0.1:11435/v1/chat/completions');
  assert.equal(seenRequests[0].auth, 'Bearer bava_test_token_123');
  assert.equal(seenRequests[0].body.model, 'bava/coder');

  const tools = [{ type: 'function', function: { name: 'list_directory', description: 'List files', parameters: {} } }];
  const gen = runtimeProvider.streamTools({
    model: 'bava-connector:bava/coder',
    messages: [{ role: 'user', content: 'List files' }],
    apiKey: 'bava_test_token_123',
    signal: new AbortController().signal,
    tools,
  });
  let toolCalls = [];
  while (true) {
    const next = await gen.next();
    if (next.done) { toolCalls = next.value; break; }
  }
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].function.name, 'list_directory');
  assert.equal(seenRequests[1].body.model, 'bava/coder');
});
