# Browser doctor

Doctor различает доступность CDP Chrome, запуск нового MCP и выполнение `list_pages`. Код 0 подтверждает всю новую диагностическую цепочку. Подключение текущей интерактивной сессии OMP остаётся непроверенным.

Команды выполняются из checkout проверенного SHA этого репозитория с **Node 24**,
без новых npm-зависимостей. Требования самого плагина к Node не меняются.
Для диагностики пакета сначала [получите и проверьте артефакт Actions](../README.md#получить-и-проверить-пакет-actions).

```sh
npm run doctor -- --help
npm run doctor -- --plugin-root /absolute/path/to/candidate/chrome-devtools
npm run doctor -- --plugin-root /absolute/path/to/candidate/chrome-devtools --repair
npm --silent run doctor -- --plugin-root /absolute/path/to/candidate/chrome-devtools --json
```

Без `--repair` выполняются только чтения, сетевые проверки и запуск собственного временного MCP. `--repair` может открыть окно Chrome Beta; предупреждение выводится перед действием. В JSON-режиме предупреждение сохраняется в проверке `repair_notice` отчёта.

## Какую копию проверять

По умолчанию doctor проверяет `plugins/chrome-devtools` относительно расположения
`marketplace/doctor.mjs`, независимо от рабочего каталога. В публичном checkout
нет готового сервера: этот default не подтверждает установку. Передайте фактический
абсолютный путь распакованного проверенного артефакта или установленной копии:

```sh
npm run doctor -- --plugin-root '/absolute/path with spaces/chrome-devtools'
npm --silent run doctor -- --json --plugin-root '/absolute/path with spaces/chrome-devtools'
```

Относительный явно переданный путь разрешается от текущего каталога. Отчёт показывает абсолютный проверяемый `pluginRoot` и согласованную release identity из `omp/package.json`, `server/package.json` и `SOURCE.md`; `version: null` означает, что версия не прочитана. Это версия проверенной копии, которая может отличаться от копии в текущей сессии. Неизвестные опции, позиционные параметры и пустое/отсутствующее значение `--plugin-root` дают код 2 до файловых, сетевых и системных проверок.

Поддерживается только полный пакет `browserApi:2` с согласованными SOURCE,
server/scenario identity, шестью обычными файлами OMP и серверным bin из
`out/Default/gen/src`. API 1, прежняя раскладка, отсутствующие модули или symlink
активов блокируются до запуска MCP. Doctor не импортирует старый store и не
подтверждает операторские условия живого перехода в общий Chrome.

## Что означает результат

1. Прямой запрос `http://127.0.0.1:9333/json/version` проверяет ответ Chrome и локальный `webSocketDebuggerUrl`. На macOS для штатного адреса дополнительно подтверждаются IPv4 loopback-слушатель, собственный UID, точный основной executable Chrome Beta по первой записи `lsof txt` (не по argv[0]), явные профиль `~/chrome-agents` и порт 9333. Профиль из неоднозначного текста `ps` обязательно подтверждается локальным SingletonLock с тем же PID; отсутствие подтверждения запрещает подключение. Изолированные диагностические endpoints и другие платформы сохраняют обычную проверку CDP. Redirect, чужой HTTP/JSON/HTML, таймаут и отказ соединения — отдельные наблюдения. Если CDP не подтверждён, doctor дополнительно проверяет TCP и штатный LaunchAgent. Отсутствие CDP не доказывает, что браузер закрыт или почему произошёл сбой.
2. Из выбранного plugin root запускается отдельный MCP stdio через его `bin/run.sh`. Doctor не читает пользовательский manifest или managed профиль OMP, не использует `CDM_EXTRA_ARGS` и передаёт контролируемый фиксированный `browserUrl`. Config discovery, update checks и телеметрия отключены; filesystem root — собственный временный каталог. Проверяются `initialize`, `tools/list` и наличие `list_pages`. Если CDP доступен, вызывается только `list_pages` с пустыми аргументами. Успешный список инструментов сам по себе не подтверждает подключение к браузеру.
3. Список страниц, URL страниц, содержимое ответов MCP, stderr дочернего процесса, окружение и полный вывод системных команд в отчёт не попадают. Собственный MCP закрывается после проверки с ограниченным ожиданием; doctor не закрывает браузер и вкладки.

HTTP ограничен 2 секундами и 64 КиБ, TCP — 1 секундой. MCP имеет общий deadline 20 секунд, включая завершение собственного процесса: до 17 секунд на протокол и резерв до 3 секунд на cleanup. Лимит stdout — 256 КиБ, stderr — 64 КиБ, до 20 страниц `tools/list`; закрытие stdin и ограниченное завершение применяются только к сохранённому handle собственного диагностического процесса.

Фазы `initial`, `recheck`, `after-repair` сохраняют историю. Исходные ошибки остаются видимыми и при успешном восстановлении. «Команда kickstart принята», «CDP появился» и «list_pages нового MCP ответил» — разные проверки. Один discovery или kickstart не означает готовность MCP.

## Когда разрешён repair

Только на macOS, при подтверждённом отказе соединения CDP и отдельно свободном TCP-порте. Должны одновременно подтвердиться:

- Исполняемый `~/bin/chrome-agents` и штатный plist `~/Library/LaunchAgents/local.chrome-agents.plist`: обычные файлы собственного UID, без symlink и записи для группы/остальных. Label `local.chrome-agents`, единственный ProgramArguments со штатным launcher и `AbandonProcessGroup=true`; без Program, переопределений `CHROME_AGENTS_*` и небезопасных переменных запуска shell.
- Загруженный `gui/<uid>/local.chrome-agents` с совпадающими путями и аргументами, распознанной конфигурацией без `CHROME_AGENTS_*` overrides и остановленным job. `running` означает работающий launcher: повторите диагностику позже. `stopped/exited` не объясняют причину недоступности CDP.
- Агентский профиль не занят процессом или SingletonLock. Другая Beta разрешена только с подтверждённым отдельным профилем: проверяются UID, фактический executable, явный путь, флаги и локальный SingletonLock этого профиля с PID процесса. Это сохраняет поддержку настоящих путей с пробелами без доверия к потерянным границам аргументов `ps`. Ссылки профиля разрешаются перед сравнением; неизвестный профиль не считается другим. Процесс агентского профиля никогда не перезапускается. Нераспознанная командная строка означает отказ, а не разрешение запуска.

Неизвестный формат, незагруженный job, отсутствие файлов, ошибка доступа, неподдерживаемая платформа, отсутствие UID или неопределённый системный ответ означают отказ от действия. Doctor не устанавливает и не исправляет LaunchAgent.

Непосредственно перед действием doctor повторяет проверки CDP/TCP/процесса/job. Появившийся CDP, процесс, listener или изменившийся job отменяет запуск. Если безопасность снова подтверждена, выполняется **ровно один** `/bin/launchctl kickstart gui/<uid>/local.chrome-agents` без `-k`. Нет повторов, прямого запуска launcher, `bootstrap`, `bootout`, `enable`, kill/Quit браузера или запасного браузера. Окно гонки уменьшается повторной проверкой, но не устраняется атомарно.

После принятого kickstart doctor ждёт CDP до 10 секунд и затем заново проверяет отдельный MCP и `list_pages`. Неподтверждённое выполнение kickstart, истечение ожидания CDP и ошибка нового MCP различаются. Если CDP не появился, причина остаётся неизвестной. При работающей Beta с исчезнувшим CDP сохраните работу и разберите проблему вручную: doctor не перезапускает её.

## JSON и коды завершения

`npm --silent run doctor -- --json` выдаёт один JSON-документ без дополнительного stdout CLI. Обычный `npm run` добавляет собственный заголовок npm; для конвейера используйте `--silent`. `--help` всегда печатает справку, в том числе вместе с `--json`.

Контракт `schemaVersion: 1`:

```json
{
  "schemaVersion": 1,
  "target": {"pluginRoot": "/absolute/plugin", "version": "1.2.3"},
  "attempts": [
    {
      "phase": "initial",
      "checks": [
        {
          "stage": "cdp",
          "code": "cdp_ready",
          "status": "ok",
          "message": "CDP Chrome доступен."
        },
        {
          "stage": "mcp",
          "code": "mcp_call_ok",
          "status": "ok",
          "message": "Инструмент list_pages успешно выполнен."
        }
      ]
    }
  ],
  "repair": {
    "requested": false,
    "attempted": false,
    "outcome": "not-requested"
  },
  "recommendations": [
    "Проверен новый диагностический MCP; подключение текущей сессии не проверено."
  ],
  "exitCode": 0
}
```

Пример сокращён: реальный отчёт содержит и промежуточные проверки. `status` — `ok`, `failed`, `skipped` или `unknown`. Для автоматизации используйте стабильные `stage`/`code`, `repair.outcome` и `exitCode`; русский `message` предназначен человеку.

| Код завершения | Значение                                              |
| -------------- | ----------------------------------------------------- |
| 0              | CDP и новый MCP, включая `list_pages`, готовы         |
| 1              | Неисправность, неопределённость или неполная проверка |
| 2              | Ошибка аргументов; диагностика не запускалась         |

Примеры стабильных кодов: `cdp_ready`, `cdp_refused`, `cdp_timeout`, `cdp_invalid_response`, `port_free`, `port_occupied`; `plugin_manifest_unreadable`, `plugin_server_missing`, `plugin_contract_unsupported`; `mcp_initialized`, `mcp_tools_ready`, `mcp_call_skipped`, `mcp_call_ok`, `mcp_call_error`, `mcp_timeout`, `mcp_cleanup_failed`; `recovery_job_running`, `recovery_beta_running`, `recovery_job_unknown`; `repair_blocked`, `repair_cancelled`, `repair_notice`, `repair_kickstart_accepted`, `repair_kickstart_failed`, `repair_cdp_timeout`. Ошибки самой CLI: `cli_arguments_invalid`, `doctor_internal_error`.

`repair.outcome`: `not-requested`, `not-needed`, `blocked`, `cancelled`, `kickstart-failed`, `cdp-timeout`, `mcp-failed`, `recovered`. Даже `recovered` относится только к новой диагностической цепочке.

## Что делать дальше

При отсутствующем package/launcher/server сначала проверьте `--plugin-root`, затем
используйте [штатную установку OMP](unified-update.md#omp). Doctor не обновляет
файлы и конфиги, не читает параметры запуска из неизвестного пакета. Его
фиксированная диагностика на default loopback не проверяет иной endpoint профиля.

После успешной проверки вызовите живой `get_server_version` и свежий
`list_pages {"ownership":"mine"}` в текущей сессии OMP. После установки нужен
штатный restart OMP, не Chrome. Doctor не управляет этим transport и не
подтверждает его восстановление; отдельный probe не заменяет restart.
