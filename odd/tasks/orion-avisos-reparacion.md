# Orion identity and reliable pending notices
Repair catalog identity conflicts and pending-arrival notices, validate safely against a real database copy on the test VPS, and deliver through an approved PR with CI.
Forecast: five reviewable work units, above 400 authored changed lines. Delivery strategy: feature-branch chain selected by the user; PR 1 covers Orion capture conflicts and PR 2 covers reliable notices.

## Specs
1. S1 — “entonces is es una falla y podemos reparar en donde revienta y por que”
2. S2 — “Creador y supervisores”
3. S3 — “Código + prueba en VPS de pruebas”
4. S4 — “PR con CI y merge (recomendado)”
5. S5 — “pero que solucione trodo ya que sabes la falla qu7e no reviente haz todo el flujo correcto ci/cd”

## Tasks
- [x] T1 — S1, S5 — Prevent new Orion identity conflicts during pending capture; add behavior-first regression coverage. Route: delegated writer (parallel independent unit). Commit: `7d65908b`.
- [x] T2 — S2, S5 — Generate and expose reliable availability/warehouse notices for the creator and supervisors; preserve existing authorization boundaries. Route: delegated writer (parallel independent unit). Commits: `a60b2023`, `adde80fb`.
- [ ] T3 — S1, S3, S5 — Harden the audited catalog repair workflow, prechecks, dry-run/apply guards, and rollback documentation for a real database copy. Route: delegated writer after T1 seam because it shares Orion identity invariants. Blocked: writer quota unavailable; no repair-tool edits were made.
- [ ] T4 — S3, S4, S5 — Add CI/CD verification and a bounded test-VPS validation procedure without applying changes to production. Route: inline after implementation seams. Commit: pending.
- [ ] T5 — S1-S5 — Run full verification, independent high-risk verification, native assessment/review when due, create/approve the issue, open the PR, observe CI, and merge only after checks pass. Route: parent. Commit: pending.

## Log
L1 — “ayudame a arreglar este error o que comando ejecuto para mirar donde esata la falla mira y lee el video de la reunion la transcricpiuon y los videos /home/sebastian/Documentos/DEV/DROGUERIA ESPECIFICA/DOCUMENTOS/MEJORAS (NOVIEMBRE)/30-11-2026/1.jpeg
/home/sebastian/Documentos/DEV/DROGUERIA ESPECIFICA/DOCUMENTOS/MEJORAS (NOVIEMBRE)/30-11-2026/2.jpeg
/home/sebastian/Documentos/DEV/DROGUERIA ESPECIFICA/DOCUMENTOS/MEJORAS (NOVIEMBRE)/30-11-2026/3.jpeg
/home/sebastian/Documentos/DEV/DROGUERIA ESPECIFICA/DOCUMENTOS/MEJORAS (NOVIEMBRE)/30-11-2026/4.jpeg
/home/sebastian/Documentos/DEV/DROGUERIA ESPECIFICA/DOCUMENTOS/MEJORAS (NOVIEMBRE)/30-11-2026/5.jpeg
/home/sebastian/Documentos/DEV/DROGUERIA ESPECIFICA/DOCUMENTOS/MEJORAS (NOVIEMBRE)/30-11-2026/6.jpeg
/home/sebastian/Documentos/DEV/DROGUERIA ESPECIFICA/DOCUMENTOS/MEJORAS (NOVIEMBRE)/30-11-2026/Fallas Drogueria Especifica (30-11-2026).md”
L2 — Production evidence: 73 normalized Orion identity conflict groups, 185 affected products, 204 noncanonical codes; repeated `ORION_CONFLICT` failures with `transaction:not_started`; ready-at-creation pendings lack availability events; `pending.arrival.warehouse` is not surfaced; current notice visibility is creator-scoped.
L3 — User decisions: “Creador y supervisores”; “Código + prueba en VPS de pruebas”; “PR con CI y merge (recomendado)”.
L4 — “haz el merger main yo pruebo con la bd de el app real en el vps de pruebas y ya definimos”
L5 — “pero que solucione trodo ya que sabes la falla qu7e no reviente haz todo el flujo correcto ci/cd”
L6 — Approved issues: #348 (Orion identity conflicts) and #349 (reliable arrival notices). User selected `feature-branch-chain` for delivery.
L7 — Verification: 3,237 unit tests, typecheck and focused lint passed; isolated PostgreSQL notice integration passed 16/16. Native assessment was unavailable because the package-local binary is missing. Both independent verifier attempts were unavailable due quota and were not retried.
