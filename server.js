// IdeaCourt: put an idea on trial. The Advocate argues for it, the Skeptic argues against it,
// and the Judge scores it out of 100, live. The idea can be typed in, or read from a PDF.
//
// The whole project is five code files:
//   server.js         this file: the Express server. Every page is built here (server-side rendering),
//                     PDFs are read here, cases are saved in PostgreSQL (Supabase), and hearings
//                     stream live to the browser (Server-Sent Events)
//   ai.js             the panel: calls Groq and Gemini over HTTPS, one stepping in if the other fails
//   views/page.html   the HTML layout every page is rendered into
//   public/style.css  the styles
//   public/app.js     the browser side: the form, PDF upload and the live hearing (EventSource)
//
// Run it: npm install, fill in .env (DATABASE_URL, GROQ_API_KEY, GEMINI_API_KEY), npm start,
// then open http://localhost:3000

import dotenv from 'dotenv';
import express from 'express';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractText, getDocumentProxy } from 'unpdf';
import { PANEL, JUDGE, CRITERIA, providerLabel, speak, judge } from './ai.js';

dotenv.config({ quiet: true });

const missing = ['DATABASE_URL', 'GROQ_API_KEY', 'GEMINI_API_KEY'].filter((name) => !process.env[name]);
if (missing.length) {
  console.error(`IdeaCourt needs these in .env: ${missing.join(', ')}`);
  process.exit(1);
}

const ROOT = import.meta.dirname;
const PORT = Number(process.env.PORT) || 3000;
const DAILY_LIMIT = Number(process.env.DAILY_LIMIT) || 30; // hearings per day for the whole site (free API keys)
const CASES_PER_HOUR = 6; // hearings one visitor (IP address) can open per hour
const PDFS_PER_HOUR = 15; // PDFs one visitor can upload per hour
const PDF_MAX_BYTES = 4 * 1024 * 1024;
const PDF_MAX_PAGES = 30;
const DOC_MAX = 4000; // characters of a PDF the panel reads (about 1,000 tokens per AI call)
const DOC_MIN = 200; // less than this: a scanned PDF, nothing to read
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ------------------------------------------------------------------------------------------ database
const db = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 3,
  idleTimeoutMillis: 5 * 60_000, // keep connections warm: opening a new one to the database takes a second or two
  connectionTimeoutMillis: 10_000,
  keepAlive: true,
});
db.on('error', (err) => console.error('[db]', err.message)); // an idle connection dropped: the pool makes a new one

await db.query(`
  CREATE TABLE IF NOT EXISTS ideacourt_cases (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title      TEXT NOT NULL,
    pitch      TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
    transcript JSONB NOT NULL DEFAULT '[]',
    verdict    JSONB,
    score      INT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at TIMESTAMPTZ
  );
  ALTER TABLE ideacourt_cases
    ADD COLUMN IF NOT EXISTS doc_name  TEXT,
    ADD COLUMN IF NOT EXISTS doc_pages INT,
    ADD COLUMN IF NOT EXISTS doc_text  TEXT;
  CREATE INDEX IF NOT EXISTS ideacourt_cases_created_at ON ideacourt_cases (created_at DESC);
  -- Supabase also offers every table through a public Data API. Row Level Security with no policies
  -- closes that door; this server connects to PostgreSQL directly, so it is not affected.
  ALTER TABLE ideacourt_cases ENABLE ROW LEVEL SECURITY;
`);

const getCase = async (id) =>
  UUID.test(id) ? (await db.query('SELECT * FROM ideacourt_cases WHERE id = $1', [id])).rows[0] : undefined;

const recentVerdicts = async (limit = 6) =>
  (
    await db.query(
      `SELECT id, title, score, verdict->>'label' AS label, doc_name, created_at FROM ideacourt_cases
       WHERE status = 'done' ORDER BY created_at DESC LIMIT $1`,
      [limit],
    )
  ).rows;

