import type { Document } from "./load";
import type { Field, Operation, Scalar, SoapContract, ValueType } from "./model";
import { attributeName, child, children, is, label, required, WSDL, WSDL_SOAP, XSD,
  type Element, type QName } from "./xml";

const primitives = new Map<string, Scalar>([
  ...["string", "normalizedString", "token", "language", "Name", "NCName", "ID", "IDREF",
    "date", "dateTime", "time", "duration", "anyURI", "base64Binary", "hexBinary"].map(
    (name): [string, Scalar] => [name, "string"],
  ),
  ...["byte", "short", "int", "unsignedByte", "unsignedShort", "unsignedInt"].map(
    (name): [string, Scalar] => [name, "number"],
  ),
  ...["integer", "long", "unsignedLong", "positiveInteger", "negativeInteger",
    "nonPositiveInteger", "nonNegativeInteger"].map((name): [string, Scalar] => [name, "bigint"]),
  ["float", "float"], ["double", "float"], ["decimal", "decimal"], ["boolean", "boolean"],
]);

interface Schema {
  namespace: string;
  qualified: boolean;
  inheritedNamespace: string;
}

interface Declaration {
  node: Element;
  schema: Schema;
}

function lookup<T>(index: ReadonlyMap<string, T>, category: string, name: QName): T {
  const found = index.get(label(name));
  if (!found) throw new Error(`Unknown ${category} ${label(name)}`);
  return found;
}

function register<T>(index: Map<string, T>, name: QName, value: T) {
  const key = label(name);
  if (index.has(key)) throw new Error(`Duplicate declaration ${key}`);
  index.set(key, value);
}

function occurs(value: string) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`Invalid XSD occurrence count ${value}`);
  }
  return Number(value);
}

function collect(root: Document, documents: ReadonlyMap<string, Document>) {
  const definitions = new Map<Element, URL>();
  const schemas = new Map<Element, Set<string>>();
  const elements = new Map<string, Declaration>();
  const declarations = new Map<string, Declaration>();

  function addSchema(node: Element, document: Document, includeNamespace?: string) {
    if (!is(node, XSD, "schema")) throw new Error(`Expected an XSD schema at ${document.url}`);
    const explicit = node.attributes.targetNamespace;
    if (includeNamespace !== undefined && explicit !== undefined && explicit !== includeNamespace) {
      throw new Error(`Incompatible xs:include namespace at ${document.url}`);
    }
    const namespace = explicit ?? includeNamespace ?? "";
    const seen = schemas.get(node) ?? new Set<string>();
    if (seen.has(namespace)) return;
    seen.add(namespace);
    schemas.set(node, seen);
    const schema = {
      namespace,
      qualified: node.attributes.elementFormDefault === "qualified",
      inheritedNamespace: explicit === undefined ? namespace : "",
    };
    for (const item of node.children) {
      if (item.name.namespace !== XSD) continue;
      const { local } = item.name;
      if (local === "element" || local === "simpleType" || local === "complexType") {
        const name = { namespace, local: required(item, "name") };
        register(local === "element" ? elements : declarations, name, { node: item, schema });
      } else if (local === "redefine" || local === "override") {
        throw new Error(`Unsupported xs:${local} at ${document.url}`);
      }
    }
    for (const dependency of document.dependencies) {
      if (dependency.kind === "wsdl" || !node.children.includes(dependency.element)) continue;
      const target = documents.get(dependency.target)!;
      if (dependency.kind === "import") {
        const declared = dependency.element.attributes.namespace ?? "";
        if (declared !== (target.root.attributes.targetNamespace ?? "")) {
          throw new Error(`Incompatible xs:import namespace at ${target.url}`);
        }
      }
      addSchema(target.root, target, dependency.kind === "include" ? namespace : undefined);
    }
  }

  function addWsdl(document: Document) {
    if (!is(document.root, WSDL, "definitions")) throw new Error(`Expected WSDL 1.1 at ${document.url}`);
    if (definitions.has(document.root)) return;
    definitions.set(document.root, document.url);
    const types = child(document.root, WSDL, "types");
    if (types) for (const schema of children(types, XSD, "schema")) addSchema(schema, document);
    for (const dependency of document.dependencies) {
      if (dependency.kind === "wsdl") addWsdl(documents.get(dependency.target)!);
    }
  }

  addWsdl(root);
  return { definitions, elements, declarations };
}

