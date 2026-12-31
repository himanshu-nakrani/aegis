# Contributing to Aegis

Thanks for improving Aegis. Participation in issues, pull requests, discussions,
and the documentation site is covered by the [Code of Conduct](CODE_OF_CONDUCT.md).

## Reporting

- Bugs and ideas: [open an issue](https://github.com/himanshu-nakrani/aegis/issues).
- Security vulnerabilities: open a
  [private security advisory](https://github.com/himanshu-nakrani/aegis/security/advisories/new).
  The runtime threat model is in [SECURITY_MODEL.md](SECURITY_MODEL.md).
- Code of Conduct reports: use that same private form, and start the title
  with `Code of Conduct`. The project does not publish a separate private
  address. The title keeps the report from being handled as a vulnerability.

## Changes

1. Branch from `main`.
2. Prefer a small, reviewable pull request.
3. Describe why the change exists, not only what moved.
4. Commit messages follow the history: `feat(canvas): …`, `fix(ui): …`, `test(mvp2): …`, `docs: …`.

## Checks

Backend, from `backend/` with the virtualenv active:

```bash
python -m app.services.code_runtime --fetch
DATABASE_URL=sqlite:///./test.db GOOGLE_API_KEY=test-key python -m pytest -q
```

Frontend, from `frontend/`:

```bash
npm run typecheck && npm run lint && NEXT_PUBLIC_API_URL=http://localhost:8000 npm run build
```

Schema changes go through Alembic (`backend/alembic/`). The app does not create
tables on startup. Keep new revisions in the existing numbered sequence.

## Node types

A node type is defined in both apps. Update them together:

- Backend: `app/services/node_registry.py`, `node_handlers.py`, `compiler.py`, and `graph_validation.py` when the shape has structural rules.
- Frontend: `src/types/workflow.ts`, `src/lib/node-registry.ts`, and the canvas component in `src/components/canvas/nodes/`.

## Documentation site

The documentation source lives in [`site/`](site/). Page chrome is generated:

```bash
python3 site/render.py
python3 site/render.py --check
```

`netlify.toml` publishes `site/` with no build step. Leave the Netlify base
directory empty so that file is picked up.
