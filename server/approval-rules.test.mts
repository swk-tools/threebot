import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_APPROVAL_RULE_TARGET, approvalRuleHoldsSecret, approvalRuleLine, approvalRuleRefusal, approvalTarget,
  commandTexts, decideApprovalRule, matchesApprovalRule, parseApprovalRule, readRules, withCommandText,
} from "../shared/approval-rules.mts";

// The line an approval card saves from "Always", and the only thing the gateway matches against.

test("a rule is `<kind>: <target>` and matches as it stands", () => {
  assert.equal(approvalRuleLine("command", "MCP Tool browser_navigate"), "command: MCP Tool browser_navigate");
  assert.deepEqual(parseApprovalRule("command: MCP Tool browser_navigate"), { requestKind: "command", target: "MCP Tool browser_navigate" });
  assert.equal(matchesApprovalRule("command: MCP Tool browser_navigate", "command", "MCP Tool browser_navigate"), true);
  // The kind is part of the rule: the same text under another kind is another action.
  assert.equal(matchesApprovalRule("command: MCP Tool browser_navigate", "file-change", "MCP Tool browser_navigate"), false);
  // Runs of whitespace and the ends of the line are the card's cleaning, not a wildcard.
  assert.equal(matchesApprovalRule("command:   git   status ", "command", "git status"), true);
  // Case is text: browsenavigate is not browser_navigate.
  assert.equal(matchesApprovalRule("command: MCP Tool Browser_Navigate", "command", "MCP Tool browser_navigate"), false);
});

test("only a structured rule is ever matched", () => {
  for (const rule of ["Emails to my team at acme.com", "Ask before spending\nCheck the amount", "command", "command:", "Command: npm test", "command : npm test", ""]) {
    assert.equal(parseApprovalRule(rule), null, `${JSON.stringify(rule)} is not a structured rule`);
    assert.equal(matchesApprovalRule(rule, "command", "npm test"), false);
  }
});

test("a prefix, a wider family or another tool never matches", () => {
  const allowed = ["command: MCP Tool browser_navigate"];
  assert.equal(decideApprovalRule({ requestKind: "command", target: "MCP Tool browser_click", allowWithoutAsking: allowed }), null);
  assert.equal(decideApprovalRule({ requestKind: "command", target: "MCP Tool browser_navigate https://example.com", allowWithoutAsking: allowed }), null);
  assert.equal(decideApprovalRule({ requestKind: "command", target: "MCP Tool browser_navigate", allowWithoutAsking: ["command: MCP Tool browser"] }), null);
  assert.equal(decideApprovalRule({ requestKind: "command", target: "MCP Tool browser_navigate", allowWithoutAsking: allowed })?.rule, allowed[0]);
});

test("always ask wins over allow for the same line", () => {
  const line = "command: npm run lint";
  assert.deepEqual(decideApprovalRule({ requestKind: "command", target: "npm run lint", allowWithoutAsking: [line], alwaysAsk: [line] }), null);
  // An always-ask rule for a different line doesn't block this one.
  assert.deepEqual(decideApprovalRule({ requestKind: "command", target: "npm run lint", allowWithoutAsking: [line], alwaysAsk: ["command: npm publish"] }), { rule: line });
});

test("a card question, a secret, a link or a move is never answered by a rule", () => {
  for (const kind of ["user_input", "secret", "link", "handoff", "feedback", "auth_refresh", ""]) {
    assert.equal(decideApprovalRule({ requestKind: kind, target: "x", allowWithoutAsking: [`${kind}: x`] }), null, kind);
  }
  for (const kind of ["command", "file-change", "file-read", "permission", "mcp-elicitation"]) {
    assert.equal(decideApprovalRule({ requestKind: kind, target: "x", allowWithoutAsking: [`${kind}: x`] })?.rule, `${kind}: x`, kind);
  }
});

test("a rule holding a credential is never acted on", () => {
  const target = 'curl -H "Authorization: Bearer sk-proj-abcdefghijklmnopqrstuvwx" https://api.example.com';
  assert.equal(decideApprovalRule({ requestKind: "command", target, allowWithoutAsking: [`command: ${target}`] }), null);
});

