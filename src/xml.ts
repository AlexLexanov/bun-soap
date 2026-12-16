export const WSDL = "http://schemas.xmlsoap.org/wsdl/";
export const XSD = "http://www.w3.org/2001/XMLSchema";
export const XSI = "http://www.w3.org/2001/XMLSchema-instance";
export const WSDL_SOAP = {
  "1.1": "http://schemas.xmlsoap.org/wsdl/soap/",
  "1.2": "http://schemas.xmlsoap.org/wsdl/soap12/",
} as const;
export const ENVELOPE = {
  "1.1": "http://schemas.xmlsoap.org/soap/envelope/",
  "1.2": "http://www.w3.org/2003/05/soap-envelope",
} as const;

export interface QName {
  namespace: string;
  local: string;
}

export interface Element {
  name: QName;
  raw: Bun.XML.Node;
  namespaces: ReadonlyMap<string, string>;
  attributes: Bun.XML.Node["attributes"];
  children: Element[];
  text: string;
}

export function label(name: QName): string {
  return name.namespace ? `{${name.namespace}}${name.local}` : name.local;
}

export function resolveName(name: string, namespaces: ReadonlyMap<string, string>, fallback = ""): QName {
  const colon = name.indexOf(":");
  if (colon === -1) return { namespace: namespaces.get("") ?? fallback, local: name };
  const prefix = name.slice(0, colon);
  const namespace = namespaces.get(prefix);
  if (namespace === undefined) throw new Error(`Undeclared XML prefix ${prefix} in ${name}`);
  return { namespace, local: name.slice(colon + 1) };
}

function readNode(node: Bun.XML.Node, parent: ReadonlyMap<string, string>): Element {
  let namespaces = parent;
  const declarations = Object.entries(node.attributes).filter(([name]) => name === "xmlns" || name.startsWith("xmlns:"));
  if (declarations.length) {
    const scope = new Map(parent);
    for (const [name, uri] of declarations) scope.set(name === "xmlns" ? "" : name.slice(6), uri);
    namespaces = scope;
  }
  const children: Element[] = [];
  let text = "";
  for (const child of node.children) {
    if (typeof child === "string") text += child;
    else if ("name" in child) children.push(readNode(child, namespaces));
  }
  return { name: resolveName(node.name, namespaces), raw: node, namespaces, attributes: node.attributes, children, text };
}

export function parseXml(input: ArrayBuffer): Element {
  return readNode(Bun.XML.parse(input, { compact: false }), new Map([
    ["xml", "http://www.w3.org/XML/1998/namespace"],
  ]));
}

export function is(element: Element, namespace: string, local: string): boolean {
  return element.name.namespace === namespace && element.name.local === local;
}

export function children(element: Element, namespace: string, local: string): Element[] {
  return element.children.filter((child) => is(child, namespace, local));
}

export function child(element: Element, namespace: string, local: string): Element | undefined {
  return element.children.find((child) => is(child, namespace, local));
}

export function required(element: Element, attribute: string): string {
  const value = element.attributes[attribute];
  if (!value) throw new Error(`Missing @${attribute} on ${label(element.name)}`);
  return value;
}

export function attributeName(element: Element, attribute: string, fallback = ""): QName {
  return resolveName(required(element, attribute), element.namespaces, fallback);
}
