/**
 * What code can tell about a repo before any agent reads it: `cirak init --facts`.
 *
 * Everything here is read from files and git, never guessed. A fact that is not there is
 * `null` or an empty list, so the setup agent knows what it must ask about.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";

export type Toolchain = "node" | "python" | "rust" | "go" | "ruby" | "swift" | "java" | "dotnet" | "elixir" | "php";

export type NodeFacts = {
  readonly packageManager: "pnpm" | "npm" | "yarn" | "bun";
  readonly workspaces: boolean;
  readonly scripts: Readonly<Record<string, string>>;
};

export type Facts = {
  readonly root: string;
  readonly git: {
    readonly repo: boolean;
    readonly hasCommits: boolean;
    readonly branch: string | null;
    readonly origin: string | null;
    /** `owner/name` when origin is on GitHub. */
    readonly github: string | null;
  };
  /** True when the repo holds nothing but a README, a license or ignore files. */
  readonly empty: boolean;
  readonly files: number;
  /** File count by extension, most first, at most ten. */
  readonly languages: Readonly<Record<string, number>>;
  readonly toolchains: ReadonlyArray<Toolchain>;
  readonly node: NodeFacts | null;
  /** The install command a fresh copy needs, or null when none is known. */
  readonly install: ReadonlyArray<string> | null;
  /** Check commands found in the repo's own scripts and toolchains; the agent confirms them. */
  readonly checks: ReadonlyArray<{ readonly name: string; readonly run: ReadonlyArray<string> }>;
  readonly ci: ReadonlyArray<string>;
  readonly codeowners: string | null;
  readonly records: {
    /** Which layout the repo already uses, if any. */
    readonly layout: "fabrika" | "kalfa" | null;
    readonly found: ReadonlyArray<string>;
  };
  readonly docs: Readonly<Record<"README.md" | "AGENTS.md" | "CLAUDE.md", number | null>>;
  readonly cirak: { readonly configured: boolean };
};

const SKIP = new Set([".git", "node_modules", "dist", "build", ".next", "target", ".venv", "vendor", ".turbo"]);
const TRIVIAL = /^(readme|license|licence|\.gitignore|\.gitattributes|\.ds_store)(\.[a-z]+)?$/i;

const git = (root: string, ...args: ReadonlyArray<string>): string | null => {
  try {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
};

const has = (root: string, path: string) => existsSync(join(root, path));

const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};

const lineCount = (path: string): number | null =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").length : null;

export const githubPath = (origin: string): string | null => {
  const match = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(origin);
  return match ? `${match[1]}/${match[2]}` : null;
};

