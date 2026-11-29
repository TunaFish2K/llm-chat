import { discoverEnabledModels } from "./helpers.mjs";
import { expect, test, type Page } from "./fixtures";
import { reasoningModel, agentInput, api, APP_URL, AUTH_URL, gotoPath, initialPassword, openDrawerIfNeeded, openMessageActions } from "./helpers.mjs";
import { startMockProvider } from "./mock-provider.mjs";

const unique = () => Math.random().toString(36).slice(2, 8);

async function openExecutionSettings(page: Page): Promise<void> {
  const visibleButton = page.locator('button[aria-label="高级执行设置"]:visible');
  if (await visibleButton.count() === 0) {
    await page.getByRole("button", { name: "低频设置" }).click();
  }
  await page.locator('button[aria-label="高级执行设置"]:visible').click();
}

test.describe("认证", () => {
  test("登录、浏览并退出", async ({ page }) => {
    await page.goto(AUTH_URL);
    await expect(page.getByLabel("访问密码")).toBeVisible();

    // Wrong password stays on the form with the server error message
    // (only on one project to respect the login rate limit).
    if (test.info().project.name === "chromium") {
      await page.getByLabel("访问密码").fill("00000000");
      await page.getByRole("button", { name: "登录" }).click();
      await expect(page.getByRole("alert")).toContainText("密码错误");
    }

    await page.getByLabel("访问密码").fill(initialPassword());
    await page.getByRole("button", { name: "登录" }).click();
    await expect(page.locator(".app-frame")).toBeVisible();

    await page.goto(`${AUTH_URL}/settings/security`);
    await page.getByRole("button", { name: "退出登录" }).click();
    await page.getByRole("dialog", { name: "确认退出登录" }).getByRole("button", { name: "退出登录", exact: true }).click();
    await expect(page.getByLabel("访问密码")).toBeVisible();
  });
});

