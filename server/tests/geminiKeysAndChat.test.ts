import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  generateWithGemini,
  setGeminiExecutorForTest,
  setGroqExecutorForTest,
} from '../src/ai/geminiClient.js';
import { createApp } from '../src/app.js';
import {
  env,
  parseEnvApiKeys,
  parseEnvGroqKeys,
} from '../src/config/env.js';
import { setDbExecutorForTest } from '../src/db/connection.js';
import {
  addAiKey,
  addGeminiKey,
  decryptApiKey,
  getGeminiKeyById,
  listGeminiKeys,
  removeGeminiKey,
  sanitizeErrorMessage,
  selectCandidateGeminiKeys,
} from '../src/db/geminiKeyRepo.js';
import { setStorageForTest } from '../src/storage/cloudinaryStorage.js';
import { InMemoryPgExecutor, InMemoryStorageBackend } from './testDoubles.js';

const db = new InMemoryPgExecutor();
const storage = new InMemoryStorageBackend();

env.geminiApiKey = '';
env.geminiApiKeys = [];
env.groqApiKeys = [];
env.geminiKeyEncryptionSecret = 'test-encryption-secret-32-chars-minimum';
env.nodeEnv = 'test';

setDbExecutorForTest(db);
setStorageForTest(storage);

const app = createApp();
const server = app.listen(0);
const port = (server.address() as AddressInfo).port;
const baseUrl = `http://127.0.0.1:${port}`;

test.after(() => {
  setGeminiExecutorForTest(null);
  setGroqExecutorForTest(null);
  server.closeAllConnections?.();
  server.close();
  setDbExecutorForTest(null);
  setStorageForTest(null);
});

test('API keys are encrypted at rest, masked in views, deduplicated, and redacted in errors', async () => {
  const rawKey = 'AIzaSyTestSecretKeyValue1234567890';
  const created = await addGeminiKey({ apiKey: rawKey, label: 'Primary' });

  assert.equal(created.masked_key, 'AIza••••7890');
  assert.equal('api_key_encrypted' in created, false);

  const stored = await getGeminiKeyById(created.id);
  assert.ok(stored);
  assert.notEqual(stored.api_key_encrypted, rawKey);
  assert.equal(decryptApiKey(stored.api_key_encrypted), rawKey);

  await assert.rejects(() => addGeminiKey({ apiKey: rawKey, label: 'Dup' }));

  const redacted = sanitizeErrorMessage(
    `Failed using ${rawKey} and AQ.Abcdefghijklmnopqrstuvwxyz123456 on endpoint`,
    rawKey
  );
  assert.doesNotMatch(redacted, /AIzaSy/);
  assert.doesNotMatch(redacted, /AQ\.Abcdef/);

  const jsonRedacted = sanitizeErrorMessage(
    '{"error":{"code":429,"message":"You exceeded your current quota.\\n* Extra details here"}}'
  );
  assert.equal(jsonRedacted, 'You exceeded your current quota.');

  assert.equal(await removeGeminiKey(created.id), true);
});

test('Multi-key quota fallback seamlessly rotates to healthy keys without failing and skips cooldown/invalid keys', async () => {
  const k1Raw = 'AIzaSyKeyOneQuotaHit1111111111111';
  const k2Raw = 'AIzaSyKeyTwoInvalid22222222222222';
  const k3Raw = 'AIzaSyKeyThreeHealthy333333333333';

  const k1 = await addGeminiKey({ apiKey: k1Raw, label: 'Key 1' });
  const k2 = await addGeminiKey({ apiKey: k2Raw, label: 'Key 2' });
  const k3 = await addGeminiKey({ apiKey: k3Raw, label: 'Key 3' });

  const calls: string[] = [];
  setGeminiExecutorForTest(async ({ apiKey, model }) => {
    calls.push(apiKey);
    assert.equal(model, 'gemini-3.5-flash');
    if (apiKey === k1Raw) {
      throw new Error('429 RESOURCE_EXHAUSTED: Quota exceeded');
    }
    if (apiKey === k2Raw) {
      throw new Error('400 API_KEY_INVALID: API key not valid');
    }
    return 'Lesson content succeeded from fallback key';
  });

  const result1 = await generateWithGemini({
    systemInstruction: 'sys',
    prompt: 'hello',
  });
  assert.equal(result1, 'Lesson content succeeded from fallback key');
  assert.deepEqual(calls, [k1Raw, k2Raw, k3Raw]);

  const updated = await listGeminiKeys();
  const s1 = updated.find((k) => k.id === k1.id)!;
  const s2 = updated.find((k) => k.id === k2.id)!;
  const s3 = updated.find((k) => k.id === k3.id)!;
  assert.equal(s1.status, 'rate_limited');
  assert.ok(s1.cooldown_until);
  assert.equal(s2.status, 'invalid');
  assert.equal(s3.status, 'active');
  assert.equal(s3.total_requests, 1);

  calls.length = 0;
  const { candidates } = await selectCandidateGeminiKeys();
  assert.deepEqual(
    candidates.map((c) => c.id),
    [k3.id]
  );

  const result2 = await generateWithGemini({
    systemInstruction: 'sys',
    prompt: 'second',
  });
  assert.equal(result2, 'Lesson content succeeded from fallback key');
  assert.deepEqual(calls, [k3Raw]);

  await removeGeminiKey(k1.id);
  await removeGeminiKey(k2.id);
  await removeGeminiKey(k3.id);
});

