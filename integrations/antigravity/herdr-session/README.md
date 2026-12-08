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
хранится в `PLUGIN_DATA`, при его отсутствии — в приватной временной папке
пользователя. Плагин не меняет БД бесед и не прерывает работу CLI при ошибке.
