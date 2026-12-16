# bun-soap

`bun-soap` генерирует TypeScript-клиенты из WSDL для Bun. Команда генерации загружает WSDL и связанные XSD, а приложение вызывает SOAP-операции с типизированными аргументами и ответами. Для XML используется встроенный `Bun.XML`, для HTTP — `fetch`.

Требуется **Bun 1.4 или новее**.

## Установка

Для работы из каталога исходного кода выполните `bun install`. Для подключения локальной копии пакета используйте `bun add` в каталоге приложения.

```sh
bun add /path/to/bun-soap
```

## Быстрый старт

Создайте `soap.config.ts` и опишите в нём подключения. Замените демонстрационный адрес на адрес своего SOAP-сервиса.

```ts
import { defineSoapConnections } from "bun-soap";

export default defineSoapConnections({
  inventory: {
    endpoint: "https://soap.example.com/inventory/",
    basicAuth: process.env.INVENTORY_BASIC_AUTH,
  },
});
```

Запустите генерацию в приложении с установленным пакетом.

```sh
bun run bun-soap generate --config ./soap.config.ts
```

Из каталога исходного кода та же команда доступна как `bun run generate --config ./soap.config.ts`. По умолчанию результат записывается в `generated/soap.ts`. Для другого каталога используйте `--out-dir`.

Подключите сгенерированный модуль в приложении. Пример предполагает, что WSDL описывает операцию `GetStock` с параметром `sku`.

```ts
import connections from "./soap.config";
import { createSoapCaller } from "./generated/soap";

const callSoap = createSoapCaller(connections);
const { data } = await callSoap("inventory", "GetStock", { sku: "SKU-001" });

console.log(JSON.stringify(data));
```

Имя подключения определяет доступные операции, параметры и тип ответа. Функция отправляет SOAP-запрос и возвращает JSON-совместимый объект `{ data }`. Внутри `data` сохраняются имена полей из WSDL. Значения `bigint` преобразуются в десятичные строки, а `NaN` и бесконечности — в `null`.

## Параметры подключения

| Параметр | Назначение |
| --- | --- |
| `endpoint` | URL SOAP-сервиса. Для загрузки WSDL генератор добавляет `?wsdl` или `&wsdl`. |
| `wsdl` | Явный HTTP(S)-URL или локальный путь к WSDL. Относительные пути отсчитываются от файла конфигурации. |
| `basicAuth` | Base64 от `логин:пароль` для запросов к сервису и загрузки WSDL. |
| `wsdlBasicAuth` | Отдельный токен для загрузки WSDL. |
| `headers`, `timeoutMs` | Дополнительные заголовки и таймаут SOAP-вызовов. |

Укажите `wsdl` явно, если схема лежит локально или опубликована по отдельному адресу. Если задан только `wsdl`, клиент берёт адрес SOAP-порта из документа. Токены можно передавать через переменные окружения, как в примере выше.

В одной конфигурации можно описать несколько подключений. При изменении списка подключений или их WSDL запустите генерацию заново.

## Типы из WSDL

После генерации с `--config` типы можно импортировать из `bun-soap`. Убедитесь, что TypeScript видит `generated/soap.ts` через импорт приложения или `tsconfig.json`.

```ts
import type { SoapRequest, SoapResponse, SoapType } from "bun-soap";

type StockRequest = SoapRequest<"inventory", "GetStock">;
type StockResponse = SoapResponse<"inventory", "GetStock">;
type StockItem = SoapType<"inventory", "StockItem">;
```

`SoapResponse` описывает результат вместе с `data`. `SoapType` даёт исходный тип из схемы по его сгенерированному имени. В примере таким типом служит `StockItem`.

## Генерация из файлов или URL

Вместо конфигурации можно передать один или несколько WSDL прямо в команду.

```sh
bun run bun-soap generate ./wsdl/inventory.wsdl ./wsdl/billing.wsdl --out-dir ./generated
```

Команда создаёт модуль для каждого входа, например `generated/inventory.ts`. В нём доступны `createClient` и именованные фабрики для SOAP-портов. При загрузке защищённого WSDL в этом режиме команда читает Base64-токен из `SOAP_BASIC_AUTH`.

## Парсинг XML

`parseXmlToJson` принимает XML-строку или байты и возвращает компактный JavaScript-объект. Атрибуты получают префикс `@`, текст рядом с атрибутами или дочерними элементами записывается в `#text`, а повторяющиеся элементы с одним именем становятся массивом.

```ts
import { parseXmlToJson } from "bun-soap";

const parsed = parseXmlToJson('<items><id>001</id><id>002</id></items>');
// { items: { id: ["001", "002"] } }
```

## Поддержка

- WSDL 1.1 и SOAP 1.1/1.2 по HTTP(S) с привязкой `document/literal` и одной частью тела сообщения.
- Вложенные `wsdl:import`, `xs:import` и `xs:include`, включая общие схемы и циклические ссылки.
- XSD `sequence` и `all`, ссылки на типы, строковые перечисления, повторяемые и необязательные поля, `xsi:nil`.
- Ошибки SOAP доступны как `SoapFault` с кодом, HTTP-статусом и деталями.

## Проверки

```sh
bun test
bun run typecheck
```
