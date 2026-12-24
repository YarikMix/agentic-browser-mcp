# Подмена API-ответов для своей страницы

Четыре MCP-инструмента воспроизводят пустой ответ API, HTTP-ошибку, сетевой
сбой или задержку. Правила доступны текущему эксклюзивному владельцу страницы:
после `new_page`, явного adopt/accept или восстановления сессии OMP.
`list_pages`, `select_page`, popup и совпавший URL права не дают.

Инструменты доступны в полном MCP, исключены из `--slim` и CLI. Upstream
`mock_network` и `remove_network_mock` удалены вместе с отдельным менеджером:
используется только наш interceptor. Прежний флаг `--categoryNetworkMocks`
отклоняется, как и любая неизвестная серверная CLI-опция: запуск останавливается
до создания конфигурации, ошибка перечисляет только имена опций, без значений.
Поддерживаемые camel/dashed/mixed и отрицательные формы, `--help` и `--version`
сохраняются; позиционные значения не считаются неизвестными флагами.
Это правило относится к серверу, не меняет разбор команд отдельного клиента.
Этот документ описывает контракт, не успешную проверку release.

Поддерживаются HTTP(S) Fetch/XHR, доставленные Chrome в interception session
данного page target. Cache, service worker, OOPIF, browser policy и CORS могут
изменить результат или не допустить запрос до перехвата. Подмена **не гарантирует
охват каждого вызова fetch приложения**. Для воспроизводимого сценария используйте
свой API с `Cache-Control: no-store` и страницу без SW; модуль не очищает cache,
не отключает SW и не меняет cookies. Фактические границы приведены ниже.

## Пример последовательности MCP-вызовов

JSON ниже — параметры `tools/call`: `name` и `arguments`. Замените URL на свой
API. После первого вызова возьмите настоящий `pageId` из ответа/`list_pages`
**этого клиента**; число `7` дальше — пример. Номера страниц разных MCP-процессов
не нужно сопоставлять между собой.

```json
{
  "name": "new_page",
  "arguments": {"url": "https://example.test/app"}
}
```

Заменить точный GET на JSON-массив `[]`:

```json
{
  "name": "add_network_override",
  "arguments": {
    "pageId": 7,
    "match": {
      "url": "https://example.test/api/items",
      "urlMatch": "exact",
      "method": "GET",
      "resourceType": "both"
    },
    "action": {"type": "fulfill", "status": 200, "body": "[]"}
  }
}
```

По умолчанию ответ получает `content-type: application/json; charset=utf-8`
и `cache-control: no-store`. Fulfill полностью заменяет status/headers/body;
оригинальный ответ не читается. При подтверждённом fulfill запрос из этого hook
не отправляется настоящему API. Документы, скрипты и картинки не подменяются.

Добавить HTTP 503 с точным телом и своим header:

```json
{
  "name": "add_network_override",
  "arguments": {
    "pageId": 7,
    "match": {"url": "https://example.test/api/items", "method": "GET"},
    "action": {
      "type": "fulfill",
      "status": 503,
      "headers": {"x-override": "test"},
      "body": "{\"error\":\"test\"}"
    }
  }
}
```

Одинаковый приоритет означает, что более новое правило выигрывает. Предыдущее
остаётся в списке и снова может применяться после удаления нового. Изменения
правила на месте нет: используйте remove + add либо clear перед новым сценарием.

Получить сетевую ошибку вместо HTTP-ответа:

```json
{
  "name": "add_network_override",
  "arguments": {
    "pageId": 7,
    "match": {"url": "https://example.test/api/items", "method": "GET"},
    "action": {"type": "fail", "errorReason": "TimedOut"}
  }
}
```

`TimedOut` приводит к rejected fetch/XHR network error. HTTP 503 остаётся обычным
HTTP-ответом с `response.status === 503`. Для fail также разрешены `Failed`
(по умолчанию), `Aborted`, `ConnectionRefused`, `InternetDisconnected`.

Задержать настоящий запрос на 1500 мс:

```json
{
  "name": "add_network_override",
  "arguments": {
    "pageId": 7,
    "match": {"url": "https://example.test/api/items", "method": "GET"},
    "action": {"type": "continue"},
    "delayMs": 1500
  }
}
```

После delay запрос выполняется как обычный, со всеми возможными серверными
побочными эффектами. URL, method, headers, body и авторизация запроса не меняются.
Та же `delayMs` применима к fulfill/fail. Это дополнительная задержка действия,
не точное время ответа и не ограничение скорости передачи.

Посмотреть правила и диагностику:

```json
{"name": "list_network_overrides", "arguments": {"pageId": 7}}
```

