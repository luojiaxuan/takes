# takes

A static page for recording short speech takes in the browser. Each take is checked on the spot,
and the next one opens only after it passes: speech detection with Silero VAD and transcription
with Whisper, both run in the browser through transformers.js, then a comparison with the line the
take should contain. Passed takes are uploaded as 16-bit WAV with a JSON record of the checks.

What to record comes in an encrypted package under `p/`, opened with the key in the link's
fragment, so the page holds no session content itself.

`pairs.html` is a second page for paired reading: one public link hands each person a free group of
cards from the receiver, and every card is recorded, played back and uploaded, with no automatic
checks. The introduction, the consent text and the cards come from the package, built by
`code/recorder/build_public.py` in the formal-asr-bench repository.

`rate.html` is a listening questionnaire: one public link hands each person a free task from the
receiver, plays its clips and uploads the answers. The questions, the tasks and the clips come
encrypted, one file per clip in `p/<package>/`. A link that ends in `.test` opens any task and keeps
its answers apart.
