# HRDB — Frontend

HR contact database for the Mock Placements team: Members track HR outreach, EDs manage their team, Admin oversees everything.

- **Run:** `npm install && npm run dev`, then open http://localhost:5173
- **Stack:** React + TypeScript + Vite, Tailwind CSS, React Router, Recharts. (`papaparse` is still listed in `package.json` but nothing imports it; removing it needs approval.)
- **Status:** runs against the HRDB backend (`backend/`, Fastify + PostgreSQL). In development Vite proxies `/api` and `/auth` to it (`vite.config.ts`); sign-in is Google, the session is an HttpOnly cookie, and changes carry the `X-CSRF-Token` header. Not production-ready: see `db/plans/20261213_stage7_security_hardening.md`.

Docs: [GUIDE.md](GUIDE.md) (how it's built) · [CONTRACT.md](CONTRACT.md) (what the backend must provide) · [LEARNING.md](LEARNING.md)