Ответ — JSON-строка в обычном MCP response. Add возвращает `ruleId` (UUID),
нормализованное правило и `interceptionState`. List возвращает правила в порядке
выбора, `pendingCount`, `matchedCount`, `completedCount`, `cancelledCount` и
`lastError`, если она есть. Тела ответов в list не печатаются: только кодировка
и decoded размер. `matchedCount=0` означает отсутствие выбранных paused events,
а не отсутствие вызовов API приложением.

Удалить одно правило — подставьте UUID из своего add/list:

```json
{
  "name": "remove_network_override",
  "arguments": {"pageId": 7, "ruleId": "01234567-89ab-4cde-8f01-23456789abcd"}
}
```

Неизвестный UUID на своей живой странице даёт `removed: false`.
Полностью снять сценарий:

```json
{"name": "clear_network_overrides", "arguments": {"pageId": 7}}
```

`pageId` обязателен у всех четырёх инструментов при любом `--pageIdRouting`.
При `pageIdRouting=false` для обычного `evaluate_script` нужно сначала выбрать
свою страницу через `select_page`; overrides всегда адресуются явно.

## Матчинг и лимиты

- `url`: абсолютный HTTP(S), без credentials, fragment, wildcard и regex.
  Exact сравнивает WHATWG URL целиком, включая порядок query-параметров;
  fragment запроса не участвует. Percent encoding дополнительно не декодируется.
- `urlMatch: "prefix"` требует явного path. Сравниваются origin и начало
  pathname + search. `/items` совпадает с `/items/1` и `/itemsExtra`;
  `https://api.test/items` не совпадает с `https://api.test.evil/items`.
- `method` необязателен, нормализуется в uppercase. `resourceType`: `both`
  по умолчанию, либо `fetch`/`xhr` по **CDP-классификации**. В проверенном
  `evaluate_script` вызов JavaScript fetch приходил как CDP XHR.
- Все условия соединяются AND. Выигрывает больший `priority` (целое
  −1000…1000, default 0), затем последнее добавленное правило. Exact не имеет
  дополнительного приоритета над prefix. Одно правило действует многократно.
- `delayMs`: целое 0…60000. Не более 100 правил на страницу, 1 MiB decoded body
  на правило, 1000 одновременно ожидающих matched requests на страницу.
  Перегрузка активной очереди завершает новый matched request как `Failed`,
  вместо отправки настоящему API.
- Fulfill: status 200…599 (default 200), строковое body (default пусто),
  `bodyEncoding: "utf8" | "base64"`. Base64 проверяется строго. Для HEAD и
  status 204/205/304 допускается только пустое тело; если method не задан,
  HEAD получает пустое тело даже при body правила.
- Имена headers нормализуются в lowercase; значения — строки без CR/LF/NUL,
  дубли имён после нормализации запрещены. Нельзя задавать `set-cookie`,
  `set-cookie2`, `cookie`, `content-length`, `content-encoding`,
  `transfer-encoding`, `connection`, `keep-alive`, `trailer`, `upgrade`.
  Длину обычного тела вычисляет модуль; для HEAD/204/205/304 она не добавляется.
- Неизвестные поля, невалидные значения и превышение add-лимитов отклоняются
  атомарно. При настроенном upstream allowlist/blocklist add отклоняется;
  действующие ограничения не ослабляются.

## Отмена, навигация и завершение подключения

Запрос закрепляется за выбранным правилом при доставке paused event. Более
позднее правило с большим priority не переназначает уже ожидающий запрос.
Remove отменяет pending этого правила; другие правила продолжают работать.
Remove последнего правила и clear снимают свою CDP session и не ждут delay
60000 мс. При исправном CDP ожидающий mock POST завершается `Aborted` и не
достигает API. Уже отправленный continue/fulfill/fail не откатывается; уже
выполненные серверные действия тоже.

Reload, same-document и обычная навигация того же target сохраняют правила.
Навигационный document остаётся настоящим. Выбор другой страницы не переносит
правила. Закрытие страницы освобождает её перехват; clear сохраняет право
добавить следующий сценарий. EOF/штатное закрытие MCP ждёт context cleanup до
отключения от Chrome. Браузер и правила другого MCP-процесса продолжают работать.
После CDP disconnect/reconnect старые правила не восстанавливаются: новый context
начинает пустым. Владение сохраняет реестр; после свежего успешного списка
восстановленная своя страница не требует создания URL-двойника.

Cleanup имеет общий бюджет 2000 мс на context и выполняется параллельно по
страницам. Состояния: `inactive`, `active`, `stopping`, `cleanup_failed`.
Если disable и detach живой session не подтверждены, clear возвращает ошибку,
а list показывает `cleanup_failed`; повторите clear для retry. Нельзя считать
такой результат успешным снятием. При подтверждённом detach состояние может
быть `inactive`, но сохранённая ошибка ещё требует внимания.

