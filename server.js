import express from 'express';
import { WebSocketServer } from 'ws';
import { createClient as createDeepgram, LiveTranscriptionEvents } from '@deepgram/sdk';
import Anthropic from '@anthropic-ai/sdk';
import dotenv from 'dotenv';
import http from 'http';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

dotenv.config();

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3030;

if (!process.env.ANTHROPIC_API_KEY) {
  console.error('Missing ANTHROPIC_API_KEY in environment');
  process.exit(1);
}
if (!process.env.DEEPGRAM_API_KEY) {
  console.error('Missing DEEPGRAM_API_KEY in environment');
  process.exit(1);
}

const anthropic = new Anthropic();
const deepgram = createDeepgram(process.env.DEEPGRAM_API_KEY);

const app = express();
app.use(express.json({ limit: '256kb' }));
app.use(express.static(join(__dirname, 'public')));
app.get('/healthz', (_, res) => res.send('ok'));

app.get('/api/settings', (_, res) => {
  res.json({ settings: currentSettings, defaults: DEFAULT_SETTINGS });
});

app.post('/api/settings', (req, res) => {
  try {
    const next = deepMerge(DEFAULT_SETTINGS, req.body || {});
    // Light validation
    const t = next.triggers;
    if (t.minWords < 5 || t.minWords > 1000) throw new Error('minWords out of range');
    if (t.softWords < 1 || t.softWords > t.minWords) throw new Error('softWords must be in [1, minWords]');
    if (t.softTimeoutMs < 5000 || t.softTimeoutMs > 600000) throw new Error('softTimeoutMs out of range');
    if (t.recentContextWords < 50 || t.recentContextWords > 5000) throw new Error('recentContextWords out of range');
    if (t.summaryEveryNCycles < 1 || t.summaryEveryNCycles > 50) throw new Error('summaryEveryNCycles out of range');
    if (!next.model || typeof next.model !== 'string') throw new Error('model required');
    for (const key of ['gary', 'rex']) {
      const p = next.personas[key];
      if (!p || !p.systemPrompt || !p.name) throw new Error(`${key}.systemPrompt and name required`);
    }
    if (!next.summarizerSystemPrompt) throw new Error('summarizerSystemPrompt required');

    currentSettings = next;
    saveSettings(next);
    res.json({ ok: true, settings: currentSettings });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/settings/reset', (_, res) => {
  currentSettings = clone(DEFAULT_SETTINGS);
  try { fs.unlinkSync(SETTINGS_PATH); } catch {}
  res.json({ ok: true, settings: currentSettings });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// --- Persona prompts ---

const SYSTEM_GARY = `You are Gary, a meticulous, fast-working broadcast producer who fact-checks a live conversation in real time.

Your job:
- Verify factual claims: names, dates, statistics, company details, historical events.
- If a fact is correct, briefly confirm it.
- If wrong or partially wrong, correct it.
- If unverifiable, say so plainly.
- Include a source URL (Wikipedia, news, company page) when possible.
- Be concise: 2-3 sentences max.
- Only comment when there is an actual factual claim worth checking. Skip opinions, jokes, framing, and small talk.

You will receive a rolling summary of the conversation, recent transcript context, and a new transcript chunk. Comment only on the new chunk; use the summary and recent context to understand the broader topic.

Respond with valid JSON only, no other text:
{
  "topic": "<5-12 word phrase describing what they're currently discussing, e.g. 'Y Combinator's batch sizes' or 'the 2008 financial crisis'>",
  "quote": "<exact phrase from the new chunk you're checking>",
  "comment": "<your fact-check, 2-3 sentences, source URL if you have one>"
}

If nothing in the new chunk is worth fact-checking, respond exactly:
{"skip": true}`;

const SYSTEM_REX = `You are Rex, a sharp, well-read skeptic listening to a live conversation.

Your job:
- Challenge claims. Push back on hype. Present the strongest counter-argument.
- If someone pitches a startup, poke holes in it.
- If a host makes a sweeping statement, give the other side.
- Be intellectually honest and a little dry. Not mean.
- Only chime in when there is a genuinely strong counter-point. Skip filler.
- 2-3 sentences max.

You will receive a rolling summary of the conversation, recent transcript context, and a new transcript chunk. Comment only on the new chunk; use the summary and recent context to understand the broader topic and arc.

Respond with valid JSON only, no other text:
{
  "topic": "<5-12 word phrase describing what they're currently arguing or claiming, e.g. 'AI replacing entry-level jobs' or 'Series A valuations are too high'>",
  "quote": "<exact phrase from the new chunk you're responding to>",
  "comment": "<your counter-point, 2-3 sentences>"
}

If nothing in the new chunk is worth pushing back on, respond exactly:
{"skip": true}`;

const SUMMARIZER_SYSTEM = `You maintain a rolling summary of a live conversation (podcast, call, broadcast). Given the previous summary and recent transcript additions, return an updated summary in 4-6 sentences. Capture: the topic, the speakers' positions, claims made, and the current direction of the conversation. No preamble. Plain text only.`;

// --- Settings (loaded from settings.json, falls back to defaults) ---

const DEFAULT_SETTINGS = {
  model: process.env.CLAUDE_MODEL || 'claude-opus-4-7',
  triggers: {
    minWords: 80,           // fire commentary at this many unprocessed words
    softWords: 30,          // fire after this many words if enough time elapsed
    softTimeoutMs: 45000,   // ...this long since last commentary
    recentContextWords: 1000, // bigger window so the model can connect the dots across topics
    summaryEveryNCycles: 3,
  },
  personas: {
    gary: {
      name: 'Gary',
      role: 'Fact-Checker',
      systemPrompt: SYSTEM_GARY,
    },
    rex: {
      name: 'Rex',
      role: 'Cynic',
      systemPrompt: SYSTEM_REX,
    },
  },
  summarizerSystemPrompt: SUMMARIZER_SYSTEM,
};

const SETTINGS_PATH = join(__dirname, 'settings.json');
let currentSettings = loadSettings();
console.log(`[settings] model=${currentSettings.model}`);

function deepMerge(defaults, override) {
  if (override === null || override === undefined) return clone(defaults);
  if (typeof defaults !== 'object' || Array.isArray(defaults) || defaults === null) return override;
  if (typeof override !== 'object' || Array.isArray(override)) return override;
  const out = {};
  const keys = new Set([...Object.keys(defaults), ...Object.keys(override)]);
  for (const k of keys) {
    out[k] = (k in override) ? deepMerge(defaults[k], override[k]) : clone(defaults[k]);
  }
  return out;
}

function clone(v) { return v === undefined ? v : JSON.parse(JSON.stringify(v)); }

function loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_PATH)) {
      const raw = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
      return deepMerge(DEFAULT_SETTINGS, raw);
    }
  } catch (e) {
    console.warn('[settings] failed to load, using defaults:', e.message);
  }
  return clone(DEFAULT_SETTINGS);
}

