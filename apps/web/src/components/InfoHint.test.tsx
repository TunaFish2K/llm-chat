import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { EnvironmentSettings } from "./EnvironmentSettings";
import { InfoHint } from "./InfoHint";
import { Field, Switch } from "../lib/ui";

describe("InfoHint and host sandbox switch", () => {
  it("reveals description on pointer hover and click/tap without toggling enclosing switch", () => {
    const onChange = vi.fn();
    render(
      <Switch
        label="开启沙箱"
        hint="宿主机沙箱说明文字"
        checked={true}
        onChange={onChange}
      />
    );

    const trigger = screen.getByRole("button", { name: "开启沙箱" });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    // Tapping the text opens the tooltip without toggling the switch
    fireEvent.click(trigger);
    expect(screen.getByRole("tooltip")).toHaveTextContent("宿主机沙箱说明文字");
    expect(onChange).not.toHaveBeenCalled();

    // Tapping again closes it
    fireEvent.click(trigger);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    // Hovering opens it on desktop pointer
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    expect(screen.getByRole("tooltip")).toHaveTextContent("宿主机沙箱说明文字");

    // Clicking the actual switch toggles the value
    fireEvent.click(screen.getByRole("switch", { name: "开启沙箱" }));
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it("renders Field hint via InfoHint while preserving label-input association", () => {
    render(
      <Field label="温度" hint="0 - 2 之间" htmlFor="temp-input">
        <input id="temp-input" />
      </Field>
    );
    expect(screen.getByLabelText("温度")).toBe(document.getElementById("temp-input"));
    expect(screen.queryByText("0 - 2 之间")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("温度"));
    expect(screen.getByRole("tooltip")).toHaveTextContent("0 - 2 之间");
  });

  it("renders host sandbox toggle in EnvironmentSettings and emits sandbox=false when disabled", () => {
    const onChange = vi.fn();
    render(<EnvironmentSettings value={{ type: "host" }} onChange={onChange} />);
    const toggle = screen.getByRole("switch", { name: "开启沙箱" });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith({ type: "host", sandbox: false });
  });

  it("supports standalone InfoHint tooltip", () => {
    render(<InfoHint text="详细描述">字段名</InfoHint>);
    fireEvent.click(screen.getByRole("button", { name: "字段名" }));
    expect(screen.getByRole("tooltip")).toHaveTextContent("详细描述");
  });
});
