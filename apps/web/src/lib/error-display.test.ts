import { afterEach, describe, expect, it } from "vitest";
import { displayError, errorDisplayMessage, extractValidationDetails } from "./error-display";
import { ApiRequestError } from "./http-client";
import { setLocalePreference } from "./i18n";

afterEach(() => {
  setLocalePreference("zh-CN");
});

describe("validation error details display", () => {
  it("extracts root, nested property, and item errors without duplicates", () => {
    const summary = extractValidationDetails({
      errors: ["顶部错误"],
      properties: {
        name: { errors: ["名称只能包含英文字母和数字", "名称只能包含英文字母和数字"] },
        url: { errors: ["请输入有效的 HTTP/HTTPS 地址"] },
        headers: {
          items: [{ errors: ["请求头过长"] }]
        }
      }
    });

    expect(summary.messages).toEqual(["顶部错误", "名称只能包含英文字母和数字", "请输入有效的 HTTP/HTTPS 地址", "请求头过长"]);
    expect(summary.fields).toEqual({
      name: ["名称只能包含英文字母和数字"],
      url: ["请输入有效的 HTTP/HTTPS 地址"],
      headers: ["请求头过长"]
    });
  });

  it("appends validation details to ApiRequestError messages in both zh-CN and en-US", () => {
    const error = new ApiRequestError(
      400,
      "validation_error",
      "请求参数无效",
      { errors: [], properties: { name: { errors: ["名称只能包含英文字母和数字"] } } },
      { key: "error.validation" }
    );

    setLocalePreference("zh-CN");
    expect(error.message).toBe("请求参数无效：名称只能包含英文字母和数字");
    expect(displayError(error)).toBe("请求参数无效：名称只能包含英文字母和数字");
    expect(errorDisplayMessage(error)).toEqual({ message: "请求参数无效：名称只能包含英文字母和数字" });

    setLocalePreference("en-US");
    expect(error.message).toBe("Invalid request parameters: 名称只能包含英文字母和数字");
    expect(displayError(error)).toBe("Invalid request parameters: 名称只能包含英文字母和数字");
  });

  it("preserves normal error rendering when details has no validation messages", () => {
    setLocalePreference("zh-CN");
    const plain = new ApiRequestError(400, "bad", "自定义错误", { id: 1 });
    expect(plain.message).toBe("自定义错误");
    expect(displayError(plain)).toBe("自定义错误");
  });
});