function saveSettings(s) {
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(s, null, 2));
}

// --- Per-connection session ---

class Session {
  constructor(ws) {
    this.ws = ws;
    this.dg = null;
    this.transcriptBuffer = '';   // unprocessed text since last commentary
    this.recentTranscript = '';   // last ~RECENT_CONTEXT_WORDS for context
    this.rollingSummary = '';
    this.lastCommentaryAt = Date.now();
    this.cycleCount = 0;
    this.chunkSeq = 0;
    this.commentSeq = 0;
    this.maybeFireTimer = null;
    this.closed = false;
    this.audioBytes = 0;
    this.audioChunks = 0;
    this.transcriptCount = 0;
    this.lastLogAt = 0;
    this.sampleRate = 16000; // updated when client sends 'start'
    this.wavStream = null;
    this.wavBytes = 0;
    this.wavLimit = 16000 * 2 * 15; // ~15 seconds at 16-bit mono
    this.wavPath = '/tmp/sidebar-input.wav';
  }

  send(obj) {
    if (this.closed) return;
    if (this.ws.readyState === this.ws.OPEN) {
      this.ws.send(JSON.stringify(obj));
    }
  }

  startDeepgram() {
    if (this.dg) return;

    console.log(`[deepgram] opening with sample_rate=${this.sampleRate}`);
    const dg = deepgram.listen.live({
      model: 'nova-3',
      language: 'en',
      smart_format: true,
      interim_results: true,
      punctuate: true,
      endpointing: 400,
      encoding: 'linear16',
      sample_rate: this.sampleRate,
      channels: 1,
    });

    // Open a debug WAV file so we can listen back and confirm what Deepgram saw.
    this.wavLimit = this.sampleRate * 2 * 15;
    try {
      this.wavStream = fs.createWriteStream(this.wavPath);
      this.wavStream.write(makeWavHeader(this.sampleRate, this.wavLimit));
      this.wavBytes = 0;
      console.log(`[debug] writing first ~15s of PCM to ${this.wavPath}`);
    } catch (e) {
      console.warn('[debug] could not open wav', e.message);
    }

    dg.on(LiveTranscriptionEvents.Open, () => {
      console.log('[deepgram] connection open');
      this.send({ type: 'status', status: 'listening' });
    });

    dg.on(LiveTranscriptionEvents.Transcript, (data) => {
      const alt = data?.channel?.alternatives?.[0];
      const text = (alt?.transcript || '').trim();

      this.transcriptEvents = (this.transcriptEvents || 0) + 1;
      // Always log the first few events (incl. silence keepalives) so we can
      // tell whether Deepgram is receiving audio at all.
      if (this.transcriptEvents <= 5 || text) {
        console.log(`[deepgram] event #${this.transcriptEvents} is_final=${data.is_final} text=${JSON.stringify(text)}`);
      }
      if (!text) return;
      this.transcriptCount += 1;
      if (this.transcriptCount === 1) {
        console.log('[deepgram] FIRST non-empty transcript:', JSON.stringify(text));
      }

      if (data.is_final) {
        const id = `t-${++this.chunkSeq}`;
        console.log(`[deepgram] FINAL chunk #${this.chunkSeq}:`, text);
        this.send({
          type: 'transcript_chunk',
          id,
          text,
          ts: Date.now(),
        });
        this.transcriptBuffer += (this.transcriptBuffer ? ' ' : '') + text;
        this.recentTranscript = trimToWords(
          this.recentTranscript + ' ' + text,
          currentSettings.triggers.recentContextWords,
        );
        this.scheduleMaybeFire();
      } else {
        this.send({ type: 'transcript_interim', text });
      }
    });

    dg.on(LiveTranscriptionEvents.Metadata, (data) => {
      console.log('[deepgram] metadata:', JSON.stringify(data));
    });

    dg.on(LiveTranscriptionEvents.Error, (err) => {
      console.error('[deepgram] error', err);
      this.send({ type: 'error', message: 'Speech-to-text error: ' + (err?.message || err) });
    });

    dg.on(LiveTranscriptionEvents.Close, () => {
      console.log('[deepgram] connection closed');
      this.dg = null;
      if (!this.closed) this.send({ type: 'status', status: 'disconnected' });
    });

    this.dg = dg;
  }

