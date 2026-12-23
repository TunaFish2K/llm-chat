import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { makeConnection, makeModel } from "../../../test/fixtures";
import { INHERIT } from "./model";
import { ModelPicker } from "./ModelPicker";

function media(matches: boolean): MediaQueryList {
  return {
    matches,
    media: "(hover: none) and (pointer: coarse)",
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false
  };
}

function picker() {
  return (
    <ModelPicker
      effectiveModelId="model-1"
      explicitValue="model-1"
      agentModelId="model-1"
      models={[makeModel()]}
      connections={[makeConnection()]}
      disabled={false}
      onChange={() => undefined}
    />
  );
}

describe("ModelPicker", () => {
  it("focuses search when opened on a desktop pointer", async () => {
    vi.spyOn(window, "matchMedia").mockReturnValue(media(false));
    const user = userEvent.setup();
    render(picker());

    await user.click(screen.getByRole("button", { name: "选择模型" }));
    expect(await screen.findByRole("combobox", { name: "搜索模型" })).toHaveFocus();
  });

  it("does not focus search when opened on a touch layout", async () => {
    vi.spyOn(window, "matchMedia").mockReturnValue(media(true));
    const user = userEvent.setup();
    render(picker());

    await user.click(screen.getByRole("button", { name: "选择模型" }));
    expect(await screen.findByRole("combobox", { name: "搜索模型" })).not.toHaveFocus();
  });

  it("shows the real current and inherited Agent model name without duplicate selection", async () => {
    vi.spyOn(window, "matchMedia").mockReturnValue(media(false));
    const user = userEvent.setup();
    const defaultModel = makeModel({ id: "model-1", displayName: "Claude 3.7 Sonnet", modelKey: "claude-3-7-sonnet" });
    const otherModel = makeModel({ id: "model-2", displayName: "GPT-4o", modelKey: "gpt-4o" });
    const { rerender } = render(
      <ModelPicker
        effectiveModelId={defaultModel.id}
        explicitValue={INHERIT}
        agentModelId={defaultModel.id}
        models={[defaultModel, otherModel]}
        connections={[makeConnection()]}
        disabled={false}
        onChange={() => undefined}
      />
    );

    await user.click(screen.getByRole("button", { name: "选择模型" }));
    const dialog = await screen.findByRole("dialog", { name: "选择模型" });
    expect(dialog.querySelector(".model-picker-current")).toHaveTextContent("当前：Claude 3.7 Sonnet");

    const topOption = dialog.querySelector(".picker-list > .model-option");
    expect(topOption?.querySelector("strong")).toHaveTextContent("Claude 3.7 Sonnet");
    expect(topOption?.querySelector("small")).toHaveTextContent("claude-3-7-sonnet · anthropic-messages");
    expect(topOption?.querySelector(".model-brand-icon")).not.toBeNull();
    const topTrail = topOption?.querySelector(".model-option-trail");
    expect(topTrail?.children[0]).toHaveClass("tag", "model-option-tag");
    expect(topTrail?.children[0]).toHaveTextContent("默认");
    expect(topTrail?.children[0]).toHaveAttribute("title", "跟随 Agent");
    expect(topTrail?.children[1]?.tagName.toLowerCase()).toBe("svg");
    expect(topOption).toHaveAttribute("aria-selected", "true");
    expect(dialog.querySelectorAll('.model-option[aria-selected="true"]')).toHaveLength(1);

    await user.keyboard("{Escape}");

    rerender(
      <ModelPicker
        effectiveModelId={otherModel.id}
        explicitValue={otherModel.id}
        agentModelId={defaultModel.id}
        models={[defaultModel, otherModel]}
        connections={[makeConnection()]}
        disabled={false}
        onChange={() => undefined}
      />
    );

    await user.click(screen.getByRole("button", { name: "选择模型" }));
    const overriddenDialog = await screen.findByRole("dialog", { name: "选择模型" });
    expect(overriddenDialog.querySelector(".model-picker-current")).toHaveTextContent("当前：GPT-4o");
    expect(overriddenDialog.querySelector(".picker-list > .model-option")).toHaveAttribute("aria-selected", "false");
    expect(screen.getByRole("option", { name: /GPT-4o/ })).toHaveAttribute("aria-selected", "true");
    expect(overriddenDialog.querySelectorAll('.model-option[aria-selected="true"]')).toHaveLength(1);
  });

  it("falls back to the generic hint when the Agent has no default or active model", async () => {
    vi.spyOn(window, "matchMedia").mockReturnValue(media(false));
    const user = userEvent.setup();
    render(
      <ModelPicker
        effectiveModelId={null}
        explicitValue={INHERIT}
        agentModelId={null}
        models={[makeModel()]}
        connections={[makeConnection()]}
        disabled={false}
        onChange={() => undefined}
      />
    );

    await user.click(screen.getByRole("button", { name: "选择模型" }));
    const dialog = await screen.findByRole("dialog", { name: "选择模型" });
    expect(dialog.querySelector(".model-picker-current")).toBeNull();
    expect(dialog).toHaveTextContent("无默认模型的 Agent 会记住选择");
    const topOption = dialog.querySelector(".picker-list > .model-option");
    expect(topOption?.querySelector("strong")).toHaveTextContent("跟随 Agent");
    expect(topOption?.querySelector("small")).toHaveTextContent("Agent 未配置模型");
  });
});
