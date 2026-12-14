# Homework Hotline

A voice tutor for children's maths word problems, built for the
**Twilio Voice AI Hackathon (Track 1)**.

A parent or child calls a Twilio number (or opens the web demo) and reads a
maths word problem aloud — in **Bahasa Indonesia** or **English**. The tutor
guides the child step by step: it asks one guiding question at a time and lets
the child try first, instead of blurting out the final answer. When the
session ends, a short summary of the steps and answer is sent by **SMS** to
the caller.

One `server.js`, Node.js standard library only — no `npm install`.

## How it works

The live call path uses **Twilio Conversation Relay**:

| Endpoint | Purpose |
|---|---|
| `GET /health` | liveness check → `ok` |
| `POST /voice-relay` | inbound-call webhook → ConversationRelay TwiML (Deepgram `nova-3-general` transcription, `id-ID` / `en-US`) |
| `WS /relay` | Conversation Relay websocket: tutor turns, streamed sentence by sentence to TTS |
| `POST /voice` + `POST /gather` | fallback TwiML `<Gather>` + `<Say>` path with the same tutor logic |
| `GET /demo`, `GET /token` | browser softphone demo (key-protected), Twilio Voice JS SDK |
| `POST /call-status` | call status callback; sends the SMS summary once |

Details that matter for a child caller:

- **Voices:** Indonesian `id-ID-Standard-A` (Google), English Polly `Joanna`
  (Amazon) — calm, even tempo.
- **Fast first response, patient silence:** LLM replies stream sentence by
  sentence to TTS with a short filler if the model is slow, but the silence
  timer only starts after the tutor finishes speaking and then waits
  ~30 seconds per reminder, so a child who is thinking is never rushed or
  cut off.
- **No repetition:** the tutor never rereads the problem back or repeats its
  own question; if the child has not answered, it rephrases shorter.
- **Interruptible:** the caller can barge in mid-sentence; the rest of that
  tutor turn is cancelled.
- **Honest SMS summary:** steps are only operations actually completed,
  answers only from a proven final step. If the session ends early, the SMS
  says so instead of inventing an answer. Two problems in one call are
  summarised separately.
- **Signature validation:** `X-Twilio-Signature` is checked on webhooks and
  the relay websocket when `TWILIO_AUTH_TOKEN` is set.

## Configuration

Copy `.env.example` values into your environment. Never commit real secrets.

| Env | Required | Notes |
|---|---|---|
| `PORT` | no | default `8792` |
| `HOST` | no | bind address |
| `PUBLIC_BASE_URL` | yes (prod) | public URL of this server, exactly as configured in Twilio |
| `TWILIO_ACCOUNT_SID` | yes (SMS) | Twilio Console |
| `TWILIO_AUTH_TOKEN` | yes (SMS + signatures) | Twilio Console |
| `TWILIO_FROM_NUMBER` | yes (SMS) | your Twilio number, `+1...` format |
| `TWILIO_API_KEY_SID` / `TWILIO_API_KEY_SECRET` | web demo | for minting Voice access tokens |
| `TWILIO_TWIML_APP_SID` | web demo | TwiML App pointing at `/voice-relay` |
| `WEB_DEMO_KEY` | web demo | access key for `/demo` and `/token` |
| `LLM_BASE_URL` | no | OpenAI-compatible endpoint |
| `LLM_API_KEY` | yes (prod) | LLM API key |
| `LLM_MODEL` | no | model name |
| `LLM_MOCK=1` | no | fixed tutor replies, local testing without an LLM |
| `SKIP_SIGNATURE=1` | no | local testing only — never in production |

## Run locally

```bash
LLM_MOCK=1 SKIP_SIGNATURE=1 node server.js
curl http://127.0.0.1:8792/health
```

Then point a Twilio number's voice webhook at `POST /voice-relay` on your
public URL (e.g. via a tunnel) and call it.

## License

MIT — see `LICENSE`.
