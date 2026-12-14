import test from "node:test";
import assert from "node:assert/strict";
import { rank, slashQuery, splitMentions, withMentions, type Mention } from "../src/lib/mentions.ts";

test("picked skills and agents survive the round trip", () => {
  const list: Mention[] = [{ name: "hf-finetune", kind: "skill" }, { name: "writer", kind: "agent" }];
  const sent = withMentions("Fine-tune it.\n\nThen report.", list);
  assert.deepEqual(splitMentions(sent), { text: "Fine-tune it.\n\nThen report.", mentions: list });
  assert.equal(withMentions("x", []), "x");
});

test("a message that only looks like one keeps its text", () => {
  const t = "Notes\n\nUsing: `/etc/passwd` is a bad idea";
  assert.deepEqual(splitMentions(t), { text: t, mentions: [] });
});

test("the menu opens on a slash that starts a word", () => {
  assert.deepEqual(slashQuery("/", 1), { start: 0, query: "" });
  assert.deepEqual(slashQuery("use /Wri", 8), { start: 4, query: "wri" });
  assert.equal(slashQuery("data/train", 10), null);
  assert.equal(slashQuery("/a b", 4), null);
});

test("name matches come before description matches", () => {
  const items = [{ name: "a", description: "writes plots" }, { name: "rewriter", description: "" }, { name: "writer", description: "" }, { name: "z", description: "" }];
  assert.deepEqual(rank(items, "write").map((x) => x.name), ["writer", "rewriter", "a"]);
});
