import { expect, test } from "bun:test";
import { Chat } from "../src";
import { connectMcp, llmRequestBody, mockLlm, textAnswer, toolCallAnswer } from "./_test-utils";

test("Astra model selection survives a read-only MCP round trip", async () => {
  const mcp = await connectMcp();
  const prior = process.env.NULLISH_LLM_CHAT_MODEL;
  const model = "gpt-6.3-astra";
  const fetchSpy = mockLlm([
    toolCallAnswer({ id: "call_1", name: "echo", args: JSON.stringify({ text: "check" }) }),
    textAnswer("OK"),
  ]);
  try {
    process.env.NULLISH_LLM_CHAT_MODEL = model;
    const events = await Array.fromAsync(
      Chat.create({ mcp }).stream({
        domain: {
          type: "organization",
          organizationId: "11111111-1111-4111-8111-111111111111",
          readOnly: true,
        },
        history: [],
        message: "Run the check.",
      }),
    );
    expect(events).toContainEqual({ type: "tool_result", name: "echo" });
    expect(events).toContainEqual({ type: "text", delta: "OK" });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    for (const call of [0, 1]) expect(llmRequestBody({ fetchSpy, call }).model).toBe(model);
  } finally {
    fetchSpy.mockRestore();
    if (prior === undefined) delete process.env.NULLISH_LLM_CHAT_MODEL;
    else process.env.NULLISH_LLM_CHAT_MODEL = prior;
    await mcp.close();
  }
});
