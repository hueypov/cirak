import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { switchCi } from "./ci-settings.ts";
import { load } from "./config.ts";

const made: Array<string> = [];
const xdg = process.env.XDG_CONFIG_HOME;
afterEach(() => {
  if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = xdg;
  made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const SETTINGS = `# the owner's notes stay
[git]
prefix = "cirak/"

[checks]
install = ["pnpm", "install", "--frozen-lockfile"]
within = 900

[[checks.run]]
name = "typecheck"
run = ["pnpm", "typecheck"]

[[checks.run]]
name = "gitleaks"
run = ["gitleaks", "dir", ".", "--redact", "--exit-code", "1"]

[mutation]
on = false
`;

const MANAGED = {
  ".github/workflows/check.yaml": "# cirak: managed\nname: check\non: pull_request\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo check-job-1\n",
  ".github/workflows/secrets.yaml": "# cirak: managed\nname: secrets\non: pull_request\njobs:\n  scan:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo secrets-job-2   \n",
};
const UNRELATED = {
  ".github/workflows/mutation.yaml": "name: mutation\non: pull_request\njobs:\n  mutate:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo mutation-job\n",
  ".github/workflows/text-rules.yaml": "name: text-rules\non: pull_request\njobs:\n  rules:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo unmarked-familiar\n",
  ".github/workflows/deploy.yml": "name: deploy\non: push\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo deploy-job\n",
};

const repo = () => {
  const home = mkdtempSync(join(tmpdir(), "cirak-switch-home-"));
  const root = mkdtempSync(join(tmpdir(), "cirak-switch-"));
  made.push(home, root);
  process.env.XDG_CONFIG_HOME = home;
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(join(root, ".cirak.toml"), SETTINGS);
  for (const [path, text] of Object.entries({ ...MANAGED, ...UNRELATED })) writeFileSync(join(root, path), text);
  execFileSync("git", ["-C", root, "add", "-A"]);
  execFileSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "start"]);
  return root;
};

/** Every file under root but .git, by path, with its bytes. */
const snapshot = (root: string): Map<string, string> => {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (relative(root, path) === ".git") continue;
      if (statSync(path).isDirectory()) walk(path);
      else out.set(relative(root, path), readFileSync(path).toString("base64"));
    }
  };
  walk(root);
  return out;
};
const copiesOf = (root: string, text: string) => [...snapshot(root).values()].filter((b) => b === Buffer.from(text).toString("base64")).length;
const at = (root: string, path: string) => {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    return null;
  }
};
const kept = (root: string) => {
  const c = load(root);
  return { prefix: c.prefix, install: c.install, checks: c.checks, within: c.within, mutation: c.mutation.on };
};
const githubOf = (root: string) => (load(root) as unknown as { github?: unknown }).github ?? null;

describe("cirak ci switches", () => {
  it("p21: each local choice and then hosted show in the settings, keeping unrelated settings and checks", () => {
    const root = repo();
    const before = kept(root);
    for (const github of ["every", "required", "none"] as const) {
      switchCi(root, github);
      expect(githubOf(root)).toBe(github);
      expect(kept(root)).toEqual(before);
    }
    switchCi(root, null);
    expect(githubOf(root)).toBeNull();
    expect(kept(root)).toEqual(before);
    expect(at(root, ".cirak.toml")).toContain("# the owner's notes stay");
  });

  it("p22: managed workflows move out once on none and return byte for byte with no duplicate", () => {
    for (const back of [null, "every", "required"] as const) {
      const root = repo();
      switchCi(root, "none");
      switchCi(root, "none");
      for (const [path, text] of Object.entries(MANAGED)) {
        expect(at(root, path)).toBeNull();
        expect(copiesOf(root, text)).toBe(1);
      }
      switchCi(root, back);
      for (const [path, text] of Object.entries(MANAGED)) {
        expect(at(root, path)).toBe(text);
        expect(copiesOf(root, text)).toBe(1);
      }
    }
  });

  it("p23: mutation and unrelated workflows, even an unmarked familiar name, stay put unchanged through every switch", () => {
    const root = repo();
    for (const github of ["none", "every", "none", "required", "none", null, "every", null] as const) {
      switchCi(root, github);
      for (const [path, text] of Object.entries(UNRELATED)) expect(at(root, path)).toBe(text);
    }
  });

  it("p24: an occupied destination or an invalid choice is refused with settings and workflows intact", () => {
    const parked = repo();
    mkdirSync(join(parked, ".cirak", "workflows"), { recursive: true });
    writeFileSync(join(parked, ".cirak", "workflows", "check.yaml"), "owner's own file\n");
    const beforeParked = snapshot(parked);
    expect(() => switchCi(parked, "none")).toThrow();
    expect(snapshot(parked)).toEqual(beforeParked);

    const back = repo();
    switchCi(back, "none");
    writeFileSync(join(back, ".github", "workflows", "check.yaml"), "a new workflow the owner wrote\n");
    const beforeBack = snapshot(back);
    expect(() => switchCi(back, null)).toThrow();
    expect(snapshot(back)).toEqual(beforeBack);

    const invalid = repo();
    const beforeInvalid = snapshot(invalid);
    expect(() => switchCi(invalid, "sometimes" as never)).toThrow();
    expect(snapshot(invalid)).toEqual(beforeInvalid);
  });
});
