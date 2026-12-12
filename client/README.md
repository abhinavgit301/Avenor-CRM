# AVENOR frontend

React and Vite frontend for AVENOR Workshop CRM. See the [project README](../README.md) for the application workflows, access limitations, backend setup, and release guidance.

## Local development

From this directory, install dependencies and copy `.env.example` to `.env`. Set `VITE_API_BASE_URL` to the local API, for example `http://localhost:4000/api/v1`, then start the separately configured backend and run:

```powershell
npm install
npm run dev
```

Vite prints the local frontend URL. Client environment variables are included at build time; rebuild after changing them.

## Checks

```powershell
npm run lint
npm run build
```

Use `npm run preview` to preview a local production build. Do not use production credentials or data for local development and tests.
