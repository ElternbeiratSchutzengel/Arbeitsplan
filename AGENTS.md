# AGENTS.md

## Project

Static, German-language volunteer shift planner ("Helferplan") for club festivals.

- `index.html` + `js/app.js`: public helper view (no login).
- `admin.html` + `js/admin.js`: admin UI behind a client-side password gate.

There is no build step, `package.json`, test suite, or CI. The app is vanilla ES modules; `css/styles.css` is hand-written production CSS. The spec references a Tailwind build and `tailwind.config.js`, but neither exists — do not introduce one unless asked. `requirements_document.md` is the binding behavioral spec; `README.md` covers setup, deployment, and admin recovery.

## Run and verify

- `python3 start.py --no-browser` serves the repo at `http://127.0.0.1:8765/index.html`. Omit `--no-browser` to open a browser. Flags: `--port`, `--host`; `HELFERPLAN_PORT` sets the default port.
- Never open the HTML via `file://`; ES modules and `crypto.subtle` are blocked.
- No automated tests. Syntax checks: `python3 -m py_compile start.py` and, only if Node is installed, `node --check js/*.js`. No lint/format/typecheck config exists; don't invent npm tooling.
- Use the manual checklist under "Tests und Qualitätssicherung" in `README.md` for behavior changes.

## Production data warning

- `js/firebase-config.js` is checked in with the live Firebase project (`arbeitsplan-5ea86`, RTDB `europe-west1`). Running the app normally reads and writes production data. The API key is public by design; do not move it to env vars or a server.
- For local-only work, temporarily replace the config values with `BITTE_...` placeholders to activate the localStorage demo backend (`helferplan.demo.v1`), then revert. Do not commit placeholder config.
- `firebase emulators:start --only database` validates `database.rules.json` only; the frontend has no emulator wiring (`connectDatabaseEmulator` is absent).

## Architecture and invariants

- `js/firebase.js` wraps the RTDB API and provides a demo backend with the same surface; keep that API stable. Firebase SDK 10.14.1 is dynamically imported from gstatic (network required). PDF libraries are local in `js/vendor/` and exposed as `window.jspdf` globals loaded before `js/admin.js`.
- Shared modules: `js/ui.js` (formatting, colors/icons, modals, toasts, admin session) and `js/validation.js` (German validation messages).
- RTDB top-level paths: `config`, `groups`, `shifts`, `stands`, `demand`, `assignments`, `audit_log`; exactly one event per deployment. Slot indexes are 0-based (`0..demand-1`), demand is 0–20.
- Dense numeric slot keys may come back from RTDB as arrays, not objects. Use `isSlotCollection`/`assignmentSlots` in `js/admin.js` instead of assuming plain objects.
- Helper slot saves must use `runTransaction` with the `expectedName` conflict check in `js/app.js`; do not replace with `set`/`update`.
- Admin cascades are client-side: deleting a stand removes its demand and assignments; deleting a shift removes its demand and assignments; deleting a group clears `groupId` on its stands. Admin mutations write best-effort `audit_log` entries via `writeAudit`, and the helper view logs assignment changes; audit failures must not block the action.
- `database.rules.json` mirrors limits and enums from `js/validation.js` and `COLORS`/`ICON_NAMES` in `js/ui.js`. Adding a field or enum value means updating rules, validation, UI enums, and the spec. Unknown fields are rejected on most paths (`$other`), and complete objects are required: e.g. `shifts` needs `start`/`end` keys (empty strings allowed) and assignments need `createdAt`/`updatedAt`.
- Admin auth is UI-only: `SHA-256(salt + password)` in `config`, session in `sessionStorage` (`helferplan.admin.session`, 30-minute idle timeout). It is not server-side security; do not treat it as such.
- Render user-provided text with `textContent`/`createEl`, never HTML interpolation. Validation rejects control characters and angle brackets.

## Conventions

- German UI copy: informal "du" in the helper view, formal "Sie" in admin; keep the terminology (Stand, Schicht, Platz, Gruppe, Bedarf, Vollzählig).
- Helper filters live in the query string (`stand`, `schicht`, `gruppe` with `ohne`, `offen=1`); admin sections use hash routes (`#uebersicht`, `#bedarf`, `#protokoll`, ...).
- `main` is the GitHub Pages deploy branch (root, `.nojekyll`). Canonical/OG URLs are static in `index.html`. Deploy rules with `firebase deploy --only database`.
- `prototypes/` is visual reference only; don't import from it.
