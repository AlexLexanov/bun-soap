#!/usr/bin/env bun
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { SoapConnection } from "./client";
import { compile } from "./compile";
import { generate, generateConnections } from "./generate";
import { loadDocuments, wsdlSource, type Document } from "./load";
import type { SoapContract } from "./model";

const help = `Usage: bun-soap generate <WSDL path or URL>... [--out-dir ./generated]
       bun-soap generate --config <soap.config.ts> [--out-dir ./generated]

SOAP_BASIC_AUTH supplies a Base64 Basic Auth token for HTTP WSDL downloads.
Configured downloads use wsdlBasicAuth or basicAuth from each connection.
Run the generated module with Bun 1.4 or newer and bun-soap installed.`;

function compileRoot(root: URL, documents: ReadonlyMap<string, Document>): SoapContract {
  try {
    return compile(documents.get(root.href)!, documents);
  } catch (error) {
    throw new Error(`${root.href}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function generateSources(sources: string[], outDir: string): Promise<Map<string, string>> {
  const { roots, documents } = await loadDocuments(sources, process.env.SOAP_BASIC_AUTH);
  const outputs = new Map<string, string>();
  for (const root of new Map(roots.map((url) => [url.href, url])).values()) {
    const lastSegment = decodeURIComponent(basename(root.pathname));
    const stem = basename(lastSegment, extname(lastSegment)).replace(/[^\p{L}\p{N}_.-]+/gu, "_");
    const path = join(outDir, `${stem || "service"}.ts`);
    if (outputs.has(path)) throw new Error(`Multiple WSDL sources would generate ${path}`);
    outputs.set(path, generate(compileRoot(root, documents)));
  }
  return outputs;
}

function connectionWsdl(entry: Partial<SoapConnection> | null, directory: string): URL | undefined {
  const wsdl = entry?.wsdl;
  if (wsdl !== undefined) {
    if ((typeof wsdl === "string" && wsdl) || wsdl instanceof URL) return wsdlSource(wsdl, directory);
    return;
  }
  if (!entry?.endpoint) return;
  const endpoint = URL.parse(entry.endpoint);
  if (endpoint?.protocol === "http:" || endpoint?.protocol === "https:") {
    endpoint.search += endpoint.search ? "&wsdl" : "?wsdl";
    return wsdlSource(endpoint);
  }
}

async function generateFromConfig(configPath: string): Promise<string> {
  const path = resolve(configPath);
  const { default: config } = await import(pathToFileURL(path).href) as { default: unknown };
  if (!config || typeof config !== "object" || Array.isArray(config) || !Object.keys(config).length) {
    throw new Error(`${path}: default export must be a non-empty object of named SOAP connections`);
  }
  const groups = new Map<string, { basicAuth?: string; sources: Map<string, URL> }>();
  const names = Object.keys(config);
  for (const [name, entry] of Object.entries(config) as [string, Partial<SoapConnection> | null][]) {
    const source = connectionWsdl(entry, dirname(path));
    if (!source) {
      throw new Error(`SOAP connection "${name}" needs a WSDL path or URL, or an HTTP(S) endpoint`);
    }
    const basicAuth = entry?.wsdlBasicAuth ?? entry?.basicAuth;
    if (basicAuth !== undefined && typeof basicAuth !== "string") {
      throw new Error(`SOAP connection "${name}" needs a Base64 string for WSDL Basic Auth`);
    }
    const key = basicAuth ? JSON.stringify([source.origin, basicAuth]) : "";
    const group = groups.get(key) ?? { basicAuth, sources: new Map<string, URL>() };
    group.sources.set(name, source);
    groups.set(key, group);
  }
  const contracts = new Map<string, SoapContract>();
  for (const { basicAuth, sources } of groups.values()) {
    const { documents } = await loadDocuments([...sources.values()], basicAuth);
    const compiled = new Map<Document, SoapContract>();
    for (const [name, source] of sources) {
      const document = documents.get(source.href)!;
      const contract = compiled.get(document) ?? compileRoot(source, documents);
      compiled.set(document, contract);
      contracts.set(name, contract);
    }
  }
  return generateConnections(new Map(names.map((name) => [name, contracts.get(name)!])));
}

async function main(args: string[]) {
  const parsed = parseArgs({
    args, allowPositionals: true, options: {
      config: { type: "string", short: "c" },
      "out-dir": { type: "string", short: "o", default: "generated" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...sources] = parsed.positionals;
  if (parsed.values.help || !args.length) {
    console.log(help);
    return;
  }
  const { config } = parsed.values;
  if (command !== "generate" || (config ? sources.length > 0 : sources.length === 0)) throw new Error(help);

  const outDir = resolve(parsed.values["out-dir"] ?? "generated");
  const outputs = config
    ? new Map([[join(outDir, "soap.ts"), await generateFromConfig(config)]])
    : await generateSources(sources, outDir);
  await mkdir(outDir, { recursive: true });
  for (const [path, content] of outputs) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await Bun.write(temporary, content);
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
    console.log(path);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