Если terminal action завершился ошибкой/таймаутом, исход request может быть
неизвестен: detach способен позволить Chrome продолжить оригинал. Ошибка
с `uncertainRequestCount` честно сообщает эту неопределённость;
`cancelledCount` растёт только после подтверждённой отмены. Модуль сам не делает
fallback continue после ошибки mock/abort. Отсутствие backend side effects
гарантируется только при подтверждённом terminal action. SIGKILL, авария процесса
или недоступный browser не дают гарантии graceful cleanup/in-flight requests.

## Измерения Performance и Lighthouse

Performance start/stop и Lighthouse предупреждают об активных правилах именно
измеряемого page target. Страница с таким же URL, но другим target не получает
это предупреждение. В нём нет URL, содержимого правил или тела ответа; Lighthouse
сохраняет то же предупреждение в отчётах.

Измерение читает только состояние существующего контроллера под guard текущей
операции: не запрашивает список правил повторно и не включает перехват.
После подтверждённого clear предупреждение об активных правилах исчезает.
При потере scope, незавершённом или неподтверждённом cleanup выводится сообщение
о неизвестном состоянии, а не утверждение об отсутствии подмен.

Правила не меняют политику HTTP cache. В Performance `ignoreCache: true`
управляет cache bypass только при `reload: true`, независимо от подмен;
после reload кеш включается обратно, в том числе при ошибке навигации.

## Наблюдение и фактические границы

Обычные `list_network_requests`/`get_network_request` показывают synthetic
status/headers/body и сетевые failures через существующий collector, без второй
истории запросов. Его прежние ограничения истории сохраняются. Политика redaction
headers также сохраняется; точные заголовки тесты проверяли только в своём
изолированном процессе с `--redactNetworkHeaders=false`.

Историческая проверка не является результатом приёмки текущего пакета.
Для используемого пакета отдельно проверьте cache,
service worker, dedicated worker, same-target iframe, OOPIF и CORS на своей fixture.
Наличие правил или matched counter не обещает полного охвата workers,
service workers и OOPIF. Модуль не присоединяет Fetch к ним, popup или чужим tabs,
не использует root auto-attach, cache/bypass/cookie API. Preflight не синтезируется.
Нужные CORS headers задаются пользователем явно; CSP, mixed content, offline,
browser policy и расширения не обходятся. WebSocket, SSE/streaming и WebTransport
не поддерживаются. Внешние Fetch interceptors и DevTools Local Overrides на том же
target могут конфликтовать; надёжного общего API обнаружения конфликта нет.

## Интеграция с session-tabs

В объединённой версии право определяется текущим эксклюзивным владельцем вкладки, включая adopt, accept и восстановление сессии. Знание pageId и select/list права не выдают. Проверка и операция правил, а также отправка отложенного ответа выполняются под блокировкой конкретной вкладки. Правила по-прежнему живут только в текущем McpContext и не восстанавливаются при reconnect/resume.

Перед release или offer текущий context дожидается снятия своих сценариев под той же блокировкой. Ошибка cleanup не освобождает и не передаёт владение. Offer отзывает доступ overrides в этом context даже до accept; cancel не возвращает этот доступ. После release повторный adopt того же target в прежнем context также не восстанавливает grant. Это сохранённый terminal release-контракт, отдельного regrant в версии нет. Новый владелец использует собственный context.

`withOwnedPage(page, action)` обязателен для операций с правилами и отложенных ответов; McpContext делегирует его реестру session-tabs. Локального списка разрешённых targets нет. Cleanup не запрашивает guard повторно: он может выполняться под уже взятой блокировкой или после потери права. Отложенное действие, ожидающее guard, может быть отменено cleanup; уже отправляемый terminal action удерживает guard до подтверждения или исходного timeout (2000 мс). При timeout raw CDP promise может оставаться незавершённой: сохраняется диагностика uncertain. Такой cleanup завершается ошибкой даже при detach и запрещает release/offer менять владельца. Бесконечное ожидание raw promise не вводится.

Действующее предложение передачи блокирует network operations и отложенные
правила также после CDP reconnect и resume новым процессом. Проверка читает
сохранённое offer под той же блокировкой вкладки: пока `expiresAt > Date.now()`,
возвращается `OWNERSHIP_BUSY` с просьбой явно выполнить cancel. Offer не отменяется
сетевым вызовом. После cancel или expiry свежий context может ставить правила;
terminal release прежнего context по-прежнему не восстанавливается. Общий
ownership guard и close разрешены владельцу при pending offer.
