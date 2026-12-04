import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtemp, mkdir, rm, writeFile } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";

import { cliArgs, parseProviderConversationResult } from "./executor";
import { RunEvent, RunStreamParser, describeActivity, renderRunEvent } from "./runStream";
import { buildResultInstructions, classifyMovement, extractFencedResult, normalizeRunResult, stripFencedResult } from "./runResult";
import { allPassed, normalizeContract, parseCheck, runChecks } from "./goalContract";
import { normalizeGoalStatus, parseDuration } from "./departments";
import { extractMediaPaths, markdownToTelegramHtml, splitForTelegram } from "./telegramUi";
import { zoneOffsetMinutes } from "./time";

describe("run event stream", () => {
  it("parses Claude Code stream-json into session, tool, text and usage events", () => {
    const events: RunEvent[] = [];
    const parser = new RunStreamParser("claude-code", (event) => events.push(event));
    const lines = [
      { type: "system", subtype: "init", session_id: "s-1" },
      { type: "assistant", message: { content: [{ type: "text", text: "Looking." }, { type: "tool_use", name: "Bash", input: { command: "ls -la" } }] } },
      { type: "result", subtype: "success", result: "All done.", session_id: "s-1", total_cost_usd: 0.42, usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 } },
    ].map((line) => JSON.stringify(line)).join("\n");
    // Split mid-line to prove buffering works.
    parser.push(lines.slice(0, 50));
    parser.push(lines.slice(50));
    parser.end();

    assert.equal(parser.sessionId, "s-1");
    assert.equal(parser.finalMessage, "All done.");
    assert.deepEqual(parser.usage, { tokensIn: 100, tokensOut: 5, costUsd: 0.42 });
    assert.ok(events.some((event) => event.type === "tool" && event.name === "Bash" && event.detail === "ls -la"));
    assert.equal(describeActivity({ type: "tool", name: "Bash", detail: "ls -la" }), "Bash: ls -la");
  });

  it("parses Codex exec --json and adds usage across turns", () => {
    const parser = new RunStreamParser("codex");
    parser.push([
      { type: "thread.started", thread_id: "t-1" },
      { type: "item.started", item: { type: "command_execution", command: "npm test" } },
      { type: "item.completed", item: { type: "agent_message", text: "Working on it." } },
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
      { type: "item.completed", item: { type: "agent_message", text: "Finished." } },
      { type: "turn.completed", usage: { input_tokens: 50, output_tokens: 5 } },
    ].map((line) => JSON.stringify(line)).join("\n"));
    parser.end();

    assert.equal(parser.sessionId, "t-1");
    assert.equal(parser.finalMessage, "Finished.");
    assert.deepEqual(parser.usage, { tokensIn: 150, tokensOut: 15, costUsd: null });
  });

  it("ignores non-JSON noise and records CLI errors", () => {
    const parser = new RunStreamParser("codex");
    parser.push("warning: something\n{\"type\":\"turn.failed\",\"error\":{\"message\":\"quota exceeded\"}}\n");
    parser.end();
    assert.deepEqual(parser.errors, ["quota exceeded"]);
    assert.match(renderRunEvent({ type: "error", message: "x" }), /\[error\] x/);
  });

  it("keeps the old conversation parser working and strips result blocks", () => {
    const parsed = parseProviderConversationResult("claude-code", JSON.stringify({
      type: "result",
      result: "Hi.\n```aios-result\n{\"outcome\":\"progress\"}\n```",
      session_id: "abc",
    }));
    assert.equal(parsed.sessionId, "abc");
    assert.equal(parsed.finalMessage, "Hi.");
  });
});

