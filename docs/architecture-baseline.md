# MausHub Architecture Baseline (Phase 1)

## Verified OpenMausBot 0.1.206 Facts
- **OpenAI-Compat Runtime Headers (`customHeaders`)**:
  - Supported variables: `{threadId}`, `{botId}`, `{turnId}`, `{providerInstanceId}`.
  - `sendTurn` provides all 4 variables; `generateText` (title/housekeeping helpers) omits `botId` and `turnId`, so header rules must use `required: false`.
- **OMB SQLite Databases (`D:\OpenMausBot\omb-data\`)**:
  - `registry.db`: `threads(thread_id, owner_kind ['bot'|'group'], owner_id, seq, record, ...)`
  - `messages.db`: `messages(thread_id, id, at, role, kind, text, json, search_text)`
  - `runtime.db`: `assignments(id, root_id, parent_id, status, requester_thread_id, requester_run_id, assignee_bot_id, assignee_thread_id, created_at, finished_at, json)`
- **15 Direct Models Across 3 Isolated Platforms**:
  - `maushub-muse` (`127.0.0.1:18897`, 1 model): `muse-ai`
  - `maushub-yuanbao` (`127.0.0.1:18898`, 4 models): `yuanbao-auto`, `yuanbao-fast`, `yuanbao-think`, `yuanbao-expert`
  - `maushub-workbuddy` (`127.0.0.1:18899`, 10 models): `workbuddy-auto`, `wb-hy4-flash`, `wb-hy4`, `wb-deepseek-v4-pro`, `wb-glm-5.4`, `wb-kimi-k3.1-pro`, `wb-minimax-m4`, `workbuddy-fast`, `workbuddy-balanced`, `workbuddy-max`
- **Control API & SSE**: `127.0.0.1:18890`

## Task Lifecycle (9 States)
`Queued`, `Running`, `WaitingApproval`, `WaitingExternal`, `Verifying`, `Suspended`, `Completed`, `Failed`, `Cancelled`.
Only `Completed` (after `CompletionVerifier` validates all required `CompletionEvidence` flags) is permitted to emit `finish_reason: "stop"` and `data: [DONE]`.
