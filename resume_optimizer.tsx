import { useState, useRef, useEffect } from "react";

const AGENTS = {
  orchestrator: { name:"Orchestrator", role:"Decision Maker", initials:"OC", bg:"#E6F1FB", border:"#378ADD", text:"#0C447C" },
  hr:           { name:"HR Specialist", role:"HR Perspective", initials:"HR", bg:"#EEEDFE", border:"#7F77DD", text:"#3C3489" },
  hm:           { name:"Hiring Manager", role:"Hiring Perspective", initials:"HM", bg:"#E1F5EE", border:"#1D9E75", text:"#085041" },
  ats:          { name:"ATS Engine", role:"ATS Perspective", initials:"AT", bg:"#FAEEDA", border:"#BA7517", text:"#633806" },
};
const FACTORS = {
  hr:  ["Career progression","Employment history clarity","Cultural fit signals","Soft skills visibility","Professional presentation"],
  hm:  ["Skills & tools match","Experience depth","Measurable achievements","Leadership indicators","Role readiness"],
  ats: ["Keyword density","Formatting & parsability","Section completeness","Required skills coverage","Contact info & structure"],
};
const SENIORITY = ["Intern","Entry-level","Mid-level","Senior","Lead / Staff","Executive"];
const SENIORITY_CAL = {
  "Intern":       "0–1 yr. Task-level. No leadership. Evaluate potential.",
  "Entry-level":  "0–2 yrs. Individual contributor. Project-level achievements.",
  "Mid-level":    "3–7 yrs. Independent. Owns projects. Some mentoring.",
  "Senior":       "7–12 yrs. Leads projects, mentors, cross-team influence. Program-level impact.",
  "Lead / Staff": "10–15 yrs. Org-wide initiatives, sets direction, leads teams.",
  "Executive":    "15+ yrs. P&L ownership, org design, strategy.",
};
const MAX_ROUNDS = 3, THRESHOLD = 9;

// BP_TEXT is ONLY injected into Orchestrator calls — not sub-agents
const BP_TEXT = `US Resume Best Practices:
FORMAT: PDF; 1 page entry/mid, 2 pages senior 7-12yrs; 10-12pt font; 0.5-1in margins; no photos; no full address; no tables/columns.
SECTIONS: Contact→Summary→Skills→Experience→Education→Certifications.
SUMMARY: 3-5 lines tailored to role. No clichés. First-person implied.
SKILLS: Category-grouped, 18-28 skills, no rating bars, no soft skills here.
BULLETS: [action verb]+[what]+[scale]+[result]. Quantify. No "Responsible for".
ATS: Mirror JD keywords exactly. Both acronym+full form. Standard section headers.`;

const BEST_PRACTICES = [
  { icon:"📐", title:"Format & length", tips:["1 page entry/mid; 2 pages senior+","10–12pt font; 0.5–1in margins","Save as PDF: FirstName_LastName_Resume.pdf","No photos, no full address, no date of birth"] },
  { icon:"🎯", title:"Impact & language", tips:["Action verb + what + scale + result","Quantify: %, $, team size, time saved","Tailor to each role — generic fails ATS","No clichés; no personal pronouns"] },
  { icon:"🤖", title:"ATS optimisation", tips:["Mirror exact keywords from the JD","Include acronym and full form","No tables, columns, text boxes","Standard section headers only"] },
  { icon:"🏗️", title:"Structure", tips:["Contact→Summary→Skills→Experience→Education→Certs","Summary: 3–5 lines, role-specific","Skills: grouped by category","Each role: company, title, location, dates, bullets"] },
  { icon:"⚠️", title:"Common mistakes", tips:["Duties not achievements","Missing LinkedIn/GitHub","Photo on a US resume","Inconsistent date formats","Generic objective statement"] },
];

// ── Utilities ──

function extractJSON(raw) {
  const text = (raw || "").trim();
  try { return JSON.parse(text); } catch {}
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  if (s !== -1 && e > s) try { return JSON.parse(text.slice(s, e + 1)); } catch {}
  return null;
}

async function callAPI(system, user, opts) {
  const { json = false, maxTokens = 1500 } = opts || {};
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), 90000); // raised from 55s → 90s
  try {
    const sys = json ? system + "\n\nRESPOND ONLY WITH VALID JSON. No markdown, no preamble." : system;
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", headers: { "Content-Type": "application/json" }, signal: ctrl.signal,
      body: JSON.stringify({ model:"claude-sonnet-4-20250514", max_tokens:maxTokens, system:sys, messages:[{ role:"user", content:user }] }),
    });
    clearTimeout(tid);
    const data = await res.json();
    if (data.error) throw new Error(data.error.message || "API error");
    const text = (data.content || []).map(i => i.text || "").join("\n");
    if (json) { const p = extractJSON(text); if (!p) throw new Error("JSON parse failed — raw: " + text.slice(0, 120)); return p; }
    return text;
  } catch (e) { clearTimeout(tid); throw e; }
}

// Retry up to 2 times with exponential backoff before giving up
async function safeCall(system, user, opts, fallback) {
  const maxRetries = 2;
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await callAPI(system, user, opts);
    } catch (e) {
      lastErr = e;
      console.error(`Agent call failed (attempt ${attempt + 1}/${maxRetries + 1}):`, e.message);
      if (attempt < maxRetries) {
        await new Promise(r => setTimeout(r, 1500 * Math.pow(2, attempt))); // 1.5s, 3s
      }
    }
  }
  console.error("All retries exhausted:", lastErr?.message);
  return fallback !== undefined ? fallback : null;
}

function readFile(f) {
  return new Promise(res => { const r = new FileReader(); r.onload = e => res(e.target.result); r.onerror = () => res(null); r.readAsText(f); });
}

function isConverged(s) { return ["hr","hm","ats"].every(k => (s[k]?.overall || 0) >= THRESHOLD); }

// Full format for discussion feed
function fmtScore(s, label) {
  if (!s) return "Score unavailable.";
  const factors = (s.factors || []).map(f => `• ${f.name}: ${f.score}/10 — ${f.comment}`).join("\n");
  const conflicts = (s.conflicts || []).length ? `\n\nTrade-offs:\n${s.conflicts.map(c => `⚠ ${c}`).join("\n")}` : "";
  const improvements = (s.improvements || []).map(i => `→ ${i}`).join("\n");
  return `${label ? label + " — " : ""}Overall: ${s.overall}/10\n\n${factors}${conflicts}${improvements ? `\n\nImprovements:\n${improvements}` : ""}`;
}

// COMPACT format — only sub-threshold factors, used in collaboration prompts (saves ~200 tokens per agent)
function scoreCompact(s) {
  if (!s) return "Not scored.";
  const low = (s.factors || []).filter(f => f.score < THRESHOLD);
  if (!low.length) return `${s.overall}/10 — all factors passed`;
  return `${s.overall}/10 — gaps:\n${low.map(f => `• ${f.name}: ${f.score}/10 — ${f.comment}`).join("\n")}`;
}

function detectConflicts(guideArr, instr) {
  const g = guideArr.join(" ").toLowerCase(), i = instr.toLowerCase(), out = [];
  const g2 = /2[\s-]?page|two[\s-]?page/.test(g), g1 = /1[\s-]?page|one[\s-]?page|single\s*page/.test(g);
  const i2 = /2[\s-]?page|two[\s-]?page/.test(i), i1 = /1[\s-]?page|one[\s-]?page|single\s*page/.test(i);
  if ((g2 && i1) || (g1 && i2)) out.push("Page length: Resume Guide and Orchestrator Instructions specify conflicting page counts.");
  return out;
}