const hearingsLeft = async () => {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM ideacourt_cases WHERE created_at >= date_trunc('day', now())`,
  );
  return Math.max(0, DAILY_LIMIT - rows[0].n);
};

// A hearing still "running" after 5 minutes was cut off (for example, the server restarted).
const statusOf = (c) =>
  c.status === 'running' && Date.now() - new Date(c.started_at).getTime() > 5 * 60_000 ? 'failed' : c.status;

const recent = { cases: new Map(), pdfs: new Map() }; // IP address -> times in the last hour (in memory)
function allow(kind, ip, perHour) {
  const now = Date.now();
  const times = (recent[kind].get(ip) ?? []).filter((t) => now - t < 3_600_000);
  if (times.length >= perHour) return false;
  recent[kind].set(ip, [...times, now]);
  return true;
}

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** A safe file name to show: no folders, no odd characters, ends in .pdf. */
const pdfName = (raw) => {
  const name = String(raw ?? '').split(/[\\/]/).pop().replace(CONTROL_CHARS, '').replace(/["<>]/g, '').trim().slice(0, 100);
  return /\.pdf$/i.test(name) ? name : `${name || 'document'}.pdf`;
};

/** Checks the form (or JSON) and saves a new case. Returns { idea, errors, id }. */
async function openCase(body, ip) {
  const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const doc = String(body?.doc ?? '')
    .replace(CONTROL_CHARS, '')
    .replace(/\r/g, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, DOC_MAX + 2);
  const hasDoc = doc.length >= DOC_MIN;
  const idea = {
    title: clean(body?.title, 80),
    pitch: clean(body?.pitch, 600),
    doc: hasDoc ? doc : '',
    docName: hasDoc ? pdfName(body?.docName) : '',
    docPages: hasDoc ? Math.min(999, Math.max(1, Number.parseInt(body?.docPages, 10) || 1)) : null,
  };
  const errors = [];
  if (idea.title.length < 3) errors.push('Give your idea a name (3 characters or more).');
  if (!hasDoc && idea.pitch.length < 30) {
    errors.push('Describe the idea in at least 30 characters (what it does and who it is for), or attach a PDF.');
  }
  if (errors.length) return { idea, errors };

  if ((await hearingsLeft()) <= 0) {
    return { idea, errors: ['The court is closed for today: the free daily limit is used up. Please come back tomorrow.'] };
  }
  if (!allow('cases', ip, CASES_PER_HOUR)) {
    return { idea, errors: ['That is a lot of hearings in one hour. Please wait a little and try again.'] };
  }
  const { rows } = await db.query(
    `INSERT INTO ideacourt_cases (title, pitch, doc_name, doc_pages, doc_text) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [idea.title, idea.pitch, idea.docName || null, idea.docPages, idea.doc || null],
  );
  return { idea, errors, id: rows[0].id };
}

// ------------------------------------------------------------------------------------------- PDFs
class PdfProblem extends Error {}

