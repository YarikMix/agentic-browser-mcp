# Архитектура Agentic Browser MCP

Начните с симптома в разделе [«Где менять и проверять»](#где-менять-и-проверять).
Здесь показаны пути вызова в форке. Причины отличий от upstream и условия,
при которых их можно убрать, — в [карте контрактов](fork-differences.md).

## От диалога до страницы

Пример — обычный `click` по UID в OMP. Прямой MCP-клиент входит на уровне
сервера, без расширения OMP. Сценарий вызывает те же инструменты по одному,
а не открывает собственное соединение с Chrome.

```mermaid
sequenceDiagram
    participant A as Агент
    participant O as OMP extension
    participant P as Session pool
    participant S as MCP ToolHandler
    participant C as McpContext и McpPage
    participant I as Обработчик click
    participant B as Chrome
    A->>O: click с pageId и UID
    O->>P: ID диалога и параметры
    P->>S: stdio после проверки допуска
    S->>S: Допуск к странице, очередь, валидация
    S->>C: Повторная проверка и withOwnedPage
    C->>I: Вызов под блокировкой вкладки
    I->>B: Подготовка исходного узла
    alt Цель готова
        I->>B: Один нативный вызов click
        B-->>I: Результат отправки
    else Подготовка не удалась
        I->>I: Отказ без ввода
    end
    I-->>C: Результат или исключение
    C-->>S: Завершение операции
    S-->>P: Ответ MCP или diagnostic и возможный errorCode
    P-->>O: Результат для текущего диалога
    O-->>A: Ответ инструмента
```

- [Расширение](../omp/extension.mjs) берёт ID диалога из `SessionManager`.
  [Пул](../omp/session-pool.mjs) связывает его с MCP-соединением и поколением.
  `get_server_version` не требует Chrome. Затем нужен успешный
  `list_pages {"ownership":"mine"}`. Потеря соединения не разрешает повтор.
  В публичном tab_session только info без секретов; приватный host bootstrap
  восстанавливает identity из состояния OMP, без ручного resume и выдачи токена.
  [Проверка каталога](../omp/catalog.mjs) отвергает прежнюю приватную схему до
  регистрации/активации, а не просто скрывает её поля от модели.
- [Сервер](../src/index.ts) создаёт контекст по требованию.
  [BrowserManager](../src/BrowserManager.ts) отвечает за подключение,
  [ToolHandler](../src/ToolHandler.ts) — за очередь и допуск. Очередь упорядочивает
  работу внутри процесса. От передачи вкладки другому процессу во время действия
  защищает [реестр](../src/ownership/TabRegistry.ts), а не очередь.
- [McpContext](../src/McpContext.ts) сопоставляет `pageId` с текущей страницей.
  [McpPage](../src/McpPage.ts) хранит снимок, диалог и состояние эмуляции.
  Обработчик инструмента выполняет действие; [McpResponse](../src/McpResponse.ts)
  формирует ответ. Отмена ожидания клиентом не означает завершения действия.

После переподключения найдите прежний `targetId` в свежем списке своих вкладок
того же браузера. Используйте актуальный `pageId` и UID из нового снимка.
URL и заголовок не идентифицируют вкладку. `browserGeneration` относится к соединению,
а не к документу или записи владельца. [Владение](session-tabs.md) не изолирует
cookies и не заменяет разрешения OMP. Не публикуйте текст ошибок и снимки:
они могут содержать [личные данные](../SECURITY.md).

## Две вкладки в неактивном окне

При `bringPagesToFront=false` выбор адресата MCP не переключает видимую вкладку.
Для настоящего перехода А → Б → А без перезагрузки нужен отдельный
[режим пары](unified-update.md#пара-вкладок-opt-in-и-приёмка) в Chrome Beta
на macOS. Это не способ активировать произвольную вкладку.

```mermaid
sequenceDiagram
    participant T as Инструменты страниц
    participant P as TabPairs
    participant M as TabSwitchBridge и MV3
    participant V as TabVisibility
    T->>P: open_tab_pair с двумя URL
    P->>M: Создать неактивное окно с двумя маркерами
    M-->>P: Два targetId
    P->>P: Проверить маркеры, владение, навигацию и видимость
    P-->>T: tabPair, активна А
    T->>P: switch_tab из А в Б
    P->>P: Проверить обе ревизии, документы и origin
    P->>V: Начать наблюдение за А и Б
    P->>M: Один раз переключить вкладку внутри окна
    alt Оба события и повторные проверки подтверждены
        V-->>P: А скрыта, Б видима
        P-->>T: tabSwitch.visibility = confirmed
    else Воздействие возможно, подтверждения нет
        P-->>T: Пара недействительна, исход неизвестен
    end
```

На отказах обеих команд [TabDiagnostics](../src/TabDiagnostics.ts) собирает
ограниченные факты только текущего вызова. `McpResponse`/`ToolHandler` сохраняют
`tabDiagnostic` рядом с прежними `diagnostic` и `tabOperation` в обоих режимах
structured. [Пул OMP](../omp/session-pool.mjs) независимо выбирает собственные
data-поля по закрытому контракту, не вызывает getters и не разбирает текст.
Только ответ текущего поколения может дать серверный отчёт; при потере ответа
доступен лишь минимум границы OMP, без догадок о паре и воздействии. Ни отчёт,
ни текст не определяют права, retry или успешность. Успешные квитанции не меняются.
[Поля и безопасные примеры](troubleshooting.md#как-читать-tabdiagnostic),
проверки [пула](../omp/tests/session-pool.test.ts) и
[нативной регистрации](../omp/tests/extension.test.ts) покрывают обе настройки
structured, подделки, границы и потерю транспорта. GN-манифесты и серверные
проверки остаются на серверной стороне; шесть runtime-файлов OMP не расширяются.

Для обратного перехода снова получите список своих вкладок и поменяйте местами
`fromPageId` и `pageId`. Успех подтверждает видимость, а не бизнес-эффект.
Проверьте его по UI или сети. При неизвестном исходе не повторяйте активацию:
[проверьте уцелевшие вкладки](troubleshooting.md#пара-вкладок-недоступна-или-переключение-не-подтверждено).

## Диагностика основного перехода

[NavigationDiagnostic](../src/NavigationDiagnostic.ts) наблюдает основной документ
на существующем соединении страницы, а [McpPage](../src/McpPage.ts) владеет одной
ограниченной записью операции
[Обработчики](../src/tools/pages.ts) сохраняют первичный отказ, HTTP-ответ и
исключительное предупреждение cleanup, [McpResponse](../src/McpResponse.ts) и
[ToolHandler](../src/ToolHandler.ts) доставляют `navigationDiagnostic` в обоих
structured режимах
Обычный успех не расширяется, HTTP 400–599 сам по себе не меняет `isError`

[Пул](../omp/session-pool.mjs) проверяет закрытый wire-контракт в
[standalone scenario](../omp/scenario.mjs), не импортируя сервер и не расширяя
шесть runtime-файлов OMP
Текст и SDK JSON-хвост не являются источником машинных фактов
Первичный снимок неизменен, новые факты допускаются только под `late` в явном
`list_pages {"ownership":"mine"}` того же поколения и точной собственной строки
Сценарий сохраняет `report.navigationDiagnostic` создания и останавливается на
ошибке без дополнительных diagnostic calls
[Поля и примеры](troubleshooting.md#как-читать-navigationdiagnostic) не дают
разрешения на повтор или обход ownership/origin

Проверки: [наблюдение и пределы](../tests/NavigationDiagnostic.test.ts),
[серверный ответ](../tests/McpResponse.test.ts),
[оба structured режима](../tests/ToolHandler.test.ts),
[пул и SDK-хвост](../omp/tests/session-pool.test.ts),
[два моста и остановка](../omp/tests/scenario.test.ts),
[нативная регистрация](../omp/tests/extension.test.ts) и
[standalone поставка](../omp/tests/install.test.ts)
GN и браузерные проверки выполняются только в Actions

## Диагностика обычного клика

[ClickDiagnostic](../src/ClickDiagnostic.ts) разделяет подготовку, единственную
нативную отправку, наблюдаемую доставку DOM и связанную форму
[ClickNetwork](../src/ClickNetwork.ts) пассивно использует существующее соединение
исходного документа, без перехвата, новых сессий и повторного ввода
Правый и двойной UID-click поддерживаются, option, preview и click_at не меняются

[Standalone selector](../omp/scenario.mjs) независимо проверяет закрытые data-поля,
отношения событий и формы, числа и совокупные лимиты primary/late
[Пул](../omp/session-pool.mjs) принимает факты только текущего ответа click,
а late — явного mine на точной собственной строке текущего поколения
Текст, getters, прототипы и SDK JSON-хвост не дают машинных фактов
При потере ответа остаётся лишь граница OMP, не обещание доставки
Сценарий сохраняет до 20 `{step, clickDiagnostic}` в `report.clickDiagnostics`,
включая отказ клика и предыдущие шаги при последующем таймауте
Новых вызовов, изменений остановки, replay и снимков это не добавляет

[Ограничения и примеры](troubleshooting.md#как-читать-clickdiagnostic),
[пул](../omp/tests/session-pool.test.ts), [сценарий](../omp/tests/scenario.test.ts),
[регистрация](../omp/tests/extension.test.ts), [поставка](../omp/tests/install.test.ts)
Серверные GN и живые браузерные проверки выполняются отдельно в Actions

## Где менять и проверять

- **Таймаут клика.** В [input](../src/tools/input.ts) отделите подготовку
  от отправки. [clickTarget](../src/utils/clickTarget.ts) наблюдает тот же узел.
  В [тестах ввода](../tests/tools/input.test.ts) ищите `background page`:
  временный слой — один клик, постоянный — `INTERACTION_OBSCURED`,
  замена узла — `INTERACTION_STALE_UID`. Таймаут сам по себе не доказывает
  перекрытие. Не обходите его через JS, фокус окна или второй клик.
- **Ошибка `new_page`.** [pages](../src/tools/pages.ts) и контекст регистрируют
  вкладку до навигации. Не открывайте дубликат: [сверьте `createdPage` и
  прочитайте сеть и консоль](session-tabs.md#ошибка-первой-навигации).
  Проверки: [HTTP 204](../tests/tools/pages.test.ts),
  [владелец](../tests/McpContext.test.ts), [ответ](../tests/ToolHandler.test.ts).
- **Потеря причины.** Проследите `diagnostic` из
  [форматирования исключений](../src/utils/errorHandling.ts) через `ToolHandler`
  и пул до [сценария](../omp/scenario.mjs). Смотрите `error.message`, а не только
  `reason`. Текст не присваивает машинный код и не разрешает сбор свидетельств.
  Проверки: [cause](../tests/utils/errorHandling.test.ts),
  [пул](../omp/tests/session-pool.test.ts), [отчёт](../omp/tests/scenario.test.ts).
  Пустые и пробельные поля не перекрывают содержательный текст ответа.
  Исключения `navigate_page` проходят через общий путь ошибки с причиной,
  списком страниц и результатом обработки beforeunload;
  [проверки навигации](../tests/tools/pages.test.ts) и
  [статуса MCP](../tests/ToolHandler.test.ts) отличают отказ от успеха.
- **Фокус и пара.** [TabPairs](../src/TabPairs.ts) связывает документы,
  [мост](../src/TabSwitchBridge.ts) вызывает [расширение](../plugins/chrome-devtools/tab-switch-extension/control.js),
  [TabVisibility](../src/TabVisibility.ts) проверяет события. Тесты:
  [маркеры](../tests/TabPairs.test.ts), [мост](../tests/TabSwitchBridge.test.ts),
  [видимость](../tests/TabVisibility.test.ts), [эмуляция](../tests/McpPage.test.ts).
- **Восстановление сессии.** [TabSession](../src/ownership/TabSession.ts) сохраняет
  приватные credentials, атомарную публикацию и leases. Единственный внешний
  способ восстановления — bootstrap вызывающего OMP host; SESSION_IN_USE
  не разрешает захват. Проверки: [настоящий stdio](../tests/session-tabs.test.ts),
  [приватные state/lease отказы](../tests/ownership/TabSession.test.ts),
  [каталог и запрет ручных полей](../omp/tests/session-pool.test.ts) и
  [установка](../omp/tests/install.test.ts). Передача offer/accept — другой механизм.
- **Гонка владельцев.** [TabOwnershipContext](../src/TabOwnershipContext.ts)
  захватывает обе вкладки в порядке `targetId`, не в порядке перехода.
  Сверьте [встречные переходы](../tests/ownership/TabOwnershipContext.test.ts)
  и [смену владельца во время ожидания](../omp/tests/session-pool.test.ts).
- **Подмены при измерении.** Единственный владелец правил —
  [NetworkOverrides](../src/network/NetworkOverrides.ts), ключ — Target, не URL.
  [Performance](../src/tools/performance.ts) и [Lighthouse](../src/tools/lighthouse.ts)
  читают короткое состояние через контекст под уже взятым guard. Не вызывайте
  list повторно и не включайте второй interceptor. Проверки:
  [страница, кеш и неопределённость](../tests/tools/network_override_measurements.test.ts),
  [контроллеры и cleanup](../tests/network/).
- **Совет установить upstream.** Серверный bin не проверяет npm и не читает
  `latest.json`; отдельного checker нет. Проверки:
  [startup/help без обновлений](../tests/e2e/lazy-startup.test.ts) и
  [отказ старому checker в архиве](../tests/verify-npm-package.test.ts).
  Компактные TOON/GCF-кодеки удалены: актуального продуктового потребителя нет.
  Eval читает только явный skill-path:
  [подготовка prompt](../scripts/eval-prompt.mjs),
  [проверки](../tests/eval-prompt.test.ts).
- **Запуск и состав сервера.** Единственный bin — `chrome-devtools-mcp`,
  его main создаёт сервер через `McpServer.from`. Отдельный командный клиент,
  daemon/IPC, генератор команд и внешняя фабрика удалены. Парсер профиля,
  yargs и URLPattern находятся на лёгком startup-пути; browser bundle загружается
  только для требующего его инструмента. Неизвестные параметры отклоняются после
  нормализации имён, до чтения конфигурации, без значений в ошибке.
  Проверки: [серверные аргументы](../tests/cli.test.ts),
  [состав архива](../tests/verify-npm-package.test.ts),
  [version/discovery](../tests/e2e/lazy-startup.test.ts),
  [MCP и файловые корни](../tests/index.test.ts), [roots](../tests/roots.test.ts).
  Managed installer, actor и launcher используют
  [один разбор профиля](../omp/launch-options.mjs), без workspace/unrestricted
  aliases и стороннего config discovery. Extra остаётся буквальным и последним;
  корни разных источников конфликтуют. Проверки:
  [профиль и реальный launcher в fixture](../omp/tests/install.test.ts),
  [ограничения actor](../omp/tests/session-pool.test.ts).
- **Каталог и видео.** [createTools](../src/tools/tools.ts) формирует один полный
  набор; категории и явные флаги по-прежнему ограничивают доступность.
  [screencast](../src/tools/screencast.ts) пишет только MP4 viewport страницы
  штатным recorder Chrome. `browserWindow`, WebM и старые флаги не включают
  другие режимы и не подменяются записью страницы. Проверки:
  [аргументы](../tests/cli.test.ts), [до подключения](../tests/ToolHandler.test.ts),
  [параметры и уборка](../tests/tools/screencast.test.ts),
  [пакет и отказ старой схеме](../tests/marketplace/probe.test.ts),
  [установщик](../omp/tests/install.test.ts).
- **Автообновление моста.** [Установщик](../omp/install.mjs) сохраняет отдельный
  opt-in `--enable-extensions`, не выводит его из категории. Под update.lock
  загружает только проверенный опубликованный GN [updater](../src/TabBridgeUpdate.ts).
  Общий lease пары охватывает activation/prepare/sync и полную уборку;
  успех возможен лишь после outer release. Обе команды пары под lease проверяют
  persisted pending до browser effects; switch не запускает синхронизацию.
  Inventory читает свежие примитивные метаданные через проверенное browser-level
  соединение, не кэш объектов Puppeteer. Только явный apply может подтвердить
  точный pending payload и nonce без повторной загрузки, включая hello и cleanup
  в текущем проверенном поколении браузера. Immutable payload и intent принадлежат
  [private state](../src/agentChrome/bridge-state.mjs), вне releases/prune.
  Preview не исполняет candidate и не подключается к Chrome; unchanged apply
  сверяет мост. Проверки: [installer и профиль](../omp/tests/install.test.ts),
  [lease/hello](../tests/TabBridgeUpdate.test.ts), [пара](../tests/TabPairs.test.ts).
  [Статусы и восстановление](unified-update.md#автоматическое-сопровождение-моста)
  не заменяют авторизованную живую приёмку.
- **Не та версия.** Сопоставьте [идентичность сервера](../src/serverInfo.ts),
  [упаковку](../omp/package-release.mjs) и [установщик](../marketplace/install-omp-browser.mjs).
  Проверки: [версия](../tests/serverInfo.test.ts), [установка](../omp/tests/install.test.ts),
  [условия публикации](../.github/scripts/ci-verification.test.mjs).
  API 2 — единая чистая граница: только GN layout, новый корень
  `~/.local/share/agentic-browser-omp` и явный профиль кандидата при первом входе.
  Старое private state не ищется и не переносится. Generic config и native
  регистрация проверяются до записи, под lock и перед активацией/link; чужие
  маршруты не переключаются. Guard читает только native OMP `mcp.json` и `.mcp.json`
  пользователя и текущего проекта через пути SDK, включая отсутствующие файлы в
  повторных snapshots. Только `disabledServers` основного пользовательского файла
  запрещает маршрут глобально; project disable не подавляет другие источники.
  Оборванный текущий apply повторяют тем же кандидатом,
  retained не служит rollback. `DEFAULT_TAB_OWNERSHIP_DIR` и реестр вкладок общие
  и неизменные; [условия живого перехода](unified-update.md#чистый-старт-и-условия-живого-перехода)
  отдельно подтверждает оператор. Browserless tests этого не доказывают.

## От исходников до работающего сервера

Правьте `src/` и `omp/`, не собранный `plugins/chrome-devtools/server/`.
Схемы и параметры меняйте в исходниках, не в сгенерированных справочниках.
[Проверки в CI](../.github/workflows/run-tests.yml) включают генерацию,
четыре части GN, Doctor и OMP. Успешный PR не выпускает пакет.

Для установки нужен [проверенный архив main](../README.md#получить-и-проверить-пакет-actions),
не лог сборки или патч генератора. После [установки](unified-update.md#omp)
перезапустите OMP, не общий Chrome. Сверьте полный `sourceCommit` и
`buildKind:release` живого `get_server_version` с пакетом, затем получите свежий
список своих вкладок. Ни файлы на диске, ни отдельный запуск Doctor не показывают,
какой сервер обслуживает текущий диалог.
