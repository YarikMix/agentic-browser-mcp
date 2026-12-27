# Неполадки OMP runtime

Сначала получите и [проверьте артефакт Actions](../README.md#получить-и-проверить-пакет-actions).
В checkout того же SHA запустите [doctor](browser-doctor.md) для распакованного
пакета, не для каталога исходников без сервера:

```sh
npm run doctor -- --plugin-root /absolute/path/to/candidate/chrome-devtools
npm --silent run doctor -- --plugin-root /absolute/path/to/candidate/chrome-devtools --json
```

Doctor использует фиксированную безопасную диагностику на default loopback
`http://127.0.0.1:9333`, а не пользовательский manifest или managed профиль.
CDP, version identity, tools/list и успешный list_pages — разные факты. Успех
нового диагностического MCP не доказывает восстановление текущего OMP transport.

## Неверная версия или отсутствующие tools

Сравните живой `get_server_version` с SOURCE и OMP/server package установленного
release. После штатной [установки](unified-update.md#omp) перезапустите OMP,
не Chrome. Проверьте свежий discovery, один native route и затем mine list.
Не включайте параллельный generic маршрут и не устанавливайте upstream через npx
вместо проверки нашего пакета. Runtime Node: `^20.19.0 || ^22.12.0 || >=23`.

## Target closed, CDP timeout или неизвестный результат

Ошибка не доказывает, что Chrome закрыт. Не используйте kill/Quit/Browser.close
общего браузера, очистку общего cache или удаление пользовательского профиля.
Проверьте доступность endpoint и [ограниченный repair](browser-doctor.md#когда-разрешён-repair).
`--repair` может открыть тестовое окно Chrome Beta только после проверок.
При работающей Beta repair блокируется. Сначала сохраните работу и локализуйте
причину, не отключая safeguards, sandbox, grants или права доступа.

После reconnect сделайте свежий успешный `list_pages {"ownership":"mine"}`.
Сопоставляйте исходный targetId, не URL/title. Не повторяйте неоднозначную mutation:
прочитайте фактический результат. `SESSION_IN_USE` не разрешает takeover.

## Таймаут клика или ошибка новой вкладки

В [отчёте сценария](unified-update.md#сценарии-в-js-eval) найдите `error.operation`,
`stage`, `message` и, если есть, `code`. `diagnosticError` относится к сбору
свидетельств, а не к исходному действию. Не публикуйте сообщения без проверки.

- Таймаут не доказывает ни перекрытие, ни отсутствие нажатия. Сначала проверьте
  эффект на той же вкладке. `INTERACTION_OBSCURED` означает, что при проверке
  точку закрывал другой элемент. Не обходите его через JS или активацию окна.
- Если `navigate_page` вернул ошибку для URL/back/forward/reload, читайте
  исходную причину и список страниц. Обработанный beforeunload указан отдельно
  и сам по себе не является ошибкой. Не повторяйте переход для диагностики.
- Если `new_page` вернул ошибку навигации, вкладка может остаться открытой.
  Не открывайте её заново. [Сверьте координаты и прочитайте сеть и консоль](session-tabs.md#ошибка-первой-навигации).

### Как читать clickDiagnostic

Обычный click по UID, включая правый и двойной, возвращает `clickDiagnostic`
в structuredContent и одной компактной JSON-строке при обоих режимах structured
OMP проверяет только собственные data-поля закрытого контракта, без getters,
toJSON, прототипов и извлечения фактов из текста или SDK JSON-хвоста
Исходные текст ошибки, cause, коды и isError сохраняют прежний смысл
Текст может содержать личные данные, не публикуйте весь ответ

- `stage`, `dispatch` — этап и not-sent/attempted/returned/unknown
  Returned подтверждает возврат нативного вызова, не доставку или бизнес-эффект
- `delivery` — observed/other-target/partial/not-observed/unknown
  Observed требует matching trusted события нужной кнопки/кратности,
  но не гарантирует причинность при параллельном ручном вводе
  Hit в target — предшествующая проверка центра, не фактический получатель
  Фокус, down/up, синтетический click и отсутствие bubble не доказывают доставку
- `events` — до 32 отношений получателя с целью и относительных времён
  Capture не устанавливает defaultPrevented:false, complete читает конец dispatch
  `form` отделяет association, submitControl, invalid, submitObserved и отмену
  Собственный submit имеет отношение form, чужая форма не обновляет summary
- `network` — available/partial/unavailable и до 16 цепочек document/fetch/xhr/beacon
  Метод закрытый, unsupported становится other, status 100–599 не бизнес-результат
  Pending/finished/failed, безопасный errorClass, отмена/блокировка, кеш и SW
  сообщают только наблюдаемые факты без URL, headers, body или native IDs
- `effects` — переход, смена документа, same-document, dialog/popup без содержания
  Совместно с redirects допускается до 8 записей
  Счётчики ограничены 65535, относительные целые мс — 86400000
  Incomplete/truncated видимы, неизвестно не равно false/нулю

Пример отменённой формы после доставленного клика — не ошибка приложения:

```json
{
  "form": {
    "associated": true,
    "submitControl": true,
    "submitObserved": true,
    "submitter": "target",
    "trusted": true,
    "defaultPrevented": true
  }
}
```

Одновременно может наблюдаться POST со статусом 503, не повторяйте ввод
Проверьте эффект приложения отдельно по разрешённым UI/сетевым чтениям
При неизвестном ответе OMP не восстанавливает серверные факты и не повторяет клик

Явный `list_pages {"ownership":"mine"}` на точной собственной строке текущего
поколения может добавить `late:{state:"pending",elapsedMs:40}` к исходному отчёту
Pending — новых фактов нет, updated — новые факты или coverage,
complete — ограниченное наблюдение затихло, не форма или приложение успешно
DOM в late не продолжается, новые запросы разрешены строго до 5000 мс от dispatch
Хранение строго до 60000 мс от результата, чтение не продлевает срок
Новый ввод/переход, смена документа, владельца туда-обратно, target, поколения,
CDP, закрытие и dispose исключают late, default/all его не показывают
Время DOM отсчитывается от arming, сети — от host dispatch, не общий clock
Cross-origin API-запрос исходного документа допустим без адреса, наблюдение
новой чужой страницы или цепочки за границей документа не продолжается
[Проверки OMP](../omp/tests/session-pool.test.ts) и
[сценария](../omp/tests/scenario.test.ts) не заменяют GN/живую приёмку

### Как читать navigationDiagnostic

`new_page` и `navigate_page` возвращают ограниченные факты основного документа,
не пересказ страницы или произвольной сетевой ошибки
OMP сохраняет только проверенные собственные data-поля в
`details.structuredContent.navigationDiagnostic` и один безопасный JSON в тексте
Getters, прототипы, лишние ключи, неизвестные net-коды и несовместимые комбинации
не принимаются, а текст не используется как машинный источник
Исходные `diagnostic`, `error.message`, код и `createdPage` сохраняют свой смысл
Старый текст ошибки может содержать личные данные — не публикуйте весь ответ

- `operation`, `mode`, `outcome`, `stage`, `reason` — операция, режим, исход,
  первичная фаза или ожидаемый milestone и закрытая причина
  `attempted:true` подтверждает вход в API, не факт запроса или завершения
- `requests`, `httpStatus`, `committed`, `domContentLoaded`, `loaded` — разные
  наблюдения, пропуск поля не равен false или нулю
  HTTP 400–599 основного документа даёт `http-error`, но не меняет `isError`
  Это не заключение об ошибке API, логина или разрешений
- `netError` — точный код из закрытого каталога доверенного события основного
  запроса, не строка исключения, iframe, XHR или URL браузерной страницы ошибки
  `load-timeout` не означает `net::ERR_TIMED_OUT` и не доказывает DNS
  При позднем терминальном отказе неизвестного каталогу кода `late.state:complete`
  и `late.failed:true` сохраняют факт отказа без выдуманных `netError` или `canceled`
- `elapsedMs` — время до первого снимка, `responseMs` — до серверной доставки,
  `timeoutMs` — применённый таймаут, 0 означает отключённый
  Относительные целые ms ограничены 86400000, счётчики — 65535
  `events` содержит до 32 этапов, `redirects` — до 8 переходов с отношением
  origin без адресов, `truncated:true` отмечает усечение
- `timing` содержит только доступные сетевые фазы, нулевые значения допустимы
  `ttfbMs` измеряется до начала заголовков, download — после их окончания
  `resources.pending/failed` — контекст текущего документа по типам ресурсов,
  а не доказательство причины, `incomplete` отмечает неполноту
- `cleanup-warning` и `cleanupFailed:true` после успеха означают отказ удаления
  initScript, не ошибку навигации или разрешение повторной очистки
  При HTTP-ошибке и исключении первичный исход не заменяется cleanup

Пример таймаута до ответа, без утверждения о DNS:

```json
{
  "navigationDiagnostic": {
    "operation": "new_page",
    "mode": "url",
    "outcome": "uncertain",
    "stage": "response",
    "reason": "load-timeout",
    "attempted": true,
    "requests": 1,
    "elapsedMs": 1000,
    "timeoutMs": 1000
  }
}
```

Не повторяйте `new_page` или переход
При следующем разрешённом безопасном чтении получите явный
`list_pages {"ownership":"mine"}`, сверьте оба ID, владельца и поколение
Та же собственная строка может добавить `late`:

```json
{
  "state": "complete",
  "elapsedMs": 1200,
  "netError": "net::ERR_NAME_NOT_RESOLVED",
  "canceled": false
}
```

Первоначальная причина остаётся `load-timeout`, новые факты находятся только
в `late`, первый ответ не переписывается
`pending` означает отсутствие новых фактов, `updated` — новые нетерминальные,
`complete` — завершение load или доверенный сетевой отказ того же перехода
Одна запись живёт до 60 секунд от отказа без продления чтением
Смена перехода, target, владельца туда-обратно, поколения, disconnect или dispose
инвалидирует запись, общие/автоматические списки её не раскрывают

Пример ответа сервера с HTTP-ошибкой и успешным MCP-статусом:

```json
{
  "navigationDiagnostic": {
    "operation": "navigate_page",
    "mode": "reload",
    "outcome": "http-error",
    "stage": "post-action",
    "reason": "http",
    "httpStatus": 404
  }
}
```

HTTP 200 с `resources.pending.image:1`, подтверждённым commit/DCL, но без load
может закончиться `load-timeout`: ответ документа не равен загрузке всех ресурсов
Не назначайте зависший ресурс причиной отказа основного запроса
Обычный успех не раздувается, null у back/forward без подтверждённого перехода
сообщает `No document transition was confirmed`, не выдуманную сетевую ошибку
Новые поля не содержат URL, домены, page/script text, headers, body, credentials,
native IDs или raw errors и не дают разрешения на retry, навигацию или обход guards
[Проверки доставки](../omp/tests/session-pool.test.ts),
[остановки сценария](../omp/tests/scenario.test.ts) и
[протокольных фактов в Actions](../tests/NavigationDiagnostic.test.ts)

## Ошибка профиля или прерванная установка

Unknown/foreign/lossy route не заменяется defaults. Повторная установка использует
валидированный managed профиль. Не восстанавливайте отключённый generic route
ради повторного apply; не переносите профиль/state и не заменяйте `current`
вручную. Порядок — [безопасный повтор и исправленный выпуск](unified-update.md#восстановление-и-исправленный-выпуск).
API 2 использует новый корень, не читает старый store и не перенаправляет прежние
ссылки. Активный generic route, конфликтующая native регистрация и повреждённый
config требуют действий владельца до повторного preview. Старый retained-путь
не принимается как rollback. Условия живого перехода проверяет оператор отдельно;
неизвестные подключения или реестр запрещают переход.

## Нет прав на вкладку или файл

Явный read не присваивает target. При пустом mine откройте свою `new_page`;
adopt чужой/человеческой вкладки требует осознанного поручения.
FS/URL policy и grants не расширяйте ради прохождения проверки. Исправляйте
путь вывода в разрешённый каталог. Store/locks разбираются по
[правилам восстановления](session-tabs.md#store-и-ручное-восстановление),
не удаляются по возрасту. Общий профиль не изолирует cookies и авторизацию.

## Комментарии или видео недоступны

`devtoolsComments` включён по умолчанию, но явное отключение сохраняется.
Наличие четырёх tools в схеме не доказывает доступность живого моста браузера;
отказ неподдерживаемого браузера сообщите без бесконечных повторов. Открытие,
reveal, ответ и delivery требуют владельца, окно автоматически не открывается.

MP4 записывает только viewport целевой страницы; ffmpeg не нужен.
Проверьте разрешённый путь вывода, категорию debugging и поддержку штатной
записи подключённым Chrome. Фактическую запись подтверждает воспроизводимый
файл, не tools/list. `browserWindow`, WebM и прежние recorder-флаги удалены:
они дают отказ без файла, а не включают другой режим. Не ослабляйте ограничения.

## Пользовательский трек или CrUX не найдены

В исходниках 1.17 `performance_analyze_custom_track` читает последнюю запись.
Сначала запишите трассу; возьмите имя из `# Custom tracks`, не Main/Network/Frames.
Укажите `trackGroup` для одноимённых треков; min/max — абсолютные микросекунды
trace-clock из Trace bounds, не время от начала страницы. pageSize — 1–500
(50 по умолчанию), pageIdx начинается с 0. Страница за пределами не означает
отсутствие трека. «Field data not fetched» при выключенном performanceCrux
не равнозначно «no data for this page in CrUX» после запроса.

Наличие исходников/схем не подтверждает собранный пакет 1.17. Sync/build/gen и
полные проверки выполняются только в CI; локальная старая fixture не подходит.

## Пара вкладок недоступна или переключение не подтверждено

При `bringPagesToFront=false` выбор `select_page` меняет только адресата MCP.
`open_tab_pair`/`switch_tab` требуют совместимого проверенного пакета и opt-in
моста; наличие схем ещё не доказывает установку или живую поддержку.
Проверьте свежие `get_server_version`, каталог, `list_pages(ownership:mine)` и
browserGeneration в OMP. Нужны navigation, pageIdRouting,
JavaScript evaluation и `bringPagesToFront=false`; scenario не подходит.

Для сопровождения моста нужен одноразовый `--enable-extensions` в preview/apply;
категория без отдельного opt-in ничего не устанавливает. Ручное обновление через
Chrome UI не требуется. Читайте отдельный `tabBridge`: closed/legacy-process
откладывают проверку до первой пары после штатного restart OMP владельцем;
blocked/uncertain дают exit 2, не успех Chrome. Не удаляйте pending-барьер и
не повторяйте неоднозначную запись: сначала проверка эффекта и решение владельца.
При pending обе команды пары останавливаются до browser effects. После отдельной
проверки эффекта повторный явный apply может завершить только ту же попытку:
сверить её точный payload и живые ID/path/version/enabled, hello и cleanup без
повторной загрузки. Несовпадение или недоказанный исход сохраняют барьер;
обычные команды пары его не снимают.
[Подробности](unified-update.md#автоматическое-сопровождение-моста).
Не совпали ID/версия/файлы — остановитесь, не добавляйте разрешения расширению
и не редактируйте профиль. После ручного выбора другой
стороны между командами передавайте её текущий `fromPageId`, а не прошлый
`activePageId` из квитанции или выбранную страницу MCP. Reload того же origin
между командами допустим. Неверный from не вызывает активацию и не разворачивает
команду: если исправность пары подтверждена без воздействия, возможен отдельный
правильный вызов после свежего списка. Неоднозначный отказ этого не разрешает.
Чужая или устаревшая страница, смена origin/владельца, лишняя вкладка,
вмешательство во время вызова, focus/minimized дают отказ. Не переносите вкладки
и не исправляйте состояние активацией окна.
При `uncertain` или обрыве транспорта не повторяйте команду: свежим списком
сверьте выжившие свои страницы; закрывайте их по одной через `close_page`.
Откат не обещается; last-tab guard сохраняется.

Открытие ждёт `DOMContentLoaded` А, затем Б: по 20 000 мс, либо больший
действующий лимит страницы; отключённый таймаут остаётся отключённым.
Полный `load`, готовность приложения и вход в аккаунт не подтверждаются.
Редирект внутри origin допустим; смена origin А останавливает Б.
Живость и origin А проверяются повторно после последних проверок маркера Б
и моста, перед переходом Б; такой отказ остаётся на этапе `check-first`.

Корневая сессия открывается вручную по текущей browser target из
`Target.getTargetInfo` без ID, не по кэшу и не через автоматическое управление
Puppeteer. Подготовка ограничена пятью секундами; при отмене или истечении срока
поздняя сессия освобождается без продолжения операции и без повтора.

Отказ до создания пары содержит этап моста, например `open-browser-session`
или `attach-hidden-control`, и исходную причину. Это не доказывает, какая цель
исчезла в прежней попытке. При неопределённом открытии смотрите
`tabOperation.stage`: `create` — создание, `bind` — привязка и регистрация,
`verify` — проверка перед переходами, `navigate-first`/`navigate-second` —
переход А/Б, `check-first`/`check-second` — проверки после него, `finish` —
итоговое подтверждение и освобождение моста. OMP не извлекает этап из текста.
`survivingPageIds` и `unresolvedMarkers` описывают известный остаток, не откат.
После начала перехода вкладка сохраняется даже при таймауте; отмена ожидания
не гарантирует остановки навигации Chrome. Автоматически убираются только
доказанно нетронутые маркеры под прежними проверками владения и last-tab guard.

### Как читать tabDiagnostic

На ошибках **обеих** команд OMP выдаёт проверенный `structuredContent.tabDiagnostic`
и одну компактную JSON-строку `{"tabDiagnostic":…}` в тексте при structured=false
и structured=true. Машинный источник — только structuredContent текущего ответа,
не строка ошибки. Невалидный отчёт отбрасывается, неверные optional-поля опускаются;
пропуск не означает false. Getter, наследуемое поле, URL, лишний ключ или произвольное
вложение не добавляют фактов. Прежние `diagnostic`, исходная причина, `errorCode` и
`tabOperation` сохраняют собственный смысл; успешные `tabPair`/`tabSwitch` не расширены.

| Поля                                           | Как читать                                                                                                                                                                                                                                                               |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `operation`, `status`, `stage`, `reason`       | Обязательный минимум: open/switch, refused/uncertain, первичная фаза и закрытая причина; cleanup не заменяет первичную ошибку.                                                                                                                                           |
| `lastPassed`, `elapsedMs`, `limitMs`, `phases` | Последняя пройденная фаза, относительные целые ms и до 32 фаз с atMs/durationMs и optional bridgeStage. Диапазон 0..2147483647; navigation limitMs=0 означает отключённый таймаут.                                                                                       |
| `pair`                                         | preserved/invalidated/not-created/unknown — известная судьба пары, не разрешение на retry.                                                                                                                                                                               |
| `dispatch`, `chromeCall`, `effect`             | boolean или unknown: попытка mutating RPC, наблюдённый Chrome create/update и подтверждённый эффект соответственно. Не одно и то же и не бизнес-результат.                                                                                                               |
| `expected`, `observed`                         | Исходная ожидаемая активная сторона/видимости и последний снимок на этапе stage/atMs: active, tabCount, наличие сторон, focused/minimized. first/second стабильны; other — доказанно не член пары, unknown — не установлено. expected не является послепереходной целью. |
| `checks`, `navigation`                         | Проверки live/origin/document сторон, ownership/revision с value/stage/atMs; started/dom-ready с atMs/limitMs. dom-ready не означает готовность приложения.                                                                                                              |
| `visibility.first/second`                      | initial/expected/current, armed, confirmed, count, events, truncated; optional reason/lostAt/sampledAt/receiptOrder. confirmed — исторически пройденная проверка, не новый допуск после инвалидации.                                                                     |
| `bridge`                                       | Первичный stage, optional method/reason/chromeCall/effect, snapshot, events/eventsTruncated. Preparation refusal может не иметь снимка.                                                                                                                                  |
| `cleanup`, `remaining`, `truncated`            | Количество и безопасные kind/type ошибок cleanup, известные pages/markers (0..2), признак потери записей/насыщения. Не список raw ошибок и не обещание отката.                                                                                                           |

Visibility events — до 16 на сторону: order/state/trusted/armed. order действует
внутри одного документа; receiptOrder — порядок получения подтверждений сервером,
не общий DOM clock. sampledAt/lostAt: prepare/initial/arm/confirm/dispose.
Bridge events — до 16: scope markers/pair, закрытый type, side, order,
afterDispatch; order возрастает только внутри scope. Одна Chrome notification
может наблюдаться обоими scopes; DOM и native события не образуют общий clock.
Counts ограничены 0..255, order/receiptOrder — 1..255, cleanup.errors — до 30
записей kind observer/marker/bridge/release/snapshot и type
error/type/range/syntax/aggregate/unknown. OMP отбрасывает oversized массив, не
читает его хвост; первичный минимум сохраняется. Новый отчёт не содержит ID,
адресов, заголовков, page text, путей, nonce, абсолютного времени или raw causes.
Старый текст причины всё ещё может содержать личные данные — не публикуйте весь ответ.

Безопасный пример неверного from после доказанной read-only проверки пары:

```json
{
  "tabDiagnostic": {
    "operation": "switch",
    "status": "refused",
    "stage": "source",
    "reason": "wrong-source",
    "pair": "preserved",
    "dispatch": false,
    "expected": {"active": "first", "first": "visible", "second": "hidden"},
    "observed": {"active": "second", "stage": "source", "atMs": 2}
  }
}
```

Команда не разворачивается и не активирует вкладку. Только прежние guards и свежие
mine/generation допускают отдельный правильный вызов; строка preserved прав не даёт.
Не путайте это с pair-unavailable, membership-changed, document-changed или external
interference: у них нет гарантии сохранения пары.

Безопасный пример серверного ответа после потери результата activate:

```json
{
  "tabDiagnostic": {
    "operation": "switch",
    "status": "uncertain",
    "stage": "dispatch",
    "reason": "unknown",
    "pair": "invalidated",
    "dispatch": true,
    "chromeCall": "unknown",
    "effect": "unknown"
  }
}
```

Отправка известна, выполнение Chrome и эффект неизвестны: **не повторять**. Если
потерян весь MCP-ответ, этот полный серверный отчёт может вообще не дойти. OMP не
копирует старые snapshots: локальный минимум содержит только operation/status/stage/
reason. Ошибка аргументов — validation/invalid-arguments; отсутствие свежего списка,
неверное поколение или caller — admission/admission-denied; setup отказ —
setup/unavailable; закрытый pool — availability/unavailable. Потеря transport,
reconnect или смена поколения во время ответа — connection/connection-failed с
uncertain. Исключение уже отправленного вызова при живом transport —
execution/unknown с uncertain. Нет выдуманных dispatch:false, pair или elapsedMs.
Отмена остаётся отменой, не искусственным MCP-ответом; полный отчёт не обещается.
Диагностика не меняет errorCode/generation, права, proofs, дедлайны и политику retry.

После PR → CI → merge проверенного SHA проверьте пакет main, расширение и
схемы, установите MCP и расширение, затем проверяйте собственную синтетическую
пару в уже работающем агентском Chrome. Новый браузер для этого не запускается.
Standalone изолированная проверка необязательна и требует отдельного явного
разрешения; её monitor и Peekaboo evidence не заменяются конечным состоянием
Chrome. Единый runner в `--switch-tab` проверяет сначала фоновые
`new_page`/`select_page`, затем пару. Он подтверждает Б выбранной, проверяет
отказ foreground-аргумента без изменения выбора, затем требует перехода Б → А
между двумя созданными собственными страницами. Отказ или успешный no-op
не становится успехом из-за неизменного foreground. При ошибке открытия Б
учитывайте оба известных `createdPage`, а не совпадающий URL соседа; уборка
требует свежих обоих ID, owner=self и того же origin. Дубли receipt не разрешают
закрывать один target дважды. Неизвестный результат не повторяйте. Отсутствующий checkpoint,
смена приложения или PID, рестарт monitor и отказ уборки исключают успех.
Исходный `--bridge-only` проверяется отдельно, не подменяет пакет и также
требует внешних `--checkpoints`. Подмена имени/ID, прав, состава или ссылки
расширения отклоняется до запуска Chrome.
Не подменяйте возврат запросом `fetch` или синтетическим событием.
Порядок установки и исправленного выпуска — [здесь](unified-update.md#пара-вкладок-opt-in-и-приёмка).
