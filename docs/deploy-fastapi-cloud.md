# Deploying the backend to FastAPI Cloud

A push to `main` builds and deploys the backend. FastAPI Cloud does not run
migrations, and the API refuses to start unless the database is at the latest
Alembic revision, so **migrate before the push that needs the migration**.

## First deployment

1. **Root directory.** App → Settings → Build & Deploy → Root Directory:
   `backend`.
   **Python.** Keep `backend/.python-version` set to `3.12`, matching CI and
   the Dockerfile. FastAPI Cloud otherwise selects its latest stable Python;
   the current dependency set resolves with binary wheels on 3.12 but not on
   the builder's newer default.
2. **Database.** Use Postgres 16+ with the `vector` extension available
   (migration 006 runs `CREATE EXTENSION IF NOT EXISTS vector`). SQLite does not
   work here: a new instance starts with an empty file.
3. **Settings.** App → Environment Variables. Mark the ones below as Secret when
   you create them (this cannot be changed later), then choose **Save Only**.

   | Name | Secret | Needed for |
   |------|--------|------------|
   | `DATABASE_URL` | yes | Starting at all |
   | `AUTH_ENABLED` | no | Must be `true` on a public address; the default is open access |
   | `AEGIS_API_KEY` | yes | Signing in once auth is on |
   | `APP_ENCRYPTION_KEY` | yes | Encrypting stored credentials; without it they are saved as plaintext |
   | `CORS_ORIGINS` | no | Letting the frontend's address call the API |
   | `DEPLOYMENT_ENVIRONMENT` | no | `production` blocks runs when a safety judge is unavailable |
   | `GOOGLE_API_KEY` | yes | Gemini, the default model provider (or the key of the provider you use) |

   Leave `MIGRATION_CHECK_ENABLED` and `MIGRATION_CHECK_STRICT` unset.
4. **Instances.** App → Compute → Autoscaling: set the maximum to 1. Runs execute
   inside the API process, and more than one such process is not supported. A
   minimum of 0 also stops schedules and in-progress runs whenever the app is
   idle; keeping one instance on needs a minimum of 1 (Pro plan).
5. **Migrate**, as described below.
6. **Deploy** by merging to `main`. For a settings-only change use
   **Save and Redeploy**, which reuses the last built image and so does not pick
   up new code.
7. **Confirm** as described below, then connect the frontend.

## Running migrations

From a checkout of the commit you are about to deploy, on a trusted machine that
can reach the database. Set `DATABASE_URL` and `APP_ENCRYPTION_KEY` in the shell
to the same values the app uses; do not write them to a file in the repository.

```bash
cd backend
python3.12 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
alembic current        # check that this is the database you expect
alembic upgrade head
alembic current        # should end in "(head)"
```

Run it from one place at a time. Back up a database that already holds data.

The startup check needs an exact match, so between the migration and the end of
the deployment an old instance that restarts will also refuse to start. Deploy
straight after migrating.

## Confirming it works

- The **FastAPI Cloud - aegis** check on the commit is green.
- `curl https://<backend address>/health` returns `"status":"ok"` and
  `"database_ok":true`. HTTP 200 alone is not enough: an unreachable database
  also returns 200, with `"status":"degraded"`.
- `"auth_enabled":true`.

## Connecting the frontend

1. In the frontend's Vercel project, set `NEXT_PUBLIC_API_URL` for Production to
   the backend's `https://` address.
2. Redeploy the frontend. The value is compiled in at build time, so saving it
   changes nothing until a new build. Without it the site calls
   `http://localhost:8000`.
3. Make sure `CORS_ORIGINS` on the backend contains the frontend's exact origin,
   with no trailing slash.

## When a deployment fails

Open the deployment from the check's **Details** link. "Build Failed" is explained
in Build Logs, "Verification Failed" in Runtime Logs.

| Log line | Meaning |
|----------|---------|
| `To use the fastapi command, please install "fastapi[standard]"` | `requirements.txt` lost the `[standard]` extra |
| `Could not find a default file to run` | Root Directory is not `backend` |
| `MigrationsBehindError: Database is not at the latest Alembic revision` | Migrations not run, or `DATABASE_URL` missing (it falls back to an empty SQLite file) |
| `Could not determine Alembic migration state` | The database answered, but reading its revision failed; the traceback follows |

## Known limits

- **Code nodes** need a separately downloaded runtime that the Docker image
  includes and this platform's build does not. They fail with an error here.