test('HTTP /api/gemini-keys and /api/ai/chat endpoints validate, mask, and remove keys cleanly', async () => {
  const kA = await addGeminiKey({
    apiKey: 'AIzaSyChatEndpointKeyAAAA111111111',
    label: 'Chat Key A',
  });

  const listRes = await fetch(`${baseUrl}/api/gemini-keys`);
  assert.equal(listRes.status, 200);
  const listJson = (await listRes.json()) as {
    keys: Array<Record<string, unknown>>;
    model: string;
  };
  assert.equal(listJson.model, 'gemini-3.5-flash');
  assert.equal(listJson.keys.length, 1);
  assert.equal('api_key_encrypted' in listJson.keys[0], false);
  assert.equal(JSON.stringify(listJson).includes('AAAA111111111'), false);

  const badChat = await fetch(`${baseUrl}/api/ai/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '   ' }),
  });
  assert.equal(badChat.status, 400);

  setGeminiExecutorForTest(async ({ options }) => {
    assert.match(options.prompt, /How many days\?/);
    return 'Here is your 7-day study pacing suggestion.';
  });

  const chatRes = await fetch(`${baseUrl}/api/ai/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'How many days?', history: [] }),
  });
  assert.equal(chatRes.status, 200);
  const chatJson = (await chatRes.json()) as { reply: string };
  assert.match(chatJson.reply, /7-day study pacing/);

  const delRes = await fetch(`${baseUrl}/api/gemini-keys/${kA.id}`, {
    method: 'DELETE',
  });
  assert.equal(delRes.status, 200);
  assert.equal((await listGeminiKeys()).length, 0);
});

test('parseEnvApiKeys collects GEMINI_API_KEY, GEMINI_API_KEY_1..N, and GEMINI_API_KEYS in numeric order', () => {
  const parsed = parseEnvApiKeys({
    GEMINI_API_KEY: 'key-primary',
    GEMINI_API_KEY_10: 'key-ten',
    GEMINI_API_KEY_2: 'key-two',
    GEMINI_API_KEY_1: 'key-one',
    GEMINI_API_KEYS: 'key-two, key-extra',
    GEMINI_KEY_ENCRYPTION_SECRET: 'must-not-be-treated-as-api-key',
  });

  assert.deepEqual(parsed, [
    'key-primary',
    'key-one',
    'key-two',
    'key-ten',
    'key-extra',
  ]);

  const parsedGroq = parseEnvGroqKeys({
    GROQ_API_KEY: 'gsk_primary',
    GROQ_API_KEY_1: 'gsk_one',
    GROQ_API_KEYS: 'gsk_one, gsk_extra',
  });
  assert.deepEqual(parsedGroq, ['gsk_primary', 'gsk_one', 'gsk_extra']);
});

