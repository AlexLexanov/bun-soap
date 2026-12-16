import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { child, children, is, parseXml, required, WSDL, XSD, type Element } from "./xml";

type ImportKind = "wsdl" | "import" | "include";

interface Dependency {
  kind: ImportKind;
  target: string;
  element: Element;
}

export interface Document {
  url: URL;
  root: Element;
  dependencies: Dependency[];
}

function asUrl(source: string, base?: URL, directory = process.cwd()): URL {
  const url = base || /^[a-z][a-z\d+.-]*:/i.test(source)
    ? new URL(source, base)
    : pathToFileURL(resolve(directory, source));
  if (!["http:", "https:", "file:"].includes(url.protocol)) throw new Error(`Unsupported protocol ${url.protocol}`);
  if (url.username || url.password) throw new Error("Use SOAP_BASIC_AUTH to supply WSDL credentials");
  if (base?.protocol !== "file:" && base && url.protocol === "file:") {
    throw new Error("An HTTP document cannot import a local file");
  }
  url.hash = "";
  return url;
}

export function wsdlSource(source: string | URL, directory?: string): URL {
  return asUrl(source instanceof URL ? source.href : source, undefined, directory);
}

function imports(root: Element, url: URL): Dependency[] {
  const result: Dependency[] = [];
  const add = (kind: ImportKind, element: Element, location: string) => {
    result.push({ kind, target: asUrl(location, url).href, element });
  };
  for (const element of children(root, WSDL, "import")) add("wsdl", element, required(element, "location"));
  const types = child(root, WSDL, "types");
  const schemas = is(root, XSD, "schema") ? [root] : types ? children(types, XSD, "schema") : [];
  for (const schema of schemas) {
    for (const element of children(schema, XSD, "import")) {
      const location = element.attributes.schemaLocation;
      if (location) add("import", element, location);
    }
    for (const element of children(schema, XSD, "include")) add("include", element, required(element, "schemaLocation"));
  }
  return result;
}

async function fetchXml(
  initial: URL, authOrigins: ReadonlySet<string>, basicAuth?: string,
): Promise<{ base: URL; body: ArrayBuffer }> {
  const signal = AbortSignal.timeout(30_000);
  let base = initial;
  for (let redirects = 0; redirects <= 10; redirects++) {
    const headers = basicAuth && authOrigins.has(base.origin) ? { Authorization: `Basic ${basicAuth}` } : undefined;
    const response = await fetch(base, { headers, signal, redirect: "manual" });
    if (response.ok) return { base, body: await response.arrayBuffer() };
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
      throw new Error(`HTTP ${response.status} at ${base}`);
    }
    base = asUrl(location, base);
  }
  throw new Error("Too many HTTP redirects");
}

export async function loadDocuments(sources: (string | URL)[], basicAuth?: string) {
  const roots = sources.map((source) => wsdlSource(source));
  const authOrigins = new Set(roots.filter((url) => url.protocol !== "file:").map((url) => url.origin));
  const documents = new Map<string, Document>();
  const finalDocuments = new Map<string, Document>();
  const pending: URL[] = [];
  const parents = new Map<string, string | undefined>();
  function enqueue(url: URL, parent?: string) {
    if (parents.has(url.href) || documents.has(url.href)) return;
    parents.set(url.href, parent);
    pending.push(url);
  }
  for (const root of roots) enqueue(root);

  const concurrency = 8;
  for (let offset = 0; offset < pending.length;) {
    const batch = pending.slice(offset, offset + concurrency);
    const loaded = await Promise.all(batch.map(async (url) => {
      try {
        const { base, body } = url.protocol === "file:"
          ? { base: url, body: await Bun.file(fileURLToPath(url)).arrayBuffer() }
          : await fetchXml(url, authOrigins, basicAuth);
        const root = parseXml(body);
        if (!is(root, WSDL, "definitions") && !is(root, XSD, "schema")) {
          throw new Error("Expected WSDL 1.1 definitions or an XSD schema");
        }
        return { url: base, root, dependencies: imports(root, base) };
      } catch (error) {
        const chain = [url.href];
        for (let parent = parents.get(url.href); parent; parent = parents.get(parent)) chain.push(parent);
        throw new Error(`${chain.reverse().join(" → ")}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }));
    for (const [index, document] of loaded.entries()) {
      const { href } = batch[index];
      const canonical = finalDocuments.get(document.url.href) ?? document;
      finalDocuments.set(document.url.href, canonical);
      documents.set(href, canonical);
      documents.set(document.url.href, canonical);
      for (const dependency of canonical.dependencies) enqueue(new URL(dependency.target), href);
    }
    offset += batch.length;
  }
  return { roots, documents };
}
