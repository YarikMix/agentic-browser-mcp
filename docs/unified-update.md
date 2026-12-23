# Установка, обновление и восстановление OMP

Единственный поддерживаемый хост — OMP. Готовый пакет получают из
[проверенного артефакта Actions](../README.md#получить-и-проверить-пакет-actions),
не из checkout и не из npm upstream. В архивном дереве `chrome-devtools/`
runtime `@yarikmix/omp-agent-browser` находится в `omp/`, сервер — в `server/`,
происхождение — в `SOURCE.md`. `server/package.json` сохраняет `version:1.17.0`;
`omp/package.json` содержит `version:1.17.0-y.<первые 7 символов SHA>` и
`browserApi:1`. В этих manifests нет `sourceCommit`: полный SHA сверяется между
`SOURCE.md`, серверным buildInfo и scenario stamp, затем подтверждается вместе
с release identity живым `get_server_version`.
Development output не является production release.
Runtime Node: `^20.19.0 || ^22.12.0 || >=23`, установка — macOS/Linux.

## OMP

Нужны native loader, SessionManager и grants API. Exact host gate отсутствует;
SDK и standalone `19.5.0` — единственная целевая матрица приёмки, не обещание
совместимости со всеми версиями. Три dev-пакета `@oh-my-pi` закреплены на `19.5.0`
в `omp/package.json` и lock; runtime не содержит SDK или devDependencies.
Для dev-тестов используются Bun и изолированные зависимости:

```sh
npm ci --prefix omp
npm run test:omp
```

Внешний пакет `agent-browser@omp-utils` подключается отдельно через `omp plugin link`
из `omp-utils`. Он содержит только инструкции и не запускает Chrome или MCP.
Этот форк не устанавливает скиллы, не чистит их aliases и не меняет внешний
репозиторий инструкций.

### Пара вкладок: opt-in и приёмка

В исходниках есть `open_tab_pair({firstUrl,secondUrl})` и
`switch_tab({fromPageId,pageId})`. Это не переключатель произвольных вкладок:
первая команда создаёт собственную пару в новом обычном неактивном окне,
вторая подтверждает ровно один trusted переход двух документов этой пары.
`select_page` остаётся только адресацией. Требуются полный MCP, navigation,
pageIdRouting, JavaScript evaluation, `bringPagesToFront=false`, штатное владение
и совместимое расширение. URL — абсолютные HTTP(S) без credentials; одинаковые
разрешены. Не обходите URL policies, grants или запрет внешнего навыка.

Порядок поставки и проверки:

1. PR → успешный CI → merge проверенного SHA.
2. Получите артефакт Actions именно `main` этого SHA. Сверьте provenance,
   checksum, SOURCE, серверную identity и точную папку `tab-switch-extension/`
   [по README](../README.md#получить-и-проверить-пакет-actions). Проверьте схемы:

   ```sh
   npm run marketplace:focus-tabs -- --switch-tab --schema-only --plugin-dir /absolute/verified/chrome-devtools
   ```

   Это browserless проверка пакета, расширения и обеих схем. Старый или
   несовместимый пакет обязан отказать без Chrome/Swift; fallback запрещён.

3. Установите проверенный MCP через preview и явный apply ниже. Сохраните
   точную проверенную папку `tab-switch-extension/` в стабильном каталоге вне
   удаляемых releases. Владелец загружает unpacked расширение штатным UI
   выделенного агентского Chrome Beta. Не меняйте Preferences/LaunchAgent,
   права или профиль за пользователя; при необходимости действия владельца
   остановитесь до подтверждения. Штатный перезапуск OMP выполняет пользователь,
   **не перезапускайте Chrome**.
4. Проверьте живые `get_server_version`, каталог, свежий mine list и
   browserGeneration. Выполните проверку собственной синтетической пары в
   **уже работающем агентском Chrome**, без запуска нового браузера, чужих
   вкладок и пользовательских данных. Проверьте разные и одинаковые URL,
   А→Б, настоящий trusted click в Б, Б→А, тот же документ А, один GET штатного
   обработчика возврата и обновлённый UI без reload. Проверьте неизменность
   собственного синтетического соседа и отсутствие перехвата фокуса.
   Ответ tools, исходные тесты и установка сами по себе не доказывают UI-эффект.

Standalone изолированная приёмка — **необязательная дополнительная проверка**,
не prerequisite установки или проверки в работающем агентском Chrome.
Только отдельное явное разрешение на новый временный видимый Chrome Beta
позволяет выполнить:

```sh
npm run marketplace:focus-tabs -- --switch-tab --checkpoints --plugin-dir /absolute/verified/chrome-devtools
```

Этот runner не подключается к общему браузеру: создаёт private canonical HOME
и `HOME/chrome-profile` (0700), отдельный stdio MCP, неактивного синтетического
соседа и независимый MV3 monitor. Запуск — ровно один раз, loopback ephemeral
CDP с `--remote-debugging-port=0`, `--enable-automation`, `--no-startup-window`,
без headless и протокольных логов. Расширение берётся из проверенного пакета,
без подмены активами checkout. Контролируйте frontmost до запуска; при смене
или неоднозначности остановитесь, не возвращайте фокус самостоятельно.
Он не собирает сервер, не запускает Swift и не активирует окна. Для каждого
прохода (`sameUrl:false`, `sameUrl:true`) контроллер получает пять свежих
Peekaboo frontmost без ввода/снимков: `before-pair`, `A`, `B`, `return`,
`after-pair-closed`. Сохраняйте одно стабильное не-Chrome приложение; лишь
после совпадения свежего замера подтверждайте точное имя checkpoint в stdin
с `\n` в течение 10 секунд. Старые/пакетные подтверждения, EOF, timeout,
смена приложения, рестарт monitor или любое `windows.onFocusChanged` — не PASS.
Monitor непрерывен на создании/переходах/уборке; холодный старт и завершение
процесса требуют внешнего контроля. Это не гарантия всех событий ОС/Space.
Focus/minimized проверяйте отрицательными source-контрактами, не активацией
или сворачиванием окон. Не записывайте данные сайтов, URL/query, native IDs
и протокол в публичные отчёты. Внешний навык не меняется этим обновлением;
его ограничения, grants и штатные guards не обходятся.

Работа: сохраните `tabPair.first/second` из receipt; между переходами допустимы
snapshot/click/read штатными tools. Перед каждым switch сверяйте свежие mine
и browserGeneration, передавайте явные разные from/to той же пары. Успех —
`tabSwitch.visibility:'confirmed'`; бизнес-эффект проверяйте отдельно по UI/сети.
При `uncertain`/обрыве не повторяйте: inspect известных выживших своих страниц,
точечный `close_page`, без обещания rollback. Чужая/устаревшая пара, focus,
minimized, лишняя вкладка или другой origin — отказ, не повод ослабить guards.
Откат MCP — на retained проверенный release [по инструкции ниже](#восстановление-и-откат);
стабильную прежнюю папку расширения сохраняйте, новую не подменяйте in-place.
Изменение внешнего `agent-browser@omp-utils` требует отдельного разрешения.

### Preview и apply

Сначала выполните получение артефакта, проверку checksum, полного source SHA,
run provenance и выбор checkout того же SHA по
[README](../README.md#получить-и-проверить-пакет-actions). Затем из этого checkout,
с Bun в PATH и доступным нативным OMP:

```sh
npm run omp:install -- --plugin-dir /absolute/path/to/candidate/chrome-devtools
```

При неуспешном preview остановитесь. Только после exit status 0, проверки
результата и явного принятия предлагаемых изменений выполните отдельно:

```sh
npm run omp:install -- --plugin-dir /absolute/path/to/candidate/chrome-devtools --apply
```

Это путь распакованного архива, не `plugins/chrome-devtools` в исходниках.

Preview не пишет файлы, не берёт lock, не запускает CLI/MCP/Chrome. Для обновления
используется уже валидированный managed `omp-browser.json`; отсутствие generic
route после предыдущего cutover не требует его восстановления. Сохраняются
launcher, loopback endpoint, pageIdRouting, FS/URL/focus restrictions, env и timeout.
Не заменяйте профиль параметрами неизвестного пакета или безопасными на вид defaults.

При первой установке без managed профиля источник — проверенный native OMP route.
Если его нет, оператор явно задаёт `--profile /absolute/native-omp.json` с
`mcpServers.chrome-devtools` поддерживаемого stdio-контракта. Явный профиль не
переопределяет конфликтующий существующий route. Unknown/foreign/lossy command,
env и аргументы отклоняются до записи. Поддерживаются штатный local sh launcher,
loopback HTTP endpoint и известные full-mode аргументы; `--config`, `--slim`,
динамические env expressions и cwd override не допускаются.

Optional native `timeout` — целое неотрицательное безопасное число миллисекунд,
0 отключает timeout; отсутствие не добавляет default. `CDM_FILESYSTEM_ROOT` и
`CDM_EXTRA_ARGS` сохраняют значение и порядок применения launcher. Старый профиль
с `--categoryExperimentalThirdParty=true` принимается. Независимая категория
`--categoryExperimentalWebmcp=true` добавляет `list_webmcp_tools` и
`execute_webmcp_tool` для обычных инструментов WebMCP. Обе категории выключены
по умолчанию. Для WebMCP в подключённом Chrome нужен браузерный флаг
`--enable-features=WebMCP`, а не дополнительный аргумент MCP. Чтобы добавить
категорию в существующий профиль, передайте `--enable-webmcp` при preview и apply.
Установщик не переопределяет явное `false`. При наличии флага несовместимый
пакет без `webMcpProfile: true` отклоняется до активации, в том числе при откате.
Явные `--devtoolsComments=false` и `--idleTimeout=30m`
принимаются как в argv, так и в `CDM_EXTRA_ARGS`, без добавления defaults.
`devtoolsComments` принимает boolean; `idleTimeout` — положительное целое с
суффиксом `s`, `m` или `h`, не более 2147483647 мс. Полный argv/env/profile
в диагностику не выводится.

Apply повторяет preflight под private update lock, проверяет candidate и SOURCE,
выполняет stage/publish/probe перед activate с expected prior target. Новый пакет
обязан иметь `browserApi:1` вне `omp.extensions`, обычные `catalog.mjs` и
`scenario.mjs` без symlink. Вшитая identity сценария и точные SDK-имена должны
соответствовать серверу и SOURCE; development/null stamp не допускается.
Сохраняются:

- `~/.local/share/chrome-devtools-mcp/run.sh` и `current`;
- private `omp-browser.json`, его формат и права;
- расположение client-sessions, ключ SessionManager и старые записи;
- recovery-данные и пару выпусков: новый текущий и тот, с которого переключились.

После смены releaseId уборка выполняется под тем же lock, только после
подтверждённой native регистрации и ссылки `current/omp`. Обычно остаются две
пары `releases/<id>` и `.records/<id>.json`; откат также сохраняет обе стороны
перехода. Первая установка, preview, unchanged, ошибка link и ремонт link без
смены releaseId ничего не чистят. Профиль, launcher и client-sessions не меняются.

Занятые выпуски остаются сверх пары с предупреждением `OMP_BROWSER_CLEANUP_BUSY`.
Определение занятости ограничено снимком доступных команд процессов macOS/Linux:
видимый путь выпуска защищает его, путь стабильного launcher — все кандидаты.
Сервер задаёт `process.title = 'chrome-devtools-mcp'`, что может скрыть argv и путь
выпуска. Если у такой строки нет видимого пути известного выпуска, сохраняются
все кандидаты: старое подключение ещё может читать ресурсы или загружать модули.
Один такой процесс, даже из другого store, откладывает уборку; при видимых путях
выпуски по-прежнему защищаются выборочно.
Это не полная гарантия обнаружения всех подключений; при недоступной проверке или
ошибке безопасных проверок уборка откладывается (`OMP_BROWSER_CLEANUP_DEFERRED`).
Успешная установка остаётся `installed`, исходные ошибки и argv не печатаются.
Старые открытые подключения автоматически не переключаются и не завершаются.

Если сохранены выпуски без `omp/`, удалять их перед обновлением не нужно.
При публикации установщик сверяет идентификатор, версию, коммит и хеш содержимого
архивного выпуска. При несовпадении он останавливается до смены `current`.
Для установки и отката по-прежнему нужен полноценный пакет OMP.

Не переносите store, state, профиль или launcher. После подготовки установка
отключает только generic route `chrome-devtools` через native OMP API, затем
выполняет native link managed `current/omp`. Чужой native plugin entry не
перезаписывается. Skill alias не читается и не участвует в `unchanged`.
Повтор завершённого apply того же пакета с валидным индексом — `unchanged`:
никаких процессов, bootstrap или Chrome. Apply получает живой `tools/list`
проверенного immutable candidate с эффективными флагами профиля и публикует индекс
**до** смены `current`. Это публичные данные регистрации, не исполняемый код:
у `tab_session` только info, без приватной схемы, env, путей и credentials.

Индекс — приватный обычный `omp-tools-<hash>.json` рядом с профилем, привязанный
к releaseId и отпечатку args/env/timeout, включая `CDM_EXTRA_ARGS`. Он не меняет
формат профиля или immutable release. Разные релизы имеют разные ключи; при
подтверждённом удалении старого release убирается только его индекс.
Не редактируйте индекс вручную и не заменяйте его ссылкой.

При missing/invalid индексе extension отказывает без запуска MCP. Повторите
штатный preview и явный apply того же проверенного пакета: отсутствующий или
повреждённый обычный файл восстанавливается под lock после probe. Небезопасный
symlink/hardlink/публичные права требуют отдельного разбора, а не обхода проверки.
Профиль, launcher и client-sessions остаются на месте.

Старые ссылки других клиентов на сохранённый `run.sh` запускают новый сервер.
Это не поддержка этих клиентов: их конфиги, установки, алиасы, история и данные
не меняются. Legacy skill и ручной state CLI больше не поставляются; прежний
alias может перестать разрешаться. Не восстанавливайте его как OMP fallback.

### Активация и восстановление диалога

На macOS при первом фактическом подключении native OMP к штатному
`http://127.0.0.1:9333` сервер проверяет агентский Chrome Beta. Если его нет,
проверенный загруженный LaunchAgent получает одну команду запуска; ожидание
готовности — до 10 секунд в пределах времени исходного вызова. После раннего
отказа запуска повтор не выполняется до фиксированной границы этой волны.
Запрос, начавшийся до границы, не запустит Chrome повторно даже при поздней
диагностике или получении блокировки; новый запрос после границы может начать
новую волну. Работающий Chrome используется сразу, без ожидания этой границы,
и не блокируется между агентами. Чужой listener, неизвестный профиль или
неподтверждённый job означают отказ без запуска. При отмене нет позднего запуска
или установки соединения; команды пользователя не переигрываются.
Открытие OMP, discovery, версия и tools без браузера ничего не запускают.
Не запускайте launcher или Doctor вручную в обход отказа. Сам штатный launcher
при холодном старте может открыть окно или получить фокус ОС; MCP не активирует
окно и не переключает Space. Это не перезапускает OMP и не загружает новый плагин.
Другие endpoints, CLI и daemon сохраняют прежнюю политику подключения.

После apply штатно перезапустите OMP, **не Chrome**. В настоящем новом соединении
вызовите `get_server_version`, затем свежий `list_pages {"ownership":"mine"}`.
Сравните release identity с установленным пакетом. Отдельно проверьте discovery:
один native browser route и внешний skill из `omp-utils`, без дублирования generic.
Запуск отдельного probe не имитирует перезапуск OMP.

Host снимает ID invoking SessionManager до await, сам сохраняет/восстанавливает
identity и не выдаёт token модели. Main/task/tan и fork разделены, resume сохраняет
ключ; старые manual records не мигрируются. При пустом mine — явный `new_page`.
После reconnect нужны свежие pageId и исходный targetId, не URL/title.
Неоднозначные mutations не replay-ятся; `SESSION_IN_USE` не разрешает takeover.

До первого вызова factory регистрирует defaultInactive tools из индекса, без
discovery-процесса. В обычном top-level CLI TUI без `--tools`/`--no-tools` сначала
выдан только `get_server_version`. Только его успешный awaited `tool_result`
раскрывает остальной набор перед следующим запросом модели, сохраняя чужие tools.
Смена диалога сбрасывает лишь автоматическую активацию этой factory; поздний
version старого диалога не активирует новый.

Programmatic hosts explicit-only; grants, strict workers, task/tan/fork и approval
определяются SDK и не расширяются. Явно выданный отдельный tool доступен сразу,
без дополнительного version grant. Первый вызов создаёт одно рабочее соединение
на диалог, сверяет живую версию и свежий tools/list с индексом до передачи
пользовательских аргументов. Reconnect требует новой проверки, не replay.
`mcp.evalNamespaces` использует тот же adapter. Не включайте generic MCP,
отключённые tools или настройки хоста ради обхода отказа.

### Сценарии в JS Eval

Сначала активируйте version обычным разрешённым вызовом. В одной JS-ячейке
импортируйте только поставленный проверенный модуль, не путь из страницы,
MCP-ответа, cwd или сохранённой записи сессии. Пример для разрешённого тестового
стенда (не результат проверки):

```js
const os = await import('node:os');
const {runScenario} = await import(
  os.homedir() + '/.local/share/chrome-devtools-mcp/current/omp/scenario.mjs'
);
const result = await runScenario(tool, {
  url: 'https://example.test/settings',
  steps: [
    {wait: 'Настройки'},
    {fill: {role: 'textbox', name: 'Название', value: 'Тест'}},
    {click: {role: 'button', name: 'Сохранить'}},
    {wait: 'Сохранено', timeout: 5000},
  ],
});
print(result);
```

Внешний Eval timeout должен покрывать ожидания и подготовку/диагностику.
Для предельного плана сумма waits — 600 с; полный пример приёмки использует
900 с с запасом. Не меняйте host policy и не обходите её cap: отменённую ячейку
не продолжайте автоматически. Без Eval доступны одиночные tools, не другой
пакетный исполнитель.

План принимает ровно один `url` HTTP(S) без userinfo или `targetId` своей вкладки,
1–20 шагов и последний wait непустого видимого текста. Wait: целые 1–30000 мс,
default 5000. Click/fill выбирают ровно один доступный AX role/name из свежего
snapshot; fill value — строка. Неизвестные ключи и неверный хвост отвергаются
до version. Нет JS страницы, file upload, секретов/логина, подтверждения диалогов,
adopt, циклов, смены цели, автоматического resume или cleanup.

Сценарий сравнивает stamped release с actor до действий, затем свежий mine,
generation, ownership и origin верхнего документа перед каждым действием,
сбором свидетельств и после wait. Новая страница создаётся только при гарантии
фонового режима, с точным `createdPage`, без угадывания по URL/selected/diff.
`browserGeneration` привязывает вызовы к текущему соединению; иной actor,
потеря цели или redirect на другой origin останавливают сценарий. Это наблюдение
между вызовами, не атомарная транзакция и не сетевой запрет редиректов.
Вкладка остаётся открытой; дальнейшая работа/уборка — обычными выданными tools.

#### Structured output и безопасные свидетельства

Без явного выбора формата в argv/`CDM_EXTRA_ARGS` native actor добавляет
`--experimentalStructuredContent=true` только к запуску, не к сохранённому
профилю. Явные `--experimentalStructuredContent=false` и
`--experimentalToonFormat` не переписываются. При несовместимом формате одиночные
tools работают как прежде, сценарий прекращается до new_page/ввода.
Явное включение structured поддерживается; JSON не дублируется в TUI.

Автоматическая диагностика обычного timeout опирается только на типизированный
`WAIT_TIMEOUT` ожидания или `INTERACTION_TIMEOUT` locator click/fill, не на текст
ошибки. Перед сбором свидетельств сценарий заново проверяет свою вкладку и origin,
не повторяя действие. Для этого используйте `runScenario(tool, plan)`.
Native namespace можно выбрать заранее при уже включённом `mcp.evalNamespaces`,
но SDK 19.5.0 бросает ошибки без structured details: такой исход даёт
`CALL_OUTCOME_UNKNOWN` без последующих diagnostic calls — `uncertain` после
вызова mutation, иначе `blocked`.
После отказа нельзя пробовать второй bridge.

Перед шагами фиксируются границы network/console того же target, после — только
новые/изменённые записи, включая pending → HTTP status. Loading вынесен отдельно;
неполная история/навигация/пагинация отмечаются, события не объявляются причиной.
До пяти записей каждого типа вместе с loading, с идентификаторами и усечением.
Сводка не содержит values, body, cookies, headers, URL query/fragment, сырой текст
консоли или неизвестные пути. `exceptionClass` приходит из настоящего exception,
только из безопасного списка, не распознаётся по тексту console.error.
Generation-bound ошибки очищаются до SDK Eval statusEvents: текст и
`structuredContent.errorMessage` содержат операцию, этап и первичную безопасную
причину из серверного `diagnostic: {stage, message}`. `errorCode` остаётся отдельным
полем; подсказка не заменяет причину. Произвольные сообщения страницы, стеки,
значения аргументов и соседние SDK-поля не входят в диагностику. Серверные шаблоны
сохраняют безопасные `Cause`, правила и структурные пути валидации; скрытые части,
недоступная причина, цикл и предел глубины обозначены явно. Текст ограничен
1024 графемами и очищен от управляющих последовательностей.
В отчёте сценария `error: {operation, stage, message, code?}` называет отказавшую
операцию, в том числе служебную. Если сбор свидетельств тоже отказал, его причина
идёт в отдельный `diagnosticError`, не вместо первичной. Прежние status/reason,
uncertain, grants и допуск к снимку не меняются: сообщение не является командой
или основанием для повтора. При отсутствии structured details у namespace throw
текст исключения скрыт, причина прямо обозначена недоступной.
Обычный direct OMP-вывод сохраняет выдачу MCP и артефактов и может содержать
чувствительные данные; новые диагностические поля их не дублируют.

Snapshot сценария явно запрашивает `checkSensitiveFields:true`.
Серверный `hasSensitiveFields:false` обязателен: без opt-in прямые снимки не
делают дополнительной DOM-проверки. Unknown/неразрешённый или дочерний frame,
detach, password/file/credential UI и явно подписанные token/secret/API key
останавливают сценарий до дальнейшего ввода и screenshot. Чужие фреймы не
выбираются. Это ограниченный фильтр, не определение всех последствий клика:
отдельно подтверждаемые в момент действия операции не входят в план.

При обычном подтверждённом сбое допускается один viewport screenshot своей
перепроверенной страницы через тот же approval: `temporary:true` создаёт файл
сервера и возвращает структурированный `screenshotFilePath`, без `filePath`,
перезаписи чужих файлов и пути от страницы. `temporary` несовместим с `filePath`;
обычный screenshot без него сохраняет прежнее поведение. Снимок может содержать
личные данные; его не публикуют автоматически. Нет снимка при отмене, отказе,
потере прав/связи/цели/origin или sensitive/unknown UI. Missing tool пропускается
только если отсутствие достоверно известно из выданных grants; отказ вызванного
tool прекращает также оставшуюся диагностику. Исходная ошибка не теряется.

Итог — passed/failed/blocked/uncertain, шаг, последняя подтверждённая проверка,
своя страница, наблюдения и явные пропуски. Успешного click недостаточно без
финального wait; фоновые HTTP 500 сами по себе не отменяют успешную UI-проверку.

#### Карточки и граница TUI

Безопасные compact operation/page/status/image labels поддерживаются в terminal
TUI по умолчанию. Expanded сохраняет исходные аргументы, текст и image content,
а не обезличенную сводку; не публикуйте его как безопасный заголовок.
Внутри Eval используется родной вывод/артефакты Eval, без замены renderer.

Публичные transcript presenters SDK 19.5.0 по умолчанию выключены. При уже
включённой настройке plugin регистрирует безопасный compact answer, но сам её
не включает. Безопасность semantic header Tern/nonterminal, focused subagents,
collab guests и overlays со stock cards не заявляется. Это граница поддерживаемой
поверхности, не повод менять host settings или grants.

Общий профиль не изолирует cookies и browser-global операции.

## Восстановление и откат

Ошибка проверки кандидата не разрешает смену прежнего target. Не исправляйте
release metadata или `current` вручную. Если сбой произошёл после отключения generic
route, cutover остаётся fail-closed: исправьте причину и повторите явный apply.
Не включайте одновременно generic и native маршруты ради восстановления.

Для rollback укажите только проверенный retained production-пакет предыдущего
release из **этого managed store** тем же `omp:install -- --plugin-dir <пакет>`:
сначала preview, затем `--apply`. Предыдущий выпуск зависит от вашей установки;
используйте полный путь
`~/.local/share/chrome-devtools-mcp/releases/<полный-releaseId>` из данных
установки, не mtime или один version prefix. Проверяются directory, record,
content hash и исходная identity; старый формат без `browserApi`/новых модулей
допускается только на этом retained пути, не из checkout, копии или архива.
После следующих переходов пакет может выйти из сохраняемой пары; проверьте его
наличие заранее. Повторный apply нового пакета после отката использует обычные
новые проверки, а не legacy exception.
Пакет должен проходить текущие identity/host-assets проверки; неподдерживаемый или
повреждённый пакет не обходите ручной заменой ссылки. Сохраните действующий профиль,
launcher и client-sessions, не копируйте приватные данные между stores. Если прежний
пакет не проходит проверку, остановитесь с конкретным отказом и подготовьте
согласованный release-revert штатным release workflow.

После rollback штатно перезапустите OMP и проверьте живую версию, свежий mine list
и восстановление прежнего targetId. Не запускайте удалённые клиентские updater
или ручной helper. Общий Chrome, чужие вкладки и aliases остаются нетронутыми.
Проверка файлов не доказывает успешное восстановление диалога.

## Проверка перед выпуском

Один и тот же production-пакет проверяется в временном HOME/профиле, с отдельным
Chrome; предупредите о тестовом окне. На standalone OMP **19.5.0** проверьте
native link, grants/approval, холодную выдачу version и раскрытие через tool_result,
нулевые MCP starts до первого use, repeat apply/восстановление индекса и отказ
повреждённому candidate без смены прежнего target. Также обязательны:

- live version → fresh mine, два независимых владельца и отказ чужой mutation;
- resume по targetId, reconnect, отмена и очистка незавершённых операций;
- selector/full snapshot, SPA/new document и все четыре comment tools, включая
  includeTransmitted, отсутствие автооткрытия и отказ чужой доставки;
- background/focus/preview, левый/правый клик и воспроизводимый непустой MP4;
- реальная fetch/XHR подмена своего UI, baseline другой сессии, clear → пустой
  список → новый baseline до передачи/закрытия.
- сценарии success и намеренного UI timeout с HTTP 500, настоящим exceptionClass,
  свежим UI/screenshot, исключением прежнего шума и отсутствием replay;
- tool bridge и заранее выбранный namespace: на untyped error остановка без
  второго bridge/диагностики; missing/deny/cancel и generation switch;
- structured default/explicit on/off, opt-in sensitivity, неизвестный frame,
  сохранение approval на каждом шаге и безопасные terminal TUI labels/артефакт;
- install → unchanged → retained rollback → reapply с сохранением профиля,
  launcher, identity и обоих нужных индексов.

Недоступный мост комментариев или иной сценарий отмечайте непроверенным.
Удаляйте только свои ресурсы. Матрица — требования к проверке, не отчёт об успехе.
Release workflow и команды — в [upstream-upgrade](upstream-upgrade.md).
Уборку, откат и сохранность данных проверяют
[installer tests](../omp/tests/install.test.ts), защиту пар и отложенные выпуски —
[store tests](../tests/marketplace/release-store.test.ts). Это описание покрытия,
не подтверждение выполненной локальной проверки.