test.describe("应用外壳", () => {
  test("主导航与会话任务视图切换，深链接可直接打开", async ({ page, request }) => {
    const codexRequests: string[] = [];
    page.on("request", (request) => { if (new URL(request.url()).pathname.startsWith("/api/codex/")) codexRequests.push(request.url()); });
    await page.goto(APP_URL);
    await openDrawerIfNeeded(page);
    await expect(page.locator(".sidebar-brand")).toHaveText(/Chat/);
    await expect(page.getByTitle("事件流已连接")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "后台任务" })).toHaveCount(0);

    await gotoPath(page, "/agents");
    await expect(page.getByRole("heading", { name: "Agent", exact: true })).toBeVisible();

    const agents = await api(request, APP_URL, "GET", "/api/agents");
    const conversation = await api(request, APP_URL, "POST", "/api/conversations", {
      agentId: agents[0].id,
      title: `任务归属-${unique()}`
    });
    try {
      await gotoPath(page, `/c/${conversation.id}`);
      await page.getByRole("button", { name: /打开后台任务/ }).click();
      await expect(page).toHaveURL(new RegExp(`/c/${conversation.id}/tasks$`));
      await expect(page.getByText("没有后台任务")).toBeVisible();
      await expect(page.getByRole("region", { name: "Codex 控制面板" })).toHaveCount(0);
      expect(codexRequests).toEqual([]);
    } finally {
      await api(request, APP_URL, "DELETE", `/api/conversations/${conversation.id}`).catch(() => {});
    }

    await gotoPath(page, "/settings/general");
    await expect(page.getByLabel("默认 Agent")).toBeVisible();

    // Direct deep link into the SPA, served by the history fallback.
    await page.goto(`${APP_URL}/settings/memories`);
    await expect(page.getByRole("heading", { name: "长期记忆" })).toBeVisible();
  });

  test("主题切换只在当前浏览器持久化", async ({ page, request }) => {
    await gotoPath(page, "/settings/appearance");
    const before = (await api(request, APP_URL, "GET", "/api/settings")).theme;
    const next = before === "dark" ? "light" : "dark";
    await page.getByLabel("主题").selectOption(next);
    await expect(page.locator("html")).toHaveAttribute("data-theme", next);
    await expect(page.locator("#app-favicon")).toHaveAttribute("href", "/icons/icon-v2.svg");
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute(
      "content", next === "light" ? "#f5f7f5" : "#0d100e"
    );
    await page.reload();
    await expect(page.getByLabel("主题")).toHaveValue(next);
    await expect(page.locator("html")).toHaveAttribute("data-theme", next);
    expect((await api(request, APP_URL, "GET", "/api/settings")).theme).toBe(before);
  });

  test("PWA 在主题脚本和样式未加载时也使用黑色开屏", async ({ page }) => {
    await page.route("**/theme-init.js", route => route.fulfill({ contentType: "text/javascript", body: "" }));
    await page.route("**/assets/*", route => route.fulfill({
      contentType: new URL(route.request().url()).pathname.endsWith(".css") ? "text/css" : "text/javascript", body: ""
    }));
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.goto(APP_URL);
      await expect(page.locator("html")).toHaveCSS("background-color", "rgb(0, 0, 0)");
      await expect(page.locator("body")).toHaveCSS("background-color", "rgb(0, 0, 0)");
      await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#000000");
    }
  });

  test("PWA 在应用脚本加载前恢复系统栏主题", async ({ page }) => {
    // Hold back React to verify the cold-start theme, rather than the later hook update.
    await page.route("**/assets/*.js", (route) => route.fulfill({ contentType: "text/javascript", body: "" }));
    const cases = [
      { system: "light", stored: null, theme: "light", color: "#f5f7f5", amoled: false },
      { system: "dark", stored: null, theme: "dark", color: "#0d100e", amoled: false },
      { system: "dark", stored: '{"theme":"light","amoled":true}', theme: "light", color: "#f5f7f5", amoled: false },
      { system: "light", stored: '{"theme":"dark"}', theme: "dark", color: "#0d100e", amoled: false },
      { system: "light", stored: '{"theme":"dark","amoled":true}', theme: "dark", color: "#000000", amoled: true },
      { system: "light", stored: '{"theme":"system"}', theme: "light", color: "#f5f7f5", amoled: false },
      { system: "light", stored: "invalid json", theme: "light", color: "#f5f7f5", amoled: false }
    ] as const;
    await page.goto(APP_URL);
    for (const entry of cases) {
      await page.emulateMedia({ colorScheme: entry.system });
      await page.evaluate((stored) => {
        if (stored === null) localStorage.removeItem("llm-chat.display.v1");
        else localStorage.setItem("llm-chat.display.v1", stored);
      }, entry.stored);
      await page.reload();
      await expect(page.locator("#root")).toBeEmpty();
      await expect(page.locator("html")).toHaveAttribute("data-theme", entry.theme);
      await expect(page.locator("html")).toHaveAttribute("data-amoled", String(entry.amoled));
      await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute("content", entry.theme);
      await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", entry.color);
    }
  });

  test("桌面收起栏在所有主页面保持可导航和可展开", async ({ page }) => {
    test.skip(test.info().project.name === "mobile-chromium", "移动端使用完整导航抽屉");

    await gotoPath(page, "/settings/appearance");
    await page.getByRole("button", { name: "折叠会话栏" }).click();

    const rail = page.locator(".workspace-sidebar[data-compact]");
    await expect(rail).toBeVisible();
    await expect(rail).toHaveCSS("width", "64px");
    await expect(page.getByRole("navigation", { name: "最近会话" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "设置" })).toHaveAttribute("aria-current", "page");

    for (const theme of [
      { theme: "light", accentColor: null },
      { theme: "dark", accentColor: null },
      { theme: "dark", accentColor: "#018EEE" }
    ]) {
      await page.getByLabel("主题", { exact: true }).selectOption(theme.theme);
      await page.getByRole("button", { name: theme.accentColor ? "蓝色" : "默认橙色", exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme.theme);
      await expect.poll(() => page.locator("html").evaluate((root) => (root as HTMLElement).style.getPropertyValue("--accent")))
        .toBe(theme.accentColor ?? "");
      for (const label of ["聊天", "Agent", "设置"]) {
        const link = rail.getByRole("link", { name: label, exact: true });
        const offset = await link.evaluate((element) => {
          const button = element.getBoundingClientRect();
          const icon = element.querySelector("svg")!.getBoundingClientRect();
          return { x: Math.abs(icon.x + icon.width / 2 - button.x - button.width / 2),
            y: Math.abs(icon.y + icon.height / 2 - button.y - button.height / 2) };
        });
        expect(offset.x).toBeLessThanOrEqual(1);
        expect(offset.y).toBeLessThanOrEqual(1);
      }
      const create = rail.getByRole("button", { name: "新会话", exact: true });
      await page.mouse.move(200, 200);
      const before = await create.boundingBox();
      const background = await create.evaluate((element) => getComputedStyle(element).backgroundColor);
      expect(background).not.toBe("rgba(0, 0, 0, 0)");
      await create.hover();
      await expect(create).toHaveCSS("background-color", background);
      await expect(create).toHaveCSS("opacity", "1");
      await expect(create.locator("svg")).toBeVisible();
      expect(await create.boundingBox()).toEqual(before);
      expect(await create.locator("svg").evaluate((element) => getComputedStyle(element).color)).not.toBe(background);
      await create.focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Shift+Tab");
      await expect(create).toBeFocused();
      await expect(create).toHaveCSS("outline-style", "solid");
    }
    await rail.getByRole("link", { name: "聊天", exact: true }).click();
    await expect(page).toHaveURL(APP_URL + "/");
    await expect(rail.getByRole("link", { name: "聊天", exact: true })).toHaveAttribute("aria-current", "page");
    await rail.getByRole("link", { name: "设置", exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/general$/);
    await rail.getByRole("button", { name: "新会话", exact: true }).click();
    await expect(page).toHaveURL(APP_URL + "/");

    await page.getByRole("link", { name: "Agent", exact: true }).click();
    await expect(page).toHaveURL(/\/agents$/);
    await expect(page.getByRole("heading", { name: "Agent", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "展开会话栏" }).click();
    await expect(page.locator(".workspace-sidebar[data-compact]")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "折叠会话栏" })).toBeVisible();
  });

  test("PWA 资源可访问且 API 不被缓存", async ({ page }) => {
    await page.goto(APP_URL);
    const documentResponse = await page.request.get(APP_URL);
    const html = await documentResponse.text();
    expect(html).toContain('href="/icons/icon-v2.svg"');
    await expect(page.locator("#app-favicon")).toHaveAttribute("href", "/icons/icon-v2.svg");
    const favicon = await page.request.get(`${APP_URL}/icons/icon-v2.svg`);
    expect(favicon.ok()).toBeTruthy();
    expect(favicon.headers()["content-type"]).toContain("image/svg+xml");
    const icon = await favicon.text();
    expect(icon).toMatch(/<rect\b[^>]*fill="#000000"/);
    expect(icon).toMatch(/<path\b[^>]*fill="#FFFFFF"/);
    expect(icon).not.toContain("prefers-color-scheme");
    const scriptPath = html.match(/<script[^>]+src="([^"]*\/assets\/index-[A-Za-z0-9_-]+\.js)"/)?.[1];
    expect(scriptPath).toBeTruthy();
    const script = await page.request.get(`${APP_URL}${scriptPath}`);
    expect(script.ok()).toBeTruthy();
    expect(script.headers()["content-type"]).toMatch(/(?:application|text)\/javascript/);
    const stale = await page.request.get(`${APP_URL}/assets/index-stale-e2e.js`);
    expect(stale.status()).toBe(404);
    expect(stale.headers()["content-type"]).toContain("text/plain");
    expect(await stale.text()).toBe("Asset not found");
    expect(await page.locator("script:not([src])").count()).toBe(0);

    const manifest = await page.request.get(`${APP_URL}/manifest.webmanifest`);
    expect(manifest.ok()).toBeTruthy();
    expect(await manifest.json()).toMatchObject({
      name: "Chat",
      short_name: "Chat",
      theme_color: "#000000",
      background_color: "#000000",
      icons: [
        { src: "/icons/icon-192-v2.png", sizes: "192x192" },
        { src: "/icons/icon-512-v2.png", sizes: "512x512" },
        { src: "/icons/icon-1024-v2.png", sizes: "1024x1024" },
        { src: "/icons/icon-maskable-512-v2.png", sizes: "512x512", purpose: "maskable" }
      ]
    });
    await expect(page).toHaveTitle("Chat");
    const sw = await page.request.get(`${APP_URL}/sw.js`);
    expect(sw.ok()).toBeTruthy();
    // The worker serves the shell listed in app-shell.json instead of an embedded precache.
    const shell = await (await page.request.get(`${APP_URL}/app-shell.json`)).json() as { entries: Array<{ url: string; integrity: string }> };
    expect(shell.entries.map((entry) => entry.url)).toEqual(expect.arrayContaining(["/index.html", "/icons/icon-v2.svg", "/theme-init.js"]));
    expect(shell.entries.every((entry) => entry.integrity.startsWith("sha256-"))).toBe(true);
    expect(shell.entries.map((entry) => entry.url)).not.toContain("/sw.js");
    for (const locale of ["zh-CN", "en-US"]) {
      const localizedManifest = await page.request.get(`${APP_URL}/manifest.${locale}.webmanifest`);
      expect(await localizedManifest.json()).toMatchObject({ theme_color: "#000000", background_color: "#000000" });
    }
    await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute("href", "/icons/apple-touch-icon-180-v2.png");
    expect(await waitForServiceWorkerControl(page)).toBe(true);
    const apiCache = await page.evaluate(async () => {
      const response = await fetch("/api/health");
      const keys = (await Promise.all((await caches.keys()).map(async name =>
        (await (await caches.open(name)).keys()).map(request => new URL(request.url).pathname)
      ))).flat();
      return { status: response.status, cacheControl: response.headers.get("cache-control"), keys };
    });
    expect(apiCache.status).toBe(200);
    expect(apiCache.cacheControl).toBe("no-store");
    expect(apiCache.keys.filter(path => path.startsWith("/api/"))).toEqual([]);
  });

  test("PWA 完整历史关闭时从配置缓存离线启动，外观控件可直接使用", async ({ page, context }) => {
    test.skip(test.info().project.name !== "chromium", "Chromium 负责可靠的离线网络模拟");
    await page.addInitScript(() => localStorage.setItem("llm-chat.offline-enabled", "false"));
    await page.goto(APP_URL);
    expect(await waitForServiceWorkerControl(page)).toBe(true);
    await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem("llm-chat.startup.v1")))).toBe(true);

    await context.setOffline(true);
    try {
      expect(await page.evaluate(async () => {
        try {
          await fetch("/api/bootstrap");
          return true;
        } catch {
          return false;
        }
      })).toBe(false);
      await page.goto(`${APP_URL}/settings/appearance`, { waitUntil: "domcontentloaded" });
      await expect(page.locator("#root")).not.toBeEmpty();
      await expect(page.locator(".boot-screen, .offline-banner, .boot-refresh-notice")).toHaveCount(0);
      const theme = page.getByLabel("主题", { exact: true });
      await expect(theme).toBeEnabled();
      await theme.selectOption("dark");
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    } finally {
      await context.setOffline(false);
    }
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByLabel("主题", { exact: true })).toHaveValue("dark");
  });
});

