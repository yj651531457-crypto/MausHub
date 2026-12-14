# MausHub

Independent Multi-Agent Control Center, Isolated Direct-Agent Gateways, and Reliable WeChat Bridge for [OpenMausBot](https://github.com/openmausbot).

MausHub keeps OpenMausBot's native chat UI, group chats, and bot delegation intact while decoupling all external execution, session isolation, task scheduling, WeChat communication, service supervision, and diagnostics into a modular, testable TypeScript + React + .NET WinForms system.

---

## Core Three Invariants

1. **Messages know where they came from and which native session they belong to**: Strict DM, group-mention, and bot-delegation session isolation with generation tracking (`/new` safety) and drift detection.
2. **Tasks pass real completion verification before reporting success**: A 9-state lifecycle (`Queued`, `Running`, `WaitingApproval`, `WaitingExternal`, `Verifying`, `Suspended`, `Completed`, `Failed`, `Cancelled`) with 15s SSE `: heartbeat` keepalives and multi-condition DOM/CDP completion verification—never premature 75s `finish_reason: "stop"`.
3. **Results are persisted independently**: `ResultCenter` stores verified results in SQLite WAL and tracks `omb_origin`, `owner_wechat`, and `attachments` delivery states separately so no communication or archive failure can lose a result.

---

## Architecture

```mermaid
flowchart TB
    OMB[OpenMausBot Desktop]
    WX[Owner WeChat iLink]
    DASH[MausHub React Dashboard :18890]
    TRAY[MausHub .NET WinForms Tray]

    subgraph HUB[MausHub]
        GW[3 Isolated Gateways :18897-18899]
        ROUTER[Context Router & OMB Reader]
        CORE[9-State Machine & Scheduler]
        SESSION[Session Manager]
        RESULT[Result Center]
        BRIDGE[Transactional WeChat Inbox/Outbox]
        SUP[Independent Supervisor :18891]
        DB[(SQLite WAL + Drizzle ORM)]
    end

    subgraph ADAPTERS[Isolated Adapters]
        MUSE[Muse Playwright Adapter]
        YB[Yuanbao Playwright Adapter]
        WB[WorkBuddy CDP Adapter]
    end

    OMB <--> GW
    WX <--> BRIDGE
    GW <--> ROUTER --> CORE
    BRIDGE <--> CORE
    CORE <--> SESSION
    CORE <--> RESULT
    CORE <--> DB
    CORE --> MUSE & YB & WB
    SUP --> HUB
    TRAY <--> SUP
    DASH <--> CORE & SUP
```

---

## Workspace Layout

- `apps/server`: Control API (`:18890`), static Dashboard hosting, and 3 isolated OpenAI-compatible gateways (`maushub-muse :18897`, `maushub-yuanbao :18898`, `maushub-workbuddy :18899`)
- `apps/dashboard`: React 19 + TypeScript + Vite + Ant Design 5 management console (11 views + live SSE)
- `apps/supervisor`: Independent process supervisor (`:18891`) with 8-state health model and busy/upgrade/maintenance restart protection
- `apps/tray`: Native Windows .NET WinForms tray application (`csc.exe` buildable)
- `packages/`: `contracts`, `security` (DPAPI secret store + log redaction), `observability` (Pino + EventBus), `database` (Node 24 `node:sqlite` + Drizzle ORM), `core`, `session-manager`, `context-router`, `scheduler`, `result-delivery`
- `integrations/`: `openmausbot` (read-only SQLite compatibility & context reader + SSE gateway), `wechat` (transactional Inbox/Outbox + iLink client), `wxmemsync`, `feeds`
- `adapters/`: `muse`, `yuanbao`, `workbuddy`, `example` (`SimulatedAgentAdapter`)

---

## Quickstart (Windows / Node.js 24+)

```powershell
# 1. Install dependencies & build all packages + Dashboard
pnpm.cmd install
pnpm.cmd build

# 2. Build native Windows WinForms Tray
powershell.exe -NoProfile -ExecutionPolicy Bypass -File apps\tray\build.ps1

# 3. Run typecheck, full test suite (unit, T01-T24, 1,000-task stress, recovery), and secret scan
pnpm.cmd typecheck
pnpm.cmd test
pnpm.cmd secret-scan

# 4. (Optional) Register Windows autostart tasks (Supervisor, Tray, Daily Backup)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\install-autostart.ps1
```

---

## Configuration & Security

- **Zero secrets in Git**: Runtime data, SQLite databases, logs, browser profiles, `config.json`, and DPAPI-encrypted `secrets.dpapi.json` are stored outside the repository in `%LOCALAPPDATA%\MausHub` (or `MAUSHUB_DATA_DIR`).
- See [`docs/omb-provider-config-sample.json`](docs/omb-provider-config-sample.json) for configuring OpenMausBot `customHeaders` (`{threadId}`, `{botId}`, `{turnId}`, `{providerInstanceId}`).

---

## License

[MIT](LICENSE)
