import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { callSoap, parseXmlToJson, SoapFault } from "bun-soap";
import { ENVELOPE, WSDL, WSDL_SOAP, XSD, XSI } from "../src/xml";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const projectConfig = fileURLToPath(new URL("../tsconfig.json", import.meta.url));
const tsc = fileURLToPath(new URL("../node_modules/.bin/tsc", import.meta.url));
const fakeToken = btoa("fixture:password");
const soap = ENVELOPE["1.1"];

function runCommand(args: string[]) {
  const child = Bun.spawn(args, {
    stdout: "pipe", stderr: "pipe", env: { ...process.env, SOAP_BASIC_AUTH: fakeToken },
  });
  return Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
}

function run(args: string[]) {
  return runCommand([process.execPath, cli, "generate", ...args]);
}

function service(endpoint: string, dependency: string) {
  return `<definitions xmlns="${WSDL}" xmlns:b="urn:binding" xmlns:s="${WSDL_SOAP["1.1"]}">
    <import namespace="urn:binding" location="${dependency}"/>
    <service name="Fixture"><port name="FixturePort" binding="b:Binding">
      <s:address location="${endpoint}"/>
    </port></service>
  </definitions>`;
}

const binding = `<definitions xmlns="${WSDL}" xmlns:x="${XSD}" xmlns:t="urn:fixture"
    xmlns:b="urn:binding" xmlns:s="${WSDL_SOAP["1.1"]}" targetNamespace="urn:binding">
  <types><x:schema><x:import namespace="urn:fixture" schemaLocation="../schema/entry.xsd"/></x:schema></types>
  <message name="In"><part name="p" element="t:Echo"/></message>
  <message name="Out"><part name="p" element="t:EchoResponse"/></message>
  <portType name="Port"><operation name="Echo"><input message="b:In"/><output message="b:Out"/></operation></portType>
  <binding name="Binding" type="b:Port">
    <s:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>
    <operation name="Echo">
      <s:operation soapAction="urn:fixture:Эхо"/>
      <input><s:body use="literal"/></input><output><s:body use="literal"/></output>
    </operation>
  </binding>
</definitions>`;

const schema = `<x:schema xmlns:x="${XSD}" xmlns:t="urn:fixture" targetNamespace="urn:fixture">
  <x:include schemaLocation="parts/fields.xsd"/>
  <x:element name="Echo" type="t:Payload"/>
  <x:element name="EchoResponse" type="t:Payload"/>
</x:schema>`;

const fields = `<x:schema xmlns:x="${XSD}" elementFormDefault="qualified">
  <x:include schemaLocation="../service.xsd"/>
  <x:complexType name="Payload"><x:sequence>
    <x:element name="text" type="x:string" nillable="true"/>
    <x:element name="integer" type="x:integer" maxOccurs="unbounded"/>
    <x:element name="extra" type="x:decimal" minOccurs="0"/>
  </x:sequence></x:complexType>
</x:schema>`;

