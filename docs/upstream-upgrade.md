# Обновление независимого форка

Изменения оформляются PR к `main` в
[YarikMix/agentic-browser-mcp](https://github.com/YarikMix/agentic-browser-mcp).
Публичный импорт имеет собственную историю: не сливайте несвязанные истории
upstream и не рассчитывайте на прежние приватные refs или родителей.
Контракты — [карта отличий](fork-differences.md), установка —
[OMP](unified-update.md#omp). Рабочая установка не меняется до принятого PR,
успешного CI и явной установки проверенного пакета.

## 1. Сравнить два публичных upstream-тега

Текущая база: `chrome-devtools-mcp-v1.17.0`, mirror commit
`926947a31681253ff8630990582988e2a820ab73`, DevTools GitOrigin-RevId
`f14b7ed8316b705bad7ebb14df8ef3a85f00ac85`.
Сравните **прежний и новый upstream-теги между собой**, не fork HEAD с upstream
и не прежнюю историю частного репозитория. Используйте отдельную временную копию
публичного [зеркала](https://github.com/ChromeDevTools/chrome-devtools-mcp):

```sh
git clone https://github.com/ChromeDevTools/chrome-devtools-mcp.git upstream-review
cd upstream-review
OLD=chrome-devtools-mcp-v1.17.0
# Укажите выбранный существующий новый upstream-тег.
NEW=chrome-devtools-mcp-vX.Y.Z
git rev-parse "$OLD^{commit}" "$NEW^{commit}"
git show -s --format='%(trailers:key=GitOrigin-RevId,valueonly)' "$NEW"
git diff --stat "$OLD" "$NEW"
git diff "$OLD" "$NEW" -- src tests scripts package.json package-lock.json
```

`NEW` — заполнитель; сверяйте фактические tag SHA, changelog и полный diff.
Проверьте GitOrigin-RevId по каноническому
[DevTools Frontend](https://chromium.googlesource.com/devtools/devtools-frontend/)
и содержимому `for_agents` этой ревизии. Нельзя подставлять произвольный main.

Применяйте предметную дельту к независимому форку в отдельной ветке: схемы,
Node/Puppeteer/Chrome, GN, bootstrap/dispose, lazy context/AbortSignal, TaskRunner,
CDP и reload. Для каждой карточки карты выберите сохранить/адаптировать/заменить
и проверку риска. Отсутствие текстовых конфликтов не доказывает совместимость;
удаляйте fork-патч лишь после проверки эквивалентности. Согласуйте новые pins,
upstream-базу, атрибуцию и generated references в одном PR.

Не трогайте пользовательские профили, авторизацию, общий Chrome и конфиги других
клиентов.

Upstream — донор, не цель совместимости. Не возвращайте удалённые навыки,
Gerrit/tag helpers, npm update checker, командный клиент/daemon или старые пути
без отдельного запроса.
При переносе сверяйте не только импорты, но и динамические имена, GN, fixtures,
потребителей eval и фактический состав архива.

## 2. Проверить исходники в CI

Полные sync/build/gen, GN/Ninja и их отдельные стадии выполняются только
GitHub Actions на Ubuntu x64 с Node 24 и Bun, не на Mac. Отсутствие runner
не разрешает старый prebuilt output. Ниже перечислены основные команды разных
заданий, а не последовательность для одного checkout. Точные команды и окружение —
в [workflow](../.github/workflows/run-tests.yml) и [GN](../.github/workflows/gn-tests.yml):

```sh
npm run sync
npm run gen
npm run check-format
npm run verify-npm-package
npm run test:no-build -- --test-concurrency=1
npm run test:doctor
npm ci --prefix omp
npm run test:omp
```

`sync` готовит `build/devtools-frontend` и `build/depot_tools`; до GN/Ninja
в `for_agents` подставляются текущие исходники форка. Pin DevTools должен
соответствовать принятому GitOrigin-RevId. Staging сохраняет npm/server layout
`out/Default/gen/src`, включая third_party bundles и внутреннее состояние.
Не используйте старый submodule, случайный `../out` или чистый upstream.

Сначала перенесите/добавьте затронутые tests и получите RED, затем минимальное
изменение и GREEN. Запуск отдельного GN-теста после build в CI:

```sh
npm run test:no-build -- tests/path/to/affected.test.ts
```

Замените путь реальным тестом. Исходники и fork tests обязаны входить в GN и
сгенерированный `tests.txt`; проверка manifest coverage не заменяется выборочным
прогоном. Browser tests требуют тестовый Chrome и Xvfb. Все карточки карты
контрактов, особенно lifecycle/ownership/network и cookie consent, должны
остаться покрыты, без второго interceptor или расширения grants.

`gen` обновляет MCP references и metrics; генерации клиентских команд и
`cli-options.ts` больше нет. Автофайлы вручную не исправляются.
Грязная generation остаётся ошибкой CI:
верните только allowlist diff разрешённых references/configuration/metrics,
проверьте его, закоммитьте и повторите CI на чистом SHA. Не переносите произвольные
новые файлы, логи или секреты. Для OMP используются Bun и три изолированных exact
SDK dev-пакета **19.5.0** в `omp/`; runtime использует SDK хоста без exact gate.

### Разрешённая генерация серии очистки

Возвращайте только diff из Actions, соответствующий принятому исходному изменению.
Действующий [check-generated.sh](../.github/scripts/check-generated.sh) сохраняет
в `generated.patch` ровно пять отслеживаемых путей:

- `docs/tool-reference.md` — удаление неактивных `mock_network`/`remove_network_mock`,
  WebM и `browserWindow`, а также упоминаний удалённого командного клиента/daemon;
  остальные имена OMP tools, навигация и grants сохраняются.
- `docs/slim-tool-reference.md` — только удаление справочника вместе с генератором
  при снятии slim-режима; не создавать заменяющий формат.
- `docs/configuration.md` — в автоблоке опций снятие slim, `categoryNetworkMocks`,
  `experimentalScreencast`, `experimentalFfmpegPath`, `experimentalScreencastFps`,
  `experimentalToonFormat`, `allowUnrestrictedPaths`, `--workspace` и дублирующих
  написаний и описания daemon idle shutdown; `--filesystemRoot` и defaults остаются.
- `src/telemetry/tool_call_metrics.json` — пересчёт действующего каталога tools;
  исторические ID не удалять.
- `src/telemetry/flag_usage_metrics.json` — пересчёт действующих флагов;
  исторические ID не удалять.

GN `cli-options.ts`, generated CLI reference, snapshot notices и новые файлы
не входят в этот канал и не разрешены к включению как generated diff.
В частности, `tests/third_party_notices.test.js.snapshot` нельзя возвращать
через него после удаления runtime semver. Если проверка требует такой дельты,
зафиксируйте конфликт границы приёмки и остановите включение: разрешение на неё
нужно согласовать отдельно, не расширяя CI в этой задаче.

Изменения схем, флагов и метрик ограничены перечисленными удалениями. Каждый разрешённый
diff отдельно просматривается перед включением и повторной проверкой чистого SHA.
Не принимать посторонние генерации, pin/dependency updates или изменение CI;
наличие файла в результатах генерации само по себе не разрешает его включение.

Запишите команды, exit status, pass/fail/cancel/skip и RED/GREEN. Полные проверки
после интеграции выполняет один ответственный; недоступная среда не считается PASS.

## 3. Собрать тот же чистый SHA

Параллельно с проверками исходников задание `package` в отдельном чистом
checkout того же доверенного SHA `main` выполняет:

```sh
npm run marketplace:release
npm run marketplace:check -- --require-version
npm run marketplace:tracked
```

Builder не коммитит, не публикует и не устанавливает пакет.
В `server/package.json` остаётся `version:1.17.0`; в `omp/package.json` —
`version:1.17.0-y.<первые 7 символов SHA>` и `browserApi:2`.
Оба manifests не содержат `sourceCommit`: полный source SHA сверяется между
`SOURCE.md`, серверным buildInfo и scenario stamp, а живая release identity и
`buildKind:release` подтверждаются через `get_server_version`.
`browserApi:2` и шесть OMP assets (extension, session-pool, catalog, launch-options,
scenario, package.json) обязательны. SDK **19.5.0** нужен только packager/тестам; missing
SDK или несовпадение identity останавливают упаковку до замены staging package.

Готовые `plugins/chrome-devtools/{server,omp,SOURCE.md}` не коммитятся.
Только после успешных проверок Actions отдаёт
`agentic-browser-mcp-<полный SHA>.tar.gz` с деревом `chrome-devtools/`,
`SHA256SUMS` и `source.txt` с репозиторием, SHA, запуском и номером попытки.
Для публикации требуются успешные проверки исходников, Doctor и OMP, все четыре
части GN и `verify` в одной попытке. Повтор только `package` не использует успех
предыдущей попытки. Если нужен повтор проверки того же SHA, выберите
**Re-run all jobs**. Ошибку теста сначала разберите, не повторяйте до успеха.
Upstream Gerrit/tag/publish helpers удалены, не восстанавливайте их при переносе.
Нет npm/registry/store публикации или обещания готового выпуска до успешного CI.

## 4. Установка и отдельная живая приёмка

Сначала выполните [проверку и получение артефакта](../README.md#получить-и-проверить-пакет-actions).
В checkout того же SHA укажите **распакованный** candidate, не пустой каталог
плагина исходного дерева:

```sh
npm run doctor -- --plugin-root /absolute/path/to/candidate/chrome-devtools
```

Doctor использует default loopback `http://127.0.0.1:9333`, не endpoint из профиля.
В изолированной приёмке этот endpoint должен принадлежать только выделенному
Chrome; занятый общим Chrome порт нельзя освобождать остановкой чужого процесса.
Проверка нового MCP не подтверждает текущее соединение OMP.

Отдельная приёмка того же пакета — временные HOME/профиль, standalone OMP
**19.5.0** и выделенный Chrome, с предупреждением о тестовом окне. Матрица —
[проверка перед выпуском](unified-update.md#проверка-перед-выпуском): native
link, grants/approval, cold discovery, версия → fresh mine, два владельца/resume,
отказ чужой mutation, selector/comments, focus/right click, реальный MP4,
network baseline/clear и cookie scope/consent, сценарии, чистый install, обновление
A→B, отказ retained rollback и повтор оборванного текущего apply.
Отказ `browserWindow`, WebM и старых recorder-флагов проверяется без браузера:
никакого файла, записи или молчаливой замены окна страницей.
Наличие схем не доказывает живой мост комментариев или корректное видео.

При переносе `open_tab_pair`/`switch_tab` сохраните закрытый MV3-мост и точную
поставку `tab-switch-extension/`, guards обеих целей и trusted visibility без
focus emulation. `select_page`, new_page и scenario не расширяются.
Порядок для пары: PR → CI → merge проверенного SHA → проверка артефакта main,
точной папки расширения и browserless `--switch-tab --schema-only
--plugin-dir <absolute-package>` → установка MCP и расширения → собственная
синтетическая пара в уже работающем агентском Chrome без нового браузера.
Старый пакет обязан отказать без запуска Chrome. Install проверки сохраняют
отдельный staging и сохранность предыдущего выпуска без пути rollback. Standalone
[изолированная приёмка](unified-update.md#пара-вкладок-opt-in-и-приёмка) —
необязательная дополнительная проверка только с отдельным явным разрешением.
Нельзя тестировать focus/minimized принудительной активацией; используйте
отрицательные source-контракты. Никаких синтетических событий/ручных GET
вместо UI-эффекта и проверок в личном профиле.

## 5. Review и доставка

Нужен независимый review PR и готового пакета. Укажите source SHA, upstream-теги
и RevId, решения по контрактам, команды, результаты и явные ограничения.
Исправления повторно проверяются по затронутой области. Browserless CI не
доказывает live-приёмку; непроверенные сценарии перечисляются отдельно.

После принятого PR и успешного Actions на `main` используйте штатные
[preview/apply](unified-update.md#preview-и-apply). Сохраняются managed профиль,
launcher, state, client-sessions, grants и конфиги других клиентов. После штатного
restart OMP, не Chrome, проверьте живую версию, свежий mine list и targetId.
API 2 не читает прежний store и не перенаправляет чужие маршруты. Перед живым
переходом оператор отдельно подтверждает завершение старых подключений,
отключение их автозапуска и штатный неизменный реестр прав; при неизвестности
переход запрещён. Регрессию исправляет новый проверенный release текущего формата
[по инструкции](unified-update.md#восстановление-и-исправленный-выпуск),
не retained rollback или ручная замена `current`.
Уборка ограничена своими процессами, вкладками и fixture; общий Chrome нетронут.