const walk = (root: string, at = "", out: Array<string> = []): Array<string> => {
  if (out.length >= 20_000) return out;
  for (const entry of readdirSync(join(root, at), { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const path = at ? `${at}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(root, path, out);
    else out.push(path);
  }
  return out;
};

const listFiles = (root: string, repo: boolean): ReadonlyArray<string> => {
  const tracked = repo ? git(root, "ls-files", "--cached", "--others", "--exclude-standard") : null;
  return tracked ? tracked.split("\n").filter(Boolean) : walk(root);
};

const languagesOf = (files: ReadonlyArray<string>) => {
  const counts = new Map<string, number>();
  for (const file of files) {
    const ext = extname(file).toLowerCase();
    if (ext) counts.set(ext, (counts.get(ext) ?? 0) + 1);
  }
  return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]).slice(0, 10));
};

const MARKERS: ReadonlyArray<readonly [Toolchain, ReadonlyArray<string>]> = [
  ["node", ["package.json"]],
  ["python", ["pyproject.toml", "requirements.txt", "setup.py"]],
  ["rust", ["Cargo.toml"]],
  ["go", ["go.mod"]],
  ["ruby", ["Gemfile"]],
  ["swift", ["Package.swift"]],
  ["java", ["pom.xml", "build.gradle", "build.gradle.kts"]],
  ["dotnet", ["global.json", "Directory.Build.props"]],
  ["elixir", ["mix.exs"]],
  ["php", ["composer.json"]],
];

const nodeFacts = (root: string): NodeFacts | null => {
  const pkg = readJson(join(root, "package.json")) as {
    packageManager?: string;
    workspaces?: unknown;
    scripts?: Record<string, string>;
  } | null;
  if (pkg === null) return null;
  const declared = pkg.packageManager?.split("@")[0];
  const packageManager: NodeFacts["packageManager"] =
    declared === "pnpm" || declared === "yarn" || declared === "bun" || declared === "npm"
      ? declared
      : has(root, "pnpm-lock.yaml")
        ? "pnpm"
        : has(root, "yarn.lock")
          ? "yarn"
          : has(root, "bun.lock") || has(root, "bun.lockb")
            ? "bun"
            : "npm";
  return {
    packageManager,
    workspaces: pkg.workspaces !== undefined || has(root, "pnpm-workspace.yaml"),
    scripts: pkg.scripts ?? {},
  };
};

const NODE_INSTALL: Record<NodeFacts["packageManager"], ReadonlyArray<string>> = {
  pnpm: ["pnpm", "install", "--frozen-lockfile"],
  npm: ["npm", "ci"],
  yarn: ["yarn", "install", "--immutable"],
  bun: ["bun", "install", "--frozen-lockfile"],
};

const NODE_CHECKS = ["typecheck", "lint", "test"] as const;

const checksOf = (toolchains: ReadonlyArray<Toolchain>, node: NodeFacts | null) => {
  const checks: Array<{ name: string; run: ReadonlyArray<string> }> = [];
  if (node) {
    for (const name of NODE_CHECKS) {
      if (node.scripts[name]) checks.push({ name, run: [node.packageManager, "run", name] });
    }
  }
  if (toolchains.includes("rust")) checks.push({ name: "check", run: ["cargo", "check"] }, { name: "test", run: ["cargo", "test"] });
  if (toolchains.includes("go")) checks.push({ name: "vet", run: ["go", "vet", "./..."] }, { name: "test", run: ["go", "test", "./..."] });
  return checks;
};

const installOf = (root: string, toolchains: ReadonlyArray<Toolchain>, node: NodeFacts | null) => {
  if (node) return NODE_INSTALL[node.packageManager];
  if (toolchains.includes("python") && has(root, "uv.lock")) return ["uv", "sync", "--frozen"];
  if (toolchains.includes("python") && has(root, "poetry.lock")) return ["poetry", "install", "--no-root"];
  if (toolchains.includes("ruby")) return ["bundle", "install"];
  return null;
};

const FABRIKA = [".decisions", ".glossary", ".patterns", ".fabrika.jsonc"];
const KALFA = [".kalfa/kalfa.toml", ".kalfa/decisions", ".kalfa/glossary", ".kalfa/patterns"];

const recordsOf = (root: string): Facts["records"] => {
  const kalfa = KALFA.filter((path) => has(root, path));
  const fabrika = FABRIKA.filter((path) => has(root, path));
  const layout = kalfa.length > 0 ? "kalfa" : fabrika.length > 0 ? "fabrika" : null;
  return { layout, found: [...kalfa, ...fabrika] };
};

const ciOf = (root: string): ReadonlyArray<string> => {
  const at = join(root, ".github/workflows");
  if (!existsSync(at) || !statSync(at).isDirectory()) return [];
  return readdirSync(at)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => `.github/workflows/${name}`);
};

export const readFacts = (root: string): Facts => {
  const repo = has(root, ".git");
  const origin = repo ? git(root, "remote", "get-url", "origin") : null;
  const files = listFiles(root, repo);
  const toolchains = MARKERS.filter(([, markers]) => markers.some((m) => has(root, m))).map(([name]) => name);
  const node = toolchains.includes("node") ? nodeFacts(root) : null;
  return {
    root,
    git: {
      repo,
      hasCommits: repo && git(root, "rev-parse", "--verify", "HEAD") !== null,
      branch: repo ? git(root, "branch", "--show-current") || null : null,
      origin,
      github: origin ? githubPath(origin) : null,
    },
    empty: files.every((file) => !file.includes("/") && TRIVIAL.test(file)),
    files: files.length,
    languages: languagesOf(files),
    toolchains,
    node,
    install: installOf(root, toolchains, node),
    checks: checksOf(toolchains, node),
    ci: ciOf(root),
    codeowners: [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"].find((p) => has(root, p)) ?? null,
    records: recordsOf(root),
    docs: {
      "README.md": lineCount(join(root, "README.md")),
      "AGENTS.md": lineCount(join(root, "AGENTS.md")),
      "CLAUDE.md": lineCount(join(root, "CLAUDE.md")),
    },
    cirak: { configured: has(root, ".cirak.toml") },
  };
};
