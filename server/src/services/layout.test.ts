import { afterEach, beforeEach, describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { execFile } from "child_process";
import { promisify } from "util";
import { existsSync } from "fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";

import { config } from "../config";
import { runSyncLayer } from "./sync";
import { ensureSkillLinks, mergeInstructionBodies, rewriteLegacyContext } from "./layout";
import { agentsMdChain, buildInstructionPrompt, claudeFileShadowsAgentsMd, parseCliVersion, readsAgentsMdNatively } from "./claudeCompat";
import { buildLegacyReadmeMdV1 } from "./repo";

const execFileAsync = promisify(execFile);

async function git(args: string[], cwd: string) {
  return execFileAsync("git", args, { cwd });
}

async function put(path: string, body: string) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, body, "utf-8");
}

const SKILL = (name: string, extra = "") => `---\nname: ${name}\ndescription: ${name} skill\n---\n# ${name}\n${extra}`;

describe("layout migration to AGENTS.md and .agents/skills", () => {
  let repo = "";
  const prevRepoDir = config.repoDir;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), "aios-layout-"));
    config.repoDir = repo;
    // A repository as the previous AIOS version left it: mirrored instruction
    // files and three copies of every skill, all committed.
    await put(join(repo, ".gitignore"), "node_modules/\n.env\n");
    await put(join(repo, "aios.yaml"), "version: 1\nrootName: Root\ndepartments:\n  - sales\n");
    await put(join(repo, "README.md"), buildLegacyReadmeMdV1("Root"));
    await put(join(repo, "CLAUDE.md"), "# Root\n\n- Keep department-specific instructions in each department's `CLAUDE.md` and `AGENTS.md`.\n");
    await put(join(repo, "AGENTS.md"), "# Root\n\n- Keep department-specific instructions in each department's `CLAUDE.md` and `AGENTS.md`.\n");
    await put(join(repo, "sales", "CLAUDE.md"), "# Sales\n\nSell things.\n");
    await put(join(repo, "sales", "AGENTS.md"), "# Sales\n\nSell things.\n");
    for (const dir of ["skills", ".claude/skills", ".codex/skills"]) {
      await put(join(repo, "sales", dir, "pricing", "SKILL.md"), SKILL("pricing"));
    }
    await put(join(repo, "sales", "skills", "notes.md"), "not a skill\n");
    await put(join(repo, "sales", ".claude", "skills", "only-in-claude", "SKILL.md"), SKILL("only-in-claude"));
    await put(join(repo, "sales", ".codex", "config.toml"), "model = \"x\"\n");

    await git(["init"], repo);
    await git(["config", "user.email", "aios@example.test"], repo);
    await git(["config", "user.name", "AIOS"], repo);
    await git(["add", "-A"], repo);
    await git(["commit", "-m", "legacy layout"], repo);
  });

  afterEach(async () => {
    config.repoDir = prevRepoDir;
    await rm(repo, { recursive: true, force: true });
  });

  it("moves instructions and skills, keeps unrelated files, and links skills for both CLIs", async () => {
    const result = await runSyncLayer({ commit: false });
    assert.ok(result.migrated.length > 0);

    for (const scope of [repo, join(repo, "sales")]) {
      assert.equal(existsSync(join(scope, "CLAUDE.md")), false);
      assert.ok(existsSync(join(scope, "AGENTS.md")));
    }
    assert.match(await readFile(join(repo, "AGENTS.md"), "utf-8"), /in each department's `AGENTS.md`\./);
    assert.match(await readFile(join(repo, "sales", "AGENTS.md"), "utf-8"), /Sell things\./);

    const skills = join(repo, "sales", ".agents", "skills");
    for (const name of ["pricing", "only-in-claude", "cron-management", "goal-management", "outbox-notifications"]) {
      assert.ok(existsSync(join(skills, name, "SKILL.md")), name);
    }
    assert.ok(existsSync(join(repo, "sales", "skills", "notes.md")), "non-skill files stay where they were");
    assert.ok(existsSync(join(repo, "sales", ".codex", "config.toml")), "other .codex files stay");

    for (const parent of [".claude", ".codex"]) {
      const link = join(repo, "sales", parent, "skills", "pricing");
      assert.ok((await lstat(link)).isSymbolicLink(), `${parent} link`);
      assert.equal(await realpath(link), await realpath(join(skills, "pricing")));
    }

    assert.match(await readFile(join(repo, ".gitignore"), "utf-8"), /\*\*\/\.codex\/skills\//);
    assert.doesNotMatch(await readFile(join(repo, "README.md"), "utf-8"), /mirrors/);
  });

  it("commits no generated links and is idempotent", async () => {
    await runSyncLayer({ commit: false });
    await git(["add", "-A"], repo);
    await git(["commit", "-m", "migrated"], repo);

    const tracked = (await git(["ls-files"], repo)).stdout;
    assert.doesNotMatch(tracked, /\.claude\/skills|\.codex\/skills/);
    assert.match(tracked, /sales\/\.agents\/skills\/pricing\/SKILL\.md/);
    assert.doesNotMatch(tracked, /CLAUDE\.md/);

    const second = await runSyncLayer({ commit: false });
    assert.deepEqual(second.migrated, []);
    assert.equal((await git(["status", "--porcelain"], repo)).stdout.trim(), "");
  });

  it("keeps lines from a diverged CLAUDE.md and reports them", async () => {
    await put(join(repo, "sales", "CLAUDE.md"), "# Sales\n\nSell things.\nNew rule only here.\n");
    await put(join(repo, "sales", "AGENTS.md"), "# Sales\n\nSell other things.\n");

    const result = await runSyncLayer({ commit: false });
    const agents = await readFile(join(repo, "sales", "AGENTS.md"), "utf-8");

    assert.match(agents, /Sell other things\./);
    assert.match(agents, /## Moved from CLAUDE\.md/);
    assert.match(agents, /Sell things\.\nNew rule only here\./, "legacy text is appended verbatim");
    assert.equal(result.migrationNotes.length, 1);
  });

  it("adopts a skill a CLI later creates in its own folder", async () => {
    await runSyncLayer({ commit: false });
    await rm(join(repo, "sales", ".claude", "skills", "pricing"), { recursive: true, force: true });
    await put(join(repo, "sales", ".claude", "skills", "fresh", "SKILL.md"), SKILL("fresh"));

    await ensureSkillLinks(join(repo, "sales"));

    assert.ok(existsSync(join(repo, "sales", ".agents", "skills", "fresh", "SKILL.md")));
    assert.ok((await lstat(join(repo, "sales", ".claude", "skills", "fresh"))).isSymbolicLink());
    assert.ok((await lstat(join(repo, "sales", ".claude", "skills", "pricing"))).isSymbolicLink());
  });

  it("does not bring back a skill that was deleted from skills/ but lingered in the old mirrors", async () => {
    await rm(join(repo, "sales", "skills", "pricing"), { recursive: true, force: true });
    await git(["add", "-A"], repo);
    await git(["commit", "-m", "delete pricing skill"], repo);

    const result = await runSyncLayer({ commit: false });

    assert.equal(existsSync(join(repo, "sales", ".agents", "skills", "pricing")), false);
    assert.equal(existsSync(join(repo, "sales", ".claude", "skills", "pricing")), false);
    assert.ok(existsSync(join(repo, "sales", ".agents", "skills", "only-in-claude", "SKILL.md")), "a mirror-only skill is still adopted");
    assert.ok(result.migrationNotes.some((note) => note.includes("removed from skills/ earlier")));
  });

  it("keeps a differing .agents copy under .agents/legacy when skills/ wins", async () => {
    await put(join(repo, "sales", ".agents", "skills", "pricing", "SKILL.md"), SKILL("pricing", "agents version\n"));
    await put(join(repo, "sales", "skills", "pricing", "SKILL.md"), SKILL("pricing", "skills version\n"));

    await runSyncLayer({ commit: false });

    assert.match(await readFile(join(repo, "sales", ".agents", "skills", "pricing", "SKILL.md"), "utf-8"), /skills version/);
    const parkedDir = join(repo, "sales", ".agents", "legacy");
    const parked = (await readdir(parkedDir)).find((entry) => entry.startsWith("pricing-agents-copy-"));
    assert.ok(parked, "displaced copy is kept");
    assert.match(await readFile(join(parkedDir, parked as string, "SKILL.md"), "utf-8"), /agents version/);
  });

  it("parks an untracked CLI-created skill that clashes with an existing one", async () => {
    await runSyncLayer({ commit: false });
    await git(["add", "-A"], repo);
    await git(["commit", "-m", "migrated"], repo);
    await rm(join(repo, "sales", ".claude", "skills", "pricing"), { recursive: true, force: true });
    await put(join(repo, "sales", ".claude", "skills", "pricing", "SKILL.md"), SKILL("pricing", "edited in place\n"));

    await runSyncLayer({ commit: false });

    const parked = (await readdir(join(repo, "sales", ".agents", "legacy"))).find((entry) => entry.startsWith("pricing-from-claude-"));
    assert.ok(parked);
    assert.ok((await lstat(join(repo, "sales", ".claude", "skills", "pricing"))).isSymbolicLink());
  });

  it("leaves non-skill files in the old mirror folders tracked", async () => {
    await put(join(repo, "sales", ".claude", "skills", "README.md"), "notes\n");
    await git(["add", "-A"], repo);
    await git(["commit", "-m", "readme in mirror"], repo);

    await runSyncLayer({ commit: false });
    await git(["add", "-A"], repo);

    const tracked = (await git(["ls-files"], repo)).stdout;
    assert.match(tracked, /sales\/\.claude\/skills\/README\.md/);
    assert.doesNotMatch(tracked, /sales\/\.claude\/skills\/pricing/);
  });

  it("never writes through a symlinked AGENTS.md", async (t) => {
    const dept = join(repo, "sales");
    await rm(join(dept, "AGENTS.md"));
    try {
      await symlink("CLAUDE.md", join(dept, "AGENTS.md"), "file");
    } catch {
      t.skip("file symlinks are not available on this machine");
      return;
    }

    await runSyncLayer({ commit: false });

    const info = await lstat(join(dept, "AGENTS.md"));
    assert.ok(info.isFile(), "AGENTS.md became the real file");
    assert.match(await readFile(join(dept, "AGENTS.md"), "utf-8"), /Sell things\./);
    assert.equal(existsSync(join(dept, "CLAUDE.md")), false);
    assert.doesNotMatch(await readFile(join(repo, "AGENTS.md"), "utf-8"), /Sell things/);
  });

  it("leaves a CLAUDE.md alone when AGENTS.md links to another scope", async (t) => {
    const dept = join(repo, "sales");
    await rm(join(dept, "AGENTS.md"));
    try {
      await symlink(join("..", "AGENTS.md"), join(dept, "AGENTS.md"), "file");
    } catch {
      t.skip("file symlinks are not available on this machine");
      return;
    }
    const result = await runSyncLayer({ commit: false });

    assert.match(await readFile(join(dept, "CLAUDE.md"), "utf-8"), /Sell things\./, "department text stays where it was");
    assert.doesNotMatch(await readFile(join(repo, "AGENTS.md"), "utf-8"), /Sell things/, "nothing is written into the root file");
    assert.ok((await lstat(join(dept, "AGENTS.md"))).isSymbolicLink());
    assert.ok(result.migrationNotes.some((note) => note.includes("is a symlink")));
  });

  it("removes links for deleted skills", async () => {
    await runSyncLayer({ commit: false });
    await rm(join(repo, "sales", ".agents", "skills", "pricing"), { recursive: true, force: true });

    await ensureSkillLinks(join(repo, "sales"));

    assert.equal(existsSync(join(repo, "sales", ".claude", "skills", "pricing")), false);
    await assert.rejects(lstat(join(repo, "sales", ".codex", "skills", "pricing")));
  });
});

describe("instruction merge rules", () => {
  it("drops identical or contained content", () => {
    assert.deepEqual(mergeInstructionBodies("# A\nx\n", "# A\nx\n", "CLAUDE.md"), { body: "# A\nx\n", appended: false });
    assert.equal(mergeInstructionBodies("# A\nx\ny\n", "x\n", "CLAUDE.md").body, "# A\nx\ny\n");
  });

  it("takes a strict superset as the new file", () => {
    assert.deepEqual(mergeInstructionBodies("# A\n", "# A\nmore\n", "CLAUDE.md"), { body: "# A\nmore\n", appended: false });
  });

  it("ignores AIOS-managed blocks when comparing", () => {
    const managed = "<!-- aios:managed:storage start -->\nold\n<!-- aios:managed:storage end -->";
    assert.equal(mergeInstructionBodies("# A\nx\n", `# A\ny\n${managed}\n`, "CLAUDE.md").body.includes("stale-managed-text"), false);
  });

  it("rewrites only exact generated lines", () => {
    const line = "- Put reusable local skills in `skills/`.";
    assert.match(rewriteLegacyContext(`${line}\n`), /\.agents\/skills/);
    assert.equal(rewriteLegacyContext("Put skills in skills/ please\n"), "Put skills in skills/ please\n");
  });
});

describe("Claude Code AGENTS.md compatibility", () => {
  it("parses versions and applies the 2.1.277 threshold", () => {
    assert.deepEqual(parseCliVersion("2.1.334 (Claude Code)"), [2, 1, 334]);
    assert.equal(parseCliVersion("no version"), null);
    assert.equal(readsAgentsMdNatively([2, 1, 277]), true);
    assert.equal(readsAgentsMdNatively([2, 2, 0]), true);
    assert.equal(readsAgentsMdNatively([2, 1, 276]), false);
    assert.equal(readsAgentsMdNatively([1, 9, 999]), false);
    assert.equal(readsAgentsMdNatively(null), false);
  });

  it("builds the AGENTS.md chain from the repository root to the run folder", async () => {
    const repo = await mkdtemp(join(tmpdir(), "aios-chain-"));
    try {
      await put(join(repo, "AGENTS.md"), "# Root rules\n");
      await put(join(repo, "sales", "AGENTS.md"), "# Sales rules\n");
      const chain = await agentsMdChain(repo, join(repo, "sales"));
      assert.deepEqual(chain.map((entry) => entry.rel), ["AGENTS.md", "sales/AGENTS.md"]);
      const prompt = buildInstructionPrompt(chain);
      assert.ok(prompt.indexOf("# Root rules") < prompt.indexOf("# Sales rules"));
      assert.deepEqual((await agentsMdChain(repo, repo)).map((entry) => entry.rel), ["AGENTS.md"]);

      const home = join(repo, "..");
      assert.equal(claudeFileShadowsAgentsMd(repo, join(repo, "sales"), home), false);
      await put(join(repo, "CLAUDE.local.md"), "personal\n");
      assert.equal(claudeFileShadowsAgentsMd(repo, join(repo, "sales"), home), true);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});