async function waitForServiceWorkerControl(page) {
  return page.evaluate(async () => {
    if (!("serviceWorker" in navigator)) return false;
    await navigator.serviceWorker.ready;
    if (navigator.serviceWorker.controller) return true;
    return new Promise((resolve) => {
      const timeout = window.setTimeout(() => resolve(false), 10_000);
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        window.clearTimeout(timeout);
        resolve(Boolean(navigator.serviceWorker.controller));
      }, { once: true });
    });
  });
}

test.describe("会话与流式生成", () => {
  test("配置连接与模型后完成一次流式对话", async ({ page, request }) => {
    const provider = await startMockProvider();
    let agentId = null;
    try {
      // Dedicated connection, discovered model and agent: no shared state mutated.
      const connection = await api(request, APP_URL, "POST", "/api/connections", {
        name: `e2e-${unique()}`,
        protocol: "openai-chat",
        baseUrl: provider.baseUrl,
        secretHeaders: {}
      });
      const discovery = await discoverEnabledModels(request, APP_URL, connection.id);
      expect(discovery.discovered).toBe(1);
      const model = discovery.created[0];
      // trim 上下文策略要求模型声明上下文窗口。
      await api(request, APP_URL, "PATCH", `/api/models/${model.id}`, { contextWindow: 128000 });
      const agent = await api(request, APP_URL, "POST", "/api/agents", agentInput(`流式-${unique()}`, model.id));
      agentId = agent.id;

      await page.goto(APP_URL);
      // Pick the dedicated agent in the composer.
      await page.getByLabel("选择 Agent", { exact: true }).click();
      await page.getByRole("option", { name: agent.name, exact: true }).click();
      await expect(page.getByLabel("选择 Agent", { exact: true })).toHaveAttribute("title", agent.name);
      await page.getByLabel("输入消息").fill("你好，测试一下");
      await page.getByRole("button", { name: "发送", exact: true }).click();

      // Streaming reply, usage and final status render in the assistant message.
      await expect(page.getByText("你好，这是 E2E 流式回复。")).toBeVisible();
      await openMessageActions(page, page.locator('.msg[data-role="assistant"]').last());
      await expect(page.getByText("↑ 11").filter({ visible: true })).toBeVisible();
      await page.getByRole("button", { name: "查看生成用量" }).click();
      const usageInspector = page.getByRole("complementary", { name: "检查器" });
      await expect(usageInspector).toContainText("18 tokens");
      await usageInspector.getByRole("button", { name: "关闭检查器" }).click();
      await expect(page.locator(".process-disclosure > summary").filter({ hasText: "推理过程" }).first()).toBeVisible();
      expect(provider.requests.at(-1)?.model).toBe("e2e-chat");

      // The conversation lives at a real path; opening it directly works.
      await expect(page).toHaveURL(/\/c\/[0-9a-f-]+/);
      const conversationUrl = page.url();
      if (test.info().project.name === "mobile-chromium") {
        await expect(page.locator(".mobile-appbar")).toHaveCount(0);
        await expect(page.locator(".conversation-header")).toHaveCount(1);
        expect(await page.locator(".composer-tool-scroll").evaluate((element) => ({
          fits: element.scrollWidth <= element.clientWidth,
          overflow: getComputedStyle(element).overflowX
        }))).toEqual({ fits: true, overflow: "auto" });
        await page.getByRole("button", { name: "选择模型" }).click();
        const modelSearch = page.getByRole("combobox", { name: "搜索模型" });
        await expect(modelSearch).toBeVisible();
        expect(await modelSearch.evaluate((element) => element === document.activeElement)).toBe(false);
        await page.getByRole("button", { name: "关闭模型选择" }).click();
        await page.getByRole("button", { name: "打开导航" }).click();
        await expect(page.locator('.drawer-scrim[aria-label="关闭导航"]')).toBeVisible();
        await expect(page.locator(".workspace-sidebar").getByRole("button", { name: "关闭导航" })).toHaveCount(1);
        await page.locator('.drawer-scrim[aria-label="关闭导航"]').click({ position: { x: 380, y: 500 } });
        await page.getByRole("button", { name: "打开导航" }).click();
        const drawer = page.locator(".drawer-panel");
        await drawer.click({ trial: true, position: { x: 20, y: 20 } });
        const box = await drawer.boundingBox();
        if (!box) throw new Error("导航抽屉没有尺寸");
        const touch = await page.context().newCDPSession(page);
        const startX = box.x + box.width * 0.8, endX = box.x + 8, y = box.y + box.height * 0.55;
        await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: startX, y }] });
        for (let step = 1; step <= 5; step++) {
          await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: startX + (endX - startX) * step / 5, y }] });
        }
        await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await expect(drawer).toHaveCount(0);
      }
      await page.goto(`${APP_URL}/`);
      await page.goto(conversationUrl);
      await expect(page.getByText("你好，这是 E2E 流式回复。")).toBeVisible();

      // Retry produces a second generation version that can be switched.
      await openMessageActions(page, page.locator('.msg[data-role="assistant"]').last());
      await page.locator('.msg[data-role="assistant"]').last().getByRole("button", { name: "重试", exact: true }).click();
      await openMessageActions(page, page.locator('.msg[data-role="assistant"]').last());
      await expect(page.getByText("2 / 2").filter({ visible: true })).toBeVisible({ timeout: 15_000 });
      await page.getByRole("button", { name: "上一版本" }).click();
      await expect(page.getByText("1 / 2").filter({ visible: true })).toBeVisible();

      // The Harness-style trajectory and inspector are projections of the
      // persisted generation, not a second execution runtime.
      await page.getByRole("button", { name: "打开运行轨迹" }).click();
      await expect(page).toHaveURL(/\/trajectory$/);
      await expect(page.getByText("第 1 轮")).toBeVisible();
      await page.getByRole("button", { name: /生成 v1/ }).click();
      const inspector = page.getByRole("complementary", { name: "检查器" });
      await expect(inspector).toContainText("生成 v1");
      await expect(inspector).toContainText("有效设置");
      if (await inspector.getByRole("button", { name: "关闭检查器" }).isVisible()) {
        await inspector.getByRole("button", { name: "关闭检查器" }).click();
      }
      await page.getByRole("button", { name: "关闭运行轨迹" }).click();

      // Long titles remain inside the single conversation bar.
      await openDrawerIfNeeded(page);
      const item = page.locator(".conversation-row").first();
      await item.hover();
      await item.getByRole("button", { name: /会话操作/ }).click();
      await page.getByRole("button", { name: /重命名/ }).click();
      const title = `长标题-${"标题".repeat(88)}-${unique()}`;
      await page.getByRole("textbox", { name: "会话标题" }).fill(title);
      await page.getByRole("button", { name: "保存" }).click();
      await openDrawerIfNeeded(page);
      await expect(page.locator(".conversation-row").first()).toContainText(title);
      if (test.info().project.name === "mobile-chromium") {
        await page.locator('.drawer-scrim[aria-label="关闭导航"]').click({ position: { x: 380, y: 500 } });
      }
      await expect(page.locator(".conversation-title")).toHaveAttribute("title", title);
      expect(await page.locator(".conversation-header").evaluate((header) => {
        const titleButton = header.querySelector<HTMLElement>(".conversation-title")!;
        const titleText = titleButton.querySelector<HTMLElement>("strong")!;
        const headerBox = header.getBoundingClientRect();
        const titleBox = titleButton.getBoundingClientRect();
        return {
          inside: titleBox.left >= headerBox.left && titleBox.right <= headerBox.right,
          truncated: titleText.scrollWidth > titleText.clientWidth,
          overflow: getComputedStyle(titleText).textOverflow
        };
      })).toEqual({ inside: true, truncated: true, overflow: "ellipsis" });

      // A fork stays inside the conversation family and is switched at its source message.
      const originalUrl = page.url();
      const userMessage = page.locator('.msg[data-role="user"]', { hasText: "你好，测试一下" });
      await openMessageActions(page, userMessage);
      await page.getByRole("button", { name: "编辑并分叉" }).click();
      await page.getByLabel("修改后的消息").fill("你好，这是分支");
      await page.getByRole("button", { name: "创建分支并生成" }).click();
      await expect(page).not.toHaveURL(originalUrl);
      await openMessageActions(page, page.locator('.msg[data-role="user"]').last());
      await expect(page.getByLabel("对话分支切换").filter({ visible: true })).toContainText("2 / 2");
      await page.keyboard.press("Escape");

      await openDrawerIfNeeded(page);
      await expect(page.locator(".conversation-row", { hasText: title })).toHaveCount(1);
      await expect(page.locator(".conversation-row", { hasText: "· 分支" })).toHaveCount(0);
      if (test.info().project.name === "mobile-chromium") {
        await page.locator('.drawer-scrim[aria-label="关闭导航"]').click({ position: { x: 380, y: 500 } });
      }
      await openMessageActions(page, page.locator('.msg[data-role="user"]').last());
      await page.getByRole("button", { name: "上一分支" }).click();
      await expect(page).toHaveURL(originalUrl);
      await openMessageActions(page, page.locator('.msg[data-role="user"]').last());
      await expect(page.getByLabel("对话分支切换").filter({ visible: true })).toContainText("1 / 2");
      await page.keyboard.press("Escape");

      // Deleting the visible family root also deletes its hidden branches.
      await openDrawerIfNeeded(page);
      const renamed = page.locator(".conversation-row", { hasText: title });
      await renamed.hover();
      await renamed.getByRole("button", { name: /会话操作/ }).click();
      await page.getByRole("button", { name: /删除 长标题/ }).click();
      await page.locator(".modal").getByRole("button", { name: "删除", exact: true }).click();
      await openDrawerIfNeeded(page);
      await expect(page.locator(".conversation-row", { hasText: title })).toHaveCount(0);
    } finally {
      if (agentId) await api(request, APP_URL, "DELETE", `/api/agents/${agentId}`).catch(() => {});
      await provider.close();
    }
  });

  test("会话执行覆盖完整编辑", async ({ page, request }) => {
    const model = await reasoningModel(request);
    const agent = await api(request, APP_URL, "POST", "/api/agents", agentInput(`覆盖-${unique()}`, model.id));
    try {
      const conversation = await api(request, APP_URL, "POST", "/api/conversations", {
        agentId: agent.id,
        title: `覆盖会话-${unique()}`
      });
      await gotoPath(page, `/c/${conversation.id}`);
      await openExecutionSettings(page);
      const modal = page.locator(".modal");
      await expect(modal).toBeVisible();

      await modal.getByLabel("上下文策略").selectOption("full");
      await modal.getByLabel("推理档位").selectOption("effort:high");
      await modal.getByLabel("温度").fill("0.7");
      await modal.getByLabel("最大输出 token").fill("2048");
      await modal.getByLabel("覆盖停止序列").check();
      await modal.getByLabel("停止序列（每行一个）").fill("STOP");
      await modal.getByLabel("推理摘要").selectOption("detailed");
      await modal.getByLabel("Thinking 预算（token）").fill("2048");

      // Per-tool override: pick the first catalog row and disable it.
      const firstToolRow = modal.locator(".tool-override-row").first();
      const toolSelect = firstToolRow.getByRole("combobox");
      await toolSelect.selectOption("off");
      const toolName = (await firstToolRow.locator("code").textContent())?.trim();

      await modal.getByRole("button", { name: "保存", exact: true }).click();
      await expect
        .poll(async () => (await api(request, APP_URL, "GET", `/api/conversations/${conversation.id}`)).executionOverrides)
        .toMatchObject({
          contextPolicy: "full",
          reasoningSelection: { mode: "effort", value: "high" },
          generation: {
            common: { temperature: 0.7, maxOutputTokens: 2048, stopSequences: ["STOP"] },
            protocol: { reasoningSummary: "detailed", thinkingBudgetTokens: 2048 }
          }
        });
      const saved = (await api(request, APP_URL, "GET", `/api/conversations/${conversation.id}`)).executionOverrides;
      expect(saved.tools?.[toolName]).toBe(false);
      // modelId untouched: key must be absent, not null.
      expect(Object.hasOwn(saved, "modelId")).toBe(false);

      // Explicitly selecting no model and an empty stop list must remain
      // distinct from inheriting the Agent values.
      await openExecutionSettings(page);
      const explicitModal = page.locator(".modal");
      await explicitModal.getByLabel("会话模型覆盖").selectOption("__none__");
      await explicitModal.getByLabel("停止序列（每行一个）").fill("");
      await explicitModal.getByRole("button", { name: "保存", exact: true }).click();
      await expect.poll(async () => (await api(request, APP_URL, "GET", `/api/conversations/${conversation.id}`)).executionOverrides)
        .toMatchObject({ modelId: null, generation: { common: { stopSequences: [] } } });

      // Clearing removes every override field.
      await openExecutionSettings(page);
      await page.getByRole("button", { name: "清除覆盖" }).click();
      await page.locator(".modal").getByRole("button", { name: "保存", exact: true }).click();
      await expect
        .poll(async () => (await api(request, APP_URL, "GET", `/api/conversations/${conversation.id}`)).executionOverrides)
        .toEqual({});

      await api(request, APP_URL, "DELETE", `/api/conversations/${conversation.id}`);
    } finally {
      await api(request, APP_URL, "DELETE", `/api/agents/${agent.id}`).catch(() => {});
    }
  });

  test("未配置模型的 Agent 发送消息会收到明确错误", async ({ page, request }) => {
    // Dedicated agent with no model: default agent state stays untouched.
    const agent = await api(request, APP_URL, "POST", "/api/agents", agentInput(`无模型-${unique()}`));
    try {
      await page.goto(APP_URL);
      await page.getByLabel("选择 Agent", { exact: true }).click();
      await page.getByRole("option", { name: agent.name, exact: true }).click();
      await expect(page.getByLabel("选择 Agent", { exact: true })).toHaveAttribute("title", agent.name);
      await expect(page.getByLabel("输入消息")).toHaveAttribute("placeholder", "请先选择模型");
      await page.getByLabel("输入消息").fill("没有模型会怎样");
      await expect(page.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
    } finally {
      await api(request, APP_URL, "DELETE", `/api/agents/${agent.id}`).catch(() => {});
    }
  });
});

