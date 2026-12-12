# Контракт Herdr ↔ quota-hub, schema v1

`GET /v1/quotas`, HTTP 200, UTF-8 JSON ≤1MiB. Это готовый снимок, а не команда
upstream refresh. Polling Herdr: сразу и каждые 60с, connect 5с / total 15с.
Default URL `http://127.0.0.1:8098/v1/quotas`; свой адрес в layout block
`quotas.content.props.endpoint` либо `layout/trin/mods/trin-quotas/transport.js`.
Remote только HTTPS без URL credentials/query. Транспорт не отправляет Bearer.
Личный runtime override задаётся командой `trin-quotas.endpoint--<encoded URL>`,
через native shared API, не ручным редактированием shared.json; он выше props.

Минимальный синтетический пример (не реальные аккаунты/квоты):

```json
{
  "schema_version": 1,
  "generated_at": "2026-11-06T12:00:00Z",
  "subscriptions": [{
    "id": "codex-primary",
    "provider": "codex",
    "account_email": null,
    "plan": "pro",
    "status": "ok",
    "source": "native_codex_oauth",
    "last_success_at": "2026-11-06T11:59:00Z",
    "last_attempt_at": "2026-11-06T11:59:00Z",
    "next_attempt_at": "2026-11-06T12:04:00Z",
    "stale_after": "2026-11-06T12:29:00Z",
    "stale": false,
    "error": null,
    "quotas": [{
      "id": "weekly", "used_percent": 25, "remaining_percent": 75,
      "window": { "period": "week", "duration_seconds": 604800,
        "started_at": null, "reset_at": "2026-11-10T12:00:00Z" }
    }],
    "metrics": []
  }]
}
```

## Поля, которые использует UI

- Root: строго `schema_version: 1`, валидная дата `generated_at`, массив subscriptions.
  Пустой массив означает удалить все строки, не продолжать показывать старые.
- Subscription: непустой уникальный string id, string provider, quotas array/null.
  Provider aliases: `codex`/`openai`, `claude`/`anthropic`, `ollama`, `kimi`, `opencode`.
  Неизвестные provider отображаются с fallback-именем/иконкой.
- `subscription.opencode_provider` — optional/null id провайдера OpenCode,
  вызовы которого расходуют подписку (`openai`, `anthropic`, integration_id ключа,
  `opencode`). Это не поле `provider` с названием подписки; UI может его игнорировать.
- `subscription.opencode_providers` — optional список всех провайдеров OpenCode,
  вызовы которых расходуют подписку; `opencode_provider` — его первый элемент.
  Подписка Claude по умолчанию: `["anthropic", "claude-agent"]`. Каждый вызов
  оценивается по правилам своего провайдера, `quota.usage` — общая сумма по окну.
- `quota.model` — optional id модели провайдера (иначе DisplayName) для Claude
  `weekly_scoped`, либо фильтр семейства/списка семейств через запятую (например
  `gemini`, `argon`, `claude,gpt` для пулов Google Antigravity); ограничивает
  локальный учёт окна соответствующими моделями. Не заменяет `scope`;
  UI может игнорировать поле. Старые файлы без обоих полей читаются как прежде.
- `plan`, `account_email`, `source` optional/null. Email только явное поле, без
  control characters, trim и ≤300 символов в UI; не выводится из ID/source.
  Backend по умолчанию email не публикует. Тариф не вычисляется из лимитов.
- Quota: непустой id, уникальный внутри подписки; used_percent/remaining_percent
  — finite numbers 0..100 либо null. Если used отсутствует, он может вычисляться
  как 100-remaining. Если оба неизвестны, шкала неизвестна, а не 0%.
- `metric`: `quota` (по умолчанию, доля лимита) или `counter` (абсолютные
  значения). Для `counter` заполняются `used`/`limit`/`remaining` и `unit`
   (`requests`, `tokens`, `USD`), проценты остаются null. Для события отказа
   допускается `unit: status` без числового used: это не измеренный расход.
   `counters` — optional
  объект с известными числовыми ключами (`input_tokens`, `output_tokens`,
  `cache_read_tokens`, `cost_usd`, `limit_usd`, `spent_usd`); неизвестные ключи
  игнорируются.
- `label` — optional имя окна от провайдера (модель, бюджет, вид лимита). UI
  показывает его вместо выведенного подписи окна. `scope` рядом с ним задаёт
  пул (модель, «free», «code»).