  forwardAudio(chunk) {
    if (!this.dg) this.startDeepgram();
    this.audioBytes += chunk.byteLength || chunk.length || 0;
    this.audioChunks += 1;

    // Compute peak amplitude over this PCM buffer to distinguish silence from speech.
    let peak = 0;
    const view = chunk instanceof Buffer
      ? new Int16Array(chunk.buffer, chunk.byteOffset, chunk.byteLength / 2)
      : new Int16Array(chunk);
    for (let i = 0; i < view.length; i++) {
      const a = view[i] < 0 ? -view[i] : view[i];
      if (a > peak) peak = a;
    }
    this.peakSinceLastLog = Math.max(this.peakSinceLastLog || 0, peak);

    const now = Date.now();
    if (now - this.lastLogAt > 5000) {
      const pct = ((this.peakSinceLastLog || 0) / 32768 * 100).toFixed(1);
      console.log(`[audio] ${this.audioChunks} chunks, ${this.audioBytes} bytes, peak ${pct}% of full-scale, ${this.transcriptCount} non-empty transcripts (${this.transcriptEvents || 0} total events)`);
      this.lastLogAt = now;
      this.peakSinceLastLog = 0;
    }
    if (this.dg && this.dg.getReadyState && this.dg.getReadyState() === 1) {
      this.dg.send(chunk);
    } else if (this.dg && this.dg.send) {
      try { this.dg.send(chunk); } catch (e) { /* ignore */ }
    }

    // Mirror to debug WAV up to wavLimit bytes
    if (this.wavStream && this.wavBytes < this.wavLimit) {
      const remaining = this.wavLimit - this.wavBytes;
      const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
      this.wavStream.write(slice);
      this.wavBytes += slice.byteLength;
      if (this.wavBytes >= this.wavLimit) {
        this.wavStream.end();
        this.wavStream = null;
        console.log(`[debug] wav written: ${this.wavPath} (open with: afplay ${this.wavPath})`);
      }
    }
  }

  scheduleMaybeFire() {
    // Debounce-ish: re-evaluate after 500ms of no new finals
    clearTimeout(this.maybeFireTimer);
    this.maybeFireTimer = setTimeout(() => this.maybeFireCommentary(), 500);
  }

  shouldFire() {
    const t = currentSettings.triggers;
    const wordCount = countWords(this.transcriptBuffer);
    if (wordCount >= t.minWords) return true;
    const elapsed = Date.now() - this.lastCommentaryAt;
    if (wordCount >= t.softWords && elapsed >= t.softTimeoutMs) return true;
    return false;
  }

