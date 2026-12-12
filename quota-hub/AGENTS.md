# quota-hub

Общие правила: `../CONTRIBUTING.md`. Только stdlib Go, без смены провайдера/SDK
и без LLM-генераций: этот сервис читает usage, не вызывает модели.

- Источники: native Codex OAuth; Claude passive (`rate_limit_event` ответов
  `claude-agent` через usage-bridge или headers) + опциональный native OAuth fallback;
  Ollama/Kimi — allowlisted активные ключи OpenCode credential API;
  OpenCode Go — активная интеграция `opencode` того же credential API → только Go usage;
  Google — активная OAuth-интеграция `google` (`methodID: antigravity`) того же credential API → `retrieveUserQuotaSummary` + профиль `loadCodeAssist`.
- Никогда не обновлять/ротировать credentials, не вызывать auth resolver или
  refresh endpoint. Не копировать БД, service.json, auth.json, сырые ответы в Git.
  Сессия OpenCode Console не обновляется: истёкший вход = `auth_required`.
- OAuth/native metadata остаются на машине владельца. HTTP выдаёт нормализованный
  schema v1 (`../docs/quota-api.md`), email только при publish_account_email=true.
- Политика по умолчанию в коде — Bearer, wildcard listener запрещён. Compose
  явно включает allow_wildcard_listen внутри контейнера и http_auth=none, но
  host port строго 127.0.0.1. Не расширять наружный доступ незаметно.
- Retry-After/backoff/cooldown и last-good переживают restart. GET клиента не
  вызывает upstream polling. Не выдавать stale за fresh, unknown за ноль.
- Страница `internal/httpapi/web` — статика без сборки и внешних загрузок, строгий CSP:
  без inline-скриптов и атрибутов style. Прогноз — чистые функции в `forecast.js` с тестами;
  его точная копия — `layout/trin/mods/trin-quotas/forecast.js`, менять оба вместе.
- Все тесты offline через fake HTTP/files/temp dirs, без реальных credentials.
- Документировать ограничения macOS Keychain, Docker networking и token expiry.
