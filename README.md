# Live AI Sidebar

Real-time AI commentary for any live audio stream. Runs in your browser. Two AI co-hosts — a fact-checker and a cynic — listen along with you and react in real time.

If you make a podcast, run a livestream, or sit on Zoom calls all day, this turns the audio into something you can actually argue with.

## The 30-second pitch

You open a tab. You paste a YouTube Live URL or click "Capture Tab Audio" to listen to whatever's playing on your machine — a Zoom call, a recorded interview, a podcast you're producing. The audio streams to Deepgram for live transcription, then to Claude with two persona prompts. Within seconds, you start seeing comments float in over the video:

**Gary** (the fact-checker) flags wrong dates, bad statistics, and made-up company history with a source link.

**Rex** (the cynic) pushes back on hype, points out the strongest counter-argument, and refuses to let a sweeping claim go unchallenged.

You can edit both personas in a settings panel without restarting anything. The video pane fills the screen. The commentary overlays it like a producer whispering in your ear.

## What it looks like

- Top: dark purple header, a URL field, a "Capture Tab Audio" button, a status indicator
- Behind: full-screen video (the YouTube/Twitch embed, or a waveform if you're capturing system audio)
- Right side: a translucent white panel that floats over the video, holding the live commentary stream from Gary and Rex
- Click the `›` button to slide the panel away and watch unobstructed; a `‹` button brings it back

## Stack

- **Frontend:** vanilla HTML/JS in one file. No build step.
- **Backend:** Node.js, Express, `ws` (WebSocket).
- **Speech-to-text:** Deepgram Nova-3 streaming. Browser captures tab audio with `getDisplayMedia`, extracts raw 16-bit PCM at the source sample rate, and pipes it through the server to Deepgram.
- **Commentary:** Claude (`claude-opus-4-7` by default) called twice in parallel per cycle, one call per persona, with the system prompts cached for cost.
- **Settings:** persisted to `settings.json` next to the server. Hot-reloaded on every commentary cycle, no restart needed.

## Quick start

You need:

- Node 18 or newer
- An [Anthropic API key](https://console.anthropic.com)
- A [Deepgram API key](https://console.deepgram.com) (free tier covers a lot of testing)

```sh
git clone https://github.com/<your-username>/live-ai-sidebar.git
cd live-ai-sidebar
npm install
cp .env.example .env
# open .env, paste your two API keys
npm start
```

Open [http://localhost:3030](http://localhost:3030) in Chrome.

## Using it

**Option A — capture any tab's audio:** click "Capture Tab Audio." Chrome's picker opens. Pick the tab playing the audio you want to hear (a Zoom call, a YouTube video, a Spotify tab) and **make sure to tick "Share tab audio."** That checkbox is the most common reason it doesn't work the first time.

**Option B — embed a YouTube/Twitch URL:** paste a stream URL, hit "Load video." The video plays in the main pane. Then click "Capture Tab Audio" and pick the tab containing this app to feed the audio through. (Browsers don't let pages read audio from cross-origin iframes; tab capture is the universal escape hatch.)

Within a few seconds you'll see transcript chunks accumulate (server-side, hidden by default). Roughly every 80 unprocessed words, or every 45 seconds with at least 30 words, a commentary cycle fires. Gary and Rex each get the rolling summary plus the recent transcript context (about 1000 words) plus the new chunk, and decide whether to chime in. If they do, you see a card with:

- The persona name and role
- A topic line ("On Y Combinator's batch sizes")
- The exact phrase they're reacting to, in italics
- The 2-3 sentence comment, with source links when Gary has them
- A "Show transcript around this" disclosure that reveals the surrounding ~30 seconds of transcript, with the quoted phrase highlighted

## Settings panel

Click the **Settings** button in the top bar. You can edit:

**Live AI Sidebar:**
- Claude model (default `claude-opus-4-7`; switch to `claude-haiku-4-5` for ~5x cost reduction at the price of slightly weaker responses)
- Trigger thresholds (when commentary fires)
- How much recent context to send the model
- The summarizer system prompt

**Gary — Fact-Checker:**
- Display name, role label
- Full system prompt (must keep instructing the model to return JSON with `quote`, `topic`, and `comment` fields)

**Rex — Cynic:**
- Same fields as Gary

Save writes to `settings.json` and applies on the next commentary cycle. Reset wipes the file and restores defaults.

## How it actually works

```
Browser                      Server                      External APIs
-------                      ------                      -------------
getDisplayMedia()
  |
  v
AudioContext + ScriptProcessor
extracts Float32 samples
  |
  v
floatTo16BitPCM() -- ws.send(buffer) --> WebSocket -------> Deepgram (live transcribe)
                                            |
                                            | transcript_chunk events
                                            v
                                      transcriptBuffer + recentTranscript
                                            |
                                            | every 80 words or 45s
                                            v
                                      runPersona(gary) ---> Claude API
                                      runPersona(rex)  ---> Claude API
                                            |
                                            | comment {persona, topic, quote, body}
                                            v
                            ws.send -----> browser overlay
                                            |
                                            | every 3 cycles
                                            v
                                      updateSummary() -----> Claude API
```

Three buffers per session:
- `transcriptBuffer` — finalized text since the last commentary cycle. Reset on each fire.
- `recentTranscript` — sliding ~1000 word window (configurable). Sent as context.
- `rollingSummary` — short summary updated every few cycles. Caps long-running context cheaply.

## Files

- `server.js` — Express + WebSocket + Deepgram bridge + Claude calls + settings API
- `public/index.html` — single-file frontend (HTML, CSS, JS)
- `settings.json` — generated when you save settings (gitignored)
- `.env` — your API keys (gitignored)

## What I'd build next

- AudioWorklet instead of `ScriptProcessor` (deprecated). The current path works in every Chromium browser, but AudioWorklet is the modern API.
- Streaming the persona responses token-by-token so they appear faster.
- Per-persona model selection (run Gary on Opus for accuracy, Rex on Haiku for snappier counter-takes).
- A "rebuttal" mode where the personas can reference and disagree with each other's earlier comments.
- An export button that turns the session into a clip-ready transcript with annotated commentary.

## License

MIT.