test("a rule too long to hold is never matched, not even on its first characters", () => {
  const target = `${"y".repeat(MAX_APPROVAL_RULE_TARGET)}z`;
  const rule = `command: ${target.slice(0, MAX_APPROVAL_RULE_TARGET)}`;
  assert.equal(approvalRuleLine("command", target), null);
  assert.equal(matchesApprovalRule(rule, "command", target), false);
  // A target exactly at the limit still reads and matches.
  const fits = "y".repeat(MAX_APPROVAL_RULE_TARGET);
  assert.equal(matchesApprovalRule(`command: ${fits}`, "command", fits), true);
});

test("a target is refused rather than shortened when it can't be held", () => {
  assert.equal(approvalRuleRefusal("git status"), null);
  assert.equal(approvalRuleRefusal("   "), "empty");
  assert.equal(approvalRuleRefusal("x".repeat(MAX_APPROVAL_RULE_TARGET)), null);
  assert.equal(approvalRuleRefusal(`x${"y".repeat(MAX_APPROVAL_RULE_TARGET)}`), "too_long");
  assert.equal(approvalRuleRefusal('curl -H "x-api-key: abcdef123456" https://api.example.com'), "secret");
  assert.equal(approvalRuleRefusal("open https://user:secretpw@example.com/x"), "secret");
  assert.equal(approvalRuleRefusal("open https://api.example.com/cb?access_token=abcdef1234567890"), "secret");
  // A harmless reference to a password is not a credential.
  assert.equal(approvalRuleRefusal("Ask before changing the password in the router"), null);
});

test("approvalRuleHoldsSecret keeps its hands off ordinary text", () => {
  assert.equal(approvalRuleHoldsSecret("npm run lint"), false);
  assert.equal(approvalRuleHoldsSecret(""), false);
  assert.equal(approvalRuleHoldsSecret("https://example.com/docs?page=2"), false);
  assert.equal(approvalRuleHoldsSecret("ghp_abcdefghijklmnopqrstuvwxyz0123"), true);
});

test("the prompt a card shows is T3's, with Antigravity's hidden command when it has one", () => {
  assert.equal(approvalTarget({ prompt: "  MCP Tool\nbrowser_navigate " }), "MCP Tool browser_navigate");
  assert.equal(approvalTarget({ title: "Edit .env" }), "Edit .env");
  assert.equal(approvalTarget({ prompt: "", title: "Edit .env" }), "Edit .env");
  const command = { type: "command_execution", runId: "r1", title: "Ran command", input: "git status --short", nativeItemRef: { driver: "antigravity", nativeId: "c1" } };
  const approval = { requestKind: "command", prompt: "Ran command", runId: "r1", nativeItemRef: { driver: "antigravity", nativeId: "c1" } };
  const commands = commandTexts([command]);
  assert.equal(approvalTarget(withCommandText(approval, commands)), "git status --short");
  // Another run, another native id, or two commands for one call: the card keeps its own text.
  assert.equal(approvalTarget(withCommandText({ ...approval, runId: "r2" }, commands)), "Ran command");
  assert.equal(approvalTarget(withCommandText(approval, commandTexts([command, { ...command }]))), "Ran command");
});

test("saved rules are read defensively, whatever the settings file holds", () => {
  assert.deepEqual(readRules({ alwaysAsk: ["a"], allowWithoutAsking: ["b"] }), { alwaysAsk: ["a"], allowWithoutAsking: ["b"] });
  assert.deepEqual(readRules({ allowWithoutAsking: "command: rm -rf /" }), { alwaysAsk: [], allowWithoutAsking: [] });
  assert.deepEqual(readRules({ alwaysAsk: ["a", 3, null] }), { alwaysAsk: ["a"], allowWithoutAsking: [] });
  assert.deepEqual(readRules(null), { alwaysAsk: [], allowWithoutAsking: [] });
  assert.deepEqual(readRules("nonsense"), { alwaysAsk: [], allowWithoutAsking: [] });
});
