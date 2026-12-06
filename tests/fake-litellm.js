// A stand-in for a LiteLLM proxy, used only by tests. It speaks the OpenAI-compatible
// chat API, checks the key like a real proxy, and answers with the deterministic demo
// adapter. It proves the app's HTTP client, prompts and validation work end to end.
// It says nothing about the quality of a real model.

import http from 'node:http';
import { createDemoAdapter } from '../src/llm/demo-adapter.js';

export async function startFakeLiteLlm({ key = 'sk-test-fake-key-0123456789', model = 'fake-model' } = {}) {
  const adapter = createDemoAdapter();
  const state = {
    down: false, // true = every connection is cut, like a proxy that is not running
    status: null, // e.g. 503 = answer every chat call with that HTTP status
    failTimes: 0, // answer the next N chat calls with HTTP 503, then work again
    override: null, // (payload) => object: reply with this instead (a model that misbehaves)
    fenced: false, // true = wrap the JSON in a ```json fence, like many models do
    requests: [],
    hold: null, // a promise: chat calls wait for it before answering
  };

  const server = http.createServer(async (req, res) => {
    if (state.down) {
      req.socket.destroy();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const reply = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.headers.authorization !== `Bearer ${key}`) return reply(401, { error: { message: 'Authentication Error, invalid key' } });
    if (req.method === 'GET' && req.url === '/v1/models') return reply(200, { data: [{ id: model, object: 'model' }] });
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return reply(404, { error: { message: 'not found' } });

    const request = JSON.parse(body);
    state.requests.push(request);
    if (state.hold) await state.hold;
    if (state.status) return reply(state.status, { error: { message: `simulated HTTP ${state.status}` } });
    if (state.failTimes > 0) {
      state.failTimes--;
      return reply(503, { error: { message: 'simulated brief outage' } });
    }
    if (request.model !== model) return reply(404, { error: { message: `Model ${request.model} not found` } });

    // The task arrives as JSON in the first user message, exactly as the app sends it.
    const payload = JSON.parse(request.messages.find((m) => m.role === 'user').content);
    let json;
    if (state.override) {
      json = state.override(payload);
    } else if (payload.task === 'write_recall_card') {
      json = (await adapter.chatJson({ task: 'generate_card', input: { note_text: payload.note_text, tutorial_title: payload.tutorial_title, topic: payload.topic } })).json;
    } else if (payload.task === 'grade_answer') {
      json = (
        await adapter.chatJson({
          task: 'grade_answer',
          input: { essential_points: payload.essential_points.map((p) => ({ point: p.point })), learner_answer: payload.learner_answer },
        })
      ).json;
    } else {
      return reply(400, { error: { message: 'unknown task' } });
    }
    const content = state.fenced ? `Here you go:\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\`` : JSON.stringify(json);
    return reply(200, { id: 'chatcmpl-test', object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1`,
    key,
    model,
    state,
    env: { VRC_LLM_MODE: 'litellm', LITELLM_BASE_URL: `http://127.0.0.1:${port}/v1`, LITELLM_MODEL: model, LITELLM_API_KEY: key },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