test.describe("Agent 管理", () => {
  test("全局搜索配置保留密钥和推荐顺序，Agent 只管理权限", async ({ page, request }) => {
    const project = test.info().project.name;
    test.skip(!["chromium", "mobile-chromium"].includes(project), "Chromium 覆盖 Agent 搜索配置");
    const agent = await api(request, APP_URL, "POST", "/api/agents", agentInput(`搜索配置-${unique()}`));
    try {
      await gotoPath(page, `/agents/${agent.id}`);
      await page.getByRole("tab", { name: "工具" }).click();
      await expect(page.getByLabel("搜索服务", { exact: true })).toHaveCount(0);
      await gotoPath(page, "/settings/search");
      const tavily = page.locator(".service-list li").filter({ hasText: "Tavily" });
      await tavily.getByRole("switch").check();
      await tavily.locator('input[type="password"]').fill("tvly-e2e-secret");
      await page.getByRole("button", { name: "保存配置" }).click();
      await expect(page.getByText("已配置。留空不修改", { exact: false })).toBeVisible();
      if (await tavily.getByRole("button", { name: "上移 tavily", exact: true }).isEnabled()) {
        await tavily.getByRole("button", { name: "上移 tavily", exact: true }).click();
      }
      await expect.poll(async () => (await api(request, APP_URL, "GET", "/api/tools/services")).searchEngines[0].id).toBe("tavily");
      await page.reload();
      await expect(page.locator(".service-list li").first()).toContainText("Tavily");
      const saved = await api(request, APP_URL, "GET", "/api/tools/services");
      expect(saved.searchEngines[0]).toMatchObject({ enabled: true, hasApiKey: true, available: true });
      expect(JSON.stringify(saved)).not.toContain("tvly-e2e-secret");
      const catalog = await api(request, APP_URL, "GET", `/api/tools/catalog?agentId=${agent.id}`);
      expect(catalog.find((item) => item.name === "search_web")).toMatchObject({ available: true });
    } finally {
      await api(request, APP_URL, "DELETE", `/api/agents/${agent.id}`).catch(() => {});
    }
  });

  test("长表格保持在消息区域内并使用横向滚动", async ({ page, request }) => {
    const project = test.info().project.name;
    test.skip(!["chromium", "mobile-chromium"].includes(project), "Chromium 覆盖表格布局");
    const provider = await startMockProvider({
      responseText: `| 项目 | 详情 |\n| --- | --- |\n| A | ${"long-value-".repeat(30)} |\n\n表格后面的内容。`
    });
    let agentId = null;
    try {
      const connection = await api(request, APP_URL, "POST", "/api/connections", {
        name: `table-${unique()}`, protocol: "openai-chat", baseUrl: provider.baseUrl, secretHeaders: {}
      });
      const discovery = await discoverEnabledModels(request, APP_URL, connection.id);
      const model = discovery.created[0];
      await api(request, APP_URL, "PATCH", `/api/models/${model.id}`, { contextWindow: 128000 });
      const agent = await api(request, APP_URL, "POST", "/api/agents", agentInput(`表格-${unique()}`, model.id));
      agentId = agent.id;

      await page.goto(APP_URL);
      await page.getByLabel("选择 Agent", { exact: true }).click();
      await page.getByRole("option", { name: agent.name, exact: true }).click();
      await page.getByLabel("输入消息").fill("输出表格");
      await page.getByRole("button", { name: "发送", exact: true }).click();
      const table = page.locator(".markdown table").last();
      await expect(table).toBeVisible();
      await expect(page.locator('.stream[data-busy="true"]')).toHaveCount(0);
      const metrics = await table.evaluate((element) => {
        const wrapper = element.closest('[data-streamdown="table-wrapper"]');
        const scroller = element.parentElement;
        const markdown = element.closest(".markdown");
        const blocks = markdown ? [...markdown.children].map((child) => child.getBoundingClientRect()) : [];
        return {
          overflowX: scroller ? getComputedStyle(scroller).overflowX : "",
          pageFits: document.documentElement.scrollWidth <= window.innerWidth + 1,
          blocksDoNotOverlap: blocks.every((rect, index) => index === 0 || rect.top >= blocks[index - 1]!.bottom - 1)
        };
      });
      expect(metrics).toEqual({ overflowX: "auto", pageFits: true, blocksDoNotOverlap: true });
      const actions = page.getByRole("group", { name: "表格操作" });
      expect(await actions.evaluate((element) => {
        const rects = [...element.querySelectorAll("button")].map((button) => button.getBoundingClientRect());
        const header = element.closest(".markdown-table-header")!;
        const table = header.nextElementSibling!.getBoundingClientRect();
        return rects.length === 3 && rects.every((rect) => Math.abs(rect.top - rects[0]!.top) < 1 && rect.bottom <= table.top + 1);
      })).toBe(true);
      await actions.getByRole("button", { name: "下载", exact: true }).click();
      const download = page.waitForEvent("download");
      await page.getByRole("button", { name: "CSV", exact: true }).click();
      expect((await download).suggestedFilename()).toBe("table.csv");
      await actions.getByRole("button", { name: "放大", exact: true }).click();
      await expect(page.getByRole("dialog").locator("table")).toBeVisible();
      await expect(page.getByRole("group", { name: "表格操作" })).toHaveCount(1);
    } finally {
      if (agentId) await api(request, APP_URL, "DELETE", `/api/agents/${agentId}`).catch(() => {});
      await provider.close();
    }
  });

  test("角色扮演预设和全屏长文本编辑在宽窄视口可用", async ({ page, request }) => {
    const agent = await api(request, APP_URL, "POST", "/api/agents", agentInput(`角色预设-${unique()}`));
    try {
      await gotoPath(page, `/agents/${agent.id}`);
      await page.getByRole("tab", { name: "角色扮演" }).click();
      await page.getByRole("switch", { name: "启用角色扮演" }).check();
      await page.getByRole("button", { name: "展开编辑主提示 内容" }).click();
      const dialog = page.getByRole("dialog", { name: "主提示 内容" });
      await expect(dialog).toBeVisible();
      await dialog.getByRole("textbox").fill("{{original}}\n保持角色一致。");
      await dialog.getByRole("textbox").press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");

      const personas = page.getByRole("heading", { name: "人物身份" }).locator("xpath=ancestor::section[1]");
      await personas.getByRole("button", { name: "新增", exact: true }).click();
      await personas.locator("details").first().locator("summary").click();
      await personas.getByRole("textbox", { name: /人物名称/ }).fill("旅行者");

      const lorebooks = page.getByRole("heading", { name: "附加世界书" }).locator("xpath=ancestor::section[1]");
      await lorebooks.getByRole("button", { name: "新增", exact: true }).click();
      await lorebooks.locator("details").first().locator("summary").click();
      await lorebooks.getByRole("button", { name: "新增条目" }).click();

      const quick = page.getByRole("heading", { name: "快捷回复与受限脚本" }).locator("xpath=ancestor::section[1]");
      await quick.getByRole("button", { name: "新增组" }).click();
      await quick.locator("details.roleplay-resource").first().locator("summary").click();
      await quick.getByRole("button", { name: "新增快捷回复" }).click();
      await page.getByRole("button", { name: "保存修改" }).click();
      await expect(page.getByRole("button", { name: "已保存" })).toBeVisible();
      const stored = await api(request, APP_URL, "GET", `/api/agents/${agent.id}`);
      expect(stored.roleplay.enabled).toBe(true);
      expect(stored.roleplay.presets[0].blocks.find((block: { kind: string }) => block.kind === "main").content)
        .toContain("保持角色一致");
      expect(stored.roleplay.personas[0].name).toBe("旅行者");
      expect(stored.roleplay.lorebooks).toHaveLength(1);
      expect(stored.roleplay.quickReplySets[0].replies).toHaveLength(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    } finally {
      await api(request, APP_URL, "DELETE", `/api/agents/${agent.id}`).catch(() => {});
    }
  });

  test("角色会话设置只在启用角色扮演的 Agent 中出现", async ({ page, request }) => {
    const project = test.info().project.name;
    test.skip(!["chromium", "mobile-chromium"].includes(project), "Chromium 覆盖会话设置断点");
    const created = await api(request, APP_URL, "POST", "/api/agents", agentInput(`角色会话-${unique()}`));
    const full = await api(request, APP_URL, "GET", `/api/agents/${created.id}`);
    const personaId = crypto.randomUUID();
    await api(request, APP_URL, "PATCH", `/api/agents/${created.id}`, {
      roleplay: {
        ...full.roleplay,
        enabled: true,
        personas: [{ id: personaId, name: "旅人", description: "来自远方", avatarAssetId: null }],
        defaultPersonaId: personaId
      }
    });
    const conversation = await api(request, APP_URL, "POST", "/api/conversations", { agentId: created.id });
    try {
      await gotoPath(page, `/c/${conversation.id}`);
      await page.getByRole("button", { name: "会话操作", exact: true }).click();
      await page.getByRole("button", { name: "角色会话设置" }).click();
      const dialog = page.getByRole("dialog", { name: "角色会话设置" });
      await expect(dialog).toBeVisible();
      await dialog.getByLabel("人物身份").selectOption(personaId);
      await dialog.getByRole("button", { name: "保存" }).click();
      await expect(dialog).toHaveCount(0);
      expect((await api(request, APP_URL, "GET", `/api/conversations/${conversation.id}/roleplay-state`)).personaId).toBe(personaId);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    } finally {
      await api(request, APP_URL, "DELETE", `/api/conversations/${conversation.id}`).catch(() => {});
      await api(request, APP_URL, "DELETE", `/api/agents/${created.id}`).catch(() => {});
    }
  });

  test("创建、编辑并删除 Agent", async ({ page }) => {
    const name = `小猫助手-${unique()}`;
    await gotoPath(page, "/agents");
    await page.getByRole("button", { name: "新建 Agent" }).click();
    await page.getByLabel("名称").fill(name);
    await page.getByRole("button", { name: "创建" }).click();

    // Editor opens on the card tab; rename and save.
    await expect(page.getByRole("heading", { name })).toBeVisible();
    const renamed = `${name}-v2`;
    await page.getByLabel("名称", { exact: true }).fill(renamed);
    await page.getByRole("button", { name: "保存修改" }).click();
    await expect(page.getByRole("heading", { name: renamed })).toBeVisible();

    // Tool policy controls remain directly operable in desktop and compact layouts.
    await page.getByRole("tab", { name: "工具" }).click();
    await expect(page.getByRole("group", { name: /审批策略/ }).first()).toBeVisible();

    // Back to list and delete.
    await page.getByRole("button", { name: "返回列表" }).click();
    const row = page.locator(".list-row", { hasText: renamed });
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "删除" }).click();
    await expect(page.getByText("必须重新选择 Agent")).toBeVisible();
    await page.locator(".modal").getByRole("button", { name: "删除", exact: true }).click();
    await expect(page.locator(".list-row", { hasText: renamed })).toHaveCount(0);
  });

  test("导入角色卡 JSON", async ({ page }) => {
    const card = {
      spec: "chara_card_v2",
      spec_version: "2.0",
      data: { name: `导入角色-${unique()}`, description: "从 JSON 导入", first_mes: "你好呀" }
    };
    await gotoPath(page, "/agents");
    await page.getByLabel("选择角色卡文件").setInputFiles({
      name: "card.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(card))
    });
    await expect(page.getByRole("heading", { name: card.data.name })).toBeVisible();
  });
});

