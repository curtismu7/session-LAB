import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent, within, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App, { MODE_LINES } from "./App.jsx";
import { setJsonView } from "./components/JsonPane.jsx";
import { toFlow } from "./Canvas.jsx";
import { edgesForEvent } from "./eventEdges.js";
import { SPEEDS, initial, reduce } from "./stepper.js";
import { createLab } from "../../server/src/engine.js";
import { fill } from "../../server/src/story.js";
import { VERTICALS, verticalFrom } from "../../server/src/verticals.js";
import fs from "node:fs";
import path from "node:path";

// Same as the server's buildStory, but the diagram file is read from the repo root (vitest's import.meta.url is not a file URL).
const RAW = fs.readFileSync(path.resolve(process.cwd(), "../server/diagrams/session-lab-flow.json"), "utf8");
function buildStory(vertical) {
  const v = verticalFrom(vertical);
  return { vertical: v, verticals: Object.entries(VERTICALS).map(([id, x]) => ({ id, label: x.label })), cast: VERTICALS[v].cast, diagram: JSON.parse(fill(RAW, VERTICALS[v].cast)) };
}

// The real engine and story behind a fake fetch, so the UI is tested against real snapshots.
let lab;
const calls = [];
beforeEach(() => {
  setJsonView("form"); // the Form | JSON choice is shared module state
  lab = createLab({ workspace: "t" }); calls.length = 0;
  globalThis.fetch = vi.fn(async (url, init = {}) => {
    const u = String(url); calls.push([u, init.method || "GET"]);
    const ok = (body, status = 200) => ({ status, json: async () => body });
    if (u.startsWith("/api/info")) return ok({ mode: "mock", simulated: true, hosted: false, source: "mock", realAvailable: false, realReason: "Real is not available: this lab is a mock PingOne and DaVinci session with no tenant and no outbound network. A live side is not implemented." });
    if (u === "/api/mode" && init.method === "POST") {
      const b = JSON.parse(init.body || "{}");
      if (!["mock", "real"].includes(b.source) || Object.keys(b).length !== 1) return ok({ error: "bad_request", message: 'body must be exactly {source: "mock" or "real"}' }, 400);
      if (b.source === "real") return ok({ error: "real_not_available", message: "Real is not available: this lab is a mock PingOne and DaVinci session with no tenant and no outbound network. A live side is not implemented." }, 409);
      return ok({ source: "mock", realAvailable: false });
    }
    if (u.startsWith("/api/story")) return ok(buildStory(new URL(u, "http://x").searchParams.get("vertical")));
    if (u === "/api/lab") return ok(lab.snapshot());
    const action = u.replace("/api/lab/", ""); const b = JSON.parse(init.body || "{}");
    const r = action === "sign-in" ? lab.signIn(b) : action === "reset" ? (lab.reset(), { ok: true }) : action === "authorize" ? lab.authorize(b.app) : { ok: true };
    return ok({ result: { ...r, tokens: undefined }, lab: lab.snapshot() }, 200);
  });
});

describe("pure parts", () => {
  it("every arrow an event lights exists in the diagram", () => {
    const n = buildStory("airline").diagram.edges.length;
    const kinds = ["session.created", "authorize.sso", "authorize.step_up_required", "widget.sso", "api.200", "session.deleted", "config.idle_timeout"];
    for (const k of kinds) for (const i of edgesForEvent({ kind: k })) expect(i).toBeLessThan(n);
    expect(edgesForEvent({ kind: "unknown" })).toEqual([]);
    expect(edgesForEvent(undefined)).toEqual([]);
  });
  it("toFlow highlights the boxes on hot arrows and honours dragged positions", () => {
    const d = buildStory("bank").diagram;
    const { nodes, edges } = toFlow(d, [0], { browser: { x: 5, y: 6 } });
    expect(edges[0].animated).toBe(true); expect(edges[1].animated).toBe(false);
    expect(nodes.find((x) => x.id === "browser").position).toEqual({ x: 5, y: 6 });
    expect(nodes.find((x) => x.id === "idp").data.hot).toBe(true);
    expect(nodes.find((x) => x.id === "api").data.hot).toBe(false);
  });
  it("the stepper has simulate, pause, resume, prev, next, reset and three speeds", () => {
    let s = initial(6);
    s = reduce(s, { type: "simulate" }); expect(s.step).toBe(0);
    s = reduce(s, { type: "next" }); expect(s.step).toBe(1);
    s = reduce(s, { type: "pause" }); expect(s.paused).toBe(true);
    s = reduce(s, { type: "stop" }); expect(s.step).toBe(-1);
    expect(SPEEDS.map((x) => x.id)).toEqual(["slow", "normal", "fast"]);
  });
});

