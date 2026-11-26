# VerbSpark AI

Dependency-free AI English learning site with an optional OpenAI-backed tutor API.

## Included

- Placement test with level mapping
- Track-based practice for interview, travel, IT, and daily English
- Personalized mini-lessons assembled from tutor memory
- Speaking feedback
- Writing review
- Vocabulary flashcards
- Daily plan with progress saved in `localStorage`
- Built-in account auth with cookie sessions
- Server-side progress sync backed by `data/auth-store.json`
- Local fallback when the server or API key is unavailable

## Run

1. Copy `.env.example` to `.env`
2. Put your `OPENAI_API_KEY` in `.env`
3. Start the local server:

```bash
npm start
```

4. Open `http://localhost:3000`

If you open `index.html` directly, the app still works in local heuristic mode.

## Notes

- The project stays dependency-free: no `npm install` is required.
- Live AI feedback uses `server.js` and the OpenAI Responses API.
- Auth and progress sync only work when the local server is running.
- For the strongest model quality, set `OPENAI_MODEL=gpt-5.4` in `.env`.
