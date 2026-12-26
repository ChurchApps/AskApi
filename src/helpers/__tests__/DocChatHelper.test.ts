import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { DocChatHelper } from "../DocChatHelper.js";
import { InstructionsHelper } from "../InstructionsHelper.js";
import { OpenAiHelper } from "../OpenAiHelper.js";

describe("DocChatHelper topic files", () => {
  afterEach(() => mock.restoreAll());

  it("reads only plain topic names picked by the model", async () => {
    const read = mock.method(InstructionsHelper, "readFile", () => "text");
    mock.method(OpenAiHelper, "classifyTopics", async () => ["people", "../../instructions/docChat", "a/b"]);
    mock.method(OpenAiHelper, "executeDocChat", async () => "ok");

    assert.equal(await DocChatHelper.answerQuestion("How do I add a person?", []), "ok");

    const paths = read.mock.calls.map((c) => String(c.arguments[0]));
    assert.ok(paths.includes("/config/docs/topics/people.md"));
    assert.ok(!paths.some((p) => p.includes("..") || p.includes("a/b")));
  });
});
