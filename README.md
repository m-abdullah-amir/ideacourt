# IdeaCourt

*Put your idea on trial.*

Type an idea (or attach a PDF about it) and two AI speakers argue about it live: the **Advocate** makes the case for it, the **Skeptic** makes the case against it. Then the **Judge** scores it out of 100 and gives three steps to improve it. You can revise the idea and run the hearing again.

**Live:** https://ideacourt-app.vercel.app

IdeaCourt is the small sibling of [FYP Court](https://github.com/m-abdullah-amir/fyp-court): the same idea, built from **five code files** with plain HTML, CSS, JavaScript, Node.js and Express.

| Role | What it does | AI provider | Falls back to |
|---|---|---|---|
| **Advocate** | The strongest reasons to build the idea | Gemini (`gemini-3.5-flash-lite`) | Groq |
| **Skeptic** | The risks and why it might not work | Groq (`openai/gpt-oss-120b`) | Gemini |
| **Judge** | Scores four criteria (25 each) and suggests 3 improvements | Groq | Gemini |

Scores: **80+** Excellent idea, **65+** Strong idea, **45+** Promising, below that Needs rework.

## The five code files

| File | Lines | What it does |
|---|---|---|
| `server.js` | ~660 | The Express server: renders every page on the server, reads PDFs, saves cases in PostgreSQL, streams the hearing live (Server-Sent Events), and serves a small JSON API |
| `ai.js` | ~240 | The panel: calls Gemini and Groq over HTTPS (both speak the OpenAI-style chat API), one stepping in if the other fails; the Judge answers in JSON |
| `views/page.html` | ~40 | The HTML layout every page is rendered into (`{{title}}`, `{{content}}` and so on) |
| `public/style.css` | ~470 | The styles: courtroom colours, cards, the live transcript, the verdict, mobile layout |
| `public/app.js` | ~300 | The browser side: the form, PDF upload, and the live hearing (EventSource), paced so people can read along |

Everything else is configuration: `package.json`, `vercel.json`, `.env.example`, `.gitignore`.

## Tech stack

- **Languages:** JavaScript (server and browser), HTML, CSS, SQL, JSON.
- **Frontend:** server-rendered HTML pages, one stylesheet, one browser script. No framework, no build step.
- **Backend:** Node.js 20+ with Express 5; `pg` for PostgreSQL, `unpdf` to read PDFs, `dotenv` for local settings.
- **Database:** PostgreSQL on Supabase, one table (`ideacourt_cases`), created on first start.
- **AI:** Google Gemini and Groq, free tiers.
- **Hosting:** Vercel (Hobby plan, free).

## How it works

1. The home page form sends the idea with `POST /cases`. The server checks it, saves a `pending` case and redirects (303) to the case page (Post/Redirect/Get).
2. The case page opens `GET /cases/:id/live`, a Server-Sent Events stream. The server runs the hearing and sends each speech word by word, then the verdict.
3. The transcript and verdict are saved in the database, so a finished case reloads instantly and can be shared by its link.

### Routes

| Method | Path | Returns |
|---|---|---|
| GET | `/` | Home page: the form and recent cases |
| POST | `/cases` | Creates a case, then redirects (303) to it |
| GET | `/cases/:id` | The case page |
| POST | `/cases/:id/retry` | Runs a failed hearing again |
| GET | `/cases/:id/live` | The live hearing (Server-Sent Events) |
| POST | `/api/pdf` | Reads a PDF's text (send the raw PDF bytes) |
| GET | `/api/cases` | Recent cases (JSON) |
| GET | `/api/cases/:id` | One case with its transcript and verdict (JSON) |
| POST | `/api/cases` | Creates a case (JSON): 201, or 422 with the problems |

## Run it locally

You need Node.js 20.11 or newer, a PostgreSQL database (a free Supabase project works) and free API keys from Google AI Studio (Gemini) and GroqCloud.

```bash
npm install
cp .env.example .env    # then fill in the values (never commit .env)
npm start               # http://localhost:3000
```

`npm run dev` restarts the server when a file changes.

### Settings (`.env`)

| Name | Needed | What it is |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection string (on Vercel, use Supabase's transaction pooler, port 6543) |
| `GEMINI_API_KEY` | yes | Google AI Studio key |
| `GROQ_API_KEY` | yes | GroqCloud key |
| `GEMINI_MODEL` | no | Default `gemini-3.5-flash-lite` |
| `GROQ_MODEL` | no | Default `openai/gpt-oss-120b` |
| `DAILY_LIMIT` | no | Hearings per day for the whole site, default 30 |
| `PORT` | no | Default 3000 |

## Deploy on Vercel

`vercel.json` tells Vercel this is an Express app, lets a hearing run for up to 300 seconds and bundles `views/`. Add the settings above as environment variables in the Vercel project (mark the keys and `DATABASE_URL` as sensitive), then deploy.

## Limits and safety

- **Input:** title 3 to 80 characters; pitch 30 to 600 characters (or a PDF instead).
- **PDFs:** up to 4 MB and 30 pages, with selectable text (scans are refused); the panel reads the first 4,000 characters.
- **Rate limits:** 6 hearings and 15 PDFs per visitor per hour, and 30 hearings a day for the whole site, to stay inside the free AI quotas.
- **Safety:** every piece of user, PDF and AI text is HTML-escaped; SQL queries are parameterised; a Content Security Policy blocks inline scripts; row-level security is on for the table; keys live only in environment variables.
- **It's an opinion.** The verdict is an AI opinion, not a grade.

## Presentation

`presentation/IdeaCourt-Presentation.pptx` is the 12-slide class presentation, with speaker notes and fonts embedded. The presenter guide PDF stays local (PDFs are git-ignored).

## Course

Web Technologies, Ms. Sofia Mukhtiyar, COMSATS University Islamabad, Wah Campus.

| Member | Roll number |
|---|---|
| Muhammad Abdullah | FA24-BCS-173 |
| Uswa Sajjad | FA24-BCS-176 |
| Fasih ul Hassan | FA24-BCS-216 |
| Muhammad Junaid | FA24-BCS-167 |
