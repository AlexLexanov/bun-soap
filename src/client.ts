import { resolveType, type Field, type Operation, type SoapContract, type SoapPort } from "./model";
import { child, ENVELOPE, is, label, parseXml, resolveName, XSI, type Element } from "./xml";

export type { SoapContract } from "./model";
export type SoapXmlValue = string | Pick<Bun.XML.NodeInput, "attributes" | "children">;

export interface SoapClientOptions {
  endpoint?: string | URL;
  basicAuth?: string;
  headers?: HeadersInit;
  timeoutMs?: number;
}

export type SoapConnection = SoapClientOptions & { wsdlBasicAuth?: string } & (
  | { wsdl: string | URL }
  | { wsdl?: undefined; endpoint: string | URL }
);

export function defineSoapConnections<const Connections extends Record<string, SoapConnection>>(
  connections: Connections,
): Connections {
  return connections;
}

type SoapOperation = (...args: never[]) => Promise<unknown>;
type SoapClient = Record<string, SoapOperation>;

type SoapInvocation<Client extends SoapClient> = {
  [Name in Extract<keyof Client, string>]: [operation: Name, ...args: Parameters<Client[Name]>];
}[Extract<keyof Client, string>];

type ConnectionInvocation<Clients extends Record<string, SoapClient>> = {
  [Name in Extract<keyof Clients, string>]: [connection: Name, ...SoapInvocation<Clients[Name]>];
}[Extract<keyof Clients, string>];

export type SoapJson<T> =
  T extends bigint ? string :
  T extends number ? T | null :
  T extends Date ? string | null :
  T extends object ? { [Key in keyof T]: SoapJson<T[Key]> } :
  T;

type SoapResult<Operation extends SoapOperation> = { data: SoapJson<Awaited<ReturnType<Operation>>> };

export interface GeneratedSoapConnections {}

type RegisteredClient<Name extends keyof GeneratedSoapConnections> =
  GeneratedSoapConnections[Name] extends { client: infer Client extends SoapClient } ? Client : never;

type RegisteredTypes<Name extends keyof GeneratedSoapConnections> =
  GeneratedSoapConnections[Name] extends { types: infer Types } ? Types : never;

export type SoapRequest<
  Connection extends keyof GeneratedSoapConnections,
  Operation extends keyof RegisteredClient<Connection>,
> = Parameters<RegisteredClient<Connection>[Operation]>[0];

export type SoapResponse<
  Connection extends keyof GeneratedSoapConnections,
  Operation extends keyof RegisteredClient<Connection>,
> = SoapResult<RegisteredClient<Connection>[Operation]>;

export type SoapType<
  Connection extends keyof GeneratedSoapConnections,
  Name extends keyof RegisteredTypes<Connection>,
> = RegisteredTypes<Connection>[Name];

async function invokeSoap(client: SoapClient, operation: string, args: unknown[]): Promise<{ data: unknown }> {
  const method = Object.hasOwn(client, operation) && client[operation];
  if (typeof method !== "function") throw new Error(`Unknown SOAP operation ${operation}`);
  const output: unknown = await Reflect.apply(method, client, args);
  const data = JSON.parse(JSON.stringify(output, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  ));
  return { data };
}

export function callSoap<Client extends SoapClient, Invocation extends SoapInvocation<Client>>(
  client: Client,
  ...[operation, ...args]: Invocation
): Promise<SoapResult<Client[Invocation[0]]>> {
  return invokeSoap(client, operation, args) as Promise<SoapResult<Client[Invocation[0]]>>;
}

export function createSoapDispatcher<Clients extends Record<string, SoapClient>>(clients: Clients) {
  return async function call<Invocation extends ConnectionInvocation<Clients>>(
    ...[connection, operation, ...args]: Invocation
  ): Promise<SoapResult<Clients[Invocation[0]][Invocation[1]]>> {
    if (!Object.hasOwn(clients, connection)) throw new Error(`Unknown SOAP connection ${connection}`);
    return invokeSoap(clients[connection], operation, args) as
      Promise<SoapResult<Clients[Invocation[0]][Invocation[1]]>>;
  };
}

export function parseXmlToJson(input: Parameters<typeof Bun.XML.parse>[0]): Bun.XML.Document {
  return Bun.XML.parse(input, { compact: true });
}

