# Agentic Browser MCP

**Independent fork of Chrome DevTools MCP** —
[YarikMix/agentic-browser-mcp](https://github.com/YarikMix/agentic-browser-mcp), ветка `main`.
Это независимый проект, не официальный продукт Google или Chromium.
Основа — публичный [chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp),
тег `chrome-devtools-mcp-v1.17.0` (`926947a31681253ff8630990582988e2a820ab73`),
DevTools `for_agents` на `f14b7ed8316b705bad7ebb14df8ef3a85f00ac85`.
Исходные copyright и [BSD](LICENSE)/[Apache](LICENSE-APACHE) лицензии сохранены;
[CHANGELOG](CHANGELOG.md) содержит историю upstream, не отчёт о выпусках форка.

Checkout содержит исходники, **не готовый сервер**. Пакет для **OMP** получают
из успешного GitHub Actions на нужном полном SHA; до первого успешного CI
готового выпуска нет. Фактическую identity проверяют по `SOURCE.md`,
`omp/package.json`, `server/package.json` внутри артефакта и живому
`get_server_version`. Сохранены имя пакета, серверный bin `chrome-devtools-mcp`
и имена OMP. Отдельные `chrome-devtools`, daemon и внешняя фабрика сервера удалены;
`--viaCli` отклоняется. Внутренний stdio-сервер и парсер профиля остаются.
Публикации этого форка в npm, MCP Registry или магазины нет:
`npx chrome-devtools-mcp` запускает upstream, а не этот проект.

Upstream — донор исходников, не маршрут обновления форка. Проверка upstream npm
при запуске, её кэш и фоновые процессы удалены; прежний `latest.json` не читается
и не меняется. Унаследованные навыки и Gerrit/tag helpers не поставляются.
Для получения и обновления используйте только проверенный архив Actions ниже.

## Приватность до запуска

Прямой сервер по умолчанию может отправлять статистику использования в Google,
а при performance-анализе — URL из трассы в CrUX. Перенос не меняет defaults.
Для отключения обоих каналов передавайте
`--usageStatistics=false --performanceCrux=false` (пример прямого запуска —
после проверки артефакта ниже). OMP сохраняет свои запреты и профиль;
настройки прямого запуска не являются настройками OMP.

Общий Chrome содержит авторизацию и личные данные. Владение вкладками —
координация агентов, не sandbox; cookies и browser-global операции остаются общими.
Текст исключений и цепочка `cause` могут включать данные страницы. Не публикуйте
их, трассы, снимки, развёрнутые ответы и журналы без проверки.
Границы доверия и сообщение об уязвимостях — в [SECURITY](SECURITY.md).

## Возможности и границы

Девять контрактов и точки проверки описаны в [карте отличий](docs/fork-differences.md):

1. При `--bringPagesToFront=false` новые вкладки открываются в фоне, выбор страницы
   не поднимает окно; `background`/`bringToFront` скрыты из соответствующих схем.
   Явный preview через `click.backgroundPopupUrl` создаёт непринятую вкладку,
   не выдаёт владение и не заменяет обычный клик.
2. `click` и экспериментальный `click_at` поддерживают `button: left|right`;
   по умолчанию клик левый, правый вызывает настоящее DOM `contextmenu`.
3. `screencast_start`/`screencast_stop` записывают только MP4 страницы без ffmpeg.
   Запись окна, WebM и прежние флаги recorder отклоняются без подмены режима.
4. [Владение вкладками](docs/session-tabs.md) разделяет actors диалогов OMP,
   защищает mutations и восстанавливает свою identity по `targetId`, не URL.
   После reconnect нужен свежий успешный список. Неоднозначные операции не повторяются.
5. [Сетевые подмены](docs/network-overrides.md) действуют только на своей странице:
   fulfill, fail, delay, list/remove/clear. Используется только наш interceptor;
   upstream `mock_network`/`remove_network_mock` удалены. Performance и Lighthouse
   предупреждают об активных правилах измеряемой страницы без выдачи их содержимого.
6. Release identity, staging/probe и managed `current` позволяют проверить пакет
   до активации и сохранить прежнюю цель при отказе проверки.
7. [Doctor](docs/browser-doctor.md) отдельно проверяет CDP, новый MCP и `list_pages`;
   он не доказывает исправность уже открытого соединения OMP.
8. Нативный runtime OMP сохраняет SessionManager, grants и approval. Сценарии
   используют те же инструменты и не открывают второе подключение к Chrome.
9. Cookie tools полного MCP удаляют точную запись domain/path/partition без
   вывода значений; `all` требует интерактивного согласия OMP. Общий профиль
   не ограничивает эффект одной вкладкой; scenario не поддерживается.

В 1.17 сохранён `take_snapshot.selector`: выбранная ветка вместо всей
страницы, без selector — прежний полный снимок. `devtoolsComments` включён по
умолчанию, явное отключение сохраняется. Четыре comment tools не открывают окно
автоматически; открытие, reveal, ответ и отметка доставки защищены владением.
Доступность реального моста комментариев проверяется отдельно от наличия схем.

`performance_analyze_custom_track` читает последнюю трассу: имя из `# Custom tracks`,
не системные Main/Network/Frames; `trackGroup` различает одноимённые треки.
`min`/`max` — абсолютные микросекунды trace-clock, `pageSize` 1–500
(по умолчанию 50), `pageIdx` с нуля. Доступ как у анализа insights; разрешения не расширены.
Отсутствие запроса CrUX не означает отсутствие данных в CrUX.

Набор инструментов OMP единственный: отдельного `--slim` больше нет.
Запись ограничена viewport целевой страницы и штатными параметрами MP4,
включая `--screencastFps`. `browserWindow`, WebM, `--experimentalScreencast`,
`--experimentalFfmpegPath` и прежний alias `--experimentalScreencastFps`
не поддерживаются. Неподдерживаемый запрос отклоняется до записи и создания
временного файла; запись окна не заменяется записью страницы.

В исходниках добавлены opt-in `open_tab_pair` и `switch_tab`: собственная пара
в новом неактивном окне, настоящий А→Б→А без reload, не выбор произвольной вкладки.
`select_page` по-прежнему меняет только адресата MCP. Нужны
pageIdRouting, JavaScript evaluation, `bringPagesToFront=false`, владение и
совместимый unpacked MV3-мост. Одноразовый `--enable-extensions` в preview/apply
включает категорию и автоматическое сопровождение только нашего моста;
ручная загрузка/перезагрузка в Chrome UI не требуется. Последующие обновления
сохраняют opt-in; blocked/uncertain — отказ, не успех поставки. Restart OMP
по-прежнему выполняет владелец, Chrome не перезапускается.
Порядок: PR → CI → merge проверенного SHA →
проверка артефакта main, расширения и схем → установка MCP и расширения →
собственная синтетическая пара в уже работающем агентском Chrome, без нового
браузера. Изолированная standalone проверка необязательна и требует отдельного
разрешения. Установка, ограничения и исправленный выпуск —
[в инструкции](docs/unified-update.md#пара-вкладок-opt-in-и-приёмка).

`idleTimeout` по умолчанию выключен. Явный таймаут отключает это подключение после
безопасной очистки, но не закрывает подключённый общий Chrome. Общий профиль
**не изолирует cookies**, авторизацию и browser-global операции. Владение —
координация сотрудничающих агентов, не sandbox.

## Установка и обновление OMP

Нужен Node `^20.19.0 || ^22.12.0 || >=23`, нативные loader, SessionManager и grants
API OMP. Единственная целевая матрица SDK и standalone-приёмки — `19.5.0`,
без запрета загрузки по номеру хоста. Другие версии не считаются проверенными.
Три dev-пакета SDK закреплены в `omp/`; runtime использует SDK хоста.

### Получить и проверить пакет Actions

1. В [Actions](https://github.com/YarikMix/agentic-browser-mcp/actions) выберите
   **успешный** запуск на доверенной ветке `main`, не PR или другой ref.
   Скопируйте полный 40-символьный commit SHA со страницы запуска.
2. Скачайте артефакт выпуска этого запуска (для скачивания может требоваться
   вход в GitHub) и распакуйте внешний ZIP в новый пустой каталог.
   Внутри должны быть `agentic-browser-mcp-<полный SHA>.tar.gz`,
   `SHA256SUMS` и `source.txt`. Отсутствие артефакта — не разрешение брать старый
   бинарник, PR-артефакт или npm upstream.
3. В этом каталоге **до распаковки tar.gz и до preview/install** задайте
   `SOURCE_SHA` фактическим полным SHA выбранного успешного запуска `main`
   (ровно 40 строчных шестнадцатеричных символов, не пример или угаданный SHA).
   Просмотрите provenance и checksum-файл:

```sh
: "${SOURCE_SHA:?Сначала задайте SOURCE_SHA из выбранного Actions run}"
ARCHIVE="agentic-browser-mcp-${SOURCE_SHA}.tar.gz"
cat source.txt SHA256SUMS
```

В `source.txt` сверьте репозиторий, полный SHA, ссылку на запуск и номер
успешной попытки (`attempt`). В `SHA256SUMS` должна быть **ровно одна** запись:
SHA-256 из 64 символов и точное имя `$ARCHIVE`, без пути и других файлов.
При несовпадении остановитесь, не запускайте checksum-проверку или распаковку.
Checksum проверяет целостность, но не заменяет доверие к репозиторию и запуску.

4. После этой сверки проверьте checksum и **только просмотрите** состав архива:

```sh
shasum -a 256 -c SHA256SUMS &&
  tar -tvzf "$ARCHIVE"
```

Продолжайте только при exit status 0 и успешной checksum-проверке **этого**
архива. До извлечения проверьте весь список: только обычные файлы и каталоги
внутри `chrome-devtools/`, без symlink, hardlink, специальных файлов, абсолютных
путей и компонентов `..` (path traversal). Должны присутствовать `bin/run.sh`,
`server/`, `omp/` и `SOURCE.md` внутри этого дерева.
При ошибке, неполном или непонятном списке **не распаковывайте** архив.

5. Только после всех проверок извлеките в новый пустой каталог:

```sh
mkdir candidate &&
  tar -xzf "$ARCHIVE" -C candidate &&
  cat candidate/chrome-devtools/SOURCE.md
```

При ошибке остановитесь. `SOURCE.md` должен содержать тот же полный SHA и
release version `1.17.0-y.<первые 7 символов SHA>`. В `server/package.json`
поле `version` — **`1.17.0`**, в `omp/package.json` — эта release version,
а `browserApi` — `2`. Ни один из двух manifests не содержит `sourceCommit`.
Полный source SHA находится в `SOURCE.md`, серверном `buildInfo.js` и stamp
сценария `omp/scenario.mjs`; installer проверяет их согласованность до активации.
После установки подтвердите полный SHA и release identity живым
`get_server_version`. Не редактируйте identity вручную.

Для installer нужен checkout **того же SHA**, Bun и доступный нативный OMP.
Не подставляйте `plugins/chrome-devtools` из checkout: готового пакета там нет.

**Первая установка.** Заранее подготовьте отдельный приватный файл
`/absolute/native-omp.json` режима 0600 по
[примеру JSON](docs/unified-update.md#профиль-первой-установки).
Укажите в нём точный launcher нового кандидата
`/absolute/path/to/candidate/chrome-devtools/bin/run.sh` и все нужные ограничения.
Не импортируйте прежний маршрут и не включайте generic route.
Получите исходники из этого репозитория, выберите проверенный SHA и выполните preview:

```sh
git clone https://github.com/YarikMix/agentic-browser-mcp.git &&
  cd agentic-browser-mcp &&
  git switch --detach "$SOURCE_SHA" &&
  npm run omp:install -- \
    --plugin-dir /absolute/path/to/candidate/chrome-devtools \
    --profile /absolute/native-omp.json
```

Проверьте exit status 0 и результат preview. При отказе не запускайте apply.
Только если preview успешен и его изменения вы явно принимаете, выполните отдельно:

```sh
npm run omp:install -- \
  --plugin-dir /absolute/path/to/candidate/chrome-devtools \
  --profile /absolute/native-omp.json --apply
```

**Обновление новой установки.** Используется уже валидированный managed профиль,
без `--profile`. Сначала выполните preview:

```sh
npm run omp:install -- --plugin-dir /absolute/path/to/candidate/chrome-devtools
```

При отказе остановитесь. Только после успешного preview, проверки exit status 0
и явного принятия изменений выполните отдельно:

```sh
npm run omp:install -- --plugin-dir /absolute/path/to/candidate/chrome-devtools --apply
```

Preview не пишет файлы и не запускает CLI/MCP/Chrome. Обновление сохраняет endpoint,
env, timeout и FS/URL/focus policy; неизвестные параметры не заменяются defaults.
Подробности, повторный apply и восстановление — [в инструкции](docs/unified-update.md#omp).

Новая установка использует только
`~/.local/share/agentic-browser-omp/{run.sh,current,omp-browser.json}` и приватные
новые client-sessions. Старый store, журналы, credentials и launcher не читаются,
не импортируются и не меняются. Generic route должен отсутствовать либо быть
заранее отключён владельцем; чужая/отключённая native регистрация, активный route,
повреждённый config, API 1, legacy layout и неизвестное состояние нового корня
означают отказ до записи. Никакого автоматического переключения чужих маршрутов.

После обновления новой схемы сохраняются профиль, launcher 0700 и новые сессии;
обычно остаются текущий и предыдущий выпуски. Живые/неопределённые процессы
защищают файлы от уборки. Retained release не служит rollback. Перед отдельным
живым переходом оператор подтверждает завершение прежних подключений, отключение
их автозапуска и прежний штатный `DEFAULT_TAB_OWNERSHIP_DIR`; при неизвестности
переход запрещён. Единый реестр вкладок не меняется. Полные условия —
[в инструкции](docs/unified-update.md#чистый-старт-и-условия-живого-перехода).

После штатного перезапуска OMP (не Chrome) в настоящем соединении вызовите
`get_server_version`, затем свежий `list_pages {"ownership":"mine"}`. При пустом
mine откройте свою `new_page`, не изменяйте выбранную чужую вкладку. Host сам
восстанавливает identity; ручные resume и выдача токена недоступны.
Публичный tab_session принимает только info без токена. Передача владения
вкладкой через offer/accept с transferToken остаётся отдельным явным действием.
Файловая установка и отдельный probe не доказывают живую активацию.

### Холодный старт и сценарии

Apply создаёт приватный индекс публичных tools для release и отпечатка профиля.
Factory читает его без MCP-процессов; отсутствующий/неверный индекс требует явного
повторного apply. В обычном корневом CLI TUI сначала выдан только
`get_server_version`. Его успешный `tool_result` раскрывает browser tools перед
следующим запросом модели. `--tools`, `--no-tools`, strict/task/tan, grants и
approval не расширяются. Явно выданный одиночный tool не требует version grant.

Проверенный пакет с `browserApi:2` содержит шесть runtime-файлов, включая
`catalog.mjs`, `launch-options.mjs` и `scenario.mjs`, и единственный GN server layout.
`runScenario(tool, plan)` из установленного модуля выполняет в одном JS Eval
1–20 шагов wait/click/fill с последним явным wait. Это один последовательный
проход на своей вкладке и одном origin, без replay, adoption и автоочистки.
Импорт не берут из cwd, страницы или MCP payload. Полный пример, настройки
structured output, ограничения screenshot и namespace —
[в инструкции](docs/unified-update.md#сценарии-в-js-eval).

Compact-карточки безопасны на согласованной поверхности **terminal TUI**.
Expanded показывает исходные аргументы/вывод и может содержать личные данные.
Для Tern/nonterminal и stock-карточек subagents такой гарантии нет; plugin не
включает отключённые transcript presenters и не меняет настройки хоста.

## Исправленный выпуск и неполадки

При отказе проверки не переключайте `current` вручную. Оборванный apply текущего
формата завершается явным повтором того же проверенного кандидата. Другой кандидат
при незавершённой публикации запрещён. Сохраняйте профиль, launcher и client-sessions.
Старую сборку и retained-путь как rollback не применяют: нужен новый исправленный
API 2 release из проверенного main после ревью и полного CI. Порядок —
[в инструкции](docs/unified-update.md#восстановление-и-исправленный-выпуск).

```sh
npm run doctor -- --plugin-root /absolute/path/to/candidate/chrome-devtools
npm --silent run doctor -- --plugin-root /absolute/path/to/candidate/chrome-devtools --json
```

Doctor использует фиксированную безопасную диагностику на `http://127.0.0.1:9333`,
а не пользовательский manifest или профиль. `--repair` может открыть окно Chrome
Beta и допускается только после проверок безопасности; общий Chrome не завершается.
Смотрите [doctor](docs/browser-doctor.md) и [неполадки](docs/troubleshooting.md).

## Прямой MCP без OMP

Это не маршрут установки OMP. После той же проверки архива можно явно указать
сервер из распакованного пакета в доверенном stdio-клиенте:

```sh
node /absolute/path/to/candidate/chrome-devtools/server/out/Default/gen/src/bin/chrome-devtools-mcp.js --usageStatistics=false --performanceCrux=false --isolated
```

Прямой запуск не предоставляет OMP SessionManager, grants и интерактивные
подтверждения OMP; доверенный клиент сам отвечает за согласие человека.
`--isolated` создаёт отдельный временный профиль, не подключается к личному Chrome.

## Разработка и выпуск

Начните с [архитектуры и указателя тестов](docs/architecture.md), затем откройте
нужный раздел [карты контрактов](docs/fork-differences.md). Правила изменений —
в [CONTRIBUTING](CONTRIBUTING.md), перенос новой базы — в
[обновлении upstream](docs/upstream-upgrade.md).
Полные sync/build/gen и упаковку выполняет GitHub Actions на Ubuntu x64,
Node 24 и Bun, не Mac и не старый prebuilt checkout. До GN/Ninja сборка
подставляет исходники **этого форка** в закреплённый DevTools `for_agents`.

В PR проверяются исходники. Для `main` CI параллельно собирает тот же чистый SHA:
`marketplace:release`, `marketplace:check -- --require-version`,
`marketplace:tracked`. Архив публикуется только после успеха `verify` в той же
попытке. Пакет `1.17.0-y.<короткий SHA>` содержит полный source SHA,
`buildKind:release` и совпадающие server/OMP/scenario identity.
Готовые `server/`, `omp/` и `SOURCE.md` не коммитятся в исходное дерево;
доставка — архив Actions, checksum и provenance, не npm и не тег upstream.
Файловая установка и browserless CI не доказывают живую активацию OMP.
Ни одна команда или проверка в этом документе не заявлена выполненной.
