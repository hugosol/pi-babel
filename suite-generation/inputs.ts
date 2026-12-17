import { readFile } from "./files";

interface Resource {
  source: string;
  origin?: "runtime";
  output: string;
  kind: "text" | "binary";
  mapping?: string;
}

interface Operation {
  name: string;
  reason: string;
  anchor: string;
  find?: string;
  replace: string;
}

interface Edit {
  name: string;
  reason: string;
  anchor: string;
  start: number;
  before: string;
  after: string;
}

export interface RenderedResource {
  source: string;
  output: string;
  mapping?: string;
  bytes: Buffer;
  original: string;
  edits: Edit[];
}

export interface Manifest {
  upstream: { repository: string; revision: string; version: string };
  files: Resource[];
}

function inputFile(root: string, path: string): Buffer {
  const bytes = readFile(root, path);
  if (!bytes) throw new Error(`${path}: missing input file`);
  return bytes;
}

export function parseJson(bytes: Buffer, path: string): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : error}`);
  }
}

export function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label}: expected an object`);
  return value as Record<string, unknown>;
}

function required(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label}: expected non-empty text`);
  return value;
}

export function relativePath(value: unknown, label: string): string {
  const path = required(value, label);
  if (path.split("/").some(part => !part || /[. ]$|[\\:*?"<>|\x00-\x1f]/.test(part)
    || /^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error(`${label}: expected a portable relative file path, got ${JSON.stringify(path)}`);
  }
  return path;
}

interface SelectedManifest extends Manifest {
  sources: Record<string, { source: string; license: string }>;
}

function sourceLicenses(value: unknown, outputs: Map<string, Resource>): SelectedManifest["sources"] {
  const label = "manifest.json: licenses";
  const grants = new Map<string, string>();
  for (const [prefix, path] of Object.entries(record(value, label))) {
    if (prefix) relativePath(prefix, label);
    const output = relativePath(path, label);
    const license = outputs.get(output);
    if (!license || license.mapping || license.kind !== "text") {
      throw new Error(`${label}: ${output} must be a registered, unmapped text file`);
    }
    if (prefix && !license.origin && !license.source.startsWith(`${prefix}/`)) {
      throw new Error(`${label}: ${output} is not from ${prefix}/`);
    }
    grants.set(prefix, output);
  }
  const sources: SelectedManifest["sources"] = Object.create(null);
  for (const { source, origin, output } of outputs.values()) {
    if (origin === "runtime") continue;
    let license = grants.get("");
    for (let end = source.lastIndexOf("/"); end > 0; end = source.lastIndexOf("/", end - 1)) {
      const match = grants.get(source.slice(0, end));
      if (match) {
        license = match;
        break;
      }
    }
    if (!license) throw new Error(`${label}: no license for ${source}`);
    sources[output] = { source, license };
  }
  return sources;
}

export function loadManifest(root: string): SelectedManifest {
  const label = "manifest.json";
  const input = record(parseJson(inputFile(root, label), label), label);
  const provenance = record(input.upstream, `${label}: upstream`);
  if (!Array.isArray(input.files)) throw new Error(`${label}: expected a files array`);
  const revision = required(provenance.revision, `${label}: upstream.revision`);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) throw new Error(`${label}: upstream.revision must be a full Git commit ID`);
  const outputs = new Set<string>(["sources.json"]);
  const dependencies = new Map<string, string[]>();
  const sources = new Map<string, Resource["kind"]>();
  const files = input.files.map((item, index): Resource => {
    const where = `${label}: files[${index}]`;
    const row = record(item, where);
    const source = relativePath(row.source, `${where}.source`);
    const origin = row.origin;
    if (origin !== undefined && origin !== "runtime") throw new Error(`${where}: origin must be runtime or omitted`);
    const output = relativePath(row.output, `${where}.output`);
    if (outputs.has(output.toLowerCase())) throw new Error(`${where}: duplicate output ${output}`);
    outputs.add(output.toLowerCase());
    if (row.requires !== undefined) {
      if (!Array.isArray(row.requires)) throw new Error(`${where}: requires must be an array of output paths`);
      dependencies.set(output, row.requires.map(path => relativePath(path, `${where}.requires`)));
    }
    const kind = row.kind;
    if (kind !== "text" && kind !== "binary") throw new Error(`${where}: kind must be text or binary`);
    const sourceKey = `${origin ?? "upstream"}/${source}`.toLowerCase();
    const priorKind = sources.get(sourceKey);
    if (priorKind && priorKind !== kind) throw new Error(`${where}: conflicting kinds for ${source}`);
    sources.set(sourceKey, kind);
    const mapping = row.mapping === undefined ? undefined : relativePath(row.mapping, `${where}.mapping`);
    if (mapping !== undefined && kind !== "text") throw new Error(`${where}: binary resources cannot have mappings`);
    if (mapping !== undefined && origin === "runtime") throw new Error(`${where}: runtime sources are authored directly, not mapped`);
    return { source, origin, output, kind, mapping };
  });
  const selected = new Map(files.map(file => [file.output, file]));
  for (const [owner, required] of dependencies) {
    for (const output of required) {
      if (!selected.has(output)) throw new Error(`${label}: ${owner} requires missing output ${output}`);
    }
  }
  return {
    sources: sourceLicenses(input.licenses, selected),
    upstream: {
      repository: required(provenance.repository, `${label}: upstream.repository`),
      revision,
      version: required(provenance.version, `${label}: upstream.version`),
    },
    files,
  };
}

export function text(bytes: Buffer, path: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes).replace(/\r\n/g, "\n");
  } catch {
    throw new Error(`${path}: declared text is not valid UTF-8`);
  }
}

function loadMapping(root: string, path: string): Operation[] {
  const input = parseJson(inputFile(root, path), path);
  if (!Array.isArray(input) || input.length === 0) throw new Error(`${path}: expected a non-empty operation array`);
  const names = new Set<string>();
  return input.map((item, index) => {
    const row = record(item, `${path}: operation ${index + 1}`);
    const name = required(row.name, `${path}: operation ${index + 1} name`);
    const label = `${path} [${name}]`;
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || names.has(name)) throw new Error(`${label}: invalid or duplicate operation name`);
    names.add(name);
    if (typeof row.replace !== "string") throw new Error(`${label}: expected a replacement string (empty to delete)`);
    return {
      name,
      reason: required(row.reason, `${label}: reason`),
      anchor: required(row.anchor, `${label}: anchor`),
      find: row.find === undefined ? undefined : required(row.find, `${label}: find`),
      replace: row.replace,
    };
  });
}

function editsFor(original: string, resource: Resource, operations: readonly Operation[]): Edit[] {
  const edits = operations.map(op => {
    const label = `${resource.source} -> ${resource.output} (${resource.mapping} [${op.name}])`;
    const anchor = original.indexOf(op.anchor);
    if (anchor === -1) throw new Error(`${label}: missing anchor`);
    if (original.indexOf(op.anchor, anchor + 1) !== -1) throw new Error(`${label}: ambiguous anchor`);
    const before = op.find ?? op.anchor;
    const offset = op.anchor.indexOf(before);
    if (offset === -1) throw new Error(`${label}: find text is not inside the anchor`);
    if (op.anchor.indexOf(before, offset + 1) !== -1) throw new Error(`${label}: ambiguous find inside anchor`);
    if (before === op.replace) throw new Error(`${label}: replacement makes no change`);
    return { name: op.name, reason: op.reason, anchor: op.anchor, start: anchor + offset, before, after: op.replace };
  });
  edits.sort((a, b) => a.start - b.start);
  for (let i = 1; i < edits.length; i++) {
    const previous = edits[i - 1];
    const current = edits[i];
    if (current.start < previous.start + previous.before.length) {
      throw new Error(`${resource.source} -> ${resource.output} (${resource.mapping} [${current.name}]): conflicting edit with [${previous.name}]`);
    }
  }
  return edits;
}

export function render(root: string, files: readonly Resource[]): RenderedResource[] {
  return files.map(resource => {
    const { source, origin, output, kind, mapping } = resource;
    const input = inputFile(root, `${origin ?? "upstream"}/${source}`);
    if (kind === "binary") return { source, output, mapping, bytes: input, original: "", edits: [] };
    const original = text(input, source);
    if (!mapping) {
      const bytes = input.includes("\r\n") ? Buffer.from(original) : input;
      return { source, output, bytes, original, edits: [] };
    }
    const edits = editsFor(original, resource, loadMapping(root, `mappings/${mapping}`));
    const chunks: string[] = [];
    let end = 0;
    for (const edit of edits) {
      chunks.push(original.slice(end, edit.start), edit.after);
      end = edit.start + edit.before.length;
    }
    chunks.push(original.slice(end));
    return { source, output, mapping, bytes: Buffer.from(chunks.join("")), original, edits };
  });
}
