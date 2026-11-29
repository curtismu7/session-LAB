import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import Canvas from "./Canvas.jsx";
import { AdminPanel, AppCard, CookiePanel, ImpactLog, Sources } from "./panels.jsx";
import { act, getInfo, getLab, getStory, setMode } from "./api.js";
import TopMenu, { applyFontSize } from "./top-menu/TopMenu.jsx";
import TalkTrackDialog from "./talk-track/TalkTrackDialog.jsx";
import talkMd from "../../docs/talk-track.md?raw";
import { edgesForEvent } from "./eventEdges.js";
import { SPEEDS, initial, reduce, speedMs } from "./stepper.js";
import ShelfLink from "./components/ShelfLink.jsx";
import VerifyMark from "./components/VerifyMark.jsx";
import ModeModal from "./mode-modal/ModeModal.jsx";

// Real-or-mock modal (shared mode-modal): it replaces the simulation banner. The lab is always Mock (the server refuses Real), so the mode is fixed;
// the old banner's hosted wording ("HOSTED SIMULATION ... this server", SESSIONLAB_HOSTED=1) is its own line and its own storage key. The modal shows nothing
// (mode null) until /api/info has answered, and stays off if it fails. The one-line claim-label above the page (always shown) keeps the labels-not-facts claim; it switches to the hosted wording once /api/info says so.
export const MODE_LINES = {
  local: "Simulated: a mock PingOne and DaVinci session. No tenant, no real credentials, nothing leaves this machine.",
  hosted: "Hosted simulation: a mock PingOne and DaVinci session. No tenant, no real credentials, nothing leaves this server.",
};
const APP_KEY = { portal: "portalApp", banking: "sensitiveApp", widget: "embeddedApp" };
const THEME_KEY = "sess.theme";
const THEMES = [["auto", "Auto"], ["light", "Light"], ["dark", "Dark"]];
function initialTheme() {
  try { const t = localStorage.getItem(THEME_KEY); if (t === "light" || t === "dark") return t; } catch { /* storage blocked */ }
  return "auto";
}

