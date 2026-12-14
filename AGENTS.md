# MausHub Orchestrator & Agent Guidelines

## Core Three Invariants
1. **Messages must know where they came from and which native session they belong to** (strict DM / group / delegation binding + generation tracking).
2. **Tasks must pass real completion verification before reporting success** (no premature 75s `finish_reason: "stop"` or `[DONE]`).
3. **Results must be persisted independently so no communication or archive failure can lose them** (`ResultCenter` + dual OMB/WeChat delivery tracking).

## Hard Operational Rules
- **NEVER** modify anything under `D:\OpenMausBot\` or stop/restart running OMB/Hub services (`8797`, `8798`, `8799`, `8800`).
- `D:\OpenMausBot\omb-data\*.db` may ONLY be opened in SQLite read-only mode (`readonly: true` / `mode=ro`).
- **ZERO** plaintext secrets, DBs, logs, attachments, or browser profiles in `D:\MausHub\`. Runtime data lives in `%LOCALAPPDATA%\MausHub` (or `MAUSHUB_DATA_DIR` in tests).
- On Windows PowerShell 5.1, invoke `pnpm.cmd`, `npm.cmd`, `npx.cmd`, or `node` (never `.ps1` shims).

## Subagent Delegation Rules
- Keep context minimal: pass only relevant `@maushub/contracts` types and module specs to subagents.
- Each subagent owns an independent module and returns concise findings, changed files, test results, and risks.
- Core architecture, concurrency, security, and data migration are handled by the Orchestrator.
