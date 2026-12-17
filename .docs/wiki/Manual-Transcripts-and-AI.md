# Transcripts and AI

FormREC transcribes on your own computer, shows the transcript beside the picture, turns it into captions in any style and language, and makes titles, summaries, chapters, tasks, messages and documents from it. Ask your recordings answers questions from every recording, with timestamps. A language model is optional: without one, FormREC uses local rules that always work.

## Transcripts

Local transcription uses whisper.cpp (about 80 languages). The speech model downloads only when you ask and is checked by SHA-256. FormREC finds `whisper-cli`, `whisper-cpp` or `main` on the PATH, or `FORMREC_WHISPER`.

1. Open a recording; the **Transcript** panel.
2. **Transcribe** (or **Transcribe again** to replace it). Preferences, Transcripts, "Transcribe automatically" does it after every take.
3. The words appear line by line with the time each starts. Click a line to go there; search with the box at the top.
4. Correct a word by editing it in place.

Downloads: Captions (SRT), Captions (VTT) and plain text.

### Captions

In the Transcript panel: the **Captions** switch (or C in the player), the caption style, and the language. Captions show over the picture; drag them to move them. A translation is made from the transcript and kept with the recording. Export can burn captions into the video.

Live captions while you record are in the Studio's Guests and captions tab.

## AI outputs

The **AI** panel in the player has, each with a spark to make it and **Make again**:

- Title, Summary, Chapters (and "Suggest chapters from screen changes" for recordings with little speech), Tasks
- Messages for Slack, Teams, email and Jira, in a tone you pick
- Documents: SOPs, guides, bug reports, pages, meeting notes; Download as Markdown or as an HTML page
- Step pictures ("Take a picture at each step for guides")
- Prompt for agent: a prompt for Claude Code, Codex or Cursor from the recording
- Links to offer: pages and URLs from the recording

**Make all** makes every output at once. Without a language model these come from local templates (no network).

## Ask your recordings

The sidebar's **Ask your recordings**, the player's panel of the same name, or the agent dock's Chat tab. Ask in plain words; the answer cites recordings with timestamps you can click. It answers through your provider when the Assistant is on, through your own agent over MCP, or from local rules on this computer.

## Providers

Preferences, AI:

| Setting | What it does |
| --- | --- |
| Language model provider | OpenCode, OpenCode Go, Anthropic, OpenAI, xAI, Google, OpenRouter, Ollama (any address), LM Studio, or your own OpenAI-compatible provider (a name and an http(s) address) |
| Provider address, Save address | where the provider answers (fixed for the hosted providers) |
| Provider key, Save key, Forget | the key, kept in the system keychain, or in an encrypted file only you can read where there is none; never shown again |
| Model, List models | type it, or pick from the provider's list |
| Assistant | on: Ask answers with the language model. Off (the default for new installs): it answers from your recordings on this computer. A computer that already had an Anthropic key keeps answering with it |
| Search by meaning | an embedding model and server for semantic search; Rebuild index |

Keys saved by versions before v0.15.0 in plain files are sealed and the plain copies removed.

## Voice-over

A natural built-in voice, Kokoro (54 voices, Heart by default), set up once from Preferences, Voice and offline after that.

1. Open the recording's **Voice-over** panel.
2. Each chapter's text becomes a line at the chapter's time. Make, hear and make again one line at a time.
3. Exports and share links mix it in with the recording lowered under it.

Preferences, Avatar sets up the AI avatar and a speech service (an OpenAI-compatible speech endpoint or ElevenLabs) with its key.

## Redaction

The Privacy panel finds secrets in the transcript, captions and AI outputs and removes them; with Tesseract installed it reads frames and suggests blurs. Preferences, Redaction holds the switch for the cover agent walkthroughs draw over secrets on the page.

## On Android

Transcribe runs Whisper on the device (WebGPU when the device has it). The speech model, about 80 MB, is downloaded once from huggingface.co after you agree. See [[Manual-Android-and-Touch]].

## Related

[[User-Manual]] · [[Manual-Player-and-Editing]] · [[Manual-Settings]]