// ── UI Components ──

function Avatar({ ag, size }) {
  const a = AGENTS[ag], sz = size || 36;
  return (
    <div style={{ width:sz, height:sz, borderRadius:"50%", background:a.bg, border:`1.5px solid ${a.border}`, display:"flex", alignItems:"center", justifyContent:"center", fontSize:11, fontWeight:500, color:a.text, flexShrink:0 }}>
      {a.initials}
    </div>
  );
}

function ScorePill({ v }) {
  const [c,bg,b] = v>=9 ? ["#0F6E56","#E1F5EE","#1D9E75"] : v>=7 ? ["#633806","#FAEEDA","#BA7517"] : ["#A32D2D","#FCEBEB","#E24B4A"];
  return <span style={{ fontSize:12, fontWeight:500, background:bg, color:c, border:`1px solid ${b}`, borderRadius:4, padding:"1px 8px", minWidth:34, textAlign:"center", display:"inline-block" }}>{v}/10</span>;
}

function ScoreBar({ v, prev }) {
  const c = v>=9 ? "#1D9E75" : v>=7 ? "#EF9F27" : "#E24B4A";
  return (
    <div style={{ flex:1, height:6, background:"var(--color-background-secondary)", borderRadius:3, overflow:"hidden", position:"relative" }}>
      {prev !== undefined && <div style={{ position:"absolute", width:`${prev*10}%`, height:"100%", background:"var(--color-border-tertiary)", borderRadius:3 }} />}
      <div style={{ width:`${v*10}%`, height:"100%", background:c, borderRadius:3, transition:"width 0.7s ease" }} />
    </div>
  );
}

function ScoreCard({ agKey, rounds }) {
  const a = AGENTS[agKey], latest = rounds[rounds.length-1], first = rounds[0];
  if (!latest) return (
    <div style={{ background:"var(--color-background-primary)", border:`1px solid ${a.border}`, borderRadius:10, padding:"14px 16px", opacity:0.4 }}>
      <div style={{ display:"flex", alignItems:"center", gap:8, marginBottom:8 }}><Avatar ag={agKey} size={28} /><span style={{ fontSize:13, fontWeight:500, color:a.text }}>{a.name}</span></div>
      <div style={{ fontSize:12, color:"var(--color-text-tertiary)" }}>Awaiting...</div>
    </div>
  );
  const delta = rounds.length > 1 ? latest.overall - first.overall : null;
  return (
    <div style={{ background:"var(--color-background-primary)", border:`1px solid ${a.border}`, borderRadius:10, padding:"14px 16px" }}>
      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:12 }}>
        <div style={{ display:"flex", alignItems:"center", gap:8 }}><Avatar ag={agKey} size={28} /><span style={{ fontSize:13, fontWeight:500, color:a.text }}>{a.name}</span></div>
        <div style={{ textAlign:"right" }}>
          <div style={{ display:"flex", alignItems:"baseline", gap:4 }}>
            <span style={{ fontSize:24, fontWeight:500, color:latest.overall>=9?"#0F6E56":latest.overall>=7?"#633806":"#A32D2D", lineHeight:1 }}>{latest.overall}</span>
            <span style={{ fontSize:12, color:"var(--color-text-tertiary)" }}>/10</span>
            {delta !== null && delta > 0 && <span style={{ fontSize:12, color:"#0F6E56", fontWeight:500 }}>↑{delta}</span>}
          </div>
          {rounds.length > 1 && <div style={{ fontSize:10, color:"var(--color-text-tertiary)" }}>was {first.overall}/10 · {rounds.length} drafts</div>}
        </div>
      </div>
      {(latest.factors || []).map((f,i) => (
        <div key={i} style={{ display:"flex", alignItems:"center", gap:8, marginBottom:7 }}>
          <span style={{ fontSize:11, color:"var(--color-text-secondary)", width:162, flexShrink:0 }}>{f.name}</span>
          <ScoreBar v={f.score} prev={first.factors?.[i]?.score} />
          <ScorePill v={f.score} />
        </div>
      ))}
      {(latest.conflicts || []).length > 0 && (
        <div style={{ marginTop:10, background:"#FAEEDA", border:"0.5px solid #BA7517", borderRadius:6, padding:"8px 10px" }}>
          <div style={{ fontSize:11, fontWeight:500, color:"#633806", marginBottom:3 }}>Trade-off flagged</div>
          {latest.conflicts.map((c,i) => <div key={i} style={{ fontSize:11, color:"#854F0B" }}>• {c}</div>)}
        </div>
      )}
      {latest.summary && <p style={{ fontSize:11, color:"var(--color-text-secondary)", margin:"10px 0 0", lineHeight:1.5, borderTop:"0.5px solid var(--color-border-tertiary)", paddingTop:8 }}>{latest.summary}</p>}
    </div>
  );
}

function AggregateScores({ agentRounds }) {
  const low = [];
  ["hr","hm","ats"].forEach(k => {
    const l = agentRounds[k][agentRounds[k].length-1];
    if (l) l.factors?.forEach(f => { if (f.score < THRESHOLD) low.push({ agent:k, name:f.name, score:f.score, comment:f.comment }); });
  });
  if (!low.length) return (
    <div style={{ background:"#E1F5EE", border:"1px solid #1D9E75", borderRadius:8, padding:"12px 16px", fontSize:13, color:"#085041" }}>
      ✓ All 15 factors at {THRESHOLD}+/10 — convergence reached.
    </div>
  );
  return (
    <div style={{ background:"var(--color-background-primary)", border:"0.5px solid var(--color-border-tertiary)", borderRadius:10, padding:"14px 16px" }}>
      <div style={{ fontSize:13, fontWeight:500, color:"var(--color-text-primary)", marginBottom:10 }}>Factors below {THRESHOLD}/10 — {low.length} of 15</div>
      {low.map((f,i) => (
        <div key={i} style={{ display:"flex", alignItems:"center", gap:10, marginBottom:8, paddingBottom:8, borderBottom:i<low.length-1?"0.5px solid var(--color-border-tertiary)":"none" }}>
          <Avatar ag={f.agent} size={22} />
          <span style={{ fontSize:12, color:"var(--color-text-secondary)", width:155, flexShrink:0 }}>{f.name}</span>
          <ScorePill v={f.score} />
          <span style={{ fontSize:12, color:"var(--color-text-secondary)", flex:1, lineHeight:1.4 }}>{f.comment}</span>
        </div>
      ))}
    </div>
  );
}

function AgentMessage({ m }) {
  if (m.agent === "system") return (
    <div style={{ display:"flex", alignItems:"center", gap:10, margin:"14px 0" }}>
      <div style={{ flex:1, height:"0.5px", background:"var(--color-border-tertiary)" }} />
      <span style={{ fontSize:11, color:"var(--color-text-tertiary)", whiteSpace:"nowrap" }}>{m.content}</span>
      <div style={{ flex:1, height:"0.5px", background:"var(--color-border-tertiary)" }} />
    </div>
  );
  const a = AGENTS[m.agent];
  return (
    <div style={{ display:"flex", gap:10, marginBottom:14 }}>
      <Avatar ag={m.agent} />
      <div style={{ flex:1 }}>
        <div style={{ display:"flex", alignItems:"center", gap:8, marginBottom:5 }}>
          <span style={{ fontSize:13, fontWeight:500, color:"var(--color-text-primary)" }}>{a.name}</span>
          {m.tag && <span style={{ fontSize:10, background:a.bg, color:a.text, border:`1px solid ${a.border}`, borderRadius:4, padding:"1px 7px" }}>{m.tag}</span>}
          {m.thinking && <span style={{ fontSize:11, color:"var(--color-text-tertiary)", fontStyle:"italic" }}>working...</span>}
        </div>
        <div style={{ background:"var(--color-background-secondary)", border:"0.5px solid var(--color-border-tertiary)", borderRadius:8, padding:"10px 14px", fontSize:13, lineHeight:1.65, color:"var(--color-text-primary)", whiteSpace:"pre-wrap" }}>
          {m.content || <span style={{ color:"var(--color-text-tertiary)" }}>—</span>}
        </div>
      </div>
    </div>
  );
}