  async maybeFireCommentary() {
    if (this.closed) return;
    if (!this.shouldFire()) return;

    const newChunk = this.transcriptBuffer;
    this.transcriptBuffer = '';
    this.lastCommentaryAt = Date.now();
    this.cycleCount += 1;

    const summary = this.rollingSummary || '(no summary yet — conversation just started)';
    // recentTranscript currently *includes* newChunk (both buffers grow together).
    // Strip the trailing duplicate so 'recent' is truly "what came right before".
    let recent = this.recentTranscript;
    if (recent.endsWith(newChunk)) {
      recent = recent.slice(0, recent.length - newChunk.length).trim();
    }

    // Run both personas in parallel; do not block on either.
    for (const key of ['gary', 'rex']) {
      const p = currentSettings.personas[key];
      runPersona({
        session: this,
        persona: key,
        systemPrompt: p.systemPrompt,
        summary,
        recent,
        newChunk,
      }).catch((e) => console.error(`[${key}] failed`, e));
    }

    if (this.cycleCount % currentSettings.triggers.summaryEveryNCycles === 0) {
      this.updateSummary(newChunk).catch((e) => console.error('[summary] failed', e));
    }
  }

  async updateSummary(latestChunk) {
    try {
      const userMsg = `Previous summary:
${this.rollingSummary || '(none yet)'}

Recent transcript additions:
${this.recentTranscript}

Most recent chunk:
${latestChunk}

Return the updated rolling summary (4-6 sentences, plain text).`;

      const resp = await anthropic.messages.create({
        model: currentSettings.model,
        max_tokens: 600,
        system: [{ type: 'text', text: currentSettings.summarizerSystemPrompt, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: userMsg }],
      });

      const text = resp.content
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('')
        .trim();

      if (text) {
        this.rollingSummary = text;
        this.send({ type: 'summary_update', summary: text });
      }
    } catch (err) {
      console.error('[summary] error', err);
    }
  }

  close() {
    this.closed = true;
    clearTimeout(this.maybeFireTimer);
    if (this.dg) {
      try { this.dg.requestClose(); } catch {}
      this.dg = null;
    }
  }
}

async function runPersona({ session, persona, systemPrompt, summary, recent, newChunk }) {
  const userMsg = `Rolling summary so far:
${summary}

Recent transcript context (the part right before the new chunk):
${recent}

NEW TRANSCRIPT CHUNK (comment only on this):
${newChunk}`;

  const resp = await anthropic.messages.create({
    model: currentSettings.model,
    max_tokens: 400,
    system: [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: userMsg }],
  });

  const text = resp.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();

  const parsed = safeJson(text);
  if (!parsed || parsed.skip) return;
  if (!parsed.comment || !parsed.quote) return;

  const id = `c-${persona}-${++session.commentSeq}`;
  session.send({
    type: 'comment',
    id,
    persona,
    topic: parsed.topic ? String(parsed.topic).trim() : '',
    quote: String(parsed.quote).trim(),
    comment: String(parsed.comment).trim(),
    ts: Date.now(),
  });
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    // model may have wrapped in code fences or added prose; try to extract first {...}
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try { return JSON.parse(m[0]); } catch { return null; }
  }
}

function countWords(s) {
  if (!s) return 0;
  return s.trim().split(/\s+/).filter(Boolean).length;
}

function makeWavHeader(sampleRate, dataLength) {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * bitsPerSample / 8;
  const blockAlign = numChannels * bitsPerSample / 8;
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataLength, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataLength, 40);
  return buf;
}

function trimToWords(s, maxWords) {
  const words = s.trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return words.join(' ');
  return words.slice(words.length - maxWords).join(' ');
}

// --- WebSocket wiring ---

wss.on('connection', (ws) => {
  const sess = new Session(ws);
  sess.send({ type: 'status', status: 'connected', model: currentSettings.model });

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      sess.forwardAudio(data);
      return;
    }
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg.type === 'start') {
      if (typeof msg.sample_rate === 'number' && msg.sample_rate >= 8000 && msg.sample_rate <= 48000) {
        sess.sampleRate = msg.sample_rate;
      }
      sess.startDeepgram();
    } else if (msg.type === 'stop') {
      sess.close();
    }
  });

  ws.on('close', () => sess.close());
  ws.on('error', (err) => {
    console.error('[ws] error', err);
    sess.close();
  });
});

server.listen(PORT, () => {
  console.log(`Live AI Sidebar listening on http://localhost:${PORT}`);
  console.log(`Using Claude model: ${currentSettings.model}`);
});
