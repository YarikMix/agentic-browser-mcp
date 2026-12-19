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

## Ошибка профиля или прерванная установка

Unknown/foreign/lossy route не заменяется defaults. Повторная установка использует
валидированный managed профиль. Не восстанавливайте отключённый generic route
ради повторного apply; не переносите профиль/state и не заменяйте `current`
вручную. Порядок — [recovery/rollback](unified-update.md#восстановление-и-откат).
Чужие записи и конфиги сохраняются. Старые ссылки на launcher запускают новый
сервер; удалённый legacy skill не служит fallback.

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

Для обычной MP4-записи ffmpeg не нужен. Проверьте разрешённый путь вывода и
категорию debugging; legacy recorder включается только явно, не по наличию ffmpeg.
Фактическую запись подтверждает непустой воспроизводимый файл, не tools/list.

`browserWindow:true` не поддерживается в CLI/daemon, общем OMP или attach.
Нужен прямой приватный MCP stdio с собственным временным Chrome 159+ по pipe
через `--isolated`, без заданного профиля/launch overrides. При отказе не
повторяйте с ослаблением ограничений; обычная запись страницы остаётся доступной.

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

## Возврат на вкладку не проверен

`select_page` выбирает адресата MCP, но не гарантирует trusted hidden→visible
или реальный application GET. Production `switch_tab` не поставляется.
Изолированный probe на 1.16.0 оставил три MCP-возврата без visibility;
чистый эталон приватного расширения и same-URL дал trusted hidden→visible и один
GET без app/window/Space событий. Другой Space не проверен. Не подменяйте возврат
ручным fetch или синтетическим событием и не переносите эталон в рабочий Chrome.