test("generates multiple WSDL roots, shares a cyclic import graph, and calls the generated client", async () => {
  const downloads = new Map<string, number>();
  const record = (request: Request) => {
    const path = new URL(request.url).pathname;
    downloads.set(path, (downloads.get(path) ?? 0) + 1);
    return path;
  };
  const schemas = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      if (request.headers.has("Authorization")) return new Response("Unexpected credentials", { status: 400 });
      switch (record(request)) {
        case "/v1/service.xsd": return new Response(schema);
        case "/v1/parts/fields.xsd": return new Response(fields);
        default: return new Response("", { status: 404 });
      }
    },
  });
  const requests: { body: string; action: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request, server) {
      if (request.headers.get("Authorization") !== `Basic ${fakeToken}`) return new Response("", { status: 401 });
      const path = record(request);
      switch (path) {
        case "/one.wsdl":
        case "/two.wsdl":
          return new Response(service(new URL("/soap", server.url).href, "wsdl/binding.wsdl"));
        case "/wsdl/binding.wsdl": return new Response(binding);
        case "/schema/entry.xsd": return Response.redirect(new URL("/v1/service.xsd", schemas.url), 302);
        case "/broken.wsdl": return new Response(service(new URL("/soap", server.url).href, "missing.wsdl"));
        case "/soap": {
          requests.push({ action: request.headers.get("SOAPAction"), body: await request.text() });
          return new Response(`<s:Envelope xmlns:s="${soap}" xmlns:i="${XSI}">
            <s:Body><EchoResponse xmlns="urn:fixture"><text i:nil="true"/><integer>9007199254740993</integer>
            <extra>123456789.123456789</extra></EchoResponse></s:Body>
          </s:Envelope>`);
        }
        case "/fault":
          return new Response(`<s:Envelope xmlns:s="${soap}"><s:Body><s:Fault><faultcode>s:Server</faultcode>
            <faultstring>fixture failed</faultstring></s:Fault></s:Body></s:Envelope>`, { status: 500 });
        default: return new Response("", { status: 404 });
      }
    },
  });
  const out = await mkdtemp(join(import.meta.dir, ".soap-"));
  try {
    const [exit, , stderr] = await run([new URL("one.wsdl", server.url).href,
      new URL("two.wsdl", server.url).href, "--out-dir", out]);
    expect(stderr).toBe("");
    expect(exit).toBe(0);
    expect(Object.fromEntries(downloads)).toEqual({
      "/one.wsdl": 1, "/two.wsdl": 1, "/wsdl/binding.wsdl": 1, "/schema/entry.xsd": 1,
      "/v1/service.xsd": 1, "/v1/parts/fields.xsd": 1,
    });
    expect(await Bun.file(join(out, "two.ts")).exists()).toBe(true);
    const { createClient } = await import(join(out, "one.ts")) as {
      createClient(options: { basicAuth: string; endpoint?: URL }): {
        Echo(input: { text: string | null; integer: bigint[] }): Promise<{
          text: string | null; integer: bigint[]; extra?: string;
        }>;
      };
    };
    const client = createClient({ basicAuth: fakeToken });
    const input = { text: "<hello>&", integer: [9007199254740993n] };
    expect(await client.Echo(input)).toEqual({
      text: null, integer: [9007199254740993n], extra: "123456789.123456789",
    });
    expect(requests[0].action).toBe('"urn:fixture:%D0%AD%D1%85%D0%BE"');
    expect(requests[0].body).toContain("<text>&lt;hello&gt;&amp;</text><integer>9007199254740993</integer>");
    const result = await callSoap(client, "Echo", input);
    const integers: string[] = result.data.integer;
    expect(integers).toEqual(["9007199254740993"]);
    expect(JSON.stringify(result)).toBe('{"data":{"text":null,"integer":["9007199254740993"],"extra":"123456789.123456789"}}');
    // @ts-expect-error The operation name must exist on this client.
    await expect(callSoap(client, "Missing")).rejects.toThrow("Unknown SOAP operation Missing");
    // @ts-expect-error The operation takes bigint values in its request.
    await expect(callSoap(client, "Echo", { text: null, integer: ["9007199254740993"] })).rejects.toThrow("Invalid SOAP value");
    const faulty = createClient({ endpoint: new URL("fault", server.url), basicAuth: fakeToken });
    await expect(faulty.Echo(input)).rejects.toBeInstanceOf(SoapFault);
    const [failure, , diagnostic] = await run([new URL("broken.wsdl", server.url).href, "-o", out]);
    expect(failure).toBe(1);
    expect(diagnostic).toContain(`${server.url}broken.wsdl → ${server.url}missing.wsdl`);
    expect(await Bun.file(join(out, "broken.ts")).exists()).toBe(false);
  } finally {
    server.stop(true);
    schemas.stop(true);
    await rm(out, { recursive: true, force: true });
  }
});

