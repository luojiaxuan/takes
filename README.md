# takes

A static page for recording short speech takes in the browser. Each take is checked on the spot,
and the next one opens only after it passes: speech detection with Silero VAD and transcription
with Whisper, both run in the browser through transformers.js, then a comparison with the line the
take should contain. Passed takes are uploaded as 16-bit WAV with a JSON record of the checks.

What to record comes in an encrypted package under `p/`, opened with the key in the link's
fragment, so the page holds no session content itself.
