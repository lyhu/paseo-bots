import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { translate, zhModules, zhResources } from "../client/i18n";
import { formatRelativeTime } from "../client/i18n/format";
import { relativeTime } from "../shared/time";

const PLACEHOLDER = /\{\{\s*([^},\s]+)[^}]*\}\}/g;

function placeholders(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER)].map((match) => match[1]).sort();
}

function collectFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.name === "node_modules" || full === path.join(process.cwd(), "client", "i18n")) continue;
    if (entry.isDirectory()) {
      collectFiles(full, out);
    } else if (/\.tsx?$/.test(entry.name) && !entry.name.includes(".test.")) {
      out.push(full);
    }
  }
  return out;
}

function scanSource(file: string): string[] {
  const errors: string[] = [];
  const text = fs.readFileSync(file, "utf8");
  const sourceFile = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  const report = (node: ts.Node, message: string) => {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    errors.push(`${file}:${line + 1}:${character + 1} ${message}`);
  };

  const checkLiteral = (node: ts.Node, literal: string) => {
    const zh = zhResources[literal];
    if (!zh) {
      report(node, `missing zh translation for ${JSON.stringify(literal)}`);
    } else if (placeholders(literal).join("|") !== placeholders(zh).join("|")) {
      report(
        node,
        `placeholder mismatch for ${JSON.stringify(literal)}: en [${placeholders(literal).join(", ")}] zh [${placeholders(zh).join(", ")}]`,
      );
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const callee = node.expression.text;
      if (callee === "tr") {
        const arg = node.arguments[0];
        const literal =
          arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) ? arg.text : null;
        if (literal === null) {
          report(node, "tr() must use a literal source string (use {{name}} placeholders)");
        } else {
          checkLiteral(node, literal);
        }
      } else if (callee === "translate") {
        // 变量/模板表达式作为 source 时跳过，由人工与中文渲染保证。
        const arg = node.arguments[1];
        if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
          checkLiteral(node, arg.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return errors;
}

describe("translate", () => {
  it("falls back to source for English", () => {
    expect(translate("en", "Save")).toBe("Save");
  });

  it("resolves Chinese resources", () => {
    expect(translate("zh-CN", "Save")).toBe("保存");
    expect(translate("zh", "Save")).toBe("保存");
  });

  it("interpolates placeholders", () => {
    expect(translate("en", "{{count}}m ago", { count: 5 })).toBe("5m ago");
    expect(translate("zh-CN", "{{count}}m ago", { count: 5 })).toBe("5 分钟前");
    expect(translate("zh-CN", 'No settings match "{{query}}"', { query: "x" })).toContain("x");
  });

  it("keeps unknown placeholders", () => {
    expect(translate("en", "{{count}}m ago")).toBe("{{count}}m ago");
  });
});

describe("formatRelativeTime", () => {
  const now = Date.parse("2026-09-26T12:00:00Z");

  it("matches relativeTime for English", () => {
    for (const iso of [
      "2026-09-26T11:59:30Z",
      "2026-09-26T11:30:00Z",
      "2026-09-26T09:00:00Z",
      "2026-09-20T12:00:00Z",
      "2026-01-01T00:00:00Z",
    ]) {
      expect(formatRelativeTime(iso, "en", now)).toBe(relativeTime(iso, now));
    }
    expect(formatRelativeTime("2026-09-26T09:00:00Z", "en", now)).toBe("3h ago");
  });

  it("returns Chinese", () => {
    expect(formatRelativeTime("2026-09-26T11:59:30Z", "zh-CN", now)).toBe("刚刚");
    expect(formatRelativeTime("2026-09-26T11:30:00Z", "zh-CN", now)).toBe("30 分钟前");
    expect(formatRelativeTime("2026-09-26T09:00:00Z", "zh-CN", now)).toBe("3 小时前");
  });

  it("returns empty for empty or invalid dates", () => {
    expect(formatRelativeTime(null, "en", now)).toBe("");
    expect(formatRelativeTime(undefined, "en", now)).toBe("");
    expect(formatRelativeTime("not-a-date", "en", now)).toBe("");
  });
});

describe("zh resources", () => {
  it("defines each source string in exactly one module", () => {
    const owners = new Map<string, string>();
    const duplicates: string[] = [];
    for (const [file, messages] of Object.entries(zhModules)) {
      for (const key of Object.keys(messages)) {
        const owner = owners.get(key);
        if (owner) duplicates.push(`${key} (${owner}, ${file})`);
        else owners.set(key, file);
      }
    }
    expect(duplicates).toEqual([]);
  });
});

describe("tr() coverage", () => {
  it("every literal source string has a zh translation with matching placeholders", () => {
    const root = process.cwd();
    const files = [
      path.join(root, "index.client.tsx"),
      ...collectFiles(path.join(root, "client")),
      ...collectFiles(path.join(root, "shared")),
    ];
    const errors = files.flatMap(scanSource);
    expect(errors).toEqual([]);
  });
});
