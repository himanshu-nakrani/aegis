# Contributing to Aegis

Thanks for improving Aegis. Participation in issues, pull requests, discussions,
and the documentation site is covered by the [Code of Conduct](CODE_OF_CONDUCT.md).

## Reporting

- Bugs and ideas: [open an issue](https://github.com/himanshu-nakrani/aegis/issues).
- Code of Conduct reports, and security vulnerabilities: open a
  [private security advisory](https://github.com/himanshu-nakrani/aegis/security/advisories/new).
  That keeps the report off the public tracker. The runtime threat model is in
  [SECURITY_MODEL.md](SECURITY_MODEL.md).

## Changes

1. Branch from `main`.
2. Prefer a small, reviewable pull request.
3. Describe why the change exists, not only what moved.
4. Commit messages follow the history: `feat(canvas): …`, `fix(ui): …`, `test(mvp2): …`, `docs: …`.

## Checks

Backend, from `backend/` with the virtualenv active:

```bash
DATABASE_URL=sqlite:///./test.db GOOGLE_API_KEY=test-key python -m pytest -q
```

Frontend, from `frontend/`:

```bash
npm run typecheck && npm run lint
```

Schema changes go through Alembic (`backend/alembic/`). The app does not create
tables on startup. Keep new revisions in the existing numbered sequence.

## Node types

A node type is defined in both apps. Update them together:

- Backend: `app/services/node_registry.py`, `node_handlers.py`, `compiler.py`, and `graph_validation.py` when the shape has structural rules.
- Frontend: `src/types/workflow.ts`, `src/lib/node-registry.ts`, and the canvas component in `src/components/canvas/nodes/`.

## Documentation site

Public docs live in [`site/`](site/index.html). Page chrome is generated:

```bash
python3 site/render.py
```

`netlify.toml` publishes `site/` with no build step. Leave the Netlify base
directory empty so that file is picked up.