describe("App", () => {
  it("opens on the MOCK modal (no banner), and shows the diagram boxes and no cookie before sign-in", async () => {
    render(<App />);
    const modal = await screen.findByTestId("mode-modal");
    expect(modal).toHaveAttribute("data-mode", "mock");
    expect(modal).toHaveTextContent(/^MOCKSimulated: a mock PingOne and DaVinci session\. No tenant, no real credentials, nothing leaves this machine\./);
    expect(screen.queryByTestId("claim-label")).toBeNull(); // modal only: no persistent claim line on the page
    expect(screen.queryByTestId("banner")).toBeNull(); expect(document.querySelector("main > .banner, .banner")).toBeNull();
    expect(screen.getByTestId("mode-badge")).toHaveTextContent("Mock");
    expect(screen.getByTestId("mode-badge")).toHaveAttribute("data-state", "mock");
    expect(screen.getByTestId("node-idp")).toBeInTheDocument();
    expect(screen.getByTestId("cookie-none")).toBeInTheDocument();
    expect(screen.getByTestId("docookie")).toHaveTextContent('document.cookie = ""');
  });
  it("Got it closes the modal and it does not come back after a reload in the same session", async () => {
    const { unmount } = render(<App />); const user = userEvent.setup();
    await user.click(await screen.findByTestId("mode-modal-ok"));
    expect(screen.queryByTestId("mode-modal")).toBeNull();
    expect(screen.queryByTestId("claim-label")).toBeNull(); // modal only: nothing persistent after Got it
    expect(screen.getByTestId("mode-badge")).toHaveTextContent("Mock");
    unmount(); render(<App />);
    await screen.findByTestId("node-idp");
    expect(screen.queryByTestId("mode-modal")).toBeNull();
  });
  it("a hosted build gets its own line (HOSTED, this server) and stays off until /api/info has answered, so the local line never flashes", async () => {
    const base = globalThis.fetch;
    let release; const gate = new Promise((r) => { release = r; });
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url).startsWith("/api/info")) { await gate; return { status: 200, json: async () => ({ mode: "mock", simulated: true, hosted: true, source: "mock", realAvailable: false }) }; }
      return base(url, init);
    });
    render(<App />);
    await screen.findByTestId("node-idp"); // the lab and the story are loaded; /api/info is still held
    expect(screen.queryByTestId("mode-modal")).toBeNull();
    release();
    const modal = await screen.findByTestId("mode-modal");
    expect(modal).toHaveAttribute("data-mode", "mock");
    expect(modal.textContent).toContain(MODE_LINES.hosted);
    expect(modal).toHaveTextContent(/Hosted simulation: .*nothing leaves this server/);
    expect(modal).not.toHaveTextContent(/this machine/);
    expect(screen.queryByTestId("claim-label")).toBeNull(); // the hosted wording lives in the modal line only
  });
  it("when /api/info fails the modal stays off (the lab cannot tell a hosted build from a local one) and nothing persistent claims anything on the page", async () => {
    const base = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url, init) => (String(url).startsWith("/api/info") ? { status: 500, json: async () => { throw new Error("no body"); } } : base(url, init)));
    render(<App />);
    await screen.findByTestId("node-idp");
    await new Promise((r) => setTimeout(r, 200));
    expect(screen.queryByTestId("mode-modal")).toBeNull();
    expect(screen.queryByTestId("claim-label")).toBeNull();
  });
  it("sign in then open an app: the cookie shows, the app is signed in and the log records it", async () => {
    render(<App />); const user = userEvent.setup();
    await user.click(await screen.findByText("Sign in (password only)"));
    await waitFor(() => expect(screen.getByTestId("cookie")).toHaveTextContent("mock-ST"));
    expect(screen.getByTestId("cookie-status")).toHaveTextContent("recognised");
    await user.click(within(screen.getByTestId("app-portal")).getByText("Open app (SSO)"));
    await waitFor(() => expect(screen.getByTestId("outcome-portal")).toHaveTextContent("signed in"));
    expect(screen.getByTestId("log")).toHaveTextContent("authorize.sso");
    expect(screen.getByTestId("caption")).toHaveTextContent("authorize.sso");
  });
  it("switching vertical renames the apps; Reset posts to the API and clears the cookie", async () => {
    render(<App />); const user = userEvent.setup();
    await screen.findByText("Miles portal", { selector: "h4" });
    await user.selectOptions(screen.getByLabelText("Vertical"), "bank");
    await screen.findByText("Online banking", { selector: "h4" });
    await user.click(screen.getByText("Sign in (password only)"));
    await screen.findByTestId("cookie");
    await user.click(screen.getByText("Reset"));
    await waitFor(() => expect(screen.getByTestId("cookie-none")).toBeInTheDocument());
    expect(calls.some(([u, m]) => u === "/api/lab/reset" && m === "POST")).toBe(true);
    expect(screen.getByTestId("msg")).toHaveTextContent(/box positions/);
  });
  it("the Mock/Real toggle is in the header: Real's disabled reason shows, and a mock switch reloads the lab", async () => {
    render(<App />); const user = userEvent.setup();
    await screen.findByTestId("mode-mock");
    // The locked state (this lab is mock-only): Real is aria-disabled with the server's reason, and clicking it fires nothing.
    const realButton = screen.getByTestId("mode-real");
    expect(realButton).toHaveAttribute("aria-disabled", "true");
    expect(realButton.getAttribute("title")).toContain("Real is not available");
    const postsBefore = calls.filter(([u, m]) => u === "/api/mode" && m === "POST").length;
    await user.click(realButton);
    expect(calls.filter(([u, m]) => u === "/api/mode" && m === "POST").length).toBe(postsBefore);
    // A real switch: the server reports real (a fresh /api/info), then the viewer switches to Mock and the lab data reloads.
    globalThis.fetch = vi.fn(async (url, init = {}) => {
      const u = String(url); calls.push([u, init.method || "GET"]);
      const ok = (body, status = 200) => ({ status, json: async () => body });
      if (u.startsWith("/api/info")) return ok({ mode: "mock", simulated: true, hosted: false, source: "real", realAvailable: true });
      if (u === "/api/mode" && init.method === "POST") return ok({ source: "mock", realAvailable: false });
      if (u.startsWith("/api/story")) return ok(buildStory(new URL(u, "http://x").searchParams.get("vertical")));
      if (u === "/api/lab") return ok(lab.snapshot());
      return ok({ ok: true });
    });
    cleanup();
    render(<App />);
    await waitFor(() => expect(screen.getByTestId("mode-real")).toHaveAttribute("aria-pressed", "true"));
    await user.click(screen.getByTestId("mode-mock"));
    await waitFor(() => expect(calls.some(([u, m]) => u === "/api/mode" && m === "POST")).toBe(true));
    await waitFor(() => expect(calls.filter(([u]) => u === "/api/lab").length).toBeGreaterThan(1));
  });
  it("Simulate shows a step and the presenter toggle brings no banner back", async () => {
    render(<App />); const user = userEvent.setup();
    await user.click(await screen.findByText("Simulate"));
    expect(screen.getByTestId("step")).toHaveTextContent("Sign in once");
    await user.click(screen.getByTestId("presenter"));
    expect(document.documentElement.dataset.present).toBe("1");
    expect(screen.queryByTestId("banner")).toBeNull();
    expect(screen.getByTestId("mode-badge")).toBeVisible();
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("step")).toHaveTextContent("A second app");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.documentElement.dataset.present).toBe("0");
  });
});

