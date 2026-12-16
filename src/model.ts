import type { QName } from "./xml";

export type Scalar = "string" | "boolean" | "number" | "float" | "bigint" | "decimal";
export type ValueType =
  | { kind: "scalar"; base: Scalar; values?: string[] }
  | { kind: "xml" }
  | { kind: "object"; fields: Field[] }
  | { kind: "ref"; key: string };

export interface Field {
  name: QName;
  type: ValueType;
  min: number;
  max: number | null;
  nillable: boolean;
}

export interface Operation {
  name: string;
  action: string;
  input: Field;
  output: Field;
}

export interface SoapPort {
  name: string;
  version: "1.1" | "1.2";
  endpoint: string;
  operations: Operation[];
}

export interface SoapContract {
  types: Record<string, ValueType>;
  ports: SoapPort[];
}

export function resolveType(type: ValueType, types: SoapContract["types"]): Exclude<ValueType, { kind: "ref" }> {
  while (type.kind === "ref") type = types[type.key];
  return type;
}