/** Reads the text of a PDF (text only: nothing in the file is rendered or run). */
async function readPdf(buffer) {
  let pdf;
  try {
    pdf = await getDocumentProxy(new Uint8Array(buffer), {
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      verbosity: 0,
    });
  } catch (err) {
    throw new PdfProblem(
      err?.name === 'PasswordException'
        ? 'This PDF is password-protected. Save a copy without a password and try again.'
        : 'This PDF could not be opened. Try exporting it again.',
    );
  }
  try {
    const pages = Array.from({ length: Math.min(pdf.numPages, PDF_MAX_PAGES) }, (_, i) => i + 1);
    const { totalPages, text } = await extractText(pdf, { pages, mergePages: true });
    const lines = text
      .replace(CONTROL_CHARS, '')
      .split('\n')
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter((line) => line && !/^(page\s*)?\d{1,4}(\s*(of|\/)\s*\d{1,4})?$/i.test(line)) // page numbers
      .filter((line) => !/(\.\s*){4,}\d{1,4}$/.test(line)); // contents-page dot leaders
    const all = lines.join('\n').replace(/([^\n.!?:])\n(?=[a-z(])/g, '$1 '); // rejoin broken sentences
    if (all.replace(/\s/g, '').length < DOC_MIN) {
      throw new PdfProblem('This PDF has no text to read (scanned pages are pictures). Describe the idea instead.');
    }
    let read = all.slice(0, DOC_MAX);
    if (all.length > DOC_MAX) read = `${read.slice(0, Math.max(read.lastIndexOf(' '), DOC_MAX - 200))} …`;
    return { pages: totalPages, text: read, trimmed: all.length > DOC_MAX };
  } catch (err) {
    if (err instanceof PdfProblem) throw err;
    throw new PdfProblem('This PDF could not be read. Try exporting it again.');
  } finally {
    Promise.resolve().then(() => pdf.loadingTask.destroy()).catch(() => {}); // frees the reader's memory
  }
}

// ------------------------------------------------------------------------------ server-side rendering
const LAYOUT = readFileSync(join(ROOT, 'views', 'page.html'), 'utf8');

/** Escapes text before it goes into HTML, so user input, PDF text and AI output never become markup. */
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

const tone = (score) => (score >= 80 ? 'top' : score >= 65 ? 'high' : score >= 45 ? 'mid' : 'low');
const dateOf = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const short = (p) => p.name.replace('The ', '');

const svg = (paths) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
const ICON = {
  file: svg('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>'),
  check: svg('<path d="M20 6 9 17l-5-5"/>'),
  arrow: svg('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  link: svg('<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>'),
  forward: svg('<path d="m5 5 7 7-7 7M13 5l7 7-7 7"/>'),
  redo: svg('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>'),
};

/** The Judge's steps to a better score. Older verdicts only had one "fix": shown as a single step. */
const stepsOf = (v) => (v?.improve?.length ? v.improve : v?.fix ? [{ step: 'Fix this first', detail: v.fix }] : []);
const criterionLabel = (key) => CRITERIA.find((c) => c.key === key)?.label;

/** Fills the layout's {{placeholders}} and sends the finished page. */
function render(res, { title, page, masthead = '', content, status = 200 }) {
  const values = {
    title: esc(title),
    page,
    masthead,
    content,
    renderedAt: new Date().toLocaleTimeString('en-GB'),
    renderMs: Math.max(1, Math.round(performance.now() - res.locals.startedAt)),
  };
  // A function as the replacement, so "$" signs inside the content are left alone.
  res.status(status).type('html').send(LAYOUT.replace(/\{\{(\w+)\}\}/g, (_, name) => values[name] ?? ''));
}

const ring = (score, size) =>
  `<span class="ring ${size} tone-${tone(score)}" style="--p:${Number(score)}"><b>${Number(score)}</b></span>`;

// ---- home page
const formView = ({ left, values, errors }) => {
  const hasDoc = Boolean(values.doc);
  const advice = values.advice ?? [];
  return `
  <form class="case-form card" method="post" action="/cases">
    <h2>${advice.length ? 'Revise the case' : 'Open a case'}</h2>
    ${advice.length ? `<div class="advice"><b>The Judge's advice</b><ol>${advice.map((a) => `<li>${esc(a)}</li>`).join('')}</ol></div>` : ''}
    ${errors.length ? `<div class="alert" role="alert">${errors.map(esc).join('<br>')}</div>` : ''}
    <label for="title">Name of the idea</label>
    <input id="title" name="title" required minlength="3" maxlength="80" autocomplete="off" placeholder="e.g. Library seat finder" value="${esc(values.title)}">
    <label for="pitch">What does it do, and who is it for? <span class="optional" data-optional${hasDoc ? '' : ' hidden'}>(optional with a PDF)</span></label>
    <textarea id="pitch" name="pitch"${hasDoc ? '' : ' required minlength="30"'}${advice.length ? ' autofocus' : ''} maxlength="600" rows="4" placeholder="Two or three sentences are enough.">${esc(values.pitch)}</textarea>
    <div class="form-foot">
      <button class="link-btn" type="button" data-example>Try an example</button>
      <span data-counter></span>
    </div>
    <div class="drop" data-drop data-state="${hasDoc ? 'ready' : 'empty'}" hidden>
      <input class="visually-hidden" type="file" id="pdf" accept="application/pdf,.pdf">
      <label class="drop-empty" for="pdf">
        <span class="drop-icon">${ICON.file}</span>
        <span><b>Attach a PDF</b> or drop it here<small>A proposal or one-pager · text PDF up to 4 MB</small></span>
      </label>
      <div class="drop-busy" role="status"><span class="spinner"></span><span>Reading <b data-doc-file></b>…</span></div>
      <div class="drop-ready">
        <span class="drop-icon ok">${ICON.check}</span>
        <span class="drop-name"><b data-doc-name>${esc(values.docName)}</b><small data-doc-note>${hasDoc ? `${plural(values.docPages || 1, 'page')} · the panel will read it` : ''}</small></span>
        <button class="link-btn" type="button" data-doc-remove>Remove</button>
      </div>
      <p class="drop-error" role="alert" data-doc-error></p>
    </div>
    <textarea name="doc" hidden>${esc(values.doc)}</textarea>
    <input type="hidden" name="docName" value="${esc(values.docName)}">
    <input type="hidden" name="docPages" value="${esc(values.docPages ?? '')}">
    <button class="btn" type="submit">Open the case ${ICON.arrow}</button>
    <p class="fine">Free · ${left} of ${DAILY_LIMIT} hearings left today</p>
  </form>`;
};

const homeMasthead = ({ left, values = {}, errors = [] }) => `
<section class="hero wrap">
  <div class="hero-copy">
    <p class="eyebrow">The court is in session</p>
    <h1>Put your idea <em>on&nbsp;trial.</em></h1>
    <p class="lede">An Advocate argues for it, a Skeptic looks for the holes, and the Judge scores it out of 100. Type it in or attach a PDF. Live, in under a minute.</p>
    <ul class="bench-row" aria-label="The panel">${[...PANEL, JUDGE].map((p) => `
      <li class="${p.role}"><span class="seal">${p.initial}</span><span><b>${short(p)}</b><small>on ${providerLabel(p.providers[0])}</small></span></li>`).join('')}
    </ul>
  </div>${formView({ left, values, errors })}
</section>`;

const homeView = ({ recent: rows }) => `
<section class="steps" id="how" aria-labelledby="how-title">
  <div class="section-head"><p class="eyebrow">How a hearing works</p><h2 id="how-title">Three voices, one verdict</h2></div>
  <ol>${[...PANEL, JUDGE].map((p, i) => `
    <li class="step card ${p.role}">
      <div class="step-top"><span class="seal">${p.initial}</span><span class="step-no">0${i + 1}</span></div>
      <h3>${p.name}</h3>
      <p>${p.brief}</p>
      <blockquote>${p.quote}</blockquote>
      <span class="badge">on ${providerLabel(p.providers[0])}</span>
    </li>`).join('')}
  </ol>
</section>

<section class="docket" id="recent" aria-labelledby="recent-title">
  <div class="section-head"><p class="eyebrow">The docket</p><h2 id="recent-title">Recent verdicts</h2></div>
  ${rows.length
    ? `<ul class="docket-list">${rows.map((c) => `
    <li><a class="card" href="/cases/${c.id}">
      ${ring(c.score, 'mini')}
      <span class="row-main"><span class="row-title">${esc(c.title)}</span><span class="row-meta">${dateOf(c.created_at)}${c.doc_name ? ' · read from a PDF' : ''}</span></span>
      <span class="pill tone-${tone(c.score)}">${esc(c.label)}</span>
      <span class="row-go">${ICON.arrow}</span>
    </a></li>`).join('')}
  </ul>`
    : `<div class="empty card"><span class="seal judge">${JUDGE.initial}</span><p>No verdicts yet. Yours could be the first.</p></div>`}
</section>`;

// ---- case page
function trackerView(c, status) {
  const said = Object.fromEntries((c.transcript ?? []).map((m) => [m.role, m]));
  let interrupted = false;
  const steps = PANEL.map((p) => {
    const m = said[p.role];
    let state = m ? 'done' : 'waiting';
    if (!m && status === 'failed' && !interrupted) {
      state = 'failed';
      interrupted = true;
    }
    return { p, state, note: m ? `Spoke on ${m.provider}` : state === 'failed' ? 'Interrupted' : 'Waiting' };
  });
  const judgeState = status === 'done' ? 'done' : status === 'failed' && !interrupted ? 'failed' : 'waiting';
  steps.push({
    p: JUDGE,
    state: judgeState,
    note: judgeState === 'done' ? `Ruled ${Number(c.score)}/100` : judgeState === 'failed' ? 'Interrupted' : 'Waiting',
  });
  return `
  <ol class="tracker" aria-label="Hearing progress">${steps.map(({ p, state, note }) => `
    <li class="${p.role}" data-step="${p.role}" data-state="${state}"><span class="seal">${p.initial}</span><span><b>${short(p)}</b><small data-note>${esc(note)}</small></span></li>`).join('')}
  </ol>`;
}

const caseMasthead = (c) => `
<section class="case-head wrap">
  <a class="back" href="/">&larr; All cases</a>
  <p class="eyebrow">Case ${c.id.slice(0, 6).toUpperCase()} · ${dateOf(c.created_at)}</p>
  <h1>${esc(c.title)}</h1>
  ${c.pitch ? `<p class="pitch">${esc(c.pitch)}</p>` : ''}
  <div class="case-meta">
    ${c.doc_name ? `<a class="chip" href="#casefile" data-open-casefile>${ICON.file}<span>${esc(c.doc_name)} · ${plural(Number(c.doc_pages) || 1, 'page')}</span></a>` : ''}
    <button class="chip" type="button" data-copy>${ICON.link}<span>Copy link</span></button>
    <button class="chip" type="button" data-skip hidden>${ICON.forward}<span>Skip ahead</span></button>
  </div>${trackerView(c, statusOf(c))}
</section>`;

const speechView = (p, said) => `
    <section class="speech card ${p.role}" data-role="${p.role}" data-state="${said ? 'done' : 'waiting'}" aria-labelledby="${p.role}-name">
      <header>
        <span class="seal">${p.initial}</span>
        <div class="speech-who">
          <h2 id="${p.role}-name">${p.name}</h2>
          <p class="side">${p.side} · on <span class="provider">${esc(said?.provider ?? providerLabel(p.providers[0]))}</span></p>
        </div>
        <span class="state-pill" aria-hidden="true"></span>
      </header>
      <p class="speech-text">${said ? esc(said.text) : ''}</p>
      <p class="speech-wait">Waiting to speak…</p>
    </section>`;

const verdictView = (v, id) => `
    <div class="verdict card">
      <div class="verdict-top">
        <div class="ring big tone-${tone(v.total)}" style="--p:${Number(v.total)}"><b data-count="${Number(v.total)}">${Number(v.total)}</b><small>out of 100</small></div>
        <div class="verdict-ruling">
          <p class="eyebrow">${JUDGE.name} rules · on ${esc(v.provider)}</p>
          <p class="stamp tone-${tone(v.total)}">${esc(v.label)}</p>
          <p class="summary">${esc(v.summary)}</p>
        </div>
      </div>
      <ul class="criteria">${CRITERIA.map((c) => `
        <li>
          <div class="crit-head"><span>${c.label}</span><b>${Number(v.scores[c.key])}<small>/25</small></b></div>
          <div class="bar"><i style="--w:${Number(v.scores[c.key]) * 4}%"></i></div>
          <p>${esc(v.reasons?.[c.key])}</p>
        </li>`).join('')}
      </ul>
      <div class="notes">
        <div class="note good"><h3>Strongest point</h3><p>${esc(v.strength)}</p></div>${v.weakness ? `
        <div class="note weak"><h3>Weakest point</h3><p>${esc(v.weakness)}</p></div>` : ''}
      </div>${stepsOf(v).length ? `
      <section class="improve" aria-labelledby="improve-title">
        <div class="improve-head">
          <div><p class="eyebrow">The Judge's conclusion</p><h3 id="improve-title">How to improve</h3></div>
          <a class="btn ghost small" href="/?revise=${id}">${ICON.redo} Revise and re-run</a>
        </div>
        <ol class="improve-list">${stepsOf(v).map((s, i) => `
          <li style="--i:${i}">
            <span class="improve-no">${i + 1}</span>
            <div>
              <b>${esc(s.step)}</b>
              ${s.detail && s.detail !== s.step ? `<p>${esc(s.detail)}</p>` : ''}
              ${criterionLabel(s.raises) ? `<span class="badge">Raises ${criterionLabel(s.raises)}</span>` : ''}
            </div>
          </li>`).join('')}
        </ol>
      </section>` : ''}
    </div>`;

const waitingView = (status) => `
    <div class="verdict-wait card">
      <span class="seal">${JUDGE.initial}</span>
      <div>
        <p class="wait-text">${status === 'running' ? 'This hearing is in session. The verdict will appear here.' : 'The Judge will rule once both sides have spoken.'}</p>
        <noscript><p>Turn on JavaScript to watch the hearing live.</p></noscript>
      </div>
    </div>`;

const failedView = (id) => `
    <div class="verdict-wait card failed">
      <span class="seal">!</span>
      <div>
        <p class="wait-text">The hearing was cut short: an AI service did not answer.</p>
        <form method="post" action="/cases/${id}/retry"><button class="btn" type="submit">Hold the hearing again</button></form>
      </div>
    </div>`;

function caseView(c) {
  const status = statusOf(c);
  const said = Object.fromEntries((c.transcript ?? []).map((m) => [m.role, m]));
  return `
<article class="case" data-case="${c.id}" data-status="${status}">
  <div class="bench">${PANEL.map((p) => speechView(p, said[p.role])).join('')}
  </div>
  <section class="verdict-slot" id="verdict" aria-live="polite">${
    status === 'done' ? verdictView(c.verdict, c.id) : status === 'failed' ? failedView(c.id) : waitingView(status)
  }
  </section>${c.doc_text ? `
  <details class="casefile card" id="casefile">
    <summary>${ICON.file}<span>Case file: what the panel read from <b>${esc(c.doc_name)}</b></span></summary>
    <div class="casefile-text">${esc(c.doc_text)}</div>
  </details>` : ''}
  <p class="again"><a class="btn ghost" href="/">Put another idea on trial</a></p>
</article>`;
}

const messageView = (code, heading, text) => `
<section class="message">
  <p class="eyebrow">${code}</p>
  <h1>${heading}</h1>
  <p class="lede">${text}</p>
  <a class="btn" href="/">Back to the court</a>
</section>`;

// ---------------------------------------------------------------------------------------------- app
const app = express();
app.disable('x-powered-by');
if (process.env.VERCEL) app.set('trust proxy', 1); // behind a proxy, read the visitor's real IP

app.use((req, res, next) => {
  res.locals.startedAt = performance.now();
  res.set({
    // The browser may only load scripts, styles and data from this server.
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; " +
      "connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
  });
  next();
});
app.use(express.static(join(ROOT, 'public')));
app.use(express.urlencoded({ extended: false, limit: '64kb' })); // HTML forms (a PDF's text can come with one)
app.use(express.json({ limit: '64kb' })); // the JSON API

// Pages (HTML, rendered on the server)
app.get('/', async (req, res) => {
  // "Revise and re-run": /?revise=<case id> fills the form with that case and the Judge's advice.
  const from = typeof req.query.revise === 'string' ? await getCase(req.query.revise) : undefined;
  const values = from
    ? {
        title: from.title,
        pitch: from.pitch,
        doc: from.doc_text ?? '',
        docName: from.doc_name ?? '',
        docPages: from.doc_pages,
        advice: stepsOf(from.verdict).map((s) => s.step),
      }
    : {};
  const [rows, left] = await Promise.all([recentVerdicts(), hearingsLeft()]);
  render(res, {
    title: from ? `Revise: ${from.title}` : 'Put your idea on trial',
    page: 'home',
    masthead: homeMasthead({ left, values }),
    content: homeView({ recent: rows }),
  });
});

// The form posts here. On success: Post/Redirect/Get, so a refresh never opens the case twice.
app.post('/cases', async (req, res) => {
  const { idea, errors, id } = await openCase(req.body, req.ip);
  if (id) return res.redirect(303, `/cases/${id}`);
  const [rows, left] = await Promise.all([recentVerdicts(), hearingsLeft()]);
  render(res, {
    status: 422,
    title: 'Put your idea on trial',
    page: 'home',
    masthead: homeMasthead({ left, values: idea, errors }),
    content: homeView({ recent: rows }),
  });
});

app.get('/cases/:id', async (req, res, next) => {
  const c = await getCase(req.params.id);
  if (!c) return next(); // falls through to the 404 page
  render(res, { title: c.title, page: 'case', masthead: caseMasthead(c), content: caseView(c) });
});

app.post('/cases/:id/retry', async (req, res) => {
  const { id } = req.params;
  if (UUID.test(id)) {
    await db.query(
      `UPDATE ideacourt_cases SET status = 'pending', transcript = '[]'
       WHERE id = $1 AND (status = 'failed' OR (status = 'running' AND started_at < now() - interval '5 minutes'))`,
      [id],
    );
  }
  res.redirect(303, `/cases/${id}`);
});

// The live hearing: one HTTP response that stays open and sends events as the debate happens.
app.get('/cases/:id/live', async (req, res) => {
  const c = await getCase(req.params.id);
  if (!c) return res.status(404).end();
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  let open = true;
  res.on('close', () => { open = false; }); // the visitor left: the hearing still finishes and is saved
  const send = (event, data) => open && res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  if (['done', 'failed'].includes(statusOf(c))) {
    send('reload', {}); // already decided: the full page has the result
    return res.end();
  }
  // Only one hearing per case: claim it, so a second tab waits instead of starting another.
  const claimed = await db.query(
    `UPDATE ideacourt_cases SET status = 'running', started_at = now() WHERE id = $1 AND status = 'pending'`,
    [c.id],
  );
  if (!claimed.rowCount) {
    res.write('retry: 4000\n\n'); // the browser reconnects by itself in 4 seconds
    send('busy', {});
    return res.end();
  }

  const ping = setInterval(() => open && res.write(': still here\n\n'), 15_000);
  const idea = { title: c.title, pitch: c.pitch, doc: c.doc_text, docName: c.doc_name };
  const transcript = [];
  try {
    for (const speaker of PANEL) {
      const said = await speak(speaker, idea, transcript, {
        onStart: (provider) => send('speaker', { role: speaker.role, provider }),
        onToken: (text) => send('token', { role: speaker.role, text }),
      });
      transcript.push({ role: speaker.role, name: speaker.name, ...said });
      send('said', { role: speaker.role, ...said });
    }
    send('judging', {});
    const verdict = await judge(idea, transcript);
    await db.query(
      `UPDATE ideacourt_cases SET status = 'done', transcript = $2, verdict = $3, score = $4 WHERE id = $1`,
      [c.id, JSON.stringify(transcript), JSON.stringify(verdict), verdict.total],
    );
    // Same server-side template as a full page load, sent as an HTML fragment.
    send('verdict', { total: verdict.total, html: verdictView(verdict, c.id) });
  } catch (err) {
    console.error(`[case ${c.id.slice(0, 6)}] ${err.message}`);
    await db
      .query(`UPDATE ideacourt_cases SET status = 'failed', transcript = $2 WHERE id = $1`, [c.id, JSON.stringify(transcript)])
      .catch(() => {});
    send('failed', { html: failedView(c.id) });
  } finally {
    clearInterval(ping);
    if (open) res.end();
  }
});

// PDF upload: the file arrives as the raw request body. Only its text is kept (and sent back);
// the file itself is never stored.
app.post('/api/pdf', express.raw({ type: ['application/pdf', 'application/octet-stream'], limit: PDF_MAX_BYTES }), async (req, res) => {
  if (!allow('pdfs', req.ip, PDFS_PER_HOUR)) {
    return res.status(429).json({ error: 'That is a lot of uploads in one hour. Please wait a little.' });
  }
  const buffer = req.body;
  if (!Buffer.isBuffer(buffer) || !buffer.length) return res.status(400).json({ error: 'Choose a PDF to upload.' });
  if (buffer.subarray(0, 1024).indexOf('%PDF-') === -1) {
    return res.status(415).json({ error: 'That file is not a PDF. Export your document as a PDF and try again.' });
  }
  try {
    res.json({ name: pdfName(req.query.name), ...(await readPdf(buffer)) });
  } catch (err) {
    if (!(err instanceof PdfProblem)) throw err;
    res.status(422).json({ error: err.message });
  }
});

// A small JSON API (REST): the same data for other programs.
app.get('/api/cases', async (req, res) => {
  const rows = await recentVerdicts(20);
  res.json({
    cases: rows.map((c) => ({ id: c.id, title: c.title, score: c.score, label: c.label, createdAt: c.created_at, url: `/cases/${c.id}` })),
  });
});

app.get('/api/cases/:id', async (req, res) => {
  const c = await getCase(req.params.id);
  if (!c) return res.status(404).json({ error: 'No case with that id.' });
  res.json({
    id: c.id,
    title: c.title,
    pitch: c.pitch,
    document: c.doc_name ? { name: c.doc_name, pages: c.doc_pages } : null,
    status: statusOf(c),
    transcript: c.transcript,
    verdict: c.verdict,
    createdAt: c.created_at,
  });
});

app.post('/api/cases', async (req, res) => {
  const { errors, id } = await openCase(req.body, req.ip);
  if (!id) return res.status(422).json({ errors });
  res.status(201).json({ id, url: `/cases/${id}`, live: `/cases/${id}/live` });
});

// Not found, then errors
app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found.' });
  render(res, { status: 404, title: 'Not found', page: 'message', content: messageView('Error 404', 'No such case.', 'This page was never on the docket.') });
});

app.use((err, req, res, next) => {
  const status = err.status >= 400 && err.status < 500 ? err.status : 500; // e.g. 413 when a file is too big
  if (status === 500) console.error('[server]', err.message);
  if (res.headersSent) return res.end();
  if (req.path.startsWith('/api/')) {
    const error = status === 413 ? 'That file is too big: the limit is 4 MB.' : status === 500 ? 'Something went wrong on the server.' : 'Bad request.';
    return res.status(status).json({ error });
  }
  render(res, { status, title: 'Error', page: 'message', content: messageView(`Error ${status}`, 'The court is in recess.', 'Something went wrong on our side. Please try again in a moment.') });
});

if (!process.env.VERCEL) {
  app.listen(PORT, () => console.log(`IdeaCourt is in session on http://localhost:${PORT}`));
}
export default app; // lets a host such as Vercel run the app as a function
