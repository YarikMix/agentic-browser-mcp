# Отличия нашего форка от upstream

Это действующая карта доработок независимого
[Agentic Browser MCP](https://github.com/YarikMix/agentic-browser-mcp).
[Архитектура](architecture.md) показывает путь вызова и тесты по симптомам.
Перед [обновлением upstream](upstream-upgrade.md) сверь решения ниже с кодом.

## База и границы

- Upstream: [ChromeDevTools/chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp),
  тег `chrome-devtools-mcp-v1.17.0`, commit `926947a31681253ff8630990582988e2a820ab73`.
  GitOrigin-RevId: `f14b7ed8316b705bad7ebb14df8ef3a85f00ac85`.
  Это база исходников, не утверждение о собранном выпуске.
- Приняты upstream GN/Ninja, lazy McpContext, AbortSignal и TaskRunner.
  Версию и исходный commit готового плагина читай из `SOURCE.md` внутри
  [проверенного артефакта Actions](../README.md#получить-и-проверить-пакет-actions);
  в checkout этого файла и готового сервера нет. Они не являются upstream-базой.
- `src/` содержит и upstream, и наши изменения. `marketplace/`, `omp/` и
  `plugins/chrome-devtools/` обслуживают native runtime OMP.
  `plugins/chrome-devtools/server/` — результат сборки, не место ручного исправления.
- Наиболее чувствительны изменения upstream в `McpContext`, bootstrap/dispose
  сервера, маршрутизации страниц, схемах tools и работе с CDP-сессиями.
  Отсутствие текстовых merge-конфликтов не доказывает совместимость.

Upstream — только донор. Исключённые подсистемы, старые пути и совместимость
не восстанавливаются без отдельного запроса; при переносе проверяются реальные
вызовы, динамические имена, GN, fixtures, тесты и состав пакета.

## 1. Работа без перехвата фокуса

Решение для 1.17: сохранить background/preview; добавить ограниченную opt-in
пару вкладок, не разрешая переключение произвольных существующих вкладок.
Наличие исходников не означает проверенную поставку или установку.

**Зачем:** общий Chrome не должен мешать работе пользователя и других агентов.

- Интеграция: [options](../src/config/mcp-options.ts),
  [инструменты страниц](../src/tools/pages.ts), [McpContext](../src/McpContext.ts),
  [BrowserManager](../src/BrowserManager.ts), [McpPage](../src/McpPage.ts).
- Сохранить: при `--bringPagesToFront=false` новые страницы открываются в фоне,
  выбор страницы не поднимает окно; `background`/`bringToFront` скрыты из
  соответствующих MCP-схем. Явное пользовательское включение флага поддерживается.
  `--backgroundNewPages=true` также скрывает `background` и принудительно открывает
  новые страницы в фоне, но не заменяет политику `select_page`. Любой из двух
  запретов foreground имеет приоритет над аргументом вызова `background=false`.
- Фокус документа, активная вкладка окна и активное приложение ОС — разные
  состояния. [ToolHandler](../src/ToolHandler.ts) не запрашивает эмуляцию для
  чтения, `handle_dialog` или открытого диалога. Для обычной мутации `McpPage`
  может запросить `emulateFocusedPage(true)` под защитой владельца. Это не
  `bringToFront`. В паре эмуляция скрыла бы реальные изменения видимости,
  поэтому `nativeVisibility` исключает её даже при вводе.
  Проверки: [допуск](../tests/ToolHandler.test.ts), [страница](../tests/McpPage.test.ts).
- Проверки: [pages tools](../tests/tools/pages.test.ts),
  [browser](../tests/browser.test.ts), [McpContext](../tests/McpContext.test.ts),
  [проверка пакета](../marketplace/check-server.mjs),
  [изолированная приёмка](../marketplace/background-popup-focus-check.mjs).
  Режим `--switch-tab` проверяет также `new_page`/`select_page` проверенного
  пакета: отказ tools не считается успехом при неизменном внешнем foreground.
  Две собственные страницы с разными receipt подтверждают смену выбора Б → А;
  отклонённый foreground-аргумент обязан оставить Б выбранной до обычного вызова.
  Успешный ответ без смены выбора не проходит проверку.
  Привязка и точечная уборка используют оба `createdPage` и свежий mine с обоими ID,
  владельцем и origin, не URL; неизвестный результат не повторяется.
- Явный `click.backgroundPopupUrl` обслуживает только известную GET-preview-кнопку:
  одиночная синхронная DOM-активация в main world перехватывает один
  `window.open(url, '_blank')` и возвращает `null`, восстанавливая исходный
  descriptor в том же renderer task. Обычные pointer-click и `click_at` не меняются.
  Нативная отправка формы не выполняется: обработчик preview должен отменить
  синтетический submit; POST, внешние формы и target/formtarget-popup отклоняются.
- Ограничение caller — абсолютные HTTP(S) origin и pathname без credentials,
  query и fragment. Сгенерированный query передаётся браузеру без логирования;
  проверяется начальный GET, не конечная страница после SSO/redirect.
  Действующие browser allow/block policies остаются в силе на всей навигации.
- Guard владения исходной вкладкой берётся один раз существующим ToolHandler;
  identity документа удерживается до завершения. Вкладка создаётся через фактический
  BrowserContext источника с `background:true`, без `McpContext.newPage`, выбора или adopt.
  Результат — pageId, всё ещё unowned; дальнейшее взаимодействие требует обычного
  явного владения. При неопределённом исходе — inspect, без повторного клика.
- Начальный GET удерживает отдельный target-lock назначения: отсутствие владельца
  проверяется под тем же lock, который использует adopt. Если другой MCP уже
  усыновил blank-вкладку, навигации нет; результат неопределённый, вкладка
  сохраняется. Lock источника не берётся повторно; ownership назначения не создаётся.
  Проверки: [TabRegistry](../tests/ownership/TabRegistry.test.ts),
  [ownership adapter](../tests/ownership/TabOwnershipContext.test.ts) и
  сценарий реального adopt до GET в [McpContext](../tests/McpContext.test.ts).
- Режим запрещён при выключенной JavaScript evaluation. Sandboxed, opaque и
  opener-backed источники отклоняются: перенос вкладки не должен терять sandbox,
  в том числе унаследованный. Это не изоляция от произвольного кода сайта:
  asynchronous open, trusted events и window handles не поддерживаются.
- Проверки режима: [input](../tests/tools/input.test.ts),
  [main-world capture](../tests/McpPage.test.ts),
  [контекст, ownership и URL policy](../tests/McpContext.test.ts);
  отдельная изолированная проверка описана ниже.

Для проверки popup служит `npm run marketplace:focus-popup -- --checkpoints`.
Запускайте его с внешним контроллером только после отдельного разрешения:
холодный старт видимого Chrome может забрать фокус.
Контроллер измеряет через Peekaboo одно и то же активное приложение (не Chrome)
перед запуском и в точках `before-popup` и `after-popup`. При совпадении он
передаёт точное имя текущей точки и перевод строки в stdin за 10 секунд.
При смене приложения или неопределённом результате не подтверждайте шаг,
не возвращайте фокус вручную и не повторяйте клик.

Временный MV3 monitor проверяет активную вкладку и события фокуса окна Chrome.
Один клик должен дать один точный GET, не меняя владельца, выбранную страницу
или активную вкладку. Замеры приложения не исключают краткое переключение
между ними и не отслеживают смену Space или ключевого окна macOS.
Для проверки схемы popup без запуска Chrome используйте
`npm run marketplace:focus-popup -- --schema-only` с подготовленным пакетом.

### Пара вкладок: новый маршрут и отдельная приёмка

- `open_tab_pair` создаёт собственные А/Б в новом обычном неактивном окне;
  `switch_tab({fromPageId,pageId})` принимает только живую пару той же сессии.
  Расширение `tab-switch-extension/` поставляется отдельной папкой: MV3,
  фиксированные key/ID, без permissions, worker и общедоступного RPC.
- [TabSwitchBridge](../src/TabSwitchBridge.ts), [TabPairs](../src/TabPairs.ts),
  [TabVisibility](../src/TabVisibility.ts), ownership guards и неизменяемый режим
  [McpPage](../src/McpPage.ts) исключают focus emulation для членов пары.
  Успех требует двух trusted visibilitychange тех же документов, не selected/GET.
  Проверки состава, текущего from, origin, владения, ревизий и отмены не ослабляются.
  Источник — явный `fromPageId`, подтверждённый живым MV3, не прошлый выбор MCP
  или кэш активной стороны. Ручной выбор другой стороны между командами и reload
  того же origin допустимы; обе привязки проверяются перед отправкой и при завершении.
  Ошибочное направление не активирует вкладку: только типизированный отказ первой
  `verify` без эффекта допускает одну read-only проверку противоположной стороны.
  Пара сохраняется для отдельной правильной команды лишь после проверок документов,
  видимости и успешной очистки; вмешательство и неоднозначность её инвалидируют.
  Направление не разворачивается автоматически, квитанции сохраняют `activePageId`.
  Проверки: [ручной выбор, reload и инвалидация](../tests/TabPairs.test.ts),
  [структурированный отказ и штатная MV3-проверка](../tests/TabSwitchBridge.test.ts).
  После возможного воздействия без доказательств — `uncertain`, без повтора.
- Общий мост пары и переключения запрашивает текущую browser target через
  `Target.getTargetInfo` без ID и открывает отдельную корневую CDP-сессию
  штатным ручным `connection.createSession`, не используя кэш `browser.target()`.
  Ручное владение изолирует root и control от автоматического управления
  целями Puppeteer без изменения общих фильтров и обработчиков.
  Подготовка ограничена пятью секундами; отмена и истечение срока не ждут
  поздней сессии, которая освобождается по ID сразу после получения.
  Общее соединение не закрывается. Отказ подготовки сохраняет безопасный этап
  моста и причину, не создаёт пару и не запускает повтор.
- А и Б навигируются последовательно до `DOMContentLoaded`, не полного `load`:
  по 20 000 мс, больший лимит страницы и отключённый таймаут сохраняются.
  Это готовность документа, не приложения или авторизации. Отказ, отмена или
  смена origin А запрещают переход Б; редиректы внутри origin разрешены.
  Живость и origin А перепроверяются после подготовки Б и подтверждения моста,
  непосредственно перед её навигацией.
  После начала перехода страницу нельзя убирать как нетронутый маркер, даже
  при таймауте или отмене. Отмена ожидания не доказывает остановки браузера.
- Для неопределённого открытия `tabOperation.stage` различает `create`, `bind`,
  `verify`, `navigate-first`, `check-first`, `navigate-second`, `check-second`
  и `finish`. OMP передаёт только этот закрытый список из проверенного ответа;
  строки и произвольные поля не дают машинный этап. Прежние поля ошибки `switch_tab`
  сохраняются. Проверки: [CDP и освобождение](../tests/TabSwitchBridge.test.ts),
  [DOM, порядок и отмена](../tests/TabPairs.test.ts),
  [оба формата и подделка этапа](../omp/tests/session-pool.test.ts).
- Отказы обеих команд дополнены `tabDiagnostic`: первичная фаза/причина,
  судьба пары, раздельные dispatch/Chrome-call/effect, текущие проверки,
  навигация, видимость, native events и cleanup. [Collector](../src/TabDiagnostics.ts)
  не принимает решения пары; #31/#32 и fail-closed proofs сохранены.
  [OMP](../omp/session-pool.mjs) независимо фильтрует закрытые поля из
  structuredContent, исключает getters, строки, лишние вложения, недопустимые
  числа/enum и прошлые поколения; выдаёт одну компактную JSON-строку и ту же
  проекцию в structuredContent при structured=false/true. Локальные отказы
  содержат только свою границу, потеря ответа не восстанавливает серверные факты.
  Успешные receipts, прежние причины, errorCode, tabOperation, grants и generation
  не получают новых полномочий; автоматических повторов нет. Ограничения и примеры —
  [здесь](troubleshooting.md#как-читать-tabdiagnostic). Проверки:
  [серверный контракт](../tests/TabDiagnostics.test.ts),
  [MCP](../tests/ToolHandler.test.ts), [пул](../omp/tests/session-pool.test.ts),
  [зарегистрированные команды](../omp/tests/extension.test.ts).
  MV3 строго `1.2 / protocol 3`, прежние key/ID и отсутствие permissions;
  [одноразовый opt-in установщика](unified-update.md#автоматическое-сопровождение-моста)
  заменяет ручное обновление. `omp/install.mjs` под update.lock импортирует только
  проверенный опубликованный GN `TabBridgeUpdate.js`; общий lease охватывает
  активацию, prepare, sync и cleanup. Приватный intent отделён от категории,
  immutable payload живёт вне releases. Обе команды пары проверяют pending под
  lease до browser effects, switch не синхронизирует и не восстанавливает мост.
  Inventory обходит immutable-кэш Puppeteer через свежий browser-level CDP-ответ.
  Только явный apply разрешает точный pending nonce после доказательства его
  payload/ID/path/version/enabled, hello и cleanup в проверенном поколении;
  повторной загрузки и сброса несовпадающей попытки нет.
  Unchanged apply тоже сверяет мост;
  blocked/uncertain не означают поставку и дают CLI exit 2. Закрытая Beta и старый
  MCP откладывают синхронизацию до первой пары после restart OMP владельцем.
  Проверки: [installer](../omp/tests/install.test.ts),
  [lease и hello](../tests/TabBridgeUpdate.test.ts),
  [изоляция control](../tests/browser.test.ts). Старый мост не fallback;
  живая приёмка отдельно обязательна.
- [Расширение](../plugins/chrome-devtools/tab-switch-extension/control.js)
  различает служебные документы по фрагменту `marker.html#…`. CDP возвращает
  его отдельно: `frameUrl` в `TabPairs` соединяет `frame.url` и
  `frame.urlFragment ?? ''` без дополнительного `#`. Сравнение только пути
  путает маркеры. При привязке нужен полный URL из снимка target, затем также
  сверяются frame, loader и URL страницы. Подменённый документ нельзя ни
  навигировать как исходный маркер, ни закрывать при уборке.
  Проверки: [утрата или смена фрагмента](../tests/TabPairs.test.ts),
  [мост](../tests/TabSwitchBridge.test.ts), [события](../tests/TabVisibility.test.ts).
- Вместо старого эксперимента `npm run marketplace:focus-tabs` укажите режим
  после `--`. [Runner](../marketplace/background-popup-focus-check.mjs) с `--bridge-only`
  проверяет исходный мост, `--switch-tab --plugin-dir <absolute-package>` —
  настоящие команды неизменённого пакета. Оба режима требуют `--checkpoints`
  для живой проверки и обходятся без принудительной активации окон.
  Общая проверка MV3 отвергает другое имя, key/ID, права, лишние файлы и ссылки;
  эталон исходного моста не заменяет независимый эталон пакета.
  `--schema-only` в switch-режиме проверяет package identity, точные активы,
  схемы фонового выбора и пары без Chrome; старый пакет обязан отказать.
- [Installer tests](../omp/tests/install.test.ts) исполняют runner с запретом
  внешних запусков, проверяют старый пакет, неполные схемы, identity, permissions,
  отдельный staging активов и сохранность предыдущего выпуска без пути rollback.
- После PR, CI и merge проверенного SHA сверяются артефакт main, расширение
  и схемы, затем устанавливаются MCP и расширение. Живая проверка собственной
  синтетической пары выполняется в уже работающем агентском Chrome без нового
  браузера: одинаковые/разные URL, trusted click в Б, один GET и UI А без reload.
  Дополнительная standalone приёмка с MV3 monitor и пятью свежими Peekaboo
  frontmost на проход необязательна и требует отдельного явного разрешения.
  Focus/minimized — отрицательные source-контракты, без активации окон.
  Точная процедура — [здесь](unified-update.md#пара-вкладок-opt-in-и-приёмка).

## 2. Подготовка и отправка клика

Решение для 1.17: разделить подготовку цели и нативную отправку для обеих кнопок.
Повтор после начала отправки может выполнить действие дважды.

- `click` по UID получает один handle. [waitForClickTarget](../src/utils/clickTarget.ts)
  сравнивает геометрию на двух кадрах, проверяет доступность и точку попадания.
  При перекрытии или выходе за границы окна допустима одна прокрутка к центру.
  Подмена узла не разрешает поиск замены. Таймаут страницы ограничивает
  подготовку (`0` отключает этот предел), а не уже отправленный ввод.
- [Обработчик](../src/tools/input.ts) вызывает `handle.click` один раз с нужными
  `button` и `count`. Диалог при подготовке не означает успеха. Отмена ожидания
  клиентом не освобождает вкладку посреди отправки. Наблюдение после ошибки
  ограничено по времени и не отправляет событий. Нативный выбор `option`,
  явный `backgroundPopupUrl` и координатный `click_at` — отдельные пути,
  не способы обойти отказ обычного клика.
- [Фоновые проверки](../tests/tools/input.test.ts) различают исчезнувший слой
  (один настоящий клик), постоянный слой и замену узла (без ввода). Там же
  проверяются прерывание подготовки и отказ после начала отправки.
- Интеграция: [input tools](../src/tools/input.ts); MCP-справочники и метрики
  обновляются генератором, а не вручную.
- Сохранить: `click` и `click_at` принимают `button: left|right`, по умолчанию
  остаётся левый клик; DOM `contextmenu` получает настоящий правый клик.
  `click_at` остаётся инструментом режима experimental vision.
- Проверки: [input tests](../tests/tools/input.test.ts) и
  [схемы готового пакета](../marketplace/check-server.mjs).
  Если upstream добавит свой `button`, сравнить handler и схемы обоих tools,
  прежде чем удалить наше расширение.

### Свидетельства ordinary UID-click

`clickDiagnostic` отделяет dispatch от trusted DOM receipt, submit и сети
Primary неизменен, отсутствие поля означает неизвестность, не false или ноль
Submit связан с собственной формой (`target:form`), отмена click/submit и POST
могут наблюдаться одновременно и не доказывают сбой приложения
Сеть привязана только по времени, исходному документу и существующему CDP

OMP независимо проверяет контракт в [scenario](../omp/scenario.mjs), без импорта
сервера или чтения JSON из текста, и выдаёт одну компактную строку с безопасной
проекцией при обоих structured режимах
На неизвестной доставке ответа — только локальная граница, без старых фактов
Явный mine допускает late только на собственной точной строке, full или minimal
Новый ввод/переход, смена владельца туда-обратно, документа, target, поколения,
disconnect и dispose исключают late
Окно новых запросов строго до 5000 мс от dispatch, хранение строго до 60000 мс
от результата, чтение не продлевает срок
До 32 DOM-событий, 16 цепочек сети суммарно, 8 эффектов/редиректов,
65535 в счётчиках и 86400000 в относительных целых мс
Нет адресов, текста страницы, values, headers, payload, native IDs и новых прав

Сценарий сохраняет свидетельства по номерам шагов при следующем таймауте,
не меняя stop/replay/screenshot и не объявляя HTTP 200 бизнес-успехом
Option, backgroundPopupUrl, click_at, API 2, 54 схемы, шесть runtime-файлов OMP,
пара/MV3 и ограничения актуального main сохраняются
Проверки: [source contracts и два моста](../omp/tests/scenario.test.ts),
[реальный SDK и mine](../omp/tests/session-pool.test.ts),
[регистрация](../omp/tests/extension.test.ts), [поставка](../omp/tests/install.test.ts)
[Чтение отчёта](troubleshooting.md#как-читать-clickdiagnostic) не заменяет
отдельную проверку эффекта без повторного действия

## 3. Видео и launcher

Решение для 1.17: один полный каталог OMP и только встроенный MP4 viewport
целевой страницы. Отдельный slim и его справочник удалены. Категории, opt-in
инструменты, grants, uid/pageId, владение и подтверждения не расширяются.
`browserWindow` (включая false), WebM, `--experimentalScreencast`,
`--experimentalFfmpegPath` и alias `--experimentalScreencastFps` отклоняются;
ни один старый запрос не превращается молча в запись страницы.

**Зачем:** сохранить штатную запись Chrome без ffmpeg и недоступных OMP режимов.

- Интеграция: [каталог](../src/tools/tools.ts),
  [recorder](../src/tools/screencast.ts), [launcher](../plugins/chrome-devtools/bin/run.sh),
  [package checks](../marketplace/check-server.mjs) и
  [installer probe](../marketplace/lib/probe.mjs).
- Сохранить: `screencast_start`/`screencast_stop`, MP4, `--screencastFps`,
  размеры viewport в физических пикселях, проверку пути и filesystemRoot,
  освобождение recorder при stop/dispose. При отказе старта удаляется только
  собственный временный каталог, исходная причина ошибки сохраняется.
- Проверки: [аргументы и отказы до конфигурации](../tests/cli.test.ts),
  [категории и каталог](../tests/McpServer.test.ts),
  [screencast](../tests/tools/screencast.test.ts),
  [dispose](../tests/McpPage.test.ts), [package schema](../tests/marketplace/probe.test.ts),
  [installer](../omp/tests/install.test.ts). Пакет со старой схемой записи
  отклоняется до активации. Реальное видео проверяется отдельно с явным разрешением;
  наличие инструмента в схеме не доказывает запись.

## 4. Владение вкладками и восстановление сессии

Решение для 1.17: сохранить guard, generation, selector и комментарии.
Новый `performance_analyze_custom_track` имеет read effect как insights и не
расширяет grants: последняя трасса, custom track (не Main), группа,
абсолютные trace-clock bounds и пагинация 1–500/50, pageIdx с 0.
[Response tests](../tests/McpResponse.test.ts),
[handler tests](../tests/tools/performance.test.ts) и
[MCP trace](../tests/index.test.ts) покрывают границы.
CrUX «не запрошен» отличается от «нет данных».

**Контракт:** [session-tabs](./session-tabs.md).

- Свои модули: [ownership](../src/ownership/),
  [TabOwnershipContext](../src/TabOwnershipContext.ts),
  [BrowserTargetSnapshot](../src/BrowserTargetSnapshot.ts).
  Точки интеграции: [McpContext](../src/McpContext.ts),
  [BrowserManager](../src/BrowserManager.ts), [pages tools](../src/tools/pages.ts),
  [bootstrap](../src/index.ts).
- Сохранить: реестр использует настоящий browser UUID и targetId;
  числовой pageId не является долговременной identity. `ownership: mine`,
  guarded close, явные adopt/offer/accept/release и last-tab guard должны работать
  между независимыми MCP. Ошибки store/locks не разрешают захват или закрытие.
- Исключение `navigate_page` при URL/back/forward/reload — ошибка MCP, не успех
  с пояснением. Сохраняются исходная причина, список страниц и результат обработки
  beforeunload; временный initScript снимается. Сам обработанный диалог без
  исключения не является отказом. Проверки: [навигация](../tests/tools/pages.test.ts)
  и [статус MCP в обоих форматах](../tests/ToolHandler.test.ts).
- OMP выбирает непустой `diagnostic.message`, затем непустой `errorMessage`,
  затем текст ответа. Пробелы не скрывают причину; текст не подтверждает код
  и не расширяет grants. Bootstrap не раскрывает приватную диагностику.
  Проверки: [пул](../omp/tests/session-pool.test.ts),
  [оба моста сценария](../omp/tests/scenario.test.ts) и
  [исходные cause](../tests/utils/errorHandling.test.ts).
- Ошибка первой навигации `new_page` не закрывает уже созданную живую вкладку:
  сохраняются владелец и собранные network/console события. Исходная диагностика
  сопровождается `createdPage={id,targetId}` и отдельной строкой с pageId/targetId.
  OMP передаёт только проверенную пару при подтверждённом отказе текущего поколения;
  сценарий сохраняет `report.page` и останавливается без evidence или повтора.
  Перед продолжением — fresh mine, сверка обоих ID, владельца и origin;
  `list_network_requests`, `list_console_messages` и отдельный `close_page`
  используют точный свежий pageId. Потеря ответа не означает, что вкладки нет;
  идентификаторы из текста ошибки не дают допуска.
  Проверки: [HTTP 204 и выбор страницы](../tests/tools/pages.test.ts),
  [владение](../tests/McpContext.test.ts), [ответ MCP](../tests/ToolHandler.test.ts),
  [передача координат](../omp/tests/session-pool.test.ts) и
  [остановка сценария](../omp/tests/scenario.test.ts).
- `withOwnedPair` захватывает разные targets по возрастанию `targetId`, чтобы
  встречные переходы не ждали друг друга с разными первыми блокировками.
  Обе ревизии читаются под обеими блокировками и передаются в порядке аргументов.
  Переход при незавершённой передаче владения запрещён. Смена владельца во время
  ожидания второй вкладки должна дать `TAB_OWNED_BY_OTHER` до вызова действия,
  а не истечение срока захвата. Проверки: [порядок и освобождение](../tests/ownership/TabOwnershipContext.test.ts),
  [конкуренция за вторую вкладку](../omp/tests/session-pool.test.ts).
- Восстановление доступно только OMP host: внутренний tab_session принимает
  info без токена или bootstrap(client=omp,conversationId) с sessionId/status.
  Ручные action=resume, resumeToken и includeResumeToken, включая false,
  отвергаются до смены identity. Приватные форматы, проверки credentials,
  atomic save и leases сохраняются; SESSION_IN_USE не разрешает takeover.
  Ошибки/гонка publication не допускают alias второй пары и не раскрывают
  credentials. Рестарт Chrome с новым UUID не восстанавливает прежний namespace.
  offer/accept и срок transferToken остаются отдельным механизмом передачи.
  Проверки: [прямые параметры](../tests/tools/pages.test.ts),
  [восстановление stdio и target](../tests/session-tabs.test.ts),
  [pending transfer после рестарта](../tests/fork-network-overrides.test.ts),
  [приватная persistence](../tests/ownership/TabSession.test.ts).
- Обязательный pageEffect в [ToolHandler](../src/ToolHandler.ts) охраняет
  init/focus, handler и settlement mutation; plain page evaluate использует
  тот же guard. Read не включает focus; worker evaluate не трогает selected dialog.
  OMP page references получают admission generation до очереди и после reconnect
  требуют успешного списка. Каталог единственный; new_page создаёт собственную вкладку.
  Уже недействительный admission отклоняется до очереди; повторная проверка после
  подключения не позволяет queued reconnect оживить старую ссылку. Неизвестный
  pageId не создаёт постоянную отдельную очередь.
- TaskRunner и его очереди отдельных страниц не заменяют реестр: один `TabSession`
  живёт в MCP поверх reconnect. Lazy context и AbortSignal не освобождают guard
  незавершённой операции при отмене ответа; при неподтверждённой очистке и живом
  браузере lease не снимается. `idleTimeout` выключен по умолчанию; явный timeout
  отключает только своё подключение после cleanup, не закрывая подключённый Chrome.
- `take_snapshot.selector` ограничивает снимок выбранной веткой; без selector
  сохраняется полный снимок. UID вне ветки остаются разрешимыми; SPA и новый
  документ различаются. Четыре comment tools включены через `devtoolsComments`
  по умолчанию, но не открывают окно сами. Open/reveal/reply и отметка доставки
  требуют владельца; явное отключение и includeTransmitted сохраняются.
  Проверки: snapshot tests, comment handler tests и изолированный живой мост.
- Проверки: [ownership tests](../tests/ownership/),
  [межпроцессные сценарии](../tests/session-tabs.test.ts),
  [McpContext tests](../tests/McpContext.test.ts).
- Host: [pool](../omp/session-pool.mjs), [native adapter](../omp/extension.mjs).
  Требуются нативные loader, SessionManager и grants API OMP, без exact host pin.
  Factory регистрирует defaultInactive определения из private release/profile-bound
  [catalog](../omp/catalog.mjs) без запуска MCP. Apply заранее probe-ит candidate
  с эффективными флагами и публикует только публичные данные до activate.
  До проекции info проверяется точная приватная схема info/bootstrap без
  снятых полей; прежняя manual схема не допускается ни установкой, ни actor.
  Проверки: [pool](../omp/tests/session-pool.test.ts),
  [probe](../tests/marketplace/probe.test.ts),
  [состав пакета](../tests/marketplace/check-server.test.ts).
  Missing/invalid индекс требует повторного явного apply; symlink не читается.
  Первый вызов создаёт одно рабочее `live:true` соединение на диалог и сверяет
  версию и свежий tools/list с индексом до пользовательских аргументов.
  Проверка версии сама по себе не подтверждает свежесть tools/list.
  Регрессия: [discovery со старой схемой](../omp/tests/session-pool.test.ts).
  ID снимается из invoking SessionManager до await, без registry/env fallback.
  Singleflight actor/lease, fail-closed release identity, lazy bootstrap,
  no uncertain replay; close/switch не затрагивают чужие factories. Strict/explicit
  grants и нормальный MCPTool approval не расширяются.
  legacyName сохраняется как текущий fail-closed ключ SDK 19.5.0 для deny/prompt
  у opt-in list_3p_developer_tools/execute_3p_developer_tool: это не регистрация
  alias и не дополнительный grant; allow со старого ключа не наследуется.
  Проверка — реальные registration/grants/approval в [extension tests](../omp/tests/extension.test.ts).
  Проверки: [реальные SDK/grants/transport тесты](../omp/tests/).
  Перед выпуском один production-пакет проверяется на standalone **19.5.0**
  с выделенным Chrome; неизвестные хосты не объявляются проверенными.
  `take_snapshot.checkSensitiveFields` остаётся необязательным прямым API
  DOM/CDP count без field values; unknown/дочерний frame или detach не
  превращается в hasSensitiveFields:false
  Сценарий не запрашивает этот opt-in, не требует `hasSensitiveFields:false`
  и не останавливается по `protected/password` или `inputType:password/file`
  Наличие полей, их имена и неизвестный результат проверки не блокируют страницу
  Заменяющей проверки поля или цели нет: сценарий сам не защищает от выбора
  чувствительного поля, авторизацию по-прежнему выполняет пользователь
  Диагностический снимок при таймауте не отменяется из-за полей и может содержать
  личные данные — его не публикуют автоматически
  Проверки владения, generation, origin и однозначной доступной цели сохраняются
  Проверки границы: [сценарий](../omp/tests/scenario.test.ts)

### Диагностика new_page и navigate_page

**Контракт:** [поля и обезличенные примеры](troubleshooting.md#как-читать-navigationdiagnostic)

- [NavigationDiagnostic](../src/NavigationDiagnostic.ts) ограничивает факты
  основным frame, запросом и loader текущей операции, не сопоставлением URL
  [McpPage](../src/McpPage.ts) владеет наблюдением, handlers сохраняют реальный
  HTTP-ответ, первую причину и единственную очистку initScript
- Не превращать HTTP 400–599 в MCP error без самостоятельного исключения
  Обычный успех не получает отчёта, cleanup-warning не меняет `isError`
  Таймаут ожидания не доказывает DNS или сетевой timeout
- Только явный mine-list может вернуть первоначальную причину с `late`
  Срок фиксирован: до 60 секунд от отказа, без продления чтением
  Новый переход, target, смена владения туда-обратно, disconnect или dispose
  инвалидируют запись, а не разрешают повтор
  Терминальный поздний отказ передаёт `late.failed:true`, даже без известного
  net-кода или canceled, не ослабляя проверки complete и текущего запроса
  Закрытие target во время mine-list опускает диагностику, не срывая список
  Строка успеха ждёт единственную очистку и окончательную проверку наблюдения
- [Нативный пул](../omp/session-pool.mjs) независимо проверяет собственные
  data-поля, каталоги, диапазоны, пересечения и поколение
  Минимальные строки structured=false `{id,targetId,navigationDiagnostic}`
  допустимы только из успешного явного mine-list текущего соединения
  Полные строки дополнительно требуют ownership=self без чужого ownerSessionId
  SDK JSON удаляется без сериализации getters, текст не восстанавливает факты
- [Сценарий](../omp/scenario.mjs) использует тот же фильтр без runtime-импортов
  Он сохраняет `report.navigationDiagnostic` и `report.page`, если они доступны
  в проверенном ответе создания, и не выполняет следующие шаги после отказа
  Namespace throw сохраняет исходное сообщение, но не создаёт данные из текста
- Проверки: [протокольные факты](../tests/NavigationDiagnostic.test.ts),
  [handlers](../tests/tools/pages.test.ts), [доставка](../tests/ToolHandler.test.ts),
  [пул](../omp/tests/session-pool.test.ts), [сценарий](../omp/tests/scenario.test.ts),
  [регистрация](../omp/tests/extension.test.ts), [упаковка](../omp/tests/install.test.ts)
  GN/browser — только Actions, browserless OMP не подтверждает живое поведение

### Схемы сторонних инструментов

`execute_3p_developer_tool` принимает draft-07 схемы с `required` внутри
`oneOf`/`not`, ссылающимся на общие свойства родительского объекта.
Отключена только проверка схемы `strictRequired`, не обязательность полей
в аргументах. Сохранены `strict:true`, фиксированная meta-schema draft-07,
отказ на неизвестных ключевых словах и поддержка `x-mcp-type`.
Проверки: [third-party tools](../tests/tools/thirdPartyDeveloper.test.ts) —
синтетические диапазон меток, cursor и пустой запрос выполняются один раз;
неверные типы/метки, пропущенный `seq`, смешанные параметры, дополнительные
поля и неизвестное ключевое слово отклоняются до выполнения.
Это проверка обработчика и схем, не живого продуктового хранилища.

## 5. Подмены сетевых ответов

Решение для 1.17: сохранить единственный fork interceptor и cleanup gate.

**Контракт и последовательность вызовов:** [network-overrides](./network-overrides.md).

- Свои модули: [network](../src/network/),
  [network tools](../src/tools/networkOverrides.ts).
  Интеграция: [McpContext](../src/McpContext.ts), [McpPage](../src/McpPage.ts),
  [McpResponse](../src/McpResponse.ts), [tool definitions](../src/tools/ToolDefinition.ts),
  [bootstrap/dispose](../src/index.ts).
- Сохранить: явный pageId, правила в scope своей страницы, точный матчинг,
  bounded delay и отмена pending requests. Навигация, передача владения,
  закрытие страницы и dispose согласованы с очисткой CDP interception.
  Неуспешный cleanup нельзя выдавать за успешную очистку/передачу.
- Операции с правилами и отложенные ответы проходят через единственный guard
  реестра владения, в том числе при pending offer. Cleanup не берёт guard
  повторно и доступен после потери владения.
- `mock_network` и `remove_network_mock` upstream удалены вместе с отдельным
  менеджером, форматтером, старой категорией и сценариями eval. Второго
  interceptor нет; подмена JS-файлов не заменяется правилами Fetch/XHR.
  Сервер отклоняет все неизвестные CLI-опции до создания конфигурации,
  включая удалённую категорию; диагностика содержит имена без значений.
  Позиционные значения и разбор команд отдельного клиента этим не меняются.
  Перед включением URL-ограничений при reload сервер ждёт очистки; если она
  не подтверждена, прежняя конфигурация и владелец сохраняются.
- Сетевые правила не переживают restart MCP. SW/cache/OOPIF ограничивают охват;
  не расширять обещания только из-за успешного простого fetch.
  Upstream 1.14 добавляет наблюдение сетевых запросов extension service worker
  при включённой categoryExtensions; worker ID передаётся отдельно от страницы,
  обычный страничный запрос не заменяется выбранным worker.
- Performance start/stop и Lighthouse читают состояние существующего контроллера
  под guard измеряемой страницы, без списка правил и повторного lock. Активные
  правила дают общее предупреждение без URL/body, неизвестный cleanup или scope —
  сообщение о неопределённости. Совпадение URL не переносит предупреждение;
  `ignoreCache` сохраняет самостоятельное управление кешем при reload.
- Проверки: [network unit tests](../tests/network/),
  [межпроцессные browser tests](../tests/fork-network-overrides.test.ts),
  [tool handlers](../tests/tools/networkOverrides.test.ts),
  [измерения](../tests/tools/network_override_measurements.test.ts),
  [отказ старого флага](../tests/cli.test.ts) и
  [каталог](../tests/tools/tools.test.ts).

## 6. Версия процесса, выпуск и обновление OMP

Решение для 1.17: адаптировать GN-граф upstream, сохранить release identity.
Единственная доставка — проверенный архив Actions; npm pack остаётся внутренней
упаковкой. Серверный bin не читает и не меняет upstream `latest.json`,
не советует npm-обновление и не запускает checker. Gerrit/tag helpers,
release-please и унаследованные навыки удалены. Semver нужен сборочному build-info,
но не экспортируется runtime bundle. Компактные TOON/GCF-форматы, lazy-кодеки
и их прямые optional/dev зависимости удалены: актуальных OMP, Doctor или probe
потребителей нет. Штатные текстовые и structured ответы остаются без нового формата.
Eval без параметров не читает skill; `--skill-path` читает только явный файл,
отсутствующий файл — ошибка. Режима `--include-skill` больше нет.
Проверки: [startup/help](../tests/e2e/lazy-startup.test.ts),
[состав npm](../tests/verify-npm-package.test.ts),
[ответы](../tests/McpResponse.test.ts), [eval prompt](../tests/eval-prompt.test.ts),
[notices](../tests/third_party_notices.test.ts). VERSION и release identity не меняются.

Отдельный `chrome-devtools`, daemon/IPC, `viaCli`, генерация клиентских команд
и внешняя `createMcpServer` удалены. Единственный исполняемый вход — серверный
`chrome-devtools-mcp` с его main и `McpServer.from`. Парсер профиля остаётся;
неизвестные нормализованные имена, включая флаг без значения, отклоняются до
создания конфигурации без раскрытия значений. Клиентских defaults нет: доступ
к файлам по умолчанию ограничен временным каталогом; явные корни и запреты URL
сохраняются. Opt-in категории не включаются автоматически.
yargs, его типы и URLPattern перенесены в лёгкий `third_party/index`; тяжёлый
browser bundle не нужен для version/discovery. Исторические telemetry ID
сохраняются, даже когда клиент больше не отправляет события.
Проверки: [аргументы](../tests/cli.test.ts),
[слои конфигурации](../tests/config/ServerConfig.test.ts),
[roots](../tests/roots.test.ts), [MCP tools и custom track](../tests/index.test.ts).
Verifier требует серверные bin/main и отклоняет клиентские runtime-файлы.

Managed запуск разбирает args и буквальный `CDM_EXTRA_ARGS` единым
[модулем](../omp/launch-options.mjs) для installer, actor, probe и launcher.
Сохраняются точные args/env/timeout для ключа каталога и приоритет последнего extra,
включая Unicode-разделители и dashed имена категорий. Явные structured=false,
запреты, endpoint и timeout 0 не заменяются defaults. Без явного structured actor
добавляет его перед args, не разрывая значение на границе с extra. Сценарий без
structured отказывает до мутации. WebMCP и third party остаются независимыми opt-in.
Корни задаёт только один источник: argv, extra либо `CDM_FILESYSTEM_ROOT`;
несколько корней одного источника сохраняются, пути argv/env могут содержать пробелы.
Временный корень добавляется только без явных; default/env-root предшествует
непрерывному потоку args+extra, не разрывая split-value.
Удалены workspace, unrestricted bypass,
TOON/data-format и memory aliases, короткие -u/-w/-e и старые подсказки.
Канонический memoryDebugging сохраняется у внутреннего сервера, но не допускается
в managed профиле даже с false: прежний набор возможностей OMP не расширяется.
Managed профиль отказывает `--config`/`--tabOwnershipDir` даже с false/0;
внутренний сервер по-прежнему принимает явный config. Actor и probe отключают
config discovery и наследование посторонних CDM/third-party настроек.
`--screencastFps` принимает каноническое положительное безопасное целое.
Повтор скалярных browserUrl/idleTimeout/screencastFps внутри argv/extra или между
ними отвергается до записи/старта: server coercion не поддерживает last-wins для
этих значений. Boolean-флаги сохраняют last-wins, повторяемые URL/FS-списки — все значения.
URL/FS-списки принимают только канонические camelCase и полностью dashed имена;
смешанные написания отклоняются до записи/старта, чтобы сервер не терял значения.
Смешанные имена boolean-категорий по-прежнему поддерживаются.
Пакет включает `omp/launch-options.mjs`; чистая граница требует browserApi 2.
GN runtime data включает общий модуль; внешние compact codec edges удалены.
Проверки: [до записи и реальный launcher](../omp/tests/install.test.ts),
[actor и формат](../omp/tests/session-pool.test.ts),
[ранний отказ и dashed flags](../tests/cli.test.ts),
[корни](../tests/roots.test.ts), [probe](../tests/marketplace/probe.test.ts).

Сборка/sync/gen и их отдельные стадии — только CI; старый ignored output
не является проверкой 1.17. Проверенный generated diff возвращается из CI,
затем повторно проверяется чистый source SHA; до этого выпуск не подтверждён.

CI запускает четыре изолированные GN-части с concurrency=1 и xvfb. Каждая
проверяет полный manifest исходных тестов и штатное разбиение без пустых частей,
пропусков и повторов файлов. Штатный принудительный выход Node сохранён;
только в CI дочерние тестовые процессы ожидают передачи последних результатов.
После завершения runner часть требует ровно один успешный `test:summary`
для каждого выбранного `entryFile` по реальному пути. Отсутствующий, повторный,
чужой, неуспешный или оборванный отчёт запрещает успех даже при exit 0;
шаг ограничен 10 минутами. Генерация, lint/format и npm package проверяются
один раз отдельно от GN; Doctor/OMP выполняются один раз на другом раннере.
Итоговый `verify` требует успеха всех проверок, четырёх разных номеров частей
и одинакового manifest. Число тестов и время сравниваются по реальному CI,
а не по захардкоженному baseline.

Если корректный журнал неполон, `Missing GN completion summaries (N): ...`
перечисляет только отсутствующие файлы относительно `gen/for_agents/tests`,
с подкаталогами и без абсолютного пути checkout. Эта диагностика не восстанавливает
события и не подтверждает успех отсутствующего файла; строгий отказ сохраняется.
Проверки: [итоги GN](../.github/scripts/gn-test-report.test.mjs).

Точный кэш npm downloads используется только в Doctor/OMP; GN и исходные
проверки не восстанавливают его перед `npm ci`. Снимок зависимостей закреплённого
DevTools остаётся в GN и исходных проверках: сохраняется после sync, до компиляции,
без output и исходников `for_agents`; node_modules сохраняются. После restore
создаётся guard текущего build root и обязательно выполняется sync текущего
исходного кода. На cache miss пишет только один job на ключ: trusted main
или PR из того же репозитория. Fork PR только читает. Ключ не содержит SHA PR;
после заполнения на main его читают и следующие PR без дублирования снимка.
Запись PR изолирована областью его ref и не заменяет кэш main. Выигрыш
restore/save вместе с wall clock требует замеров холодного и тёплого CI;
невыгодный кэш следует убрать.

Чистая package job стартует параллельно только для trusted main push/dispatch,
без кэшей или артефактов проверок. После собственной release-сборки read-only
Actions API должен подтвердить успех `verify` и всех обязательных jobs для
тех же SHA, run и attempt. Ожидание ограничено 15 минутами, запрос — 15 секундами;
ошибка API, отсутствующая обязательная job, другой attempt, failed/skipped/cancelled
или неопределённый результат запрещают upload. Если отсутствует только `verify`,
а все шесть обязательных jobs однозначно относятся к текущим SHA/run/attempt
и имеют допустимые состояния, gate ждёт его появления в пределах того же срока,
в том числе после успеха остальных jobs. Upload разрешён только после наблюдаемого
успешного завершения единственного `verify`. При частичном rerun без полного
доказательства текущей проверки нужен **Re-run all jobs**, а не повтор package.
До этого gate нет даже временного release artifact; имя, состав, SHA256,
`source.txt` и хранение 7 дней не меняются.
Сверяйте `attempt` в `source.txt` с попыткой, отдавшей архив. Патч генератора
из упавшего запуска не содержит выпуск. Проверки: [workflow](../.github/workflows/run-tests.yml),
[условия загрузки](../.github/scripts/ci-verification.mjs) и
[отказ частичному перезапуску](../.github/scripts/ci-verification.test.mjs).

**Контракт:** [unified-update](./unified-update.md).

- Core: [buildInfo](../src/buildInfo.ts), [serverInfo](../src/serverInfo.ts),
  [bootstrap](../src/index.ts), [серверный main](../src/bin/chrome-devtools-mcp-main.ts).
  Обвязка: [release modules](../marketplace/lib/),
  [stable launcher](../marketplace/stable-run.sh), [builder](../marketplace/update.sh).
  При новом native stdio attach на macOS к точному `http://127.0.0.1:9333`
  отсутствующий агентский Chrome Beta запускается штатным LaunchAgent один раз.
  Уже готовый общий браузер доступен агентам одновременно; lease защищает только
  холодный запуск. Проверяются фактический исполняемый файл, UID, профиль/lock и
  локальный CDP; Puppeteer получает проверенный WS без повторного HTTP discovery.
  Чужой listener, неизвестный профиль/job, отмена или deadline запрещают запуск.
  Проверенный процесс штатного профиля на 9333 допускает один буквальный
  `--proxy-server=http://127.0.0.1:9090`; другие значения и повторы запрещены.
  Это не подтверждает владельца прокси и не разрешает запуск по неподтверждённой Beta.
  Отказы native attach сохраняют `AGENT_CHROME_*` и безопасное русское пояснение
  на стадии `connection`. Доверие определяется происхождением ошибки, а не её
  текстом; пути, WS и исключения зависимостей не раскрываются. Отмена и deadline
  до подключения отличаются от отказа самого соединения; повторов не добавлено.
  Код: [startup](../src/agentChrome/startup.mjs),
  [проверка процесса](../src/agentChrome/recovery.mjs),
  [BrowserManager](../src/BrowserManager.ts).
  Проверки: [startup fixtures](../marketplace/doctor/tests/startup.test.mjs),
  [recovery fixtures](../marketplace/doctor/tests/recovery.test.mjs),
  [browser](../tests/browser.test.ts), [сервер](../tests/McpServer.test.ts).
  Ожидание готовности ограничено 10 секундами и исходным deadline; перекрывающиеся
  запросы, начавшиеся до фиксированной границы волны запуска, не повторяют
  неудачный запуск даже при позднем получении lease. После раннего отказа новый
  запуск возможен только для запроса, начавшегося после границы; готовый Chrome
  используется сразу. Старт TUI, discovery, version и browserless
  tools не проверяют и не запускают Chrome. Doctor и probe не получают нативный
  marker запуска; другие endpoints сохраняют прежнюю политику подключения.
- `get_server_version` возвращает identity вызванного процесса без Chrome,
  независимо от разрешённых категорий. Development не маскируется под release.
  `server/package.json` сохраняет `version:1.17.0`, `omp/package.json` имеет
  `version:1.17.0-y.<первые 7 символов SHA>` и `browserApi:2`; в этих manifests
  нет `sourceCommit`. Полный source SHA согласуется между `SOURCE.md`,
  серверным buildInfo и scenario stamp; `get_server_version` подтверждает
  identity живого процесса, включая `buildKind:release`.
- Fixture закреплена на DevTools `f14b7ed8316b705bad7ebb14df8ef3a85f00ac85`
  в `build/devtools-frontend`, инструменты — в `build/depot_tools`.
  `npm run sync`/`build` подставляют именно форк в `for_agents` до GN/Ninja.
  Staging сохраняет `server/out/Default/gen/src`, включая third_party bundles
  и внутренний модуль состояния. Старый gitlink/standalone GN не используются.
- Release собирается только из чистого committed HEAD. Probe до activate,
  durable publication текущего формата, expected prior target и recovery guards
  сохраняются. API 2 использует только `~/.local/share/agentic-browser-omp` и
  GN `out/Default/gen/src`. Старые store, журналы, индексы и client-sessions
  не читаются, не импортируются и не изменяются. В новом store нет kind,
  transactions других клиентов или legacy-recovery. Старый marker, API 1,
  неполный пакет и неизвестное состояние отклоняются до записи.
  После смены releaseId и подтверждения native link под update lock сохраняются
  текущий выпуск и тот, с которого переключились; лишние пары release/record удаляются.
  Первая установка, preview, unchanged и ремонт link без смены ID не чистят store.
  Ошибка link не разрешает уборку. Занятые выпуски сохраняются сверх пары
  (`OMP_BROWSER_CLEANUP_BUSY`), сбой уборки не отменяет `installed`
  (`OMP_BROWSER_CLEANUP_DEFERRED`), argv процессов в диагностику не попадает.
  Определение занятости ограничено снимком доступных команд macOS/Linux:
  путь выпуска защищает его, стабильный launcher — всех кандидатов.
  `process.title = 'chrome-devtools-mcp'` может скрыть argv. Если у строки с этим
  именем нет видимого пути известного выпуска, все кандидаты сохраняются:
  работающему серверу ещё могут понадобиться файлы выпуска. Даже процесс другого
  store может отложить уборку; при видимых путях защита остаётся выборочной.
  Это не полное обнаружение подключений. Неопределённость откладывает уборку.
  [ReleaseStore](../marketplace/lib/release-store.mjs) строго проверяет текущий
  формат, SHA, физические пути, типы активов и record/hash без retained exceptions.
  [Store tests](../tests/marketplace/release-store.test.ts) проверяют повреждения,
  гонки stage/current, update lock и recovery незавершённой публикации.
  [Installer tests](../omp/tests/install.test.ts) проверяют чистую установку,
  независимый старый store-сторож, конфликты до записи, 0755/0775 launcher,
  A→B и отказ пути прежнего retained release. При регрессии нужен новый
  исправленный API 2 release после ревью и полного CI, не ручной rollback.
  Явные `--devtoolsComments=false` и `--idleTimeout=30m` сохраняются в argv/env
  managed профиля; отсутствие флагов не добавляет defaults.
  Старый launcher не перенаправляется; конфиги других клиентов не меняются.
  Открытый MCP продолжает прежний код до штатного перезапуска OMP:
  уборка не переключает и не завершает старые подключения автоматически.
- Сторонние инструменты страницы включаются отдельным `--enable-third-party`
  в preview и отдельно одобренном apply, в API — boolean `enableThirdParty`
  Defaults, grants и WebMCP не меняются; используйте только доверенные сайты,
  поскольку отладочные инструменты публикует сама страница
  Выбор сохраняется на том же выпуске и при обновлениях вместе с argv/env,
  timeout и ограничениями; effective false запрещает opt-in, true не дублируется
  Preview не пишет и не запускает процессы, apply требует обе команды
  `list_3p_developer_tools` и `execute_3p_developer_tool` до публикации индекса
  и переключения, безопасный неполный кеш проверяется заново через probe
  Небезопасные файлы и неполный probe не обходят действующие guards
  [Команды preview/apply](unified-update.md#сторонние-инструменты-страницы-независимый-opt-in),
  [регрессионные проверки](../omp/tests/install.test.ts)
- Новый manifest задаёт `browserApi:2` вне `omp.extensions`; обязательны обычные
  `catalog.mjs` и `scenario.mjs`, без symlink. Статический
  [validator](../marketplace/lib/omp-package.mjs) не исполняет candidate.
  [Build-only packager](../omp/package-release.mjs) из одного resolveBuildInfo
  штампует server и scenario identity и получает tool/namespace names через
  публичный SDK 19.5.0. Он не зависит от cwd; missing SDK/неверный stamp останавливает
  сборку до замены staging package. Оба helper не входят в runtime.
- Пакет содержит runtime assets без legacy SKILL/ручного state CLI, клиентских
  манифестов, SDK/devDependencies/lock/tests/node_modules или локальных spec/plan.
  Внутреннее состояние сохраняет прежние ключи, права и атомарную публикацию.
- Проверки: [buildInfo](../tests/buildInfo.test.ts),
  [serverInfo](../tests/serverInfo.test.ts), [marketplace tests](../tests/marketplace/),
  `verify-npm-package`, `marketplace:check -- --require-version`, `marketplace:tracked`,
  изолированные чистая/повторная установка, отказ повреждённому пакету и запрет
  retained rollback, восстановление прерванного текущего apply.

## 7. Browser doctor

Решение для 1.17: сохранить раздельные CDP/MCP/list_pages проверки.

**Контракт:** [browser-doctor](./browser-doctor.md).

- Код: [CLI](../marketplace/doctor.mjs), [модули и тесты](../marketplace/doctor/).
- Identity берётся из OMP/server package и SOURCE, не клиентского manifest.
  Диагностика использует фиксированный безопасный argv на default loopback
  `http://127.0.0.1:9333`, а не пользовательский manifest или managed профиль.
- Сохранить: CDP, запуск нового MCP и успешный `list_pages` — разные факты;
  doctor не подтверждает текущее клиентское соединение. Read-only режим не
  запускает Chrome; repair ограничен проверенным LaunchAgent kickstart без `-k`.
  Общий браузер и чужие процессы не завершаются, диагностика не раскрывает secrets.
- Проверки: `npm run test:doctor`; живой запуск с явным candidate plugin root.

## 8. Native OMP и диагностика сценариев

Решение для 1.17: чистая граница `browserApi:2`, шесть файлов OMP, SDK 19.5.0 при
упаковке и приёмке, проверку версии и свежий список своих вкладок.

**Контракт:** [OMP install](./unified-update.md#omp), [sessions](./session-tabs.md).

- Код: [native extension](../omp/extension.mjs), [pool](../omp/session-pool.mjs),
  [installer](../marketplace/install-omp-browser.mjs), [install helper](../omp/install.mjs),
  [ReleaseStore](../marketplace/lib/release-store.mjs).
- Version → fresh mine list → задача/new_page. Host сохраняет SessionManager
  identity без token/helper/resume модели; fork/task/tan независимы, resume
  сохраняет свой ключ. SESSION_IN_USE не разрешает takeover или polling.
- Установка повторно использует валидированный managed профиль; при первом входе
  обязателен явный private --profile с launcher нового кандидата. Никакого импорта
  старого native route. Ограничения endpoint/FS/URL/focus/env/timeout не расширяются.
  Независимые `--categoryExperimentalThirdParty` и `--categoryExperimentalWebmcp`
  принимаются как boolean в argv и `CDM_EXTRA_ARGS` без включения по умолчанию.
  Unknown/foreign/lossy config отклоняется до записи.
- Preview без записи/процессов; apply сравнивает preflight под lock и повторяет
  проверки маршрута/профиля/регистрации/current непосредственно перед activate/link.
  Generic должен отсутствовать или быть отключён владельцем; повреждённый config,
  активный route и foreign/disabled native registration блокируют запись.
  Установщик ничего не переключает за владельца. Extension повторяет запрет.
  Общий guard в `omp/launch-options.mjs` проверяет native OMP `mcp.json` и
  `.mcp.json` пользователя и текущего проекта. Только denylist основного user
  файла действует глобально; user allowlist переопределяет `enabled: false`.
  Отключение project entry не служит доказательством отсутствия других маршрутов.
  Все четыре источника, включая отсутствие, сравниваются под lock и перед
  activate/link; extension проверяет их до регистрации инструментов.
  Регрессии: `omp/tests/install.test.ts`, `omp/tests/extension.test.ts`.
  Launcher проверяется единым валидатором: точные байты, собственность, 0700 и
  безопасная identity, без исправления чужого. Interrupted apply завершается
  только повтором того же проверенного кандидата, не откатом данных.
  Реестр `DEFAULT_TAB_OWNERSHIP_DIR` и browser UUID + targetId не меняются.
  Условия живого перехода подтверждает оператор отдельно; неизвестные прежние
  подключения/реестр запрещают переход и не разрешают удалять записи.
- Grants/approval и explicit restrictions не расширяются. В обычном CLI TUI
  сначала доступен только version; успешный awaited tool_result активирует набор
  перед следующим model request, не agent_end. На switch снимается только
  собственная автоматическая активация; host-added tools остаются.
  `agentBrowser.tools` сохраняет входной снимок grants даже у холодного version
  Только ожидающий matching tool_result обычного startup получает
  `agentBrowser.activation=pending-tool-result`, без обещания grants в той же Eval
  Наличие функции не доказывает успешный mine и не разрешает повтор операции
  Корреляция по startup и toolCallId не теряется при параллельных version,
  набор добавляется один раз; agent_end очищает заявки без активации
  Switch дожидается начатой смены набора перед удалением собственных имён,
  старые результаты не открывают tools следующего диалога
  Restricted/explicit grants и уже доступный list не получают эту метку
  Для исходников (`src/cli.ts`) и npm (`dist/cli.js`) путь запуска должен
  совпасть с объявленным самим CLI через `workerHostEntry()`. Плагин не ищет
  пакет SDK через Bun при старте. Упакованный standalone сохраняет пару `omp` +
  `omp-{darwin|linux|windows}-{arm64|x64}` (с необязательным `.exe` у точки входа)
  и принимает dev-пару только `omp-dev` + `omp`; обе требуют `$bunfs` в пути
  точки входа. Одного имени файла для активации недостаточно.
  Проверки: [CLI и ограничения](../omp/tests/extension.test.ts).
  Явно выданный одиночный tool не требует version grant. Матрица SDK/standalone —
  **19.5.0**, не version gate. Private client-sessions и ключи сохраняются.
  Закрытые targets и прежние подмены не восстанавливаются; cookies остаются общими.
- [Scenario](../omp/scenario.mjs) — SDK/FS/CDP-free, статический trusted import
  в одной JS Eval-ячейке, version → fresh mine → 1–20 wait/click/fill с final wait.
  Один origin/target/generation; только свежие AX UID, без replay/adopt/cleanup,
  secrets/login/file upload или авто-подтверждений. Schema/unknown keys проверяются
  целиком до вызовов. Формат actor добавляет structured только без explicit выбора.
- Только typed WAIT_TIMEOUT ожидания или INTERACTION_TIMEOUT для click/fill
  обычного tool bridge дают failure diagnostics после свежей проверки target:
  network/console delta с отдельным loading, UI roles и один temporary screenshot.
  До пяти безопасных записей каждого типа, без raw text/fields/headers/query.
  exceptionClass берётся из настоящего exception class и повторно allowlist-ится,
  не из console.error text. Ограничения этой сводки не распространяются на
  сообщение об ошибке.
- [Форматирование](../src/utils/errorHandling.ts) и [ToolHandler](../src/ToolHandler.ts)
  отделяют `diagnostic: {stage, message}` от `errorCode` и артефактов.
  Агент получает исходные тип и текст исключения и всю конечную цепочку `cause`:
  `TypeError: outer\nCause: Error: inner`, без фильтра доверия, переключателя,
  ограничения длины или глубины. Циклы обозначаются явно; управляющие
  последовательности терминала удаляются. Форматирование не вызывает getters,
  `toJSON` или пользовательское приведение объектов к строке и не выдаёт stack
  либо соседние служебные свойства. Валидация сохраняет инструмент, правило,
  структурный путь и исходный текст ошибки. Диагностика может содержать секреты:
  она предназначена только агенту, не техническим логам и телеметрии.
  Выделенные операции cookies, bootstrap и ownership по-прежнему защищают
  значения cookies, токены и внутренние записи. Ошибки моста пары скрывают
  служебные документы и нативные ID. Машинные коды подтверждаются
  независимо от текста: поддельный `AGENT_CHROME_*` не даёт прав или повтора.
  Потерянный результат действия остаётся неопределённым, без повторного ввода.
  OMP предпочитает серверную `diagnostic.message`, затем `errorMessage`, затем
  текстовые блоки ответа об ошибке; без ответа сохраняет исходную ошибку моста.
  Он возвращает операцию, этап и причину без повторного префикса `Error`,
  не копируя SDK-блоки. `runScenario` сохраняет прежние status/reason и добавляет
  `error: {operation, stage, message, code?}`; отказ свидетельств хранится отдельно
  в `diagnosticError` и не вытесняет первичную операцию. Эти поля не дают новых прав.
  Namespace SDK 19.5.0 теряет structured details: текст исключения сохраняется,
  но без подтверждённого кода нет сбора свидетельств или смены моста.
  Проверки: [формат](../tests/utils/errorHandling.test.ts),
  [ответ](../tests/ToolHandler.test.ts), [пул](../omp/tests/session-pool.test.ts),
  [отчёт](../omp/tests/scenario.test.ts).
  Наличие полей или неизвестная чувствительность, включая неопределённость
  по фреймам, сами по себе не запрещают диагностический снимок при таймауте
  Потеря origin по-прежнему запрещает снимок
  Снимок может содержать личные данные
  Недостающий выданный observation tool помечается missing; deny прекращает всё.
- Ввод передаёт типизированные `INTERACTION_STALE_UID` (нет снимка/UID или
  подтверждено отсоединение), `INTERACTION_UNAVAILABLE` (нет handle либо после
  отказа узел отключён/невидим) и `INTERACTION_OBSCURED` (после отказа указателя
  посторонний элемент в подтверждённой точке цели). Это наблюдения, не причины
  и не гарантия отсутствия частичного ввода. Неоднозначная геометрия, iframe,
  shadow, потомок, пустой hit и `pointer-events:none` не доказывают перекрытие.
  См. [подготовку и отправку клика](#2-подготовка-и-отправка-клика).
  При dialog/abort/недоступном наблюдении
  сохраняется исходный результат; таймаут ожидания событий/chooser не становится
  `INTERACTION_TIMEOUT`. С `browserGeneration` разрешены только пары ввода:
  timeout для всех команд ввода, stale/unavailable для UID-команд, obscured
  для click/hover/drag/upload. Подсказка дополняет первичную причину.
  Об отсутствии причины сообщается, только если её нет и в запасных источниках.
  Неизвестные коды ввода удаляются, uncertain и не-input контракты сохранены.
  В scenario click/fill новые допустимые коды дают blocked с точной причиной,
  без дальнейших вызовов, replay и новых прав на screenshot; прежние timeout
  сохраняют диагностику. Текст исключения может содержать данные страницы.
  Проверки: [UID](../tests/McpPage.test.ts),
  [матрица обработчика](../tests/ToolHandler.test.ts),
  [синтетический DOM и пути ввода](../tests/tools/input.test.ts),
  [очистка OMP](../omp/tests/session-pool.test.ts),
  [сценарии](../omp/tests/scenario.test.ts).
- `evaluate_script` помечает подтверждённый синтаксический отказ подготовки кодом
  `EVALUATE_SCRIPT_SYNTAX_ERROR`: только `Runtime.compileScript` без сохранения
  и запуска в исходном CDP-контексте подтверждает диагноз. Грамматика Node не
  используется; runtime `SyntaxError` не получает этот диагноз. Если контекст
  не подтверждён (в том числе для worker) или проверка недоступна, диагноз не выдаётся.
  Прямой ответ сохраняет нативную ошибку. С `browserGeneration` подсказка
  проверить синтаксис и экранирование дополняет, а не заменяет сообщение.
  Код не исправляется и не исполняется повторно.
  Проверки: [script](../tests/tools/script.test.ts),
  [session pool](../omp/tests/session-pool.test.ts).
- Compact terminal TUI labels содержат только operation/page/status/image marker.
  Expanded/native evidence сохраняется и может содержать личные данные.
  Transcript presenters default-disabled; plugin не меняет setting.
  Tern/nonterminal, stock subagent/overlay cards не входят в заявленную safety
  surface. Проверки: [extension](../omp/tests/extension.test.ts),
  [scenario](../omp/tests/scenario.test.ts), snapshot/console formatter tests.
- Проверки: `npm ci --prefix omp`, `npm run test:omp`, installer/store tests,
  строгий package checker, standalone grants/discovery и live acceptance.
  Установка файлов не доказывает activation: нужен штатный restart OMP,
  живой version и свежий mine list, без перезапуска общего Chrome.

## 9. Точное удаление cookie

Решение для 1.17: сохранить точный domain/path/partition и интерактивный all.

**Контракт:** [cookie и общая область вкладок](./session-tabs.md#cookie).

- Код: [cookie store](../src/network/Cookies.ts),
  [Network tools](../src/tools/cookies.ts), [McpContext](../src/McpContext.ts).
  Только MCP Network, без scenario. Явная живая своя вкладка
  выбирает BrowserContext, а не ограничивает влияние одной вкладкой.
- Сохранить: точный хранимый ASCII domain (начальная точка значима), строгий
  `one`/`all`, различение пропущенного partitionKey и null, путей и CHIPS.
  Только метаданные без значений; активная сырая CDP-трассировка блокирует чтение.
  Удаление адресует фактические записи Chrome и перечитывает исходную область;
  `uncertain` не разрешает повтор или обещание rollback.
- Граница MCP/OMP: `confirmDomain` выражает точную область, но не согласие
  человека. [OMP pool](../omp/session-pool.mjs) требует отдельный интерактивный
  выбор основного TUI перед `all`, включая Eval/namespace. Отказ, отмена,
  смена допуска или соединения запрещают отправку. Другой доверенный MCP-клиент
  сам отвечает за согласие; локальный CDP не является границей безопасности.
- Проверки: [store](../tests/network/Cookies.test.ts),
  [tools](../tests/tools/cookies.test.ts), [реальный Chrome](../tests/fork-cookies.test.ts),
  [каталог пакета](../tests/marketplace/check-server.test.ts),
  [OMP consent](../omp/tests/session-pool.test.ts).
  Chrome-проверка подтверждает исходные записи, HttpOnly/Secure API challenge,
  сохранение session и другого контекста, host-only/dotted, пути и CHIPS.
- Перед удалением нужны явное поручение и свежий список своих вкладок.
  Проверяйте эффект без вывода значений. Откат пакета не возвращает cookie.

## Поддержание карты

В PR к `main`, меняющем перечисленные контракты или точки интеграции, обновляй
соответствующую карточку, ссылки на проверки и upstream-базу при её смене.
Если upstream заменил нашу реализацию, запиши, чем подтверждена эквивалентность,
и убери устаревшие точки интеграции. Не оставляй вторую реализацию «на всякий случай».
Исторические отчёты не заменяют действующую инструкцию и воспроизводимые тесты.