describe("JSON panes (Rule 24: shared JsonPane, Form | JSON, full view)", () => {
  it("the session record, the decoded access token and an event each get a Form | JSON toggle and show the exact JSON", async () => {
    render(<App />); const user = userEvent.setup();
    await user.click(await screen.findByText("Sign in (password only)"));
    await screen.findByTestId("session");
    await user.click(within(screen.getByTestId("app-portal")).getByText("Open app (SSO)"));
    await waitFor(() => expect(screen.getByTestId("outcome-portal")).toHaveTextContent("signed in"));

    // Form is the default view: labelled fields, no JSON punctuation, and the two toggle buttons read Form and JSON.
    const rec = screen.getByTestId("session-record");
    expect(within(rec).getByRole("button", { name: "Form" })).toHaveAttribute("aria-pressed", "true");
    expect(within(rec).getByRole("button", { name: "JSON" })).toHaveAttribute("aria-pressed", "false");
    expect(within(rec).getByTestId("session-json")).toHaveTextContent("idleTimeoutInMinutes");

    // JSON view (one choice for the whole page): the exact text, on every pane.
    await user.click(within(rec).getByRole("button", { name: "JSON" }));
    expect(screen.getByTestId("session-json").tagName).toBe("PRE");
    expect(screen.getByTestId("session-json")).toHaveTextContent('"idleTimeoutInMinutes": 43200');
    expect(screen.getByTestId("session-json")).toHaveTextContent('"withAuthenticator"');
    expect(screen.getByTestId("session-json")).toHaveTextContent('"pwd"');
    expect(screen.getByTestId("claims-portal")).toHaveTextContent('"aud": "portal"');
    expect(screen.getByTestId("claims-portal")).toHaveTextContent('"exp"');
    const ev = screen.getByTestId("log").querySelector("pre");
    expect(ev).toHaveTextContent('"kind": "authorize.sso"');
    expect(ev).toHaveTextContent('"traceparent"');
  });
});

describe("shared UI standard", () => {
  it("imports standalone-ui.css before app.css", () => {
    const main = fs.readFileSync(path.resolve(__dirname, "main.jsx"), "utf8");
    expect(main.indexOf('import "./standalone-ui.css"')).toBeGreaterThan(-1);
    expect(main.indexOf('import "./standalone-ui.css"')).toBeLessThan(main.indexOf('import "./app.css"'));
  });
});
