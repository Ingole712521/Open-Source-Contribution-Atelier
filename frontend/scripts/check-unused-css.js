import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const FRONTEND_ROOT = path.resolve(__dirname, "..");
const CSS_GLOB_DIRS = [path.join(FRONTEND_ROOT, "src")];
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".html"]);
const EXTRA_SOURCE_FILES = [path.join(FRONTEND_ROOT, "index.html")];

const THIRD_PARTY_ALLOWLIST = new Set([
  "CodeMirror",
  "editor-toolbar",
  "editor-preview",
  "editor-statusbar",
  "active",
]);

const args = new Set(process.argv.slice(2));
const strict = args.has("--strict");
const jsonOutput = args.has("--json");

function walkDir(dir, extensions, files = []) {
  if (!fs.existsSync(dir)) return files;

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      walkDir(fullPath, extensions, files);
    } else if (extensions.has(path.extname(entry.name))) {
      files.push(fullPath);
    }
  }
  return files;
}

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function preprocessCss(css) {
  return stripComments(css)
    .replace(/@tailwind\s+[\w-]+\s*;/g, "")
    .replace(/@import\s+[^;]+;/g, "")
    .replace(/@charset\s+[^;]+;/g, "")
    .replace(/@keyframes\s+[\w-]+\s*\{(?:[^{}]|\{[^{}]*\})*\}/g, "");
}

function readBracedBlock(css, openBraceIndex) {
  let depth = 0;
  let i = openBraceIndex;

  while (i < css.length) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        return {
          body: css.slice(openBraceIndex + 1, i),
          endIndex: i + 1,
        };
      }
    }
    i += 1;
  }

  return { body: "", endIndex: css.length };
}
function extractRuleSelectors(css) {
  const results = [];
  let i = 0;

  while (i < css.length) {
    while (i < css.length && /\s/.test(css[i])) i += 1;
    if (i >= css.length) break;

    const preludeStart = i;
    while (i < css.length && css[i] !== "{" && css[i] !== "}") i += 1;
    if (i >= css.length || css[i] === "}") {
      i += 1;
      continue;
    }

    const prelude = css.slice(preludeStart, i).trim();
    const { body, endIndex } = readBracedBlock(css, i);
    i = endIndex;

    if (!prelude) continue;

    if (prelude.startsWith("@media") || prelude.startsWith("@layer")) {
      results.push(...extractRuleSelectors(body));
      continue;
    }

    if (prelude.startsWith("@")) continue;

    results.push({ selector: prelude });
  }

  return results;
}
function classFromSelector(selector) {
  const trimmed = selector.trim();
  if (!trimmed) return null;

  if (/^html\.high-contrast\s+\./.test(trimmed)) return null;

  const htmlMatch = trimmed.match(/^html\.([a-zA-Z][\w-]*)/);
  if (htmlMatch) return htmlMatch[1];

  const rootClassMatch = trimmed.match(/^\.([a-zA-Z][\w-]*)/);
  if (rootClassMatch) return rootClassMatch[1];

  const contextualMatch = trimmed.match(
    /^html\.[a-zA-Z][\w-]*\s+\.([a-zA-Z][\w-]*)/,
  );
  if (contextualMatch) return contextualMatch[1];

  return null;
}

function collectDefinedClasses(cssPath) {
  const content = fs.readFileSync(cssPath, "utf-8");
  const processed = preprocessCss(content);
  const defined = new Map();

  for (const { selector: selectorGroup } of extractRuleSelectors(processed)) {
    const anchor = selectorGroup.split(",")[0].trim();
    const index = content.indexOf(anchor);
    const line = index >= 0 ? content.slice(0, index).split("\n").length : 0;

    for (const selector of selectorGroup.split(",")) {
      const className = classFromSelector(selector);
      if (!className) continue;

      if (!defined.has(className)) {
        defined.set(className, { file: cssPath, line });
      }
    }
  }

  return defined;
}

function collectSourceFiles() {
  const cssFiles = [];
  const sourceFiles = [];

  for (const dir of CSS_GLOB_DIRS) {
    walkDir(dir, new Set([".css"]), cssFiles);
    walkDir(dir, SOURCE_EXTENSIONS, sourceFiles);
  }

  for (const file of EXTRA_SOURCE_FILES) {
    if (fs.existsSync(file)) sourceFiles.push(file);
  }

  return { cssFiles, sourceFiles };
}

function isClassUsed(className, sourceContents) {
  const patterns = [
    new RegExp(`\\b${escapeRegExp(className)}\\b`),
    new RegExp(`['"\`]${escapeRegExp(className)}['"\`]`),
  ];

  return sourceContents.some((content) =>
    patterns.some((pattern) => pattern.test(content)),
  );
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function relativePath(filePath) {
  return path.relative(FRONTEND_ROOT, filePath).replace(/\\/g, "/");
}

function main() {
  const { cssFiles, sourceFiles } = collectSourceFiles();

  if (cssFiles.length === 0) {
    console.error("No CSS files found under frontend/src.");
    process.exit(1);
  }

  const definedClasses = new Map();
  for (const cssFile of cssFiles) {
    for (const [className, meta] of collectDefinedClasses(cssFile)) {
      definedClasses.set(className, meta);
    }
  }

  const sourceContents = sourceFiles.map((file) =>
    fs.readFileSync(file, "utf-8"),
  );

  const unused = [];
  const used = [];
  const allowlisted = [];

  for (const [className, meta] of definedClasses) {
    if (THIRD_PARTY_ALLOWLIST.has(className)) {
      allowlisted.push({ className, ...meta, file: relativePath(meta.file) });
      continue;
    }

    if (isClassUsed(className, sourceContents)) {
      used.push({ className, ...meta, file: relativePath(meta.file) });
    } else {
      unused.push({ className, ...meta, file: relativePath(meta.file) });
    }
  }

  unused.sort((a, b) => a.className.localeCompare(b.className));

  if (jsonOutput) {
    console.log(
      JSON.stringify(
        {
          cssFiles: cssFiles.map(relativePath),
          scannedSources: sourceFiles.length,
          defined: definedClasses.size,
          unused,
          allowlisted: allowlisted.map(({ className }) => className),
          used: used.map(({ className }) => className),
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `Scanned ${cssFiles.length} CSS file(s), ${sourceFiles.length} source file(s)`,
    );
    console.log(`Found ${definedClasses.size} custom class selector(s)\n`);

    if (allowlisted.length > 0) {
      console.log("Skipped (third-party / library classes):");
      for (const entry of allowlisted) {
        console.log(`  - .${entry.className}  (${entry.file}:${entry.line})`);
      }
      console.log();
    }

    if (unused.length === 0) {
      console.log("No unused custom CSS classes detected.");
    } else {
      console.log(`Unused custom CSS classes (${unused.length}):`);
      for (const entry of unused) {
        console.log(`  - .${entry.className}  (${entry.file}:${entry.line})`);
      }
      console.log(
        "\nRemove these selectors or reference the class in source code.",
      );
      console.log(
        "Add library-managed classes to THIRD_PARTY_ALLOWLIST in scripts/check-unused-css.js.",
      );
    }
  }

  if (strict && unused.length > 0) {
    process.exit(1);
  }
}

main();