- `quota.usage` — optional оценка по ценам API из локального учёта OpenCode,
  не данные провайдера и не счёт. Отсутствие — неизвестно, не нулевой расход.
  Поля: `calls`, `cost_usd`, `unpriced` (вызовы без цены), `partial` (неполное
  окно), `input_tokens`, `output_tokens`, `reasoning_tokens`, `cache_read_tokens`,
  `cache_write_tokens`, `since` (RFC3339/null, начало учёта окна), `generated_at`
  (RFC3339, время сводки). Сводка старше 15 минут остаётся в ответе; UI
  приглушает строку и предупреждает в tooltip. Сопоставление: ID подписки,
  ID квоты и reset с допуском ±120 секунд.
- `limited: false` — провайдер сообщает, что окно не ограничено: UI не рисует
  его как полностью израсходованное. Это не синоним «сейчас запросы разрешены»:
  Go allowance остаётся конечным и при status=ok.
- `observed_at` — optional время последнего подтверждения этого окна. Окна одной
  подписки могут приходить из источников с разной частотой (пассивные заголовки
  и нативный usage-endpoint), поэтому окно может быть старше самой подписки.
- `window.period`: week/day/month или unknown/null; duration_seconds помогает
  определить 5ч/неделю. started_at/reset_at — ISO dates либо null. Календарный
  месяц не подменяется 30 днями. `scope: code|total` создаёт отдельные подписи.
- Несколько окон/пулов не объединяются. Codex primary — weekly, затем 5ч/session/
  первое окно; остальные — 5ч/session/первое. Для `opencode` primary —
  Go rolling (5ч)/weekly/monthly, затем первое окно; отказ остаётся событием без
  процента, строка без измеренного allowance показывает баланс. Проценты в строке округлены,
  в деталях сохраняется точность; абсолютные даты показываются UTC+3.
- `metrics[]` с `metric: balance`, id, numeric value, unit — баланс отдельно
  от процента квоты (credits_balance/purchased_balance/credit_limit получают
  свои подписи).
- last_success_at/last_attempt_at/next_attempt_at/stale_after — timestamps либо
  null; stale boolean, status string. Provider error object: безопасные code,
  message, http_status. Не возвращать raw response, токены, paths или stack traces.

## Страница и `/v1/insights`

`GET /v1/visual` — HTML-страница для человека, читает `/v1/quotas` и `/v1/insights`
раз в минуту. Сама оболочка открыта и данных не содержит; оба JSON защищены так же,
как `/v1/quotas`, поэтому страница работает при `http_auth: none`. `GET /` с
`Accept: text/html` перенаправляет на неё, иначе отдаёт прежний снимок.

`GET /v1/insights` — история к текущему снимку, без обращений к провайдерам:
`schema_version: 1`, `generated_at`, `usage_generated_at` (null без учёта токенов) и
`subscriptions[].quotas[]` с теми же ID, что в `/v1/quotas`:

- `points` — `[unix-секунды, used_percent]` текущего экземпляра окна, не больше ~400;
- `previous` — до 40 прошлых экземпляров с расходом: `reset_at`, `first_seen_at`,
  `last_seen_at`, `peak_percent`. Экземпляры различаются по reset с допуском ±120 секунд;
  если провайдер сбросил окно раньше, `last_seen_at` заметно меньше `reset_at`;
- `models` — optional расход по моделям из `byModel` сводки `quota-usage`: `provider`,
  `model`, `calls`, `cost_usd`, `unpriced` и токены, как в `quota.usage`.

Прогноз считают страница (`internal/httpapi/web/forecast.js`) и мод `trin-quotas`
(копия того же файла) по двум темпам:
среднему с начала окна и недавнему (1/5 окна до суток, 1/7 окна длиннее). «Хватит» —
оба укладываются в лимит, «Может не хватить» — только один, «Не хватит» — ни один.
Прошедший reset не превращается в новую квоту: окно ждёт свежего снимка.

## Источники и окна

- Claude Code: нативный usage-endpoint возвращает расширяемый массив `limits[]`
  (`kind`, `group`, `percent`, `scope`, `resets_at`). Backend читает его целиком:
  `session` → `five_hour`, `weekly_all` → `seven_day`, `weekly_scoped` →
  `seven_day_<модель>` со scope модели. Неизвестный `kind` сохраняется как
  отдельное окно, а не теряется. Плоские ключи `five_hour`/`seven_day` — только
  fallback для ответа без `limits[]`, поэтому окна не считаются дважды.
- Passive-заголовки Anthropic знают только 5ч и неделю. Окна обоих источников
  объединяются по id: окно, о котором знает только один источник, не исчезает,
  а для общего окна побеждает более свежее значение.