export default function App() {
  const [info, setInfo] = useState({ hosted: false, source: "mock", realAvailable: false, realReason: undefined });
  const [infoKnown, setInfoKnown] = useState(false); // the modal waits for a good /api/info answer (and stays off if it fails) so a hosted build never sees the local line
  const [talkOpen, setTalkOpen] = useState(false);
  const talkSteps = (() => {
    const steps = []; let n = 0;
    for (const line of talkMd.split("\n")) {
      const m = line.match(/^\d+\.\s+(?:"(.+?)"|\*\*(.+?)\.\*\*\s*(.*))$/);
      if (m) { n += 1; steps.push({ id: `s${n}`, title: (m[1] || m[2]).slice(0, 60), say: m[1] || m[3] }); }
    }
    return steps.length ? steps : [{ id: "s1", title: "Talk track", say: talkMd.slice(0, 600) }];
  })();
  const [theme, setTheme] = useState(initialTheme);
  const [fontStep, setFontStep] = useState(() => { try { const f = localStorage.getItem("sess.font"); return ["S","M","L"].includes(f) ? f : "M"; } catch { return "M"; } });

  // Rule 19: the Mock/Real toggle. This lab is mock only (the server refuses Real with 409 and a reason), so the
  // switch reloads the data after a mock switch and shows the server's reason as Real's disabled tooltip.
  const selectMode = useCallback(async (source) => {
    const r = await setMode(source);
    if (r.status >= 400) { setMsg({ kind: "error", text: r.body?.message || `Could not switch to ${source}.` }); return; }
    if (r.body) setInfo((i) => ({ ...i, ...r.body }));
    getLab().then((x) => setLab(x.body));
  }, []);

  useEffect(() => { if (theme === "auto") delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = theme; }, [theme]);
  useEffect(() => { applyFontSize(fontStep); try { localStorage.setItem("sess.font", fontStep); } catch {} }, [fontStep]);

  const pickTheme = (next) => {
    try { if (next === "auto") localStorage.removeItem(THEME_KEY); else localStorage.setItem(THEME_KEY, next); } catch { /* not remembered */ }
    setTheme(next);
  };
  const [vertical, setVertical] = useState("airline");
  const [story, setStory] = useState(null);
  const [lab, setLab] = useState(null);
  const [persona, setPersona] = useState("alex");
  const [msg, setMsg] = useState(null);
  const [present, setPresent] = useState(() => new URLSearchParams(location.search).get("present") === "1");
  const [positions, setPositions] = useState({});
  const [fitKey, setFitKey] = useState(0);
  const total = story?.diagram.steps.length || 0;
  const [st, dispatch] = useReducer(reduce, total, initial);
  const lastRef = useRef(null);

  useEffect(() => { getInfo().then((r) => { if (r.status === 200 && r.body) { setInfo(r.body); setInfoKnown(true); } }, () => { /* /api/info failed: the modal stays off, so a hosted build is never shown the local line */ }); getLab().then((r) => setLab(r.body)); }, []);
  useEffect(() => { getStory(vertical).then((r) => setStory(r.body)); }, [vertical]);
  useEffect(() => { dispatch({ type: "total", total }); }, [total]);
  useEffect(() => {
    if (st.step < 0 || st.paused) return undefined;
    const id = setTimeout(() => dispatch({ type: "tick" }), speedMs(st.speed));
    return () => clearTimeout(id);
  }, [st.step, st.paused, st.speed]);
  useEffect(() => { document.documentElement.dataset.present = present ? "1" : "0"; }, [present]);

  const run = useCallback(async (action, body) => {
    const r = await act(action, body);
    if (r.body?.lab) setLab(r.body.lab);
    setMsg(r.body?.result && r.body.result.ok === false ? { kind: "error", text: `${action}: ${r.body.result.error}${r.body.result.reason ? ` (${r.body.result.reason})` : ""}` } : null);
    if (r.status >= 500 || !r.body) setMsg({ kind: "error", text: "The lab did not answer." });
    dispatch({ type: "stop" }); // a real action takes the diagram back from the walkthrough
  }, []);
  const reset = useCallback(async () => { await run("reset"); setPositions({}); setFitKey((k) => k + 1); setMsg({ kind: "ok", text: "Reset: session, cookie, tokens, policies, clock and box positions are back to the start." }); }, [run]);

  useEffect(() => {
    const onKey = (e) => {
      if (!present || /INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
      if (e.key === "ArrowRight") dispatch(st.step < 0 ? { type: "simulate", total } : { type: "next" });
      else if (e.key === "ArrowLeft") dispatch({ type: "prev" });
      else if (e.key === "Escape") setPresent(false);
    };
    window.addEventListener("keydown", onKey); return () => window.removeEventListener("keydown", onKey);
  }, [present, st.step, total]);

  const lastEvent = lab?.events.at(-1);
  const steps = story?.diagram.steps || [];
  const hotEdges = useMemo(() => (st.step >= 0 ? steps[st.step]?.edges || [] : edgesForEvent(lastEvent)), [st.step, steps, lastEvent]);
  const onMove = useCallback((id, pos) => setPositions((p) => ({ ...p, [id]: pos })), []);
  if (!lab || !story) return <p className="page">Loading…</p>;
  const step = st.step >= 0 ? steps[st.step] : null;
  const widgetToken = lab.widgetSessionToken?.value;
  const nameOf = (a) => story.cast[APP_KEY[a.id]];

  return (
    <>
      <header className="shell-bar">
        <span className="shell-brand">
          <span className="shell-logo" aria-hidden="true">SL</span>
          <h1>PingOne + DaVinci Session Lab</h1>
          <span className="shell-badge" data-state="mock" data-testid="mode-badge">Mock</span>
        </span>
        <nav className="shell-nav" aria-label="Pages">
          <a href="#main" aria-current="page">Session lab</a>
        </nav>
        <TopMenu
          mode={{ value: info.source === "real" ? "real" : "mock", onChange: selectMode, realAvailable: info.realAvailable === true, realHint: info.realAvailable !== true ? info.realReason : undefined }}
          vertical={{ value: vertical, onChange: setVertical, options: story ? story.verticals.map((v) => v.id) : ["airline"] }}
          theme={{ value: theme, onChange: pickTheme }}
          fontSize={{ value: fontStep, onChange: setFontStep }}
          present={{ active: present, onToggle: () => setPresent((p) => !p), label: "Presenter mode" }}
          talkTrack={{ active: talkOpen, onToggle: () => setTalkOpen((v) => !v) }}
          help={{ href: "https://github.com/curtismu7/session-LAB#readme" }}
          postman={{ repo: "curtismu7/session-LAB", slug: "session-lab" }}
          version={info?.version || null}
          onReset={reset}
        >
          <ShelfLink />
          <VerifyMark id="session-lab" />
        </TopMenu>
      </header>
      <main className="page" id="main" tabIndex={-1}>
        <p className="muted small" role="note" data-testid="claim-label">{infoKnown && info.hosted ? "Hosted simulation" : "Simulation"}: cookie and token names are labels, not product facts.</p>
        {msg && <p className={`msg msg--${msg.kind}`} role="status" data-testid="msg">{msg.text}</p>}
        <p className="lede">{story.diagram.lede}</p>
        <div className="bar" role="toolbar" aria-label="Walkthrough controls">
          <button className="primary" onClick={() => dispatch({ type: "simulate", total })}>Simulate</button>
          <button onClick={() => dispatch({ type: st.paused ? "resume" : "pause" })} disabled={st.step < 0}>{st.paused ? "Resume" : "Pause"}</button>
          <button onClick={() => dispatch({ type: "prev" })} disabled={st.step < 0}>Prev</button>
          <button onClick={() => dispatch({ type: "next" })} disabled={st.step < 0}>Next</button>
          <button onClick={() => { dispatch({ type: "stop" }); setPositions({}); setFitKey((k) => k + 1); }}>Reset diagram</button>
          <label>Speed <select value={st.speed} onChange={(e) => dispatch({ type: "speed", speed: e.target.value })} aria-label="Speed">{SPEEDS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></label>
        </div>
        <p className="caption" aria-live="polite" data-testid="caption">
          {step ? `${st.step + 1}/${total} ${step.title}` : lastEvent ? `Last action lit these arrows: ${lastEvent.kind}` : "Press Simulate for the walkthrough, or use the controls below and watch the arrows."}
        </p>
        <Canvas diagram={story.diagram} hotEdges={hotEdges} positions={positions} onMove={onMove} fitKey={fitKey} />
        {step && <div className="step step--active" data-testid="step"><h4>{step.title}</h4><p>{step.what}</p>{step.why && <p className="muted">Why: {step.why}</p>}</div>}
        <div className="cols">
          <div>
            <CookiePanel lab={lab} onSignIn={(methods) => run("sign-in", { persona, methods })} persona={persona} setPersona={setPersona} />
            <section className="panel" aria-labelledby="h-apps">
              <h3 id="h-apps"><span className="step-num" aria-hidden="true">1</span>Apps and the tokens they hold</h3>
              <div className="cards">{lab.apps.map((a) => <AppCard key={a.id} app={a} name={nameOf(a)} run={run} widgetHasToken={widgetToken} persona={persona} />)}</div>
            </section>
          </div>
          <div>
            <AdminPanel lab={lab} run={run} />
            <ImpactLog events={lab.events} />
            <Sources />
            <section className="panel" aria-labelledby="h-talk">
              <h3 id="h-talk"><span className="step-num" aria-hidden="true">2</span>Talk track</h3>
              <ol>{steps.map((s, i) => <li key={s.title}><button className="link" onClick={() => dispatch({ type: "goto", step: i })}>{s.title}</button>: {s.what}</li>)}</ol>
            </section>
          </div>
        </div>
      <TalkTrackDialog isOpen={talkOpen} onClose={() => setTalkOpen(false)} talk={talkSteps} />

      </main>
      {/* mode is fixed "mock": the server refuses Real (409) so info.source is never "real" today; the badge and TopMenu read info.source */}
      <ModeModal mode={infoKnown ? "mock" : null} lines={{ mock: info.hosted ? MODE_LINES.hosted : MODE_LINES.local }} suppress={!infoKnown} storageKey={info.hosted ? "sess-mode-hosted" : "sess-mode"} />
    </>
  );
}
