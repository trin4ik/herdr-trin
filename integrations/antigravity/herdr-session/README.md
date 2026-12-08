# Antigravity CLI → Herdr

Установите плагин на каждой машине с Antigravity CLI (проверенный формат хуков —
`agy` 1.5.26), указав путь к этой папке:

```sh
agy plugin install <путь-к-herdr-session>
```

Нужны `python3` и `hc` в `PATH`. Плагин работает только в терминалах с
`HC_TERMINAL_ID`. На `SessionStart` и `PreInvocation` он помечает терминал
`agy.conversation=<rootConversationId>` и `agy.model=<modelName>`, чтобы Herdr
узнал сессию и показал модель. Метки отправляются только при изменении; кеш
общий для хуков и строки состояния, хранится в приватной временной папке
пользователя. Плагин не меняет БД бесед и не прерывает работу CLI при ошибке.

Чтобы Herdr показывал контекст и модель из строки состояния, в
`~/.gemini/antigravity-cli/settings.json` оберните прежнюю `statusLine.command`:

```text
<plugin>/statusline.py -- <прежняя команда>
```

Замените `<plugin>` абсолютным путём к папке `herdr-session`. Например, для
agy-hud: `<plugin>/statusline.py -- ~/.gemini/config/plugins/agy-hud/hooks/status-line.sh`.
Если прежняя команда использует пайплайн или другое выражение оболочки,
передайте его как `-- sh -c 'прежняя команда'`. Если строки состояния не было,
достаточно `<plugin>/statusline.py`.

Обёртка передаёт прежней команде исходный JSON и сохраняет её вывод и код
выхода. В Herdr передаёт `agy.conversation`, `agy.model`, `agy.context`
(`total_input_tokens`) и `agy.context_size` (`context_window_size`) независимо
от вывода строки состояния. Без прежней команды выводится пустая строка.