test('Gemini quota exhaustion automatically rotates Gemini keys then falls back to Groq key rotation with model selection', async () => {
  const g1 = await addAiKey({
    provider: 'gemini',
    apiKey: 'AIzaSyGeminiExhaustedKey111111111',
    label: 'Gemini 1',
  });
  const q1 = await addAiKey({
    provider: 'groq',
    apiKey: 'gsk_GroqExhaustedKeyOne11111111111',
    label: 'Groq 1',
  });
  const q2 = await addAiKey({
    provider: 'groq',
    apiKey: 'gsk_GroqHealthyKeyTwo2222222222222',
    label: 'Groq 2',
  });

  // Switch Groq model via HTTP endpoint and verify key masking/redaction
  const settingsRes = await fetch(`${baseUrl}/api/ai-keys/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ groqModel: 'openai/gpt-oss-120b' }),
  });
  assert.equal(settingsRes.status, 200);
  const settingsJson = (await settingsRes.json()) as { groqModel: string };
  assert.equal(settingsJson.groqModel, 'openai/gpt-oss-120b');

  const redactedGroq = sanitizeErrorMessage(
    'Failed gsk_GroqHealthyKeyTwo2222222222222 with Bearer gsk_AnotherSecretToken12345'
  );
  assert.doesNotMatch(redactedGroq, /gsk_/);

  const trace: string[] = [];
  setGeminiExecutorForTest(async ({ apiKey }) => {
    trace.push(`gemini:${apiKey.slice(-4)}`);
    throw new Error('429 RESOURCE_EXHAUSTED: Gemini quota exhausted');
  });
  setGroqExecutorForTest(async ({ apiKey, model }) => {
    trace.push(`groq:${apiKey.slice(-4)}:${model}`);
    if (apiKey.includes('ExhaustedKeyOne')) {
      throw new Error('Groq HTTP 429: rate_limit_exceeded TPM exceeded');
    }
    return 'Generated via Groq fallback key 2';
  });

  try {
    const output = await generateWithGemini({
      systemInstruction: 'sys',
      prompt: 'Explain flexbox',
    });
    assert.equal(output, 'Generated via Groq fallback key 2');
    assert.deepEqual(trace, [
      'gemini:1111',
      'groq:1111:openai/gpt-oss-120b',
      'groq:2222:openai/gpt-oss-120b',
    ]);

    const listRes = await fetch(`${baseUrl}/api/ai-keys`);
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      groqModel: string;
      keys: Array<{ id: string; provider: string; status: string }>;
    };
    assert.equal(listJson.groqModel, 'openai/gpt-oss-120b');
    assert.equal(
      listJson.keys.find((k) => k.id === g1.id)?.status,
      'rate_limited'
    );
    assert.equal(
      listJson.keys.find((k) => k.id === q1.id)?.status,
      'rate_limited'
    );
    assert.equal(
      listJson.keys.find((k) => k.id === q2.id)?.status,
      'active'
    );
  } finally {
    setGeminiExecutorForTest(null);
    setGroqExecutorForTest(null);
    await removeGeminiKey(g1.id);
    await removeGeminiKey(q1.id);
    await removeGeminiKey(q2.id);
  }
});

test('Separate Chat and Concept Generation model settings route independently and short-circuit model 404 errors', async () => {
  const g1 = await addAiKey({
    provider: 'gemini',
    apiKey: 'AIzaSySplitTaskGeminiKey1111111111',
    label: 'Gemini Split 1',
  });
  const g2 = await addAiKey({
    provider: 'gemini',
    apiKey: 'AIzaSySplitTaskGeminiKey2222222222',
    label: 'Gemini Split 2',
  });
  const q1 = await addAiKey({
    provider: 'groq',
    apiKey: 'gsk_SplitTaskGroqKey11111111111111',
    label: 'Groq Split 1',
  });

  // Configure Groq for fast Chat and Gemini 2.5 Flash for Concept Generation
  const patchRes = await fetch(`${baseUrl}/api/ai-keys/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chatProvider: 'groq',
      chatModel: 'openai/gpt-oss-20b',
      generationProvider: 'gemini',
      generationModel: 'gemini-2.5-flash',
    }),
  });
  assert.equal(patchRes.status, 200);
  const patchJson = (await patchRes.json()) as {
    chatSetting: { provider: string; model: string };
    generationSetting: { provider: string; model: string };
  };
  assert.deepEqual(patchJson.chatSetting, {
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
  });
  assert.deepEqual(patchJson.generationSetting, {
    provider: 'gemini',
    model: 'gemini-2.5-flash',
  });

  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = (await healthRes.json()) as {
    chatSetting: { provider: string; model: string };
    generationSetting: { provider: string; model: string };
  };
  assert.deepEqual(healthJson.chatSetting, {
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
  });
  assert.deepEqual(healthJson.generationSetting, {
    provider: 'gemini',
    model: 'gemini-2.5-flash',
  });

  const trace: string[] = [];
  let modelErrorTriggered = false;
  setGeminiExecutorForTest(async ({ model }) => {
    trace.push(`gemini:${model}`);
    if (modelErrorTriggered) {
      throw new Error('404 models/nonexistent is not found for API version v1beta');
    }
    return 'Concept generated via Gemini';
  });
  setGroqExecutorForTest(async ({ model }) => {
    trace.push(`groq:${model}`);
    return 'Fast chat reply via Groq';
  });

  try {
    // 1. Chat goes directly to Groq without calling Gemini first
    const chatRes = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Explain CSS Grid quickly', history: [] }),
    });
    assert.equal(chatRes.status, 200);
    const chatJson = (await chatRes.json()) as {
      reply: string;
      provider: string;
      model: string;
    };
    assert.equal(chatJson.reply, 'Fast chat reply via Groq');
    assert.equal(chatJson.provider, 'groq');
    assert.equal(chatJson.model, 'openai/gpt-oss-20b');
    assert.deepEqual(trace, ['groq:openai/gpt-oss-20b']);

    // 2. Concept generation goes directly to configured Gemini generation model
    trace.length = 0;
    const genOut = await generateWithGemini({
      task: 'generation',
      systemInstruction: 'sys',
      prompt: 'Generate lesson concept',
    });
    assert.equal(genOut, 'Concept generated via Gemini');
    assert.deepEqual(trace, ['gemini:gemini-2.5-flash']);

    // 3. Model 404 short-circuits after 1 key instead of looping through all Gemini keys
    trace.length = 0;
    modelErrorTriggered = true;
    const fallbackOut = await generateWithGemini({
      task: 'generation',
      systemInstruction: 'sys',
      prompt: 'Fallback when model 404s',
    });
    assert.equal(fallbackOut, 'Fast chat reply via Groq');
    assert.deepEqual(trace, ['gemini:gemini-2.5-flash', 'groq:openai/gpt-oss-20b']);
  } finally {
    setGeminiExecutorForTest(null);
    setGroqExecutorForTest(null);
    await removeGeminiKey(g1.id);
    await removeGeminiKey(g2.id);
    await removeGeminiKey(q1.id);
  }
});