- OpenCode Go (`opencode_console`): `GET /zen/go/v1/usage` подтверждает платные
  метры 5ч/неделя/месяц. Только свежий успешный снимок с полным набором метров
  даёт `plan: "Go"`; 403 и частичный ответ не заменяются нулевой квотой.
  `account_email` требует `publish_account_email=true` и штатных OAuth
  метаданных, сверенных с активным credential после запроса usage. Для ключей
  и при недоступных или неподтверждённых метаданных адрес остаётся `null`.
  Сборщик не запрашивает баланс, бюджеты и free-счётчики.
- Google Antigravity (`antigravity_cli`): вывод локального CLI `usage --json`.
  Поддерживаются `gemini_5h`, `gemini_weekly`, `3p_5h`, `3p_weekly` в этом порядке;
  `quota.model` — `gemini` или `claude,gpt`, `scope` — `Gemini` или `Claude / GPT`.
  CLI сообщает `1970-01-01T00:00:00Z` для ещё не начатого окна: API выдаёт
  `reset_at: null` и 100% оставшейся квоты. Неизвестные бакеты пропускаются.
  CLI-источник не публикует тариф и email.
- Прежний Google-источник (`opencode_antigravity`): `POST /v1internal:retrieveUserQuotaSummary`
  возвращает все пулы и окна аккаунта (включая `gemini_5h`, `gemini_weekly`,
  `3p_5h`, `3p_weekly`, опциональный Argon и будущие бакеты). `gemini_5h` идёт
  первым, чтобы UI выбирал 5-часовой лимит Gemini основным в строке; `quota.model`
  разделяет локальный учёт вызовов и USD между пулами (`gemini`, `argon`, `claude,gpt`).
  Тариф (`Google AI Pro` / `Google AI Ultra`) читается отдельно через `loadCodeAssist`
  по расписанию профиля; истёкший 1-часовой access token даёт `auth_required` без refresh.

Полный четырёхпровайдерный synthetic fixture:
`layout/trin/tests/fixtures/quota-v1.json`; исполняемый UI-validator —
`layout/trin/mods/trin-quotas/data.js`; backend model —
`quota-hub/internal/model/model.go`. Optional дополнительные backend поля UI
игнорирует. Ошибка HTTP/JSON/schema сохраняет last-good и показывает warning.

## Claude proxy source

Каждый независимый proxy/container задаётся отдельной включённой подпиской:

```json
{
  "id": "claude-container-a",
  "provider": "claude",
  "source": "claude_proxy",
  "integration_id": "claude-container-a",
  "remote_url": "https://claude-proxy.example.com/v1/subscription-limits",
  "token_env": "CLAUDE_PROXY_A_TOKEN",
  "display_name": "Claude Container A",
  "verified_plan": "pro"
}
```

`integration_id` — уникальный безопасный идентификатор `[a-z0-9][a-z0-9_-]{0,63}`,
не `anthropic`; URL и integration ID должны быть уникальны среди активных
`claude_proxy` подписок. Bearer берётся из названной env-переменной: секрет не
хранится в JSON. URL обязан быть HTTPS с точным путём `/v1/subscription-limits`.
Для каждого ответа `instance_id` обязан совпадать с subscription `id`.

Wire v1: `schema_version: 1`, `instance_id`, `status` (`ok` или `no_data`),
`windows` и для `ok` — `observed_at`; каждое окно содержит безопасный `id`,
обязательный `used_percent` (число 0..100 или null) и optional `reset_at`.
Окна `five_hour` и `seven_day` получают соответствующие rolling periods;
прочие безопасные IDs сохраняются как отдельные окна. В публичной квоте `id`
окна совпадает с wire ID: уникальность обеспечивается парой subscription ID +
quota ID. Ответ ограничен 256 KiB и 64 окнами, проверяются форма, timestamps,
дубли ID окон и EOF JSON. Redirects запрещены.

`no_data`, HTTP/network errors (включая 401) не становятся нулевой квотой и
не запускают credential refresh; last-good остаётся со своей исходной свежестью.
`display_name` — optional локальная подпись до 60 символов без control
characters. `verified_plan` — optional локальная метка уже проверенного тарифа;
публикуется как `plan`, даже до первого замера. Эти поля не определяют identity.
`verified_account_email` можно сохранить только в приватном конфиге
после проверки входа на этом экземпляре. В wire-снимок контейнера не входит;
в общем снимке становится `account_email` только с `publish_account_email=true`.
`opencode_provider` равен
`integration_id`, поэтому usage разных контейнеров не сливается с `anthropic`
или друг с другом. Этот источник отдельный от старого Claude passive/native
collector; старый источник и его семантика не меняются.