test("generates one typed caller for named WSDL connections and routes each call", async () => {
  const wsdlToken = btoa("fixture:download-only");
  let downloads = 0;
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request, server) {
      const { pathname: path, search } = new URL(request.url);
      const token = request.method === "GET" ? wsdlToken : fakeToken;
      if (request.headers.get("Authorization") !== `Basic ${token}`) return new Response("", { status: 401 });
      if (path === "/remote" && request.method === "GET" && search === "?tenant=example&wsdl") {
        downloads++;
        return new Response(service(new URL("/unused", server.url).href, "wsdl/binding.wsdl"));
      }
      switch (path) {
        case "/wsdl/binding.wsdl": return new Response(binding);
        case "/schema/entry.xsd": return new Response(schema);
        case "/schema/parts/fields.xsd": return new Response(fields.replace("../service.xsd", "../entry.xsd"));
        case "/remote":
        case "/mirror":
        case "/local": {
          requests.push(path + search);
          const field = path === "/local" ? "message" : "text";
          return new Response(`<s:Envelope xmlns:s="${soap}"><s:Body><EchoResponse xmlns="urn:fixture">
            <${field}>${path}</${field}><integer>9007199254740993</integer>
          </EchoResponse></s:Body></s:Envelope>`);
        }
        default: return new Response("", { status: 404 });
      }
    },
  });
  const out = await mkdtemp(join(import.meta.dir, ".soap-"));
  const config = {
    remote: {
      endpoint: new URL("remote?tenant=example", server.url).href,
      basicAuth: fakeToken, wsdlBasicAuth: wsdlToken,
    },
    mirror: {
      wsdl: new URL("remote?tenant=example&wsdl", server.url).href, endpoint: new URL("mirror", server.url).href,
      basicAuth: fakeToken, wsdlBasicAuth: wsdlToken,
    },
    local: { wsdl: "./local/service.wsdl", endpoint: new URL("local", server.url).href, basicAuth: fakeToken },
  };
  try {
    await Promise.all([
      Bun.write(join(out, "soap.config.ts"), `import { defineSoapConnections } from "bun-soap";
        export default defineSoapConnections(${JSON.stringify(config)});`),
      Bun.write(join(out, "local/service.wsdl"), service(new URL("/unused", server.url).href, "wsdl/binding.wsdl")),
      Bun.write(join(out, "local/wsdl/binding.wsdl"), binding.replaceAll('operation name="Echo"', 'operation name="Lookup"')),
      Bun.write(join(out, "local/schema/entry.xsd"), schema),
      Bun.write(join(out, "local/schema/parts/fields.xsd"),
        fields.replace("../service.xsd", "../entry.xsd").replace('name="text"', 'name="message"')),
    ]);
    const [exit, , generationError] = await run(["--config", join(out, "soap.config.ts"), "-o", out]);
    expect(generationError).toBe("");
    expect(exit).toBe(0);
    expect(downloads).toBe(1);
    const generated = await Bun.file(join(out, "soap.ts")).text();
    expect(generated).not.toContain(fakeToken);
    expect(generated).not.toContain(wsdlToken);

    await Bun.write(join(out, "exercise.ts"), `
      import type { SoapRequest, SoapResponse, SoapType } from "bun-soap";
      import connections from "./soap.config";
      import { createSoapCaller } from "./soap";
      const call = createSoapCaller(connections);
      const echo: SoapRequest<"remote", "Echo"> = { text: "request", integer: [9007199254740993n] };
      const lookup: SoapType<"local", "Payload"> = { message: "request", integer: [9007199254740993n] };
      export function verifyInvalidCalls() {
        // @ts-expect-error Echo is only available on the remote contract.
        void call("local", "Echo", echo);
        // @ts-expect-error Lookup takes a different input type.
        void call("local", "Lookup", echo);
        // @ts-expect-error The connection name must be in the generated config.
        void call("unused", "Echo", echo);
        // @ts-expect-error Schema types are taken from the named connection.
        const wrong: SoapType<"remote", "Payload"> = lookup;
        // @ts-expect-error Echo is not registered for this connection.
        const invalid: SoapRequest<"local", "Echo"> = echo;
        return { wrong, invalid };
      }
      const { data: remote } = await call("remote", "Echo", echo);
      const { data: mirror } = await call("mirror", "Echo", echo);
      const { data: local }: SoapResponse<"local", "Lookup"> = await call("local", "Lookup", lookup);
      const integer: string = local.integer[0];
      console.log(JSON.stringify([remote.text, mirror.text, local.message, integer]));
    `);
    const tsconfig = join(out, "tsconfig.json");
    await Bun.write(tsconfig, JSON.stringify({ extends: projectConfig, include: ["exercise.ts"] }));
    const [typeExit, typeOutput, typeError] = await runCommand([tsc, "--project", tsconfig]);
    expect(typeOutput + typeError).toBe("");
    expect(typeExit).toBe(0);
    const [callExit, output, callError] = await runCommand([process.execPath, join(out, "exercise.ts")]);
    expect(callError).toBe("");
    expect(callExit).toBe(0);
    expect(JSON.parse(output)).toEqual(["/remote", "/mirror", "/local", "9007199254740993"]);
    expect(requests).toEqual(["/remote?tenant=example", "/mirror", "/local"]);
  } finally {
    server.stop(true);
    await rm(out, { recursive: true, force: true });
  }
});

test("parses a standalone XML document into a compact JSON object", () => {
  const xml = '<items flag="on"><item>001</item><item>false</item><note lang="ru">Привет</note></items>';
  expect(parseXmlToJson(new TextEncoder().encode(xml))).toEqual({
    items: { "@flag": "on", item: ["001", "false"], note: { "@lang": "ru", "#text": "Привет" } },
  });
  expect(() => parseXmlToJson("<items>")).toThrow(SyntaxError);
});
