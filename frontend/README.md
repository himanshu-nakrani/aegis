# Aegis frontend

Next.js 14 (App Router) workbench for the Aegis backend: the React Flow canvas, run/observability surfaces, prompts, playground, knowledge libraries, and hosted chat — plus the public `/welcome` landing page.

## Develop

```bash
cp .env.local.example .env.local   # set NEXT_PUBLIC_API_URL=http://localhost:8000
npm install
npm run dev                      # http://localhost:3000
```

Requires the backend running (`../backend`, default `http://127.0.0.1:8000`).

## Gate

```bash
npm run typecheck   # tsc --noEmit
npm run lint        # next lint
npm run build
```

Workbench requests use `src/lib/api.ts`; TanStack Query cache keys live in `src/lib/query-keys.ts`. SSE goes through Next.js handlers under `src/app/api/*/stream/`, and hosted chat uses the handlers under `src/app/api/chat/`.

The standalone browser checks in `tests/*.mjs` use Playwright and are not npm scripts or part of the frontend CI job. Follow the setup at the top of the check you want to run.