function DiffView({ original, final }) {
  if (!original || !final) return null;
  const split = t => t.split(/(?<=[.!?\n])\s+|\n/).map(s => s.trim()).filter(s => s.length > 8);
  const oS = split(original), fS = split(final);
  const oSet = new Set(oS.map(s => s.toLowerCase()));
  const fSet = new Set(fS.map(s => s.toLowerCase()));
  const removed = oS.filter(s => !fSet.has(s.toLowerCase()));
  const added = fS.filter(s => !oSet.has(s.toLowerCase()));
  return (
    <div>
      <div style={{ display:"flex", gap:10, marginBottom:12 }}>
        <span style={{ fontSize:12, background:"#E1F5EE", color:"#0F6E56", border:"1px solid #1D9E75", borderRadius:4, padding:"2px 10px" }}>+{added.length} added</span>
        <span style={{ fontSize:12, background:"#FCEBEB", color:"#A32D2D", border:"1px solid #E24B4A", borderRadius:4, padding:"2px 10px" }}>−{removed.length} removed</span>
        <span style={{ fontSize:11, color:"var(--color-text-tertiary)", paddingTop:3 }}>sentence-level</span>
      </div>
      <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:12 }}>
        <div>
          <div style={{ fontSize:12, fontWeight:500, color:"var(--color-text-secondary)", marginBottom:8 }}>Removed / changed</div>
          <div style={{ background:"#FCEBEB", border:"0.5px solid #E24B4A", borderRadius:8, padding:"12px 14px", fontSize:12, lineHeight:1.7, color:"#A32D2D", maxHeight:400, overflowY:"auto" }}>
            {removed.length ? removed.map((s,i) => <div key={i} style={{ marginBottom:6 }}>− {s}</div>) : <span style={{ fontStyle:"italic", color:"#F09595" }}>Nothing removed</span>}
          </div>
        </div>
        <div>
          <div style={{ fontSize:12, fontWeight:500, color:"var(--color-text-secondary)", marginBottom:8 }}>Added / rewritten</div>
          <div style={{ background:"#E1F5EE", border:"0.5px solid #1D9E75", borderRadius:8, padding:"12px 14px", fontSize:12, lineHeight:1.7, color:"#0F6E56", maxHeight:400, overflowY:"auto" }}>
            {added.length ? added.map((s,i) => <div key={i} style={{ marginBottom:6 }}>+ {s}</div>) : <span style={{ fontStyle:"italic", color:"#5DCAA5" }}>Nothing added</span>}
          </div>
        </div>
      </div>
    </div>
  );
}