export class SoapFault extends Error {
  constructor(
    public readonly code: string,
    reason: string,
    public readonly status: number,
    public readonly detail?: Element,
  ) {
    super(reason);
    this.name = "SoapFault";
  }
}

export class SoapHttpError extends Error {
  constructor(public readonly status: number) {
    super(`SOAP endpoint returned HTTP ${status}`);
    this.name = "SoapHttpError";
  }
}

const integer = /^[+-]?\d+$/;
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const floating = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/;
const repeated = (field: Field) => field.max === null || field.max > 1;

function checkCount(field: Field, count: number) {
  if (count < field.min || (field.max !== null && count > field.max)) {
    throw new Error(`${label(field.name)} expects ${field.min}..${field.max ?? "unbounded"} values, received ${count}`);
  }
}

function invalid(field: Field): never {
  throw new Error(`Invalid SOAP value for ${label(field.name)}`);
}

function readScalar(text: string, field: Field, type: Extract<ReturnType<typeof resolveType>, { kind: "scalar" }>) {
  if (type.values && !type.values.includes(text)) invalid(field);
  const value = text.trim();
  switch (type.base) {
    case "string": return text;
    case "boolean":
      if (value === "true" || value === "1") return true;
      if (value === "false" || value === "0") return false;
      break;
    case "number":
      if (integer.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
      break;
    case "bigint":
      if (integer.test(value)) return BigInt(value);
      break;
    case "decimal":
      if (decimal.test(value)) return value;
      break;
    case "float":
      if (value === "NaN") return NaN;
      if (value === "INF") return Infinity;
      if (value === "-INF") return -Infinity;
      if (floating.test(value)) return Number(value);
  }
  return invalid(field);
}

function readField(node: Element, field: Field, types: SoapContract["types"]): unknown {
  const nil = Object.entries(node.attributes).some(([name, value]) => {
    if (!name.includes(":") || name.startsWith("xmlns:") || (value !== "true" && value !== "1")) return false;
    const qualified = resolveName(name, node.namespaces);
    return qualified.namespace === XSI && qualified.local === "nil";
  });
  if (nil) {
    if (!field.nillable) invalid(field);
    return null;
  }
  const type = resolveType(field.type, types);
  if (type.kind === "xml") {
    const attributes = Object.entries(node.attributes).filter(([name]) => name !== "xmlns" && !name.startsWith("xmlns:"));
    if (!attributes.length && node.raw.children.every((item) => typeof item === "string")) return node.text;
    for (const [prefix, uri] of node.namespaces) {
      if (prefix === "xml" || (!prefix && uri === field.name.namespace)) continue;
      attributes.push([prefix ? `xmlns:${prefix}` : "xmlns", uri]);
    }
    return { attributes: Object.fromEntries(attributes), children: node.raw.children } satisfies SoapXmlValue;
  }
  if (type.kind === "scalar") {
    if (node.children.length) invalid(field);
    return readScalar(node.text, field, type);
  }

  const entries: [string, unknown][] = [];
  for (const member of type.fields) {
    const matches = node.children.filter((item) => is(item, member.name.namespace, member.name.local));
    checkCount(member, matches.length);
    if (matches.length) {
      const read = (item: Element) => readField(item, member, types);
      entries.push([member.name.local, repeated(member) ? matches.map(read) : read(matches[0])]);
    }
  }
  return Object.fromEntries(entries);
}

function writeField(value: unknown, field: Field, types: SoapContract["types"], parentNamespace: string): Bun.XML.NodeInput {
  const { local: name, namespace } = field.name;
  const attributes: Record<string, string> = namespace === parentNamespace ? {} : { xmlns: namespace };
  if (value === null) {
    if (!field.nillable) invalid(field);
    attributes["xsi:nil"] = "true";
    return { name, attributes };
  }
  const type = resolveType(field.type, types);
  if (type.kind === "xml") {
    if (typeof value === "string") return { name, attributes, children: [value] };
    if (typeof value !== "object" || Array.isArray(value)) invalid(field);
    const content = value as Exclude<SoapXmlValue, string>;
    const merged = { ...attributes, ...content.attributes };
    const defaultNamespace = merged.xmlns ?? parentNamespace;
    if (defaultNamespace === namespace) return { name, attributes: merged, children: content.children };
    if (!namespace) invalid(field);
    let prefix = "content";
    while (Object.hasOwn(merged, `xmlns:${prefix}`)) prefix += "_";
    merged[`xmlns:${prefix}`] = namespace;
    return { name: `${prefix}:${name}`, attributes: merged, children: content.children };
  }
  if (type.kind === "scalar") {
    const expected = type.base === "decimal" ? "string" : type.base === "float" ? "number" : type.base;
    if (typeof value !== expected) invalid(field);
    const text = value === Infinity ? "INF" : value === -Infinity ? "-INF" : String(value);
    readScalar(text, field, type);
    return { name, attributes, children: [text] };
  }
  if (typeof value !== "object" || Array.isArray(value)) invalid(field);
  const values = value as Record<string, unknown>;
  const children: Bun.XML.NodeInput[] = [];
  for (const member of type.fields) {
    const key = member.name.local;
    const item = Object.hasOwn(values, key) ? values[key] : undefined;
    if (item !== undefined && repeated(member) && !Array.isArray(item)) invalid(member);
    const items = item === undefined ? [] : repeated(member) ? item as unknown[] : [item];
    checkCount(member, items.length);
    for (const entry of items) children.push(writeField(entry, member, types, namespace));
  }
  return { name, attributes, children };
}

function soapFault(fault: Element, namespace: string, status: number, version: SoapPort["version"]): SoapFault {
  if (version === "1.1") {
    const item = (name: string) => child(fault, "", name) ?? child(fault, namespace, name);
    return new SoapFault(item("faultcode")?.text.trim() ?? "", item("faultstring")?.text ?? "SOAP Fault",
      status, item("detail"));
  }
  const code = child(fault, namespace, "Code");
  const reason = child(fault, namespace, "Reason");
  return new SoapFault((code && child(code, namespace, "Value")?.text.trim()) ?? "",
    (reason && child(reason, namespace, "Text")?.text) ?? "SOAP Fault",
    status, child(fault, namespace, "Detail"));
}

export function createSoapInvoker(contract: SoapContract, port: SoapPort, options: SoapClientOptions = {}) {
  const endpoint = new URL(options.endpoint ?? port.endpoint);
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new Error("Expected an HTTP(S) SOAP endpoint without embedded credentials");
  }
  const namespace = ENVELOPE[port.version];
  return async function call<T>(operation: Operation, input: unknown): Promise<T> {
    const headers = new Headers(options.headers);
    if (options.basicAuth) headers.set("Authorization", `Basic ${options.basicAuth}`);
    const action = operation.action.replace(/[^\x21\x23-\x5b\x5d-\x7e]/gu, encodeURIComponent);
    if (port.version === "1.1") {
      headers.set("Content-Type", "text/xml; charset=utf-8");
      headers.set("SOAPAction", `"${action}"`);
    } else {
      headers.set("Content-Type", `application/soap+xml; charset=utf-8${action ? `; action="${action}"` : ""}`);
    }
    const body = Bun.XML.stringify({
      name: "soap:Envelope",
      attributes: { "xmlns:soap": namespace, "xmlns:xsi": XSI },
      children: [{ name: "soap:Body", children: [writeField(input, operation.input, contract.types, "")] }],
    });
    const response = await fetch(endpoint, {
      method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
    let responseBody: Element | undefined;
    try {
      const envelope = parseXml(await response.arrayBuffer());
      if (is(envelope, namespace, "Envelope")) responseBody = child(envelope, namespace, "Body");
    } catch (error) {
      if (response.ok) throw new Error("Invalid XML in SOAP response", { cause: error });
    }
    const fault = responseBody && child(responseBody, namespace, "Fault");
    if (fault) throw soapFault(fault, namespace, response.status, port.version);
    if (!response.ok) throw new SoapHttpError(response.status);
    const { output } = operation;
    const result = responseBody && child(responseBody, output.name.namespace, output.name.local);
    if (!result) throw new Error(`Expected ${label(output.name)} in SOAP response body`);
    return readField(result, output, contract.types) as T;
  };
}