export function compile(root: Document, documents: ReadonlyMap<string, Document>): SoapContract {
  const { definitions, elements, declarations } = collect(root, documents);
  const types: SoapContract["types"] = Object.create(null);
  const pending = new Map<string, Declaration>();
  const messages = new Map<string, Element>();
  const portTypes = new Map<string, Element>();
  const bindings = new Map<string, Element>();
  for (const node of definitions.keys()) {
    const namespace = node.attributes.targetNamespace ?? "";
    for (const [kind, index] of [["message", messages], ["portType", portTypes], ["binding", bindings]] as const) {
      for (const declaration of children(node, WSDL, kind)) {
        register(index, { namespace, local: required(declaration, "name") }, declaration);
      }
    }
  }

  function ref(category: "type" | "element", name: QName): ValueType {
    const key = `${category}:${label(name)}`;
    if (!pending.has(key)) pending.set(key, lookup(category === "type" ? declarations : elements, category, name));
    return { kind: "ref", key };
  }

  function typeRef(node: Element, attribute: string, schema: Schema): ValueType {
    const name = attributeName(node, attribute, schema.inheritedNamespace);
    if (name.namespace !== XSD) return ref("type", name);
    if (name.local === "anyType") return { kind: "xml" };
    const base = primitives.get(name.local);
    if (!base) throw new Error(`Unsupported XSD type ${name.local}`);
    return { kind: "scalar", base };
  }

  function elementType(node: Element, schema: Schema): ValueType {
    const definition = child(node, XSD, "complexType") ?? child(node, XSD, "simpleType");
    if (definition) return readType(definition, schema);
    if (node.attributes.type) return typeRef(node, "type", schema);
    return { kind: "xml" };
  }

  function globalField(name: QName): Field {
    const { node } = lookup(elements, "element", name);
    return {
      name, type: ref("element", name), min: 1, max: 1,
      nillable: ["true", "1"].includes(node.attributes.nillable ?? ""),
    };
  }

  function readField(node: Element, schema: Schema): Field {
    const min = occurs(node.attributes.minOccurs ?? "1");
    const max = node.attributes.maxOccurs === "unbounded" ? null : occurs(node.attributes.maxOccurs ?? "1");
    if (max !== null && min > max) throw new Error("Invalid XSD occurrence range");
    if (node.attributes.ref) return { ...globalField(attributeName(node, "ref", schema.inheritedNamespace)), min, max };
    const qualified = (node.attributes.form ?? (schema.qualified ? "qualified" : "unqualified")) === "qualified";
    return {
      name: { local: required(node, "name"), namespace: qualified ? schema.namespace : "" },
      type: elementType(node, schema), min, max,
      nillable: ["true", "1"].includes(node.attributes.nillable ?? ""),
    };
  }

  function readType(node: Element, schema: Schema): ValueType {
    const content = node.children.filter((item) => item.name.namespace === XSD && item.name.local !== "annotation");
    if (node.name.local === "simpleType") {
      const [restriction] = content;
      if (content.length !== 1 || !is(restriction, XSD, "restriction")) throw new Error("Unsupported XSD simple type");
      const base = typeRef(restriction, "base", schema);
      const values = children(restriction, XSD, "enumeration").map(({ attributes }) => attributes.value ?? "");
      if (!values.length) return base;
      if (base.kind !== "scalar" || base.base !== "string") {
        throw new Error("XSD enumerations require a built-in string type");
      }
      return { ...base, values };
    }
    if (["true", "1"].includes(node.attributes.mixed ?? "")) throw new Error("Unsupported XSD mixed content");
    if (!content.length) return { kind: "object", fields: [] };
    const [group] = content;
    if (content.length !== 1 || !["sequence", "all"].includes(group.name.local) ||
      (group.attributes.minOccurs ?? "1") !== "1" || (group.attributes.maxOccurs ?? "1") !== "1") {
      throw new Error(`Unsupported XSD complex type content: ${content.map(({ name }) => name.local).join(", ")}`);
    }
    const fields = [];
    const names = new Set<string>();
    for (const item of group.children) {
      if (is(item, XSD, "annotation")) continue;
      if (!is(item, XSD, "element")) throw new Error(`Unsupported XSD particle ${label(item.name)}`);
      const field = readField(item, schema);
      if (names.has(field.name.local)) throw new Error(`Duplicate XSD field ${field.name.local}`);
      names.add(field.name.local);
      if (field.max !== 0) fields.push(field);
    }
    return { kind: "object", fields };
  }

  function readMessage(side: Element | undefined, bound: Element | undefined, namespace: string): Field {
    if (!side || !bound) throw new Error("Expected an input and output for each SOAP operation");
    const body = child(bound, namespace, "body");
    if (body?.attributes.use !== "literal" || child(bound, namespace, "header")) {
      throw new Error("Expected a literal SOAP body without WSDL-bound headers");
    }
    const message = lookup(messages, "WSDL message", attributeName(side, "message"));
    let parts = children(message, WSDL, "part");
    if (body.attributes.parts !== undefined) {
      const selected = body.attributes.parts.trim().split(/\s+/);
      parts = parts.filter((part) => selected.includes(part.attributes.name));
    }
    if (parts.length !== 1) throw new Error("Expected a single document/literal SOAP body part");
    return globalField(attributeName(parts[0], "element"));
  }

  const ports: SoapContract["ports"] = [];
  const services = [...definitions].flatMap(([node, url]) =>
    children(node, WSDL, "service").map((service) => ({ service, url })),
  );
  for (const { service, url } of services) {
    for (const port of children(service, WSDL, "port")) {
      for (const version of ["1.1", "1.2"] as const) {
        const namespace = WSDL_SOAP[version];
        const address = child(port, namespace, "address");
        if (!address) continue;
        const binding = lookup(bindings, "WSDL binding", attributeName(port, "binding"));
        const soapBinding = child(binding, namespace, "binding");
        if (soapBinding?.attributes.transport !== "http://schemas.xmlsoap.org/soap/http") continue;
        const portType = lookup(portTypes, "WSDL portType", attributeName(binding, "type"));
        const operations: Operation[] = [];
        const names = new Set<string>();
        for (const operation of children(binding, WSDL, "operation")) {
          const name = required(operation, "name");
          if (names.has(name)) throw new Error(`Duplicate SOAP operation ${name}`);
          names.add(name);
          const soap = child(operation, namespace, "operation");
          if ((soap?.attributes.style ?? soapBinding.attributes.style ?? "document") !== "document") {
            throw new Error(`Unsupported SOAP binding style for ${name}`);
          }
          const matches = children(portType, WSDL, "operation").filter((item) => item.attributes.name === name);
          if (matches.length !== 1) throw new Error(`Expected one WSDL portType operation named ${name}`);
          const [definition] = matches;
          operations.push({
            name, action: soap?.attributes.soapAction ?? "",
            input: readMessage(child(definition, WSDL, "input"), child(operation, WSDL, "input"), namespace),
            output: readMessage(child(definition, WSDL, "output"), child(operation, WSDL, "output"), namespace),
          });
        }
        const endpoint = new URL(required(address, "location"), url);
        if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
          throw new Error("Expected an HTTP(S) SOAP endpoint without embedded credentials");
        }
        ports.push({ name: required(port, "name"), version, endpoint: endpoint.href, operations });
      }
    }
  }
  if (!ports.length) throw new Error("No supported HTTP SOAP port found");
  for (const [key, { node, schema }] of pending) {
    try {
      types[key] = node.name.local === "element" ? elementType(node, schema) : readType(node, schema);
    } catch (error) {
      throw new Error(`${key}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  for (const key of pending.keys()) {
    const seen = new Set<string>();
    for (let current = types[key]; current.kind === "ref"; current = types[current.key]) {
      if (seen.has(current.key)) throw new Error(`Circular XSD type alias ${key}`);
      seen.add(current.key);
    }
  }
  return { types, ports };
}