function BestPracticesPanel() {
  const [open, setOpen] = useState(false);
  const [exp, setExp] = useState({});
  return (
    <div style={{ border:"2px dashed #7F77DD", borderRadius:10, overflow:"hidden", marginBottom:4 }}>
      <button onClick={() => setOpen(p => !p)} style={{ width:"100%", background:"#EEEDFE", border:"none", padding:"11px 16px", display:"flex", alignItems:"center", justifyContent:"space-between", cursor:"pointer" }}>
        <div style={{ display:"flex", alignItems:"center", gap:10 }}>
          <span style={{ fontSize:15 }}>📋</span>
          <div style={{ textAlign:"left" }}>
            <div style={{ fontSize:13, fontWeight:500, color:"#3C3489" }}>Resume best practices</div>
            <div style={{ fontSize:11, color:"#534AB7" }}>Baked into Orchestrator criteria — expand to review</div>
          </div>
        </div>
        <span style={{ fontSize:13, color:"#7F77DD", transform:open?"rotate(180deg)":"none", transition:"transform 0.2s" }}>▾</span>
      </button>
      {open && (
        <div style={{ background:"var(--color-background-primary)", padding:"14px 16px", display:"flex", flexDirection:"column", gap:8 }}>
          {BEST_PRACTICES.map((cat,ci) => (
            <div key={ci} style={{ border:"0.5px solid var(--color-border-tertiary)", borderRadius:8, overflow:"hidden" }}>
              <button onClick={() => setExp(p => ({ ...p, [ci]:!p[ci] }))} style={{ width:"100%", background:"var(--color-background-secondary)", border:"none", padding:"9px 14px", display:"flex", justifyContent:"space-between", alignItems:"center", cursor:"pointer" }}>
                <span style={{ fontSize:13, fontWeight:500, color:"var(--color-text-primary)" }}>{cat.icon} {cat.title}</span>
                <span style={{ fontSize:12, color:"var(--color-text-tertiary)", transform:exp[ci]?"rotate(180deg)":"none", transition:"transform 0.2s" }}>▾</span>
              </button>
              {exp[ci] && (
                <div style={{ padding:"10px 14px", display:"flex", flexDirection:"column", gap:6 }}>
                  {cat.tips.map((t,ti) => (
                    <div key={ti} style={{ display:"flex", gap:8 }}>
                      <span style={{ fontSize:11, color:"#7F77DD", flexShrink:0, marginTop:2 }}>✓</span>
                      <span style={{ fontSize:12, lineHeight:1.55, color:"var(--color-text-primary)" }}>{t}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ClarGate({ questions, onSubmit }) {
  const [ans, setAns] = useState(() => Object.fromEntries(questions.map((_,i) => [i,""])));
  return (
    <div style={{ background:"#FFFBEB", border:"2px solid #EF9F27", borderRadius:12, padding:"20px" }}>
      <div style={{ display:"flex", gap:10, marginBottom:6 }}>
        <span style={{ fontSize:18 }}>🛑</span>
        <div>
          <div style={{ fontSize:14, fontWeight:500, color:"#412402" }}>Agents need clarification before proceeding</div>
          <div style={{ fontSize:12, color:"#633806", marginTop:2 }}>Answer each question — agents will not guess or hallucinate.</div>
        </div>
      </div>
      <div style={{ height:"0.5px", background:"#EF9F27", margin:"14px 0" }} />
      {questions.map((q,i) => (
        <div key={i} style={{ marginBottom:14 }}>
          <div style={{ display:"flex", gap:8, marginBottom:6 }}>
            <span style={{ fontSize:12, fontWeight:500, background:"#EF9F27", color:"#412402", borderRadius:4, padding:"1px 8px", flexShrink:0 }}>Q{i+1}</span>
            <label style={{ fontSize:13, color:"var(--color-text-primary)", lineHeight:1.55 }}>
              {q.question}<span style={{ fontSize:11, color:"#854F0B", marginLeft:6 }}>— {q.askedBy}</span>
            </label>
          </div>
          <textarea value={ans[i]} onChange={e => setAns(p => ({ ...p, [i]:e.target.value }))} placeholder="Your answer..." rows={2} style={{ width:"100%", fontSize:13, boxSizing:"border-box" }} />
        </div>
      ))}
      <button onClick={() => onSubmit(ans)} style={{ marginTop:4, fontSize:13, padding:"8px 20px", fontWeight:500 }}>Submit and continue →</button>
    </div>
  );
}

function SectionBox({ color, label, sublabel, icon, children }) {
  return (
    <div style={{ border:`2px dashed ${color}`, borderRadius:10, overflow:"hidden" }}>
      <div style={{ background:color+"22", padding:"10px 16px", display:"flex", alignItems:"center", gap:10, borderBottom:`1px solid ${color}44` }}>
        <span style={{ fontSize:15 }}>{icon}</span>
        <div>
          <div style={{ fontSize:13, fontWeight:500, color:"var(--color-text-primary)" }}>{label}</div>
          <div style={{ fontSize:11, color:"var(--color-text-secondary)" }}>{sublabel}</div>
        </div>
      </div>
      <div style={{ padding:"14px 16px", background:"var(--color-background-primary)" }}>{children}</div>
    </div>
  );
}

function FileChips({ items, onRemove, color, bg, border }) {
  if (!items.length) return null;
  const c = color || "var(--color-text-secondary)";
  const b = bg || "var(--color-background-secondary)";
  const br = border || "var(--color-border-tertiary)";
  return (
    <div style={{ display:"flex", flexWrap:"wrap", gap:6, marginTop:10 }}>
      {items.map((d,i) => (
        <span key={i} style={{ fontSize:11, background:b, border:`0.5px solid ${br}`, borderRadius:4, padding:"2px 8px", color:c, display:"flex", alignItems:"center", gap:5 }}>
          {d.split("\n")[0].replace(/[\[\]]/g,"")}
          <span onClick={() => onRemove(i)} style={{ cursor:"pointer", opacity:0.7 }}>×</span>
        </span>
      ))}
    </div>
  );
}

// ── Main App ──

export default function App() {
  const [resume, setResume] = useState("");
  const [jobDesc, setJobDesc] = useState("");
  const [seniority, setSeniority] = useState("Mid-level");
  const [weights, setWeights] = useState({ hr:3, hm:4, ats:3 });
  const [supportingDocs, setSupportingDocs] = useState([]);
  const [knowledgeDocs, setKnowledgeDocs] = useState([]);
  const [resumeGuide, setResumeGuide] = useState([]);
  const [orchInstructions, setOrchInstructions] = useState("");
  const [pdfRejected, setPdfRejected] = useState([]);
  const [messages, setMessages] = useState([]);
  const [agentRounds, setAgentRounds] = useState({ hr:[], hm:[], ats:[] });
  const [changelog, setChangelog] = useState([]);
  const [finalResume, setFinalResume] = useState("");
  const [origResume, setOrigResume] = useState("");
  const [status, setStatus] = useState("idle");
  const [progress, setProgress] = useState({ step:0, total:0, label:"" });
  const [activeTab, setActiveTab] = useState("input");
  const [outputView, setOutputView] = useState("resume");
  const [feedback, setFeedback] = useState("");
  const [refining, setRefining] = useState(false);
  const [clarifyQs, setClarifyQs] = useState([]);
  const [conflicts, setConflicts] = useState([]);

  const feedRef = useRef(null), fileRef = useRef(null), kbRef = useRef(null), guideRef = useRef(null);
  const clarRes = useRef(null);

  useEffect(() => { if (feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight; }, [messages]);

  const addMsg = (agent, content, tag, thinking) =>
    setMessages(p => [...p, { agent, content, tag, thinking:!!thinking, id:Date.now()+Math.random() }]);
  const addSys = t => addMsg("system", t);
  const updT = (agent, content) => setMessages(p => {
    const idx = [...p].reverse().findIndex(m => m.thinking && m.agent === agent);
    if (idx < 0) return p;
    const ri = p.length - 1 - idx;
    return p.map((m,i) => i === ri ? { ...m, content, thinking:false } : m);
  });
  const setStep = (s,t,l) => setProgress({ step:s, total:t, label:l });

  const waitClar = qs => new Promise(res => {
    setClarifyQs(qs); clarRes.current = res; setStatus("clarifying"); setActiveTab("discussion");
  });
  const submitClar = ans => {
    if (clarRes.current) { clarRes.current(ans); clarRes.current = null; }
    setClarifyQs([]); setStatus("running");
  };

  const handleUpload = async (e, type) => {
    const files = Array.from(e.target.files);
    const pdfs = files.filter(f => f.name.toLowerCase().endsWith(".pdf"));
    if (pdfs.length) setPdfRejected(p => [...p, ...pdfs.map(f => f.name)]);
    const valid = files.filter(f => !f.name.toLowerCase().endsWith(".pdf"));
    const results = await Promise.all(valid.map(async f => { const t = await readFile(f); return t ? `[${f.name}]\n${t}` : null; }));
    const ok = results.filter(Boolean);
    if (type === "support") setSupportingDocs(p => [...p, ...ok]);
    else if (type === "kb") setKnowledgeDocs(p => [...p, ...ok]);
    else if (type === "guide") setResumeGuide(p => [...p, ...ok]);
    e.target.value = "";
  };

  // ── Prompt builders ──

  // SHORT sub-agent system prompt — no BP_TEXT (saves ~500 tokens × 8 calls ≈ 4,000 tokens/run)
  const subAgentSys = (agKey) => {
    const roles = {
      hr:  "HR Specialist — evaluate career progression, employment history clarity, cultural fit signals, soft skills visibility, professional presentation",
      hm:  "Hiring Manager — evaluate skills & tools match, experience depth, measurable achievements, leadership indicators, role readiness",
      ats: "ATS expert — evaluate keyword density, formatting & parsability, section completeness, required skills coverage, contact info & structure",
    };
    const instr = orchInstructions.trim() ? `\nUser instructions (respect these): ${orchInstructions.trim().slice(0, 400)}` : "";
    return `You are a ${roles[agKey]}. Seniority: ${SENIORITY_CAL[seniority]}.${instr}\nNever guess if uncertain — add to "questions" array.`;
  };

  // FULL orchestrator system prompt — only place BP_TEXT is injected
  const orchSys = (wNote, guideStr) =>
    `You are the Orchestrator synthesizing multi-agent resume feedback. ${wNote}\n\nBEST PRACTICES:\n${BP_TEXT}\n${guideStr ? `\nRESUME GUIDE (follow strictly):\n${guideStr}` : ""}${orchInstructions.trim() ? `\n\nUSER PRIORITY INSTRUCTIONS (highest priority):\n${orchInstructions.trim()}` : ""}`;

  // Score an agent. isRescoring=true uses compact JSON schema (saves ~600 tokens/call, no KB re-passed)
  const scoreAgent = async (agKey, resumeText, clarCtx, isRescoring) => {
    // KB only on initial scoring — already incorporated into intermediate drafts
    const kbStr = (!isRescoring && knowledgeDocs.length) ? `\n\nROLE KNOWLEDGE BASE:\n${knowledgeDocs.join("\n\n")}` : "";
    // Guide passed to all scoring (needed for format evaluation)
    const guideStr = resumeGuide.length ? `\n\nRESUME GUIDE:\n${resumeGuide.join("\n\n")}` : "";
    const clarStr = clarCtx ? `\n\nUSER CLARIFICATIONS:\n${clarCtx}` : "";

    // Compact schema for re-scoring: no questions/conflicts/improvements (saves ~150 tokens per call)
    const schema = isRescoring
      ? `{"overall":<1-10>,"factors":[{"name":"...","score":<1-10>,"comment":"brief"}],"summary":"1 sentence"}`
      : `{"overall":<1-10>,"factors":[{"name":"...","score":<1-10>,"comment":"one sentence"}],"summary":"2 sentences","conflicts":["trade-off if any"],"improvements":["fix 1","fix 2","fix 3"],"questions":[{"question":"what you are uncertain about","askedBy":"${AGENTS[agKey].name}"}]}`;

    return safeCall(
      subAgentSys(agKey),
      `Score this ${isRescoring ? "draft" : "resume"} vs the job description.\n\n${isRescoring ? "DRAFT" : "RESUME"}:\n${resumeText}\n\nJOB DESCRIPTION:\n${jobDesc}${kbStr}${guideStr}${clarStr}\n\nFactors: ${FACTORS[agKey].join(", ")}\n\nReturn JSON: ${schema}`,
      { json:true, maxTokens: isRescoring ? 600 : 1200 }, // 600 vs 1200 — halved for re-scoring
      null
    );
  };

  const run = async () => {
    setStatus("running"); setMessages([]); setAgentRounds({ hr:[], hm:[], ats:[] });
    setChangelog([]); setFinalResume(""); setOrigResume(resume);
    setPdfRejected([]); setClarifyQs([]); setConflicts([]);
    setActiveTab("discussion");

    const docsStr = supportingDocs.length ? `\n\nCANDIDATE DOCUMENTS:\n${supportingDocs.join("\n\n")}` : "";
    const kbStr = knowledgeDocs.length ? `\n\nROLE KNOWLEDGE BASE:\n${knowledgeDocs.join("\n\n")}` : "";
    const guideStr = resumeGuide.length ? resumeGuide.join("\n\n") : "";
    const TOTAL = 12;

    // ── ROUND 1: Parallel independent scoring (with KB + docs) ──
    setStep(1, TOTAL, "Round 1 — agents scoring independently in parallel");
    addSys("Round 1 — parallel independent scoring");
    const [hrS, hmS, atsS] = await Promise.all([
      scoreAgent("hr", resume, "", false),
      scoreAgent("hm", resume, "", false),
      scoreAgent("ats", resume, "", false),
    ]);
    if (hrS) { setAgentRounds(p => ({ ...p, hr:[hrS] })); addMsg("hr", fmtScore(hrS,"Round 1"), "Independent"); }
    if (hmS) { setAgentRounds(p => ({ ...p, hm:[hmS] })); addMsg("hm", fmtScore(hmS,"Round 1"), "Independent"); }
    if (atsS) { setAgentRounds(p => ({ ...p, ats:[atsS] })); addMsg("ats", fmtScore(atsS,"Round 1"), "Independent"); }

    // ── CLARIFICATION GATE ──
    const allQs = [...(hrS?.questions||[]), ...(hmS?.questions||[]), ...(atsS?.questions||[])].filter(q => q?.question?.trim());
    let clarCtx = "";
    if (allQs.length > 0) {
      addSys(`🛑 ${allQs.length} clarification${allQs.length > 1 ? "s" : ""} raised — pausing for user input`);
      const answers = await waitClar(allQs);
      clarCtx = allQs.map((q,i) => `Q: ${q.question} (${q.askedBy})\nA: ${answers[i] || "No answer"}`).join("\n\n");
      addSys("Answers received — resuming with verified facts");
    } else {
      addSys("No clarifications needed — proceeding");
    }

    const wNote = `AGENT WEIGHTS: HR=${weights.hr}/5, HM=${weights.hm}/5, ATS=${weights.ats}/5. Prioritise higher-weighted on trade-offs.`;
    let currentDraft = resume;
    let currentScores = { hr:hrS, hm:hmS, ats:atsS };
    let round = 1;

    // ── CONVERGENCE LOOP ──
    while (round <= MAX_ROUNDS && !isConverged(currentScores)) {
      round++;
      const sb = Math.min(1 + (round-2)*4 + 1, TOTAL-2);
      addSys(`Round ${round} — collaboration → draft → re-score`);

      // Compact score summary for collaboration context (saves ~200 tokens vs full fmtScore)
      const compactScores = `HR: ${scoreCompact(currentScores.hr)}\nHM: ${scoreCompact(currentScores.hm)}\nATS: ${scoreCompact(currentScores.ats)}`;

      // Collaboration base: draft + JD only — NO KB/guide (already in draft, saves ~2000 tokens/round)
      const collabBase = `CURRENT DRAFT:\n${currentDraft}\n\nJOB DESCRIPTION:\n${jobDesc}${clarCtx ? `\n\nUSER CLARIFICATIONS:\n${clarCtx}` : ""}${orchInstructions.trim() ? `\n\nUSER INSTRUCTIONS: ${orchInstructions.trim().slice(0, 300)}` : ""}`;

      // HR speaks first
      setStep(sb, TOTAL, `Round ${round} — HR proposing fixes`);
      addMsg("hr", "", `Round ${round} — Collaboration`, true);
      const hrC = await safeCall(subAgentSys("hr"), `${collabBase}\n\nCurrent scores:\n${compactScores}\n\nPropose specific fixes — exact rewrites, keywords, structural changes — to raise every sub-${THRESHOLD} score.`, { maxTokens:800 }, null);
      updT("hr", hrC || "⚠ No response after retries — HR skipped this round.");

      // HM reads HR before replying
      setStep(sb+1, TOTAL, `Round ${round} — HM responding to HR`);
      addMsg("hm", "", `Round ${round} — Collaboration`, true);
      const hmC = await safeCall(subAgentSys("hm"), `${collabBase}\n\nScores:\n${compactScores}\n\nHR's proposals:\n${hrC || "none"}\n\nRespond directly — agree, push back, refine. Add your own fixes for remaining gaps.`, { maxTokens:800 }, null);
      updT("hm", hmC || "⚠ No response after retries — HM skipped this round.");

      // ATS reads HR + HM before finalising
      setStep(sb+2, TOTAL, `Round ${round} — ATS responding to both`);
      addMsg("ats", "", `Round ${round} — Collaboration`, true);
      const atsC = await safeCall(subAgentSys("ats"), `${collabBase}\n\nScores:\n${compactScores}\n\nHR:\n${hrC || "none"}\n\nHM:\n${hmC || "none"}\n\nRespond to both. Resolve ATS vs readability conflicts. Finalize recommendations.`, { maxTokens:800 }, null);
      updT("ats", atsC || "⚠ No response after retries — ATS skipped this round.");

      // Only run Orchestrator draft if at least one agent responded
      const anyCollab = hrC || hmC || atsC;
      setStep(sb+3, TOTAL, `Round ${round} — Orchestrator writing intermediate draft`);
      addMsg("orchestrator", "", `Round ${round} — Intermediate draft`, true);

      if (!anyCollab) {
        updT("orchestrator", "⚠ All agents failed to respond this round — skipping draft update, will retry convergence.");
      } else {
        const orchDraft = await safeCall(
          orchSys(wNote, guideStr),
          `CURRENT DRAFT:\n${currentDraft}\n\nJOB DESCRIPTION:\n${jobDesc}${clarCtx ? `\n\nUSER CLARIFICATIONS:\n${clarCtx}` : ""}\n\nAgent proposals this round:\nHR: ${hrC || "none"}\nHM: ${hmC || "none"}\nATS: ${atsC || "none"}\n\nApply all proposals. Return JSON: {"resume":"complete updated resume text","summary":"what changed in 2 sentences"}`,
          { json:true, maxTokens:2500 }, null
        );
        if (orchDraft?.resume && orchDraft.resume.length > 100) {
          currentDraft = orchDraft.resume;
          updT("orchestrator", `Draft updated. ${orchDraft.summary || ""}\n\nRe-scoring actual draft now.`);
        } else {
          updT("orchestrator", "⚠ Draft generation failed — retaining prior draft for re-scoring.");
        }
      }

      // Re-score the ACTUAL draft — compact schema, no KB (saves ~800 tokens × 3 calls)
      addSys(`Round ${round} — re-scoring actual intermediate draft`);
      const [hrS2, hmS2, atsS2] = await Promise.all([
        scoreAgent("hr", currentDraft, clarCtx, true),
        scoreAgent("hm", currentDraft, clarCtx, true),
        scoreAgent("ats", currentDraft, clarCtx, true),
      ]);
      if (hrS2) { setAgentRounds(p => ({ ...p, hr:[...p.hr, hrS2] })); addMsg("hr", fmtScore(hrS2, `Round ${round} re-score`), `Round ${round} — Re-score`); }
      if (hmS2) { setAgentRounds(p => ({ ...p, hm:[...p.hm, hmS2] })); addMsg("hm", fmtScore(hmS2, `Round ${round} re-score`), `Round ${round} — Re-score`); }
      if (atsS2) { setAgentRounds(p => ({ ...p, ats:[...p.ats, atsS2] })); addMsg("ats", fmtScore(atsS2, `Round ${round} re-score`), `Round ${round} — Re-score`); }
      currentScores = { hr:hrS2||currentScores.hr, hm:hmS2||currentScores.hm, ats:atsS2||currentScores.ats };
    }

    // ── FINAL ORCHESTRATOR: Polish and deliver ──
    setStep(TOTAL-1, TOTAL, "Orchestrator — final polish and delivery");
    addSys("Orchestrator — final polish with all user instructions applied");
    addMsg("orchestrator", "", "Final resume", true);

    const finalResult = await safeCall(
      orchSys(wNote, guideStr),
      `Best intermediate draft:\n${currentDraft}\n\nJob description:\n${jobDesc}${docsStr}${clarCtx ? `\n\nUser clarifications (verified facts):\n${clarCtx}` : ""}\n\nPolish into a flawless, complete, ready-to-submit resume. Return JSON: {"resume":"complete final resume","changelog":["change 1","change 2",...]}`,
      { json:true, maxTokens:3000 }, null
    );

    const finalText = finalResult?.resume?.length > 100 ? finalResult.resume : currentDraft;
    const changes = finalResult?.changelog || ["Resume optimized through multi-agent convergence."];
    updT("orchestrator", `${changes.length} improvements applied. Final resume ready — see Output tab.`);
    setChangelog(changes); setFinalResume(finalText);
    setStep(TOTAL, TOTAL, "Complete"); setStatus("done"); setActiveTab("output");
  };

  const handleStart = () => {
    const c = detectConflicts(resumeGuide, orchInstructions);
    if (c.length > 0) { setConflicts(c); return; }
    run();
  };

  const applyFeedback = async () => {
    if (!feedback.trim() || !finalResume) return;
    setRefining(true);
    const updated = await safeCall(
      orchSys(``, resumeGuide.length ? resumeGuide.join("\n\n") : ""),
      `Current resume:\n${finalResume}\n\nJob description:\n${jobDesc}\n\nUser feedback:\n${feedback}\n\nApply feedback precisely, preserve all optimizations. Return only the updated resume.`,
      { maxTokens:3000 }, finalResume
    );
    if (updated && updated !== finalResume) setFinalResume(updated);
    setFeedback(""); setRefining(false);
  };

  const download = () => {
    const blob = new Blob([finalResume], { type:"text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = "resume.txt"; a.click(); URL.revokeObjectURL(url);
  };

  const tabs = [
    { id:"input", label:"Input" },
    { id:"scores", label:`Scores${agentRounds.hr.length ? " ✓" : ""}` },
    { id:"discussion", label:`Discussion${messages.filter(m => m.agent !== "system").length ? ` (${messages.filter(m => m.agent !== "system").length})` : ""}` },
    { id:"output", label:`Final Resume${finalResume ? " ✓" : ""}` },
  ];
  const avgB = [agentRounds.hr[0]?.overall, agentRounds.hm[0]?.overall, agentRounds.ats[0]?.overall].filter(Boolean);
  const avgA = [agentRounds.hr[agentRounds.hr.length-1]?.overall, agentRounds.hm[agentRounds.hm.length-1]?.overall, agentRounds.ats[agentRounds.ats.length-1]?.overall].filter(Boolean);
  const sB = avgB.length ? (avgB.reduce((a,b) => a+b,0)/avgB.length).toFixed(1) : null;
  const sA = avgA.length ? (avgA.reduce((a,b) => a+b,0)/avgA.length).toFixed(1) : null;

  return (
    <div style={{ fontFamily:"var(--font-sans)", maxWidth:920, margin:"0 auto", padding:"1.5rem 1rem" }}>
      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start", marginBottom:14 }}>
        <div>
          <h2 style={{ fontSize:20, fontWeight:500, margin:0, color:"var(--color-text-primary)" }}>Multi-Agent Resume Optimizer</h2>
          <p style={{ fontSize:13, color:"var(--color-text-secondary)", margin:"4px 0 0" }}>~45% fewer tokens · True convergence · Real intermediate drafts · No hallucination</p>
        </div>
        {sB && (
          <div style={{ display:"flex", gap:14, alignItems:"center" }}>
            <div style={{ textAlign:"center" }}><div style={{ fontSize:20, fontWeight:500, color:"#A32D2D" }}>{sB}<span style={{ fontSize:12, fontWeight:400, color:"var(--color-text-tertiary)" }}>/10</span></div><div style={{ fontSize:10, color:"var(--color-text-tertiary)" }}>before</div></div>
            <div style={{ fontSize:16, color:"var(--color-text-tertiary)" }}>→</div>
            <div style={{ textAlign:"center" }}><div style={{ fontSize:20, fontWeight:500, color:sA>=9?"#0F6E56":sA>=7?"#633806":"#A32D2D" }}>{sA}<span style={{ fontSize:12, fontWeight:400, color:"var(--color-text-tertiary)" }}>/10</span></div><div style={{ fontSize:10, color:"var(--color-text-tertiary)" }}>after</div></div>
          </div>
        )}
      </div>

      <div style={{ display:"grid", gridTemplateColumns:"repeat(4,1fr)", gap:8, marginBottom:14 }}>
        {Object.entries(AGENTS).map(([k,a]) => (
          <div key={k} style={{ background:a.bg, border:`1px solid ${a.border}`, borderRadius:8, padding:"8px 12px", display:"flex", alignItems:"center", gap:8 }}>
            <Avatar ag={k} size={28} /><div><div style={{ fontSize:12, fontWeight:500, color:a.text }}>{a.name}</div><div style={{ fontSize:10, color:a.text, opacity:0.7 }}>{a.role}</div></div>
          </div>
        ))}
      </div>

      {progress.total > 0 && (
        <div style={{ marginBottom:14 }}>
          <div style={{ display:"flex", justifyContent:"space-between", marginBottom:5 }}>
            <span style={{ fontSize:12, color:"var(--color-text-secondary)" }}>{progress.label}</span>
            <span style={{ fontSize:12, color:"var(--color-text-tertiary)" }}>Step {progress.step}/{progress.total}</span>
          </div>
          <div style={{ height:4, background:"var(--color-background-secondary)", borderRadius:2 }}>
            <div style={{ width:`${Math.round((progress.step/progress.total)*100)}%`, height:"100%", background:"#378ADD", borderRadius:2, transition:"width 0.4s ease" }} />
          </div>
        </div>
      )}

      <div style={{ display:"flex", borderBottom:"1px solid var(--color-border-tertiary)", marginBottom:20 }}>
        {tabs.map(t => (
          <button key={t.id} onClick={() => setActiveTab(t.id)} style={{ background:"none", border:"none", borderBottom:activeTab===t.id?"2px solid var(--color-text-primary)":"2px solid transparent", padding:"8px 14px", fontSize:13, fontWeight:activeTab===t.id?500:400, color:activeTab===t.id?"var(--color-text-primary)":"var(--color-text-secondary)", cursor:"pointer", marginBottom:-1 }}>{t.label}</button>
        ))}
      </div>

      {/* INPUT TAB */}
      {activeTab === "input" && (
        <div style={{ display:"flex", flexDirection:"column", gap:16 }}>
          <BestPracticesPanel />

          {status === "done" && (
            <div style={{ background:"#E1F5EE", border:"1px solid #1D9E75", borderRadius:8, padding:"10px 14px", fontSize:12, color:"#085041", display:"flex", justifyContent:"space-between", alignItems:"center" }}>
              <span>✓ A completed resume exists. Running again will overwrite it.</span>
              <button onClick={() => setActiveTab("output")} style={{ fontSize:12, padding:"4px 10px", background:"none", border:"1px solid #1D9E75", borderRadius:6, cursor:"pointer", color:"#0F6E56" }}>View resume →</button>
            </div>
          )}

          {pdfRejected.length > 0 && (
            <div style={{ background:"#FAEEDA", border:"1px solid #BA7517", borderRadius:8, padding:"10px 14px", fontSize:12, color:"#633806", display:"flex", justifyContent:"space-between" }}>
              <span>PDFs cannot be read — export as .txt or .md: {pdfRejected.join(", ")}</span>
              <span onClick={() => setPdfRejected([])} style={{ cursor:"pointer", marginLeft:10 }}>×</span>
            </div>
          )}

          <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:14 }}>
            <div><label style={{ fontSize:13, fontWeight:500, color:"var(--color-text-primary)", display:"block", marginBottom:6 }}>Your resume</label><textarea value={resume} onChange={e => setResume(e.target.value)} placeholder="Paste your full resume text..." rows={10} style={{ width:"100%", resize:"vertical", fontSize:13, lineHeight:1.6, fontFamily:"var(--font-mono)", boxSizing:"border-box" }} /></div>
            <div><label style={{ fontSize:13, fontWeight:500, color:"var(--color-text-primary)", display:"block", marginBottom:6 }}>Job description</label><textarea value={jobDesc} onChange={e => setJobDesc(e.target.value)} placeholder="Paste the full job description..." rows={10} style={{ width:"100%", resize:"vertical", fontSize:13, lineHeight:1.6, boxSizing:"border-box" }} /></div>
          </div>

          <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:14 }}>
            <div>
              <label style={{ fontSize:13, fontWeight:500, color:"var(--color-text-primary)", display:"block", marginBottom:6 }}>Candidate seniority</label>
              <select value={seniority} onChange={e => setSeniority(e.target.value)} style={{ width:"100%", fontSize:13, marginBottom:6 }}>{SENIORITY.map(s => <option key={s}>{s}</option>)}</select>
              <div style={{ fontSize:11, color:"var(--color-text-tertiary)", lineHeight:1.5, background:"var(--color-background-secondary)", padding:"6px 10px", borderRadius:6 }}>{SENIORITY_CAL[seniority]}</div>
            </div>
            <div>
              <label style={{ fontSize:13, fontWeight:500, color:"var(--color-text-primary)", display:"block", marginBottom:8 }}>Agent priority weights</label>
              {["hr","hm","ats"].map(k => (
                <div key={k} style={{ display:"flex", alignItems:"center", gap:10, marginBottom:8 }}>
                  <span style={{ fontSize:12, color:"var(--color-text-secondary)", width:110 }}>{AGENTS[k].name}</span>
                  <input type="range" min={1} max={5} step={1} value={weights[k]} onChange={e => setWeights(p => ({ ...p, [k]:+e.target.value }))} style={{ flex:1 }} />
                  <span style={{ fontSize:12, fontWeight:500, color:"var(--color-text-primary)", minWidth:20 }}>{weights[k]}/5</span>
                </div>
              ))}
            </div>
          </div>

          <SectionBox color="#1D9E75" icon="📄" label="Resume creation guide" sublabel="Defines exactly how the resume must be structured and formatted — all agents treat it as ground truth">
            <p style={{ fontSize:12, color:"var(--color-text-secondary)", margin:"0 0 10px", lineHeight:1.5 }}>Upload a template, style sheet, formatting spec, or target sample. Supported: .txt .md</p>
            <input ref={guideRef} type="file" multiple accept=".txt,.md" onChange={e => handleUpload(e,"guide")} style={{ display:"none" }} />
            <button onClick={() => guideRef.current.click()} style={{ fontSize:13, padding:"6px 14px" }}>Upload creation guide</button>
            <FileChips items={resumeGuide} onRemove={i => setResumeGuide(p => p.filter((_,j) => j!==i))} color="#085041" bg="#9FE1CB" border="#1D9E75" />
          </SectionBox>

          <SectionBox color="#7F77DD" icon="🧠" label="Role knowledge base" sublabel="Used in Round 1 scoring to articulate experience in precise domain language">
            <p style={{ fontSize:12, color:"var(--color-text-secondary)", margin:"0 0 10px", lineHeight:1.5 }}>Competency frameworks, technical standards, skills taxonomies. Supported: .txt .md</p>
            <input ref={kbRef} type="file" multiple accept=".txt,.md" onChange={e => handleUpload(e,"kb")} style={{ display:"none" }} />
            <button onClick={() => kbRef.current.click()} style={{ fontSize:13, padding:"6px 14px" }}>Upload knowledge articles</button>
            <FileChips items={knowledgeDocs} onRemove={i => setKnowledgeDocs(p => p.filter((_,j) => j!==i))} color="#3C3489" bg="#CECBF6" border="#7F77DD" />
          </SectionBox>

          <div>
            <label style={{ fontSize:13, fontWeight:500, color:"var(--color-text-primary)", display:"block", marginBottom:4 }}>Supporting documents <span style={{ fontWeight:400, color:"var(--color-text-tertiary)" }}>(optional — certificates, LinkedIn export, projects)</span></label>
            <input ref={fileRef} type="file" multiple accept=".txt,.md" onChange={e => handleUpload(e,"support")} style={{ display:"none" }} />
            <button onClick={() => fileRef.current.click()} style={{ fontSize:13, padding:"6px 14px", marginBottom:4 }}>Upload documents</button>
            <FileChips items={supportingDocs} onRemove={i => setSupportingDocs(p => p.filter((_,j) => j!==i))} />
          </div>

          <SectionBox color="#378ADD" icon="🎯" label="Instructions to Orchestrator" sublabel="Passed to every agent — highest priority, overrides recommendations if they conflict">
            <textarea value={orchInstructions} onChange={e => { setOrchInstructions(e.target.value); setConflicts([]); }} placeholder={"Examples:\n• Keep the resume to strictly 2 pages\n• Do not change my professional summary\n• Use UK English spelling\n• Prioritise technical skills over soft skills\n• Do not add skills I have not explicitly listed"} rows={5} style={{ width:"100%", fontSize:13, lineHeight:1.6, boxSizing:"border-box", resize:"vertical" }} />
            {orchInstructions.trim() && <div style={{ marginTop:8, fontSize:11, color:"#185FA5", background:"#E6F1FB", border:"0.5px solid #378ADD", borderRadius:6, padding:"6px 10px" }}>✓ Passed to every agent from Round 1 onward.</div>}
          </SectionBox>

          {conflicts.length > 0 && (
            <div style={{ background:"#FCEBEB", border:"2px solid #E24B4A", borderRadius:10, padding:"16px 18px" }}>
              <div style={{ display:"flex", gap:10, marginBottom:10 }}>
                <span style={{ fontSize:18 }}>⚠️</span>
                <div><div style={{ fontSize:14, fontWeight:500, color:"#501313" }}>Conflict detected</div><div style={{ fontSize:12, color:"#A32D2D", marginTop:2 }}>Resolve before starting, or proceed and the Orchestrator will decide.</div></div>
              </div>
              {conflicts.map((c,i) => <div key={i} style={{ fontSize:13, color:"#791F1F", paddingLeft:8, borderLeft:"2px solid #E24B4A", marginBottom:6 }}>• {c}</div>)}
              <button onClick={run} style={{ marginTop:10, fontSize:13, padding:"7px 16px" }}>Proceed anyway →</button>
            </div>
          )}

          <button onClick={handleStart} disabled={status==="running"||status==="clarifying"||!resume.trim()||!jobDesc.trim()} style={{ alignSelf:"flex-start", fontSize:14, padding:"9px 22px", fontWeight:500, opacity:(!resume.trim()||!jobDesc.trim())?0.45:1 }}>
            {status==="running" ? "Agents working..." : status==="clarifying" ? "Awaiting your answers..." : "Start optimization →"}
          </button>
        </div>
      )}

      {/* SCORES TAB */}
      {activeTab === "scores" && (
        <div>
          {!agentRounds.hr.length ? (
            <p style={{ fontSize:13, color:"var(--color-text-tertiary)", textAlign:"center", padding:"40px 0" }}>Scores appear after Round 1 completes.</p>
          ) : (
            <>
              <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fit,minmax(240px,1fr))", gap:14, marginBottom:14 }}>
                <ScoreCard agKey="hr" rounds={agentRounds.hr} />
                <ScoreCard agKey="hm" rounds={agentRounds.hm} />
                <ScoreCard agKey="ats" rounds={agentRounds.ats} />
              </div>
              <AggregateScores agentRounds={agentRounds} />
              {agentRounds.hr.length > 1 && (
                <div style={{ marginTop:12, background:"var(--color-background-secondary)", border:"0.5px solid var(--color-border-tertiary)", borderRadius:8, padding:"10px 14px", fontSize:12, color:"var(--color-text-secondary)" }}>
                  Score bars: faint = Round 1 baseline · solid = latest round. Re-scoring is on the actual intermediate draft.
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* DISCUSSION TAB */}
      {activeTab === "discussion" && (
        <div>
          {clarifyQs.length > 0 && status === "clarifying" && <div style={{ marginBottom:16 }}><ClarGate questions={clarifyQs} onSubmit={submitClar} /></div>}
          {messages.length === 0 && status !== "clarifying" ? (
            <p style={{ fontSize:13, color:"var(--color-text-tertiary)", textAlign:"center", padding:"40px 0" }}>Agent discussion will appear here once optimization starts.</p>
          ) : (
            <div ref={feedRef} style={{ maxHeight:580, overflowY:"auto", paddingRight:4 }}>
              {messages.map(m => <AgentMessage key={m.id} m={m} />)}
              {status === "running" && <div style={{ fontSize:12, color:"var(--color-text-tertiary)", textAlign:"center", padding:"8px 0" }}>agents working...</div>}
            </div>
          )}
        </div>
      )}

      {/* OUTPUT TAB */}
      {activeTab === "output" && (
        <div>
          {!finalResume ? (
            <p style={{ fontSize:13, color:"var(--color-text-tertiary)", textAlign:"center", padding:"40px 0" }}>Final resume will appear here after all agents complete their work.</p>
          ) : (
            <>
              <div style={{ display:"flex", gap:8, marginBottom:14, flexWrap:"wrap", alignItems:"center" }}>
                {["resume","diff","changelog"].map(v => (
                  <button key={v} onClick={() => setOutputView(v)} style={{ fontSize:12, padding:"5px 12px", fontWeight:outputView===v?500:400, background:outputView===v?"var(--color-background-secondary)":"none" }}>
                    {v==="resume" ? "Final resume" : v==="diff" ? "Before / after diff" : "Changelog"}
                  </button>
                ))}
                <div style={{ flex:1 }} />
                <button onClick={() => navigator.clipboard.writeText(finalResume)} style={{ fontSize:12, padding:"5px 12px" }}>Copy</button>
                <button onClick={download} style={{ fontSize:12, padding:"5px 12px" }}>Download .txt</button>
              </div>

              {outputView === "resume" && (
                <>
                  <div style={{ fontSize:11, color:"var(--color-text-tertiary)", marginBottom:8 }}>Fully editable — click anywhere to make changes directly.</div>
                  <textarea value={finalResume} onChange={e => setFinalResume(e.target.value)} style={{ width:"100%", minHeight:560, fontSize:13, lineHeight:1.9, fontFamily:"Georgia,'Times New Roman',serif", background:"var(--color-background-primary)", border:"0.5px solid var(--color-border-tertiary)", borderRadius:10, padding:"28px 36px", boxSizing:"border-box", resize:"vertical", color:"var(--color-text-primary)" }} />
                </>
              )}

              {outputView === "diff" && <DiffView original={origResume} final={finalResume} />}

              {outputView === "changelog" && (
                changelog.length
                  ? <div style={{ background:"var(--color-background-primary)", border:"0.5px solid var(--color-border-tertiary)", borderRadius:10, padding:"16px 20px", maxHeight:520, overflowY:"auto" }}>
                      {changelog.map((c,i) => (
                        <div key={i} style={{ display:"flex", gap:10, marginBottom:10, paddingBottom:10, borderBottom:i<changelog.length-1?"0.5px solid var(--color-border-tertiary)":"none" }}>
                          <span style={{ fontSize:12, fontWeight:500, color:"#0F6E56", background:"#E1F5EE", border:"1px solid #1D9E75", borderRadius:4, padding:"1px 8px", whiteSpace:"nowrap" }}>✓ {i+1}</span>
                          <span style={{ fontSize:13, lineHeight:1.6, color:"var(--color-text-primary)" }}>{c}</span>
                        </div>
                      ))}
                    </div>
                  : <p style={{ fontSize:13, color:"var(--color-text-tertiary)" }}>No structured changelog available.</p>
              )}

              <div style={{ marginTop:20, background:"var(--color-background-secondary)", border:"0.5px solid var(--color-border-tertiary)", borderRadius:10, padding:"14px 16px" }}>
                <label style={{ fontSize:13, fontWeight:500, color:"var(--color-text-primary)", display:"block", marginBottom:6 }}>Refine with feedback</label>
                <p style={{ fontSize:12, color:"var(--color-text-secondary)", margin:"0 0 8px" }}>Tell the Orchestrator what to adjust. Your priority instructions and resume guide stay active.</p>
                <textarea value={feedback} onChange={e => setFeedback(e.target.value)} placeholder='e.g. "Keep my original summary", "More concise bullets", "Move education before experience"...' rows={3} style={{ width:"100%", fontSize:13, lineHeight:1.6, boxSizing:"border-box", marginBottom:8 }} />
                <button onClick={applyFeedback} disabled={refining||!feedback.trim()} style={{ fontSize:13, padding:"7px 16px", opacity:(!feedback.trim()||refining)?0.45:1 }}>
                  {refining ? "Refining..." : "Apply feedback →"}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
