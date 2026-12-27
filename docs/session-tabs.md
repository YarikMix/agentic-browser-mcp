# Свои вкладки и восстановление сессии

Каждый stdio MCP-процесс обслуживает свою логическую сессию. `new_page`
записывает владельца до навигации; page mutations, произвольный JavaScript,
фокус и закрытие требуют текущего владельца. Чужая или непринятая вкладка
не изменяется. Явные snapshot/screenshot/console/network reads не требуют adopt.
Это координация сотрудничающих клиентов, не sandbox от доверенного CDP/FS доступа.

Устанавливайте проверенный production-пакет по [инструкции](unified-update.md).
Фактический release определяет живой `get_server_version`, не этот документ.
После установки перезапускается OMP, не общий Chrome.
Открытые вкладки не принимайте автоматически.

## OMP: обычная автоматическая работа

После [OMP-only установки](unified-update.md#omp) модель использует
`get_server_version` → свежий `list_pages {"ownership":"mine"}` → задачу.
При пустом mine для новой задачи явно открывается `new_page`; выбранная чужая
страница не становится своей. Продолжение сопоставляет исходный `targetId`,
не URL/title. Старые числовые ссылки после CDP/stdio reconnect не допускаются,
пока успешно не завершён свежий список; failed/aborted list барьер не открывает.

Host снимает ID вызывающего SessionManager до await. Разные main/task/tan
диалоги имеют разные actors; fork получает новый ключ, resume сохраняет свой.
Registry ID, cwd и унаследованный env не используются. Host сам вызывает
серверный `tab_session {action:"bootstrap",client:"omp",conversationId:…}`;
ответ содержит только `status: created|existing|resumed` и `sessionId`.
Credentials остаются в private state. Модель не читает ID/state/token и не
выполняет helper/bootstrap/resume. Её schema tab_session допускает только info
без токена. Сервер принимает только info или bootstrap с `client:"omp"` и
`conversationId`; action resume и поля resumeToken/includeResumeToken запрещены,
даже includeResumeToken=false. Отказ происходит до изменения сессии.
Factory читает проверенный release/profile-bound локальный индекс без процессов.
Каждый actor сверяет версию и живой tools/list до browser calls; diagnostic
get_server_version работает без Chrome и без создания ownership identity.
Отсутствующий/неверный индекс не запускает MCP: восстановление — явный apply
проверенного пакета, без ручной правки индекса или профиля.

Новый transport восстанавливается следующим явным обычным вызовом. Mutation
с неоднозначным результатом не replay-ится: сначала fresh list/read и проверка
эффекта. SESSION_IN_USE не запускает polling, manual release или takeover;
следующий явный вызов может повторить обычное setup. Ошибки state не считаются
missing. Новый OMP namespace не переносит старые manual records.

SDK определяет grants и approval: strict workers остаются без extension tools,
явные non-strict списки и root --tools/--no-tools не расширяются. Только обычный
top-level CLI TUI без явного выбора tools сначала получает get_server_version;
его успешный awaited tool_result раскрывает tools перед следующим model request.
Явно выданный отдельный tool доступен без дополнительного version grant.
При mcp.evalNamespaces маршрут может быть представлен как namespace, но вызывает
тот же adapter/actor с прежним approval, а не второй generic MCP.
Actors разделяют Chrome, cookies и browser-global операции, не отдельные профили.

Managed actor, installer, probe и launcher используют один разбор argv и
буквального `CDM_EXTRA_ARGS`. Только `--filesystemRoot`/`--filesystem-root`
и `CDM_FILESYSTEM_ROOT` задают корни, без смешения источников и скрытого временного
дополнения. Отсутствие корней сохраняет прежний временный каталог launcher.
Managed запуск не обнаруживает сторонние config и не наследует чужие CDM-флаги
или opt-in third party. Явные запреты JS, focus, URL, статистики и CrUX, timeout 0
и structured=false сохраняются; последний extra имеет приоритет. Сценарий без
structured останавливается до мутации. Удалённые алиасы и форматы не мигрируются;
точный [контракт профиля](unified-update.md#omp) проверяется до записи и запуска.

Нужны нативные loader, SessionManager и grants API OMP, а не точный номер хоста.
Release identity сервера и пакета по-прежнему проверяется строго. Перед выпуском
один новый пакет проверяется на standalone **19.5.0** с реальным изолированным
Chrome; три dev-пакета SDK закреплены на **19.5.0**, runtime SDK не копируется.
Неизвестная версия не считается проверенной; legacy MCP не служит fallback.

## Cookie

`list_cookies` и `delete_cookies` доступны только в полном MCP Network.
Оба требуют явных положительного `pageId` живой своей вкладки и точного
хранимого `domain`, даже при выключенном pageIdRouting. Вкладка выбирает
BrowserContext: изменения видны всем его вкладкам, но не другим контекстам.
Инструменты не меняют фокус, URL, localStorage, кэш и не перезагружают страницу.

`list_cookies {"pageId":7,"domain":"api.example.test","name":"solution429"}`
возвращает только метаданные без значений. `.example.test` и `example.test`
различаются; URL, маски, suffix-match и автоматическое расширение запрещены.
IDN передаётся в каноническом ASCII/punycode. Имена и пути — недоверенные данные.

```json
{
  "pageId": 7,
  "domain": "api.example.test",
  "selection": {
    "kind": "one",
    "name": "solution429",
    "path": "/",
    "partitionKey": null
  }
}
```

Этот `delete_cookies` выбирает обычную cookie по точным имени и пути.
Пропущенные path/partitionKey не ограничивают отбор: при нескольких совпадениях
`ambiguous` ничего не удаляет; уточните выбор свежим списком. Объект
`partitionKey` требует sourceOrigin и hasCrossSiteAncestor для точной CHIPS.
Непредставимая запись даёт `unsupported`, не превращается в обычную.

`selection: {"kind":"all","confirmDomain":"api.example.test"}` удаляет все
пути и разделы только точного domain. Повтор домена в MCP не доказывает согласия.
OMP перед отправкой требует отдельного выбора в основном интерактивном TUI
(также через Eval/namespace), предупреждая об общей области и риске выхода.
Отказ/закрытие/таймаут, отсутствие UI, потеря прав, цели или соединения означают
нет отправки. Нельзя дробить all на one ради обхода подтверждения.
Другой доверенный MCP-клиент обязан получить согласие сам.

`deleted` означает отсутствие выбранных записей при контрольном чтении;
`not_found` не доказывает правильность домена. `remaining` сообщает остаток,
`uncertain` — неизвестный исход: проверить fresh mine/list и эффект приложения,
не повторять автоматически. Cookie может вернуться после проверки; откат
пакета и смена владельца её не восстанавливают. Активная сырая Puppeteer CDP
трассировка возвращает `COOKIE_PROTOCOL_LOGGING_ENABLED` до чтения хранилища.

Проверки: [изолированный Chrome](../tests/fork-cookies.test.ts),
[схемы каталога](../tests/marketplace/check-server.test.ts),
[OMP consent](../omp/tests/session-pool.test.ts).

## Сценарий и generation

Поставляемый `scenario.mjs` вызывается из одной JS Eval-ячейки через выданные tools,
не через собственный CDP. Полный пример и формат плана —
[в инструкции](unified-update.md#сценарии-в-js-eval). После version сценарий делает
fresh mine; новая фоновая страница берётся только из точного createdPage, прежняя —
по единственному owner=self targetId. Перед каждым click/fill — новый snapshot,
один доступный role/name, UID только из него. Все вызовы привязаны к
browserGeneration; потеря actor/владельца/цели останавливает следующие mutations.

Разрешён только origin верхнего документа: redirect на логин или другой origin
останавливает сценарий без screenshot. Чужие/неразрешённые frames не обходятся.
`checkSensitiveFields` остаётся необязательным прямым API сервера, но сценарий
не запрашивает opt-in и не требует `hasSensitiveFields:false`
Положительный или неизвестный сигнал, имена узлов и признаки
`protected/password` или `inputType:password/file` не блокируют страницу,
в том числе в ответах `wait_for` и перед диагностическим снимком
Заменяющей проверки поля или цели нет: сценарий сам не защищает от выбора
чувствительного поля, авторизацию по-прежнему выполняет пользователь
Проверки: [сценарий](../omp/tests/scenario.test.ts)
Нельзя пакетно выполнять отдельные моментные подтверждения внешних действий

Сбор свидетельств возможен при `WAIT_TIMEOUT` для `wait_for` или
`INTERACTION_TIMEOUT` для `click`/`fill` через обычный мост. При исключении
без structured details в namespace SDK 19.5.0 сохраняется сообщение, но не
восстанавливается код из текста. Если исход неизвестен (`CALL_OUTCOME_UNKNOWN`),
не меняйте мост, не повторяйте действие и не запрашивайте снимок автоматически.
Вкладка остаётся открытой. Текст исключения и цепочка `cause` в отчёте и
событиях Eval могут содержать личные данные.
Наличие полей и неизвестный сигнал проверки не отменяют снимок при таймауте
Он может содержать личные данные
Снимки `temporary:true` и network/console observations не публикуются автоматически
Безопасные compact labels гарантируются для terminal TUI, не для stock semantic
Tern/subagent cards.

## Ошибка навигации своей страницы

Исключение `navigate_page` для URL, back, forward или reload возвращает ошибку
с исходной причиной и списком страниц. Результат обработки beforeunload
сохраняется, временный initScript снимается. Сам принятый или отклонённый диалог
без исключения не означает отказ. Ошибка не доказывает отсутствие перехода:
сначала проверьте текущую свою вкладку, не повторяя навигацию автоматически.

Первичный `navigationDiagnostic` фиксирует только факты к первому отказу
`responseMs` может включать последующую очистку и доставку, не переписывая
`elapsedMs`, причину или исход
При обычном безопасном чтении сделайте явный `list_pages {"ownership":"mine"}`
и сопоставьте точные `id` и `targetId` собственной строки в текущем поколении
Только там может появиться `navigationDiagnostic.late` с pending/updated/complete,
например поздний DNS-отказ или завершение того же перехода
Не меняйте origin/access safeguards и не повторяйте навигацию ради сведений
Запись ограничена 60 секундами от отказа и теряется при смене перехода,
цели, владения, поколения или соединения, даже если владелец вернулся обратно
Отсутствие отчёта не означает отсутствие запроса или успешную загрузку
[Подробности и примеры](troubleshooting.md#как-читать-navigationdiagnostic)

## Ошибка первой навигации

Если `new_page` создал вкладку, но первая навигация завершилась ошибкой,
вкладка, владение и уже собранные сеть/консоль сохраняются. Исходная ошибка
не означает успешную загрузку. Ответ содержит `createdPage={id,targetId}`
и отдельную строку `Created page: pageId=7 targetId=target-A`, если исходная
цель ещё жива. OMP сохраняет эту пару в подтверждённом generation-bound
ответе, а сценарий — в `report.page`, останавливаясь без шагов и evidence.

Не повторяйте `new_page` или навигацию для диагностики. Сначала получите
свежий `list_pages {"ownership":"mine"}`, сверьте оба идентификатора,
владельца и текущий origin; после reconnect сопоставьте исходный `targetId`
со свежим `pageId`. Затем читайте `list_network_requests` и
`list_console_messages` с точным свежим `pageId`. Закрывайте отдельно через
`close_page` с этим же `pageId`: штатные ownership и last-tab проверки остаются.
Координаты создания сами по себе не дают допуска к действиям. Потеря ответа,
неподтверждённый исход или отсутствие пары не доказывают отсутствия вкладки;
адрес из текста ошибки не восстанавливайте.

OMP передаёт проверенный `navigationDiagnostic` также без явно переданного
`browserGeneration`, но только из ответа текущего соединения
Сценарий при доступном structured источнике сохраняет его в
`report.navigationDiagnostic`, рядом с `report.page`, и не продолжает шаги или
сбор свидетельств после отказа создания
HTTP 404/503 основного документа сами по себе не устанавливают `isError`
Предупреждение удаления initScript после успеха даёт `cleanup-warning`, а не
повторную очистку или навигацию

## Список и identity страницы

По умолчанию `list_pages` показывает все разрешённые страницы. Строки содержат
`targetId`, `owner=self`, `owner=other:<sessionId>` или `owner=unowned`, а также
`canClose`. При включённом `--experimentalStructuredContent` те же сведения
находятся в `pages[].targetId` и `pages[].ownership` (`state`, `ownerSessionId`,
`canClose`). Пустой отфильтрованный список опускает поле `pages` и секцию Pages;
это успешный ответ, не ошибка. `canClose` описывает право владельца; правило
последней страницы всё равно проверяется непосредственно перед закрытием.

Список, снимок, автоматический выбор и `select_page` ничего не присваивают.
Совпадение URL/title у человека и двух агентов ничего не связывает. Popup и
вкладка, открытая кликом со своей страницы, остаются непринятыми.

## Переподключение

Разрыв CDP в живом McpServer сохраняет сессию. После reconnect сначала снова
вызовите `list_pages`: локальные `pageId` меняются. Для сопоставления используйте
исходный `targetId`, в аргументы передавайте свежий `pageId`. Навигация/reload
сохраняют владельца при том же target. После остановки stdio OMP восстанавливает
свою identity сам; ручной token/helper/resume модели не нужен.

Shutdown и падение MCP не закрывают вкладки и не снимают принадлежность. Нет TTL
для владения живым target; отсутствие владельца в сети не разрешает takeover.
`idleTimeout` выключен по умолчанию. Явный timeout после безопасной очистки
отключает своё соединение, не закрывая подключённый Chrome. Отмена ответа не
освобождает guard незавершённой операции.

## Принятие, освобождение и передача

`pageId` в примерах каждый клиент берёт из собственного актуального списка.

```text
manage_page_ownership {"pageId":3,"action":"adopt","confirm":true}
manage_page_ownership {"pageId":3,"action":"release","confirm":true}
```

`adopt` принимает только непринятую видимую вкладку, в том числе вкладку человека.
Из двух одновременных adopt успешен ровно один. Чужую запись adopt не перезаписывает.
`release` выполняет текущий владелец; вкладка остаётся открытой и становится
непринятой. Без `confirm=true` обе операции возвращают ошибку параметров.

Для передачи A предлагает вкладку и отдельно передаёт секрет B:

```text
manage_page_ownership {"pageId":3,"action":"offer"}
```

Ответ содержит `transferToken` и `expiresAt`. Владелец пока A. B вызывает с номером
этой вкладки из своего списка:

```text
manage_page_ownership {"pageId":7,"action":"accept","transferToken":"<transferToken от A>"}
```

После успеха B — владелец, A получает `TAB_OWNED_BY_OTHER` при close. Выбор страницы
у другого клиента не меняется. A может отменить ещё действующее предложение:

```text
manage_page_ownership {"pageId":3,"action":"cancel"}
```

Предложение действует 10 минут. Новый offer заменяет предыдущий; cancel, release
и close аннулируют его. Повторный accept, истёкший/заменённый токен, другой target
или browser и передача себе возвращают `TRANSFER_INVALID`. В реестре сохраняются
только хеши токенов; обычные списки, ошибки, debug-логи tools и telemetry
токенов не содержат. Только явный ответ offer содержит секрет передачи — его
не публикуйте. transferToken не восстанавливает сессию и принимается только
действием accept для предложенной вкладки.

## Отказы и границы

| Результат                                 | Действие                                                                         |
| ----------------------------------------- | -------------------------------------------------------------------------------- |
| `TAB_UNOWNED`                             | Для нужной вкладки осознанно выполните adopt с confirm                           |
| `TAB_OWNED_BY_OTHER`                      | Запросите offer у владельца; force takeover отсутствует                          |
| `TAB_NOT_FOUND` или ошибка старого pageId | Обновите список; действие не переносится на другую вкладку                       |
| `OWNERSHIP_BUSY`                          | Lock занят; ожидание ограничено 5 секундами, повторите после завершения операции |
| `OWNERSHIP_STORE_UNAVAILABLE`             | Исправьте права/схему/доступность store, сохранив записи                         |
| `BROWSER_ID_UNAVAILABLE`                  | Нужен поддерживаемый browser endpoint с настоящим UUID                           |
| `TAB_LIST_REQUIRED`                       | Новый успешный list_pages и свежие параметры; не повторять старую mutation       |
| `SESSION_CLIENT_MISMATCH`                 | Actor уже привязан к другому host key; не подменять identity                     |
| Последняя страница                        | Оставьте её открытой; два конкурентных close сохраняют одну страницу             |

Если store или идентичность недоступны, список доступен как `owner=unknown` с
`errorCode` и `canClose=false`. Это не `unowned`; `ownership=mine` возвращает
явную ошибку. Некорректная схема, symlink или ошибки доступа блокируют close и
изменения владения. Ошибки схемы MCP-параметров проверяются до выполнения действия.

Ключ реестра — browser UUID из фактического `/devtools/browser/<uuid>` и target ID,
а не host:port. Разные адреса одного UUID используют тот же namespace. Рестарт
Chrome на прежнем порту даёт новый UUID; старые записи не применяются даже при
resume прежней сессии. Восстановленные Chrome вкладки надо явно принимать.
Подключённый endpoint без распознаваемого UUID, в том числе меняющий его прокси,
не поддерживает общее владение. Просмотр остаётся доступен с unknown.
Серверный pipe-браузер получает отдельный случайный namespace на срок жизни
экземпляра; соединить так независимые процессы или восстановить его после restart
не обещается.

Общий typed pageEffect dispatch держит проверку владельца, page.init (включая
неблокирующую legacy focus emulation), handler и завершение его эффектов внутри
одного target lock. Read paths не запрашивают focus. Известный modal не блокируется
новой focus-командой до handle_dialog или отказа. Plain evaluate_script защищает
страницу тем же guard; explicit worker branch не трогает selected page/dialog и
не принимает dialogAction. Close/network/ownership не захватывают lock повторно.

Каталог инструментов один, без slim. Явный new_page создаёт собственную вкладку;
навигация, evaluate_script и снимки сохраняют правила uid/pageId и владения.
Клиент старой сборки или с другим реестром и ручные действия человека не
получают гарантий этого протокола.
Browser context и isolatedContext сами по себе не дают прав на все вкладки.

## Store и восстановление блокировок

API 2 хранит приватные credentials новых диалогов отдельно:
`~/.local/share/agentic-browser-omp/client-sessions`. Старый private store не
читается и не переносится; чистый старт не восстанавливает прежние диалоги.
Это **не** второй реестр прав на вкладки. `DEFAULT_TAB_OWNERSHIP_DIR` ниже не
меняется, ключ остаётся browser UUID + targetId. Для живого перехода оператор
отдельно подтверждает завершение прежних подключений, отключённый автозапуск и
использование ими этого штатного реестра. При неизвестном/ином пути переход
запрещён; недоступная старая сессия не разрешает захват или удаление записей.
Новая identity после reconnect восстанавливается штатным private bootstrap;
resumeToken остаётся внутренними credentials, не аргументом или ответом модели.

По умолчанию store расположен в `~/.cache/chrome-devtools-mcp/tab-ownership/v1/`.
Нерелоадный `--tabOwnershipDir <absolute-path>` задают при запуске: все
сотрудничающие процессы должны использовать один каталог. Каталоги имеют режим
0700, файлы — 0600. В metadata нет URL, title или содержимого страниц.

Исчезнувшие targets очищаются только после успешного полного CDP-снимка того же
browser UUID с проверкой revision. Разрыв связи и отфильтрованный список не повод
удалять запись. Исторические browser namespaces автоматически не удаляются:
нельзя доказать, что удалённый Chrome навсегда умер. Небольшие metadata-файлы могут
накапливаться; фонового уборщика нет.

При аварии lock автоматически восстанавливается только на том же host при
подтверждённом ОС отсутствии PID (`ESRCH`). Живой/переиспользованный PID, ошибка
проверки, незаписанный identity после mkdir и оставшийся recovery-gate требуют
ручного разбора. Heartbeat/возраст lock не дают права его удалить.

Ошибка освобождения lock (`unlink`/`rmdir`, чтение identity) кешируется в этом
процессе. Восстановить доступность FS и повторить операцию недостаточно: повторный
release возвращает прежнюю ошибку. Если `owner.json` сохранился, после остановки
владеющего процесса другой процесс сможет восстановить lock по `ESRCH`. Если
удаление `owner.json` прошло, а `rmdir` отказал, оставшийся каталог уже не содержит
identity: перезапуск не даёт основания автоматически его удалять. Нужна ручная
уборка после остановки участвующих процессов по правилам ниже. Ограничение
касается target/session locks и close-gate; застрявший close-gate блокирует close
для всего этого browser UUID. Автоматического retry cleanup в этой версии нет.

Ручная уборка — отдельная операция оператора: остановить участвующие MCP
процессы, проверить нужные browserId/targetId и живые вкладки, сделать резервную
копию store и удалить только проверенные устаревшие записи/namespace или аварийный
lock/gate. Пути хешированы: сопоставлять их нужно с JSON metadata, не угадывать по
именам. Без подтверждения смерти Chrome namespace не удалять. При потере
приватного состояния OMP снятие конкретной записи допускается только после
этой остановки и проверки; ручной выдачи токена, resume или инструмента
принудительного присвоения нет.

## Контракт guarded-операций

Независимый модуль `src/ownership/` экспортирует типы из `types.ts`:

```ts
interface TabKey {
  browserId: string;
  targetId: string;
}
type TabOwnership = {state: 'unowned'} | {state: 'owned'; sessionId: string};
interface OwnershipGuard {
  getOwnership(tab: TabKey): Promise<TabOwnership>;
  assertOwner(tab: TabKey): Promise<void>;
  withOwnedTab<T>(tab: TabKey, action: () => Promise<T>): Promise<T>;
}
```

Guard привязан к сессии, публичный ID не является полномочием. На McpContext:
`assertPageOwner(pageId)` — диагностика, `withOwnedPage(pageId, async () => effect())`
— проверка и эффект под одним lock конкретного target. Callback не должен повторно
захватывать этот guard. `assertPageOwner` отдельно от эффекта не защищает от гонки
с передачей владения. Глобальной блокировки действий Chrome нет; только close
дополнительно использует общий browser close-gate для сохранения последней страницы.

Точки интеграции: `src/index.ts`, `src/McpContext.ts`,
`src/McpPage.ts`, `src/McpResponse.ts`, `src/tools/pages.ts`, `src/tools/ToolDefinition.ts`,
`src/ToolHandler.ts`, `src/BrowserManager.ts`, `src/BrowserTargetSnapshot.ts`, `src/config/mcp-options.ts`,
`src/telemetry/transformation.ts`,
`src/TabOwnershipContext.ts`, `src/ownership/TabRegistry.ts`,
`src/network/{NetworkOverrides,PageNetworkOverrides}.ts`, `tests/mocks.ts`,
`tests/utils.ts`, профильные тесты/snapshots и `README.md`. Generated MCP-справочники
и metrics обновляются через `npm run gen` в CI; готовый plugin server собирается и
устанавливается отдельным согласованным этапом.
