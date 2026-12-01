/**
 * A small YAML reader for environment manifests: block mappings and
 * sequences, comments, quoted scalars, and inline `[a, b]` lists. It is
 * deliberately not a general YAML implementation; the manifest schema rejects
 * anything the subset can't express, so a typo fails loudly instead of
 * silently producing a different fleet.
 */

type Line = { indent: number; text: string };

function stripComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    if (quote) {
      if (char === quote && line[index - 1] !== "\\") quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === "#" && (index === 0 || /\s/.test(line[index - 1]!))) return line.slice(0, index);
  }
  return line;
}

function scalar(raw: string): unknown {
  const text = raw.trim();
  if (!text) return null;
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) return text.slice(1, -1).replace(/\\(["'])/g, "$1");
  if (text.startsWith("{") && text.endsWith("}")) return flowMap(text.slice(1, -1).trim());
  if (text.startsWith("[") && text.endsWith("]")) {
    const inner = text.slice(1, -1).trim();
    return inner ? splitFlow(inner).map(scalar) : [];
  }
  if (text === "true") return true;
  if (text === "false") return false;
  if (text === "null" || text === "~") return null;
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  return text;
}

/** `{key: value, other: value}` on one line, with nested flow values. */
function flowMap(inner: string): Record<string, unknown> {
  const object: Record<string, unknown> = {};
  if (!inner) return object;
  for (const part of splitFlow(inner)) {
    const pair = keyValue(part);
    if (!pair) throw new Error(`Expected "key: value" inside {…}: ${part}`);
    object[pair.key] = scalar(pair.rest);
  }
  return object;
}

function splitFlow(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let depth = 0;
  for (const char of text) {
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; current += char; continue; }
    if (char === "{" || char === "[") { depth += 1; current += char; continue; }
    if (char === "}" || char === "]") { depth -= 1; current += char; continue; }
    if (char === "," && depth === 0) { parts.push(current); current = ""; continue; }
    current += char;
  }
  if (current.trim()) parts.push(current);
  return parts.map((part) => part.trim());
}

function keyValue(text: string): { key: string; rest: string } | null {
  const match = /^([^:\s][^:]*):(?:\s+(.*))?$/.exec(text);
  if (!match) return null;
  return { key: match[1]!.trim(), rest: (match[2] ?? "").trim() };
}

class Reader {
  private index = 0;
  constructor(private readonly lines: Line[]) {}

  done(): boolean { return this.index >= this.lines.length; }
  peek(): Line | undefined { return this.lines[this.index]; }
  next(): Line { return this.lines[this.index++]!; }

  parseBlock(indent: number): unknown {
    const line = this.peek();
    if (!line) return null;
    if (line.indent < indent) return null;
    return line.text.startsWith("- ") || line.text === "-" ? this.parseSequence(line.indent) : this.parseMapping(line.indent);
  }

  private parseSequence(indent: number): unknown[] {
    const items: unknown[] = [];
    while (!this.done()) {
      const line = this.peek()!;
      if (line.indent !== indent || !(line.text.startsWith("- ") || line.text === "-")) break;
      this.next();
      const rest = line.text === "-" ? "" : line.text.slice(2).trim();
      if (!rest) {
        items.push(this.parseBlock(indent + 1) ?? null);
        continue;
      }
      const pair = rest.startsWith("{") || rest.startsWith("[") ? null : keyValue(rest);
      if (!pair) { items.push(scalar(rest)); continue; }
      // A mapping item: its first key sits on the dash line; siblings follow
      // at the dash's content indent.
      const object: Record<string, unknown> = {};
      const childIndent = indent + 2;
      this.assign(object, pair, childIndent);
      while (!this.done()) {
        const sibling = this.peek()!;
        if (sibling.indent !== childIndent || sibling.text.startsWith("- ")) break;
        const entry = keyValue(sibling.text);
        if (!entry) throw new Error(`Expected a key at indent ${childIndent}: ${sibling.text}`);
        this.next();
        this.assign(object, entry, childIndent);
      }
      items.push(object);
    }
    return items;
  }

  private parseMapping(indent: number): Record<string, unknown> {
    const object: Record<string, unknown> = {};
    while (!this.done()) {
      const line = this.peek()!;
      if (line.indent !== indent || line.text.startsWith("- ")) break;
      const entry = keyValue(line.text);
      if (!entry) throw new Error(`Expected "key: value" at indent ${indent}: ${line.text}`);
      this.next();
      this.assign(object, entry, indent);
    }
    return object;
  }

  private assign(object: Record<string, unknown>, entry: { key: string; rest: string }, indent: number): void {
    if (entry.rest) { object[entry.key] = scalar(entry.rest); return; }
    const line = this.peek();
    if (line && line.indent > indent) object[entry.key] = this.parseBlock(line.indent);
    else if (line && line.indent === indent && (line.text.startsWith("- ") || line.text === "-")) object[entry.key] = this.parseSequence(indent);
    else object[entry.key] = null;
  }
}

/** Parses the manifest's YAML subset into plain data. */
export function parseManifestYaml(text: string): unknown {
  const lines: Line[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const stripped = stripComment(raw).replace(/\t/g, "  ");
    if (!stripped.trim()) continue;
    const indent = stripped.length - stripped.trimStart().length;
    if (indent % 2 !== 0) throw new Error(`Indent with two spaces per level: ${raw.trim()}`);
    lines.push({ indent, text: stripped.trim() });
  }
  if (lines.length === 0) return {};
  return new Reader(lines).parseBlock(lines[0]!.indent);
}
