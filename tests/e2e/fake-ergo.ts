/**
 * A local stand-in for Amazon Ergo, so that the end-to-end tests never reach
 * the real model. It serves the same OpenAI-compatible Chat Completions route
 * as Amazon Bedrock and answers by quoting the sentence of the passages it was
 * sent that shares the most words with the question, citing its passage.
 *
 * POST /__mode with {"mode": "answer" | "refuse" | "fail"} changes how it
 * replies, and GET /__prompts lists the prompts it has been sent.
 */
import http from 'node:http';

const PORT = Number(process.env.FAKE_ERGO_PORT ?? 4174);
const API_KEY = 'e2e-ergo-key';
const MODES = ['answer', 'refuse', 'fail'];
const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

let mode = 'answer';
const prompts: string[] = [];

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
}

/** Quotes the best-matching sentence of the passages, or refuses as Ergo is told to. */
function answer(prompt: string): string {
  const [passages, question = ''] = prompt.split('\n\nQuestion: ');
  const asked = words(question);
  let best = { overlap: 0, reply: 'NOT_IN_DOCUMENTS' };
  for (const block of passages.split('\n\n').slice(1)) {
    const match = /^\[(\d+)\] (.+) \([a-z]+\)\n(.+)$/s.exec(block);
    if (!match) {
      continue;
    }
    const [, number, title, text] = match;
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      const overlap = [...words(sentence)].filter((word) => asked.has(word)).length;
      if (overlap > best.overlap) {
        best = { overlap, reply: `${title} says that ${sentence.replace(/[.!?]+$/, '')} [${number}].` };
      }
    }
  }
  return best.reply;
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') {
      send(res, 200, { status: 'ok' });
    } else if (req.method === 'GET' && req.url === '/__prompts') {
      send(res, 200, { prompts });
    } else if (req.method === 'POST' && req.url === '/__mode') {
      const next = (await readJson(req)).mode;
      if (typeof next !== 'string' || !MODES.includes(next)) {
        send(res, 400, { error: 'Unknown mode' });
        return;
      }
      mode = next;
      send(res, 200, { mode });
    } else if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      if (req.headers.authorization !== `Bearer ${API_KEY}`) {
        send(res, 401, { error: { message: 'Invalid API key' } });
        return;
      }
      const body = await readJson(req);
      const [system, user] = (body.messages ?? []) as Array<{ role?: string; content?: unknown }>;
      if (
        typeof body.model !== 'string' ||
        system?.role !== 'system' ||
        user?.role !== 'user' ||
        typeof user.content !== 'string' ||
        !Number.isInteger(body.max_completion_tokens) ||
        !REASONING_EFFORTS.includes(body.reasoning_effort as string)
      ) {
        send(res, 400, { error: { message: 'Malformed request' } });
        return;
      }
      prompts.push(user.content);
      if (mode === 'fail') {
        send(res, 503, { error: { message: 'The stand-in is unavailable' } });
        return;
      }
      send(res, 200, {
        id: `chatcmpl-${prompts.length}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: body.model,
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content: mode === 'refuse' ? 'NOT_IN_DOCUMENTS' : answer(user.content) },
          },
        ],
      });
    } else {
      send(res, 404, { error: 'Not found' });
    }
  } catch {
    send(res, 400, { error: { message: 'Unreadable request' } });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  process.stdout.write(`Amazon Ergo stand-in listening on http://127.0.0.1:${PORT}\n`);
});