test.describe("设置分区", () => {
  test("管理列表在宽窄视口中保持操作区对齐", async ({ page, request }) => {
    const project = test.info().project.name;
    test.skip(!["chromium", "mobile-chromium"].includes(project), "Chromium 覆盖布局断点");

    const connection = await api(request, APP_URL, "POST", "/api/connections", {
      name: `布局测试连接-${unique()}`,
      protocol: "openai-chat",
      baseUrl: "http://127.0.0.1:9/v1",
      secretHeaders: {}
    });

    await api(request, APP_URL, "POST", "/api/models", {
      connectionId: connection.id, modelKey: "layout-model", displayName: "Layout model", contextWindow: 4096, maxOutputTokens: 128,
      capabilities: { tools: true }, defaultSettings: { common: { maxOutputTokens: 128, stopSequences: [] }, protocol: {} }, enabled: true
    });

    const assertActionLayout = async (selector: string, stacked: boolean) => {
      const report = await page.locator(selector).evaluateAll((groups) => groups.map((group) => {
        const groupRect = group.getBoundingClientRect();
        const container = group.parentElement;
        const content = container?.querySelector(":scope > .list-row-content, :scope > .list-row-title");
        const contentRect = content?.getBoundingClientRect();
        return {
          right: groupRect.right,
          width: groupRect.width,
          contentBottom: contentRect?.bottom ?? null,
          top: groupRect.top,
          buttons: [...group.querySelectorAll("button, a.btn")].map((button) => ({
            height: button.getBoundingClientRect().height,
            whiteSpace: getComputedStyle(button).whiteSpace
          }))
        };
      }));

      expect(report.length).toBeGreaterThan(0);
      for (const group of report) {
        expect(group.right).toBeLessThanOrEqual(await page.evaluate(() => window.innerWidth));
        expect(group.width).toBeGreaterThan(0);
        for (const button of group.buttons) {
          expect(button.height).toBeLessThanOrEqual(32);
          expect(button.whiteSpace).toBe("nowrap");
        }
        if (stacked && group.contentBottom !== null) {
          expect(group.top).toBeGreaterThanOrEqual(group.contentBottom);
        }
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
        await page.evaluate(() => window.innerWidth)
      );
    };

    try {
      const widths = project === "mobile-chromium" ? [390] : [1728, 1440, 1024, 768, 390];
      for (const width of widths) {
        await page.setViewportSize({ width, height: 1000 });
        await gotoPath(page, "/settings/skills");
        await expect(page.locator(".list-row-actions").first()).toBeVisible();
        await assertActionLayout(".list-row .list-row-actions", width <= 900);
      }

      await page.setViewportSize({ width: 390, height: 1000 });
      await gotoPath(page, "/agents");
      await expect(page.locator(".list-row-actions").first()).toBeVisible();
      await assertActionLayout(".list-row .list-row-actions", true);
      if (project === "mobile-chromium") {
        await expect(page.locator(".mobile-appbar strong")).toHaveText("Agent");
        await expect(page.locator(".page-header h2")).toBeHidden();
        const agentName = (await page.locator(".agent-name-button").first().innerText()).trim();
        await page.locator(".agent-name-button").first().click();
        await expect(page.locator(".mobile-appbar strong")).toHaveText(agentName);
        await expect(page.locator(".page-header h2")).toBeHidden();
      }

      await page.setViewportSize({ width: project === "mobile-chromium" ? 390 : 768, height: 1000 });
      await gotoPath(page, "/settings/connections");
      await expect(page.locator(".management-card-header .list-row-actions").first()).toBeVisible();
      await assertActionLayout(".management-card-header .list-row-actions", true);
      if (project === "mobile-chromium") {
        await page.locator(".connection-toggle").first().click();
        const modelTable = page.locator(".connection-model-table").first();
        await expect(modelTable).toBeVisible();
        expect(await modelTable.evaluate((element) => element.getBoundingClientRect().right)).toBeLessThanOrEqual(390);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
      }
    } finally {
      await api(request, APP_URL, "DELETE", `/api/connections/${connection.id}`).catch(() => {});
    }
  });

  test("工具目录与工具设置", async ({ page }) => {
    await gotoPath(page, "/settings/tools");
    await expect(page.getByRole("heading", { name: "工具目录" })).toBeVisible();
    await expect(page.locator(".table tbody tr").first()).toBeVisible();
    await expect(page.locator(".tool-catalog-table tbody tr").filter({ hasText: /codex_/ })).toHaveCount(0);
    await expect(page.getByText("工作区：")).toBeVisible();

    const skillTool = page.getByRole("button", { name: "查看工具 加载 Skill 的完整信息" });
    await expect(skillTool).toBeVisible();
    expect(await skillTool.evaluate((element) => element.getBoundingClientRect().height)).toBeLessThanOrEqual(86);
    await skillTool.click();
    const toolDialog = page.getByRole("dialog", { name: "工具详情 · 加载 Skill" });
    await expect(toolDialog).toContainText("use_skill");
    await expect(toolDialog).toContainText("按需加载服务端 Skills 目录中的专用说明");
    await expect(toolDialog).not.toContainText("coding-supervisor");
    await toolDialog.getByRole("button", { name: "关闭对话框" }).click();
    await expect(skillTool).toBeFocused();

    await page.getByRole("button", { name: "查看完整工作区路径" }).click();
    await expect(page.getByRole("dialog", { name: "工作区路径" })).toContainText("workspace");
    await page.getByRole("button", { name: "关闭对话框" }).click();

    const skillToolRow = page.locator(".tool-catalog-table tbody tr").filter({ hasText: "use_skill" });
    await expect(skillToolRow.getByRole("switch")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
      await page.evaluate(() => window.innerWidth)
    );
  });

  test("Skill 摘要可打开完整详情", async ({ page }) => {
    await gotoPath(page, "/settings/skills");
    const summary = page.locator(".skill-summary-trigger").first();
    await expect(summary).toBeVisible();
    await expect(summary.locator(".skill-description-summary")).toHaveCSS("-webkit-line-clamp", "2");
    await summary.click();
    const dialog = page.getByRole("dialog", { name: /Skill 详情/ });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "描述" })).toBeVisible();
    await dialog.getByRole("button", { name: "关闭对话框" }).click();
    await expect(summary).toBeFocused();
  });

  test("记忆列表为只读", async ({ page }) => {
    await gotoPath(page, "/settings/memories");
    await expect(page.getByRole("heading", { name: "长期记忆" })).toBeVisible();
  });

  test("MCP 服务表单校验并支持中文与符号名称", async ({ page }) => {
    await gotoPath(page, "/settings/mcp");
    await page.getByRole("button", { name: "添加服务" }).click();
    const dialog = page.getByRole("dialog", { name: "添加 MCP 服务" });
    await dialog.getByLabel("名称").fill("Obsidian仓库(Readonly)");
    await dialog.getByLabel("URL").fill("not-a-url");
    await dialog.getByRole("button", { name: "保存" }).click();
    await expect(dialog.getByRole("alert")).toContainText("http://");
    await expect(dialog.getByLabel("URL")).toHaveAttribute("aria-invalid", "true");

    await dialog.getByLabel("URL").fill("http://127.0.0.1:18530/api/mcp");
    await dialog.getByRole("button", { name: "保存" }).click();
    await expect(dialog).toBeHidden();
    const row = page.locator(".list-row", { hasText: "Obsidian仓库(Readonly)" });
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "删除" }).click();
    await page.getByRole("dialog", { name: /删除 MCP 服务/ }).getByRole("button", { name: "删除" }).click();
    await expect(row).toBeHidden();
  });
});