describe("CLI arguments", () => {
  it("runs Claude Code with streaming JSON and no permission prompts", () => {
    const invocation = cliArgs("claude-code", "hello");
    assert.deepEqual(invocation.args, ["--print", "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions"]);
    assert.ok(!invocation.args.includes("acceptEdits"));
  });

  it("runs Codex with JSON output and full access for scheduled work", () => {
    const invocation = cliArgs("codex", "hello");
    assert.deepEqual(invocation.args, ["exec", "--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "-"]);
  });
});

describe("run results", () => {
  it("normalizes outcomes, verdicts and aliases", () => {
    const result = normalizeRunResult({ outcome: "done", summary: " ok ", verdict: "On track", waiting_on: "null", question: "Which bank?" });
    assert.equal(result.outcome, "done_claimed");
    assert.equal(result.verdict, "on_track");
    assert.equal(result.summary, "ok");
    assert.equal(result.waitingOn, null);
    assert.equal(result.question, "Which bank?");
  });

  it("reads a fenced result block from the final message", () => {
    const text = "Done.\n```aios-result\n{\"outcome\":\"nothing_to_do\",\"summary\":\"no new receipts\"}\n```";
    assert.equal(extractFencedResult(text).outcome, "nothing_to_do");
    assert.equal(stripFencedResult(text), "Done.");
  });

  it("asks only reviews for a verdict and only intakes for a contract", () => {
    assert.match(buildResultInstructions("review"), /verdict/);
    assert.doesNotMatch(buildResultInstructions("work"), /verdict/);
    assert.match(buildResultInstructions("intake"), /contract/);
    assert.equal(buildResultInstructions("chat"), "");
  });
});

describe("movement", () => {
  it("separates real output from status-only changes inside the scope", () => {
    assert.equal(classifyMovement([], "sales"), "none");
    assert.equal(classifyMovement(["marketing/notes.md"], "sales"), "none");
    assert.equal(classifyMovement(["sales/goals/q1.md", "sales/logs/run.txt"], "sales"), "state");
    assert.equal(classifyMovement(["sales/goals/q1.md", "sales/reports/q1.pdf"], "sales"), "output");
  });

  it("counts work anywhere in the repo for root runs", () => {
    assert.equal(classifyMovement(["sales/report.md"], ""), "output");
    assert.equal(classifyMovement(["goals/x.md", "_org.md"], ""), "state");
  });
});

describe("goal contracts", () => {
  it("requires an outcome and at least one runnable check", () => {
    assert.equal(normalizeContract({ outcome: "x", done_when: ["it feels done"] }), null);
    assert.equal(normalizeContract({ done_when: ["file: a.md"] }), null);
    const contract = normalizeContract({
      outcome: "Guide published",
      done_when: ["file: guide.md", { url: "https://example.com" }, "command: test -f guide.md"],
      milestones: ["Draft", { title: "Photos", proof: "images/ has 5 photos" }],
    });
    assert.ok(contract);
    assert.deepEqual(contract!.done_when, ["file: guide.md", "url: https://example.com", "command: test -f guide.md"]);
    assert.deepEqual(contract!.milestones.map((milestone) => milestone.title), ["Draft", "Photos"]);
    assert.equal(parseCheck("url: ftp://nope"), null);
  });

  it("runs file and command checks from the goal's folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aios-checks-"));
    try {
      await mkdir(join(dir, "out"));
      await writeFile(join(dir, "out", "report.md"), "# Report\n");
      await writeFile(join(dir, "empty.md"), "");
      const contract = normalizeContract({ outcome: "x", done_when: ["file: out/report.md", "file: empty.md", "command: node -e \"process.exit(0)\""] })!;
      const results = await runChecks(contract, dir);
      assert.deepEqual(results.map((result) => result.ok), [true, false, true]);
      assert.equal(allPassed(results), false);
      assert.equal(allPassed(results.filter((result) => result.ok)), true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("durations and time zones", () => {
  it("keeps goals with unfamiliar status words stopped", () => {
    assert.equal(normalizeGoalStatus(undefined), "active");
    assert.equal(normalizeGoalStatus("Active"), "active");
    assert.equal(normalizeGoalStatus("completed"), "complete");
    assert.equal(normalizeGoalStatus("done"), "complete");
    assert.equal(normalizeGoalStatus("on hold"), "paused");
    assert.equal(normalizeGoalStatus("inactive"), "paused");
  });

  it("parses run timeouts", () => {
    assert.equal(parseDuration("2h"), 2 * 3_600_000);
    assert.equal(parseDuration("90m"), 90 * 60_000);
    assert.equal(parseDuration("1d"), 86_400_000);
    assert.equal(parseDuration(6), 6 * 3_600_000);
    assert.equal(parseDuration("soon"), undefined);
    assert.equal(parseDuration("30d"), 168 * 3_600_000);
  });

  it("follows daylight saving for named zones", () => {
    assert.equal(zoneOffsetMinutes("Europe/Copenhagen", new Date("2026-01-15T12:00:00Z")), 60);
    assert.equal(zoneOffsetMinutes("Europe/Copenhagen", new Date("2026-07-15T12:00:00Z")), 120);
  });
});

describe("Telegram formatting", () => {
  it("renders agent markdown as Telegram HTML and escapes the rest", () => {
    const html = markdownToTelegramHtml("# Title\n**bold** and `x<y` and [link](https://a.b)\n- item\n```js\nif (a < b) {}\n```");
    assert.match(html, /<b>Title<\/b>/);
    assert.match(html, /<b>bold<\/b>/);
    assert.match(html, /<code>x&lt;y<\/code>/);
    assert.match(html, /<a href="https:\/\/a\.b">link<\/a>/);
    assert.match(html, /• item/);
    assert.match(html, /<pre><code class="language-js">if \(a &lt; b\) \{\}<\/code><\/pre>/);
  });

  it("splits long answers on paragraph boundaries", () => {
    const paragraph = "word ".repeat(300).trim();
    const chunks = splitForTelegram([paragraph, paragraph, paragraph, paragraph].join("\n\n"), 3900);
    assert.ok(chunks.length >= 2);
    assert.ok(chunks.every((chunk) => chunk.length <= 3900));
  });

  it("pulls MEDIA lines out of an answer", () => {
    const { text, media } = extractMediaPaths("Here is the report.\nMEDIA: /tmp/report.pdf\nThanks");
    assert.equal(text, "Here is the report.\nThanks");
    assert.deepEqual(media, ["/tmp/report.pdf"]);
  });
});
