// IdeaCourt in the browser. Every page arrives fully built by the server (server-side rendering);
// this file adds the extras: the form helpers, PDF upload (pick a file or drag it in), a copy-link
// button, and the live hearing, which listens to the server's event stream (Server-Sent Events).

const $ = (selector, root = document) => root.querySelector(selector);
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ------------------------------------------------------------------------- the form (home page)
const form = $('.case-form');
if (form) {
  const title = $('#title', form);
  const pitch = $('#pitch', form);
  const counter = $('[data-counter]', form);
  const submit = $('button[type="submit"]', form);
  const submitHtml = submit.innerHTML;

  const count = () => { counter.textContent = `${pitch.value.length} / ${pitch.maxLength}`; };
  pitch.addEventListener('input', count);
  count();

  const examples = [
    {
      title: 'Library seat finder',
      pitch: 'A web app that shows which study seats in the university library are free right now, using cheap desk sensors and student check-ins, so students stop walking floor to floor during exam weeks.',
    },
    {
      title: 'Leftover meal alerts',
      pitch: 'Campus cafes post their leftover meals at closing time and nearby students get a phone alert to buy them at half price, cutting food waste and giving students cheaper dinners.',
    },
    {
      title: 'Live campus bus tracker',
      pitch: 'Bus drivers share their phone location and students see the university buses live on a map with arrival times, so they spend less time waiting at the stops.',
    },
  ];
  let next = 0;
  $('[data-example]', form).addEventListener('click', () => {
    const example = examples[next++ % examples.length];
    title.value = example.title;
    pitch.value = example.pitch;
    count();
    submit.focus();
  });

  setUpPdf(form, pitch, submit);

  form.addEventListener('submit', () => {
    submit.disabled = true;
    submit.textContent = 'Opening the case…';
  });
  // The Back button can show this page from memory: make the button usable again.
  addEventListener('pageshow', () => {
    submit.disabled = false;
    submit.innerHTML = submitHtml;
  });
}

/** PDF upload: the file goes to the server, which sends back its text; the text goes with the form. */
function setUpPdf(form, pitch, submit) {
  const drop = $('[data-drop]', form);
  drop.hidden = false; // the drop zone needs JavaScript, so it only appears when JavaScript runs
  const fileInput = $('#pdf', drop);
  const fields = {
    doc: $('textarea[name="doc"]', form),
    name: $('input[name="docName"]', form),
    pages: $('input[name="docPages"]', form),
  };
  const showError = (text) => { $('[data-doc-error]', drop).textContent = text; };
  // With a PDF attached, the description becomes optional.
  const needPitch = (needed) => {
    pitch.required = needed;
    if (needed) pitch.setAttribute('minlength', '30');
    else pitch.removeAttribute('minlength');
    $('[data-optional]', form).hidden = needed;
  };
  needPitch(!fields.doc.value); // a revised case can arrive with its PDF already attached
  const clear = () => {
    fields.doc.value = '';
    fields.name.value = '';
    fields.pages.value = '';
    fileInput.value = '';
    drop.dataset.state = 'empty';
    needPitch(true);
  };

  async function read(file) {
    showError('');
    if (!file) return;
    if (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) {
      showError('That is not a PDF. Export your document as a PDF and try again.');
      return;
    }
    if (file.size > 4 * 1024 * 1024) {
      showError('That PDF is over 4 MB. Try a smaller export.');
      return;
    }
    drop.dataset.state = 'busy';
    $('[data-doc-file]', drop).textContent = file.name;
    submit.disabled = true;
    try {
      const res = await fetch(`/api/pdf?name=${encodeURIComponent(file.name)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/pdf' },
        body: file,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'That PDF could not be read.');
      fields.doc.value = data.text;
      fields.name.value = data.name;
      fields.pages.value = data.pages;
      $('[data-doc-name]', drop).textContent = data.name;
      $('[data-doc-note]', drop).textContent =
        `${plural(data.pages, 'page')} · ${data.trimmed ? 'the panel reads the first part' : 'the panel will read all of it'}`;
      drop.dataset.state = 'ready';
      needPitch(false);
    } catch (err) {
      clear();
      showError(err instanceof TypeError ? 'Could not reach the server. Please try again.' : err.message);
    } finally {
      submit.disabled = false;
    }
  }

  fileInput.addEventListener('change', () => read(fileInput.files[0]));
  $('[data-doc-remove]', drop).addEventListener('click', () => {
    clear();
    showError('');
    fileInput.focus();
  });

  // Drag and drop: a file dropped anywhere on the page is read (instead of the browser opening it).
  // Dragged text is left alone, so it can still be dropped into the boxes.
  const isFile = (event) => event.dataTransfer?.types.includes('Files');
  addEventListener('dragover', (event) => {
    if (!isFile(event)) return;
    event.preventDefault();
    drop.classList.add('over');
  });
  addEventListener('dragleave', (event) => {
    if (!event.relatedTarget) drop.classList.remove('over'); // the pointer left the window
  });
  addEventListener('drop', (event) => {
    if (!isFile(event)) return;
    event.preventDefault();
    drop.classList.remove('over');
    read(event.dataTransfer?.files[0]);
  });
}

// ------------------------------------------------------------------- case page: links and case file
$('[data-copy]')?.addEventListener('click', async (event) => {
  const label = $('span', event.currentTarget);
  try {
    await navigator.clipboard.writeText(location.href);
    label.textContent = 'Link copied';
  } catch {
    label.textContent = 'Copy the address bar instead';
  }
});

$('[data-open-casefile]')?.addEventListener('click', () => { $('#casefile').open = true; });

// ---------------------------------------------------------------- the live hearing (case page)
const hearing = $('.case[data-status="pending"], .case[data-status="running"]');
if (hearing) listen(hearing);

// The AI writes far faster than anyone reads. Words are held in a queue and shown at a steady
// reading pace, with a short pause between speakers and a moment for the Judge to weigh the case.
const MS_PER_CHAR = 15; // about 65 characters a second: a full hearing reads in about half a minute
const PAUSE_BETWEEN_SPEAKERS = 1100;
const JUDGE_WEIGHS_FOR = 2600;

function listen(caseEl) {
  const slot = $('#verdict');
  const skip = $('[data-skip]');
  const narrow = matchMedia('(max-width: 900px)');
  const speech = (role) => $(`.speech[data-role="${role}"]`);
  const say = (text) => { const el = $('.wait-text', slot); if (el) el.textContent = text; };
  const step = (role, state, note) => {
    const el = $(`.tracker [data-step="${role}"]`);
    if (!el) return;
    el.dataset.state = state;
    $('[data-note]', el).textContent = note;
  };
  const show = (el) => { if (narrow.matches && !fast) el.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' }); };

  let fast = false; // "Skip ahead" shows everything at once
  const sleep = (ms) => (fast || ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms)));
  skip.hidden = false;
  skip.addEventListener('click', () => {
    fast = true;
    skip.hidden = true;
  });

  // Events wait their turn in this queue, so the page plays the hearing back in order, at its own pace.
  const queue = [];
  let playing = false;
  async function play() {
    if (playing) return;
    playing = true;
    while (queue.length) {
      const [handler, data] = queue.shift();
      await handler(data);
    }
    playing = false;
  }

  const source = new EventSource(`/cases/${caseEl.dataset.case}/live`);
  const on = (name, handler, { last = false } = {}) =>
    source.addEventListener(name, (event) => {
      if (last) source.close(); // the hearing is over: stop the browser from reconnecting
      queue.push([handler, JSON.parse(event.data)]);
      play();
    });

  let lastRole = null;
  on('speaker', async ({ role, provider }) => {
    if (lastRole && lastRole !== role) await sleep(PAUSE_BETWEEN_SPEAKERS);
    lastRole = role;
    const el = speech(role);
    el.dataset.state = 'speaking';
    $('.provider', el).textContent = provider;
    $('.speech-text', el).textContent = ''; // also clears a half speech if the other AI had to step in
    step(role, 'active', `Speaking on ${provider}…`);
    show(el);
    await sleep(600); // a breath before the first words
  });

  // append() adds plain text: whatever the AI writes is never treated as HTML.
  on('token', async ({ role, text }) => {
    const el = $('.speech-text', speech(role));
    for (const word of text.match(/\s*\S+\s*|\s+/g) ?? []) {
      el.append(word);
      await sleep(word.length * MS_PER_CHAR);
    }
  });

  on('said', async ({ role, text, provider }) => {
    const el = speech(role);
    $('.speech-text', el).textContent = text;
    $('.provider', el).textContent = provider;
    el.dataset.state = 'done';
    step(role, 'done', `Spoke on ${provider}`);
  });

  let weighingSince = 0;
  on('judging', async () => {
    await sleep(PAUSE_BETWEEN_SPEAKERS);
    slot.dataset.state = 'judging';
    say('Both sides have spoken. The Judge is weighing the case…');
    step('judge', 'active', 'Weighing the case…');
    show(slot);
    weighingSince = performance.now();
  });

  // The verdict comes as HTML built by the same server template as a full page load (escaped there).
  on('verdict', async ({ total, html }) => {
    await sleep(JUDGE_WEIGHS_FOR - (performance.now() - weighingSince));
    caseEl.dataset.status = 'done';
    skip.hidden = true;
    delete slot.dataset.state;
    slot.innerHTML = html;
    step('judge', 'done', `Ruled ${total}/100`);
    countUp($('[data-count]', slot));
    slot.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
  }, { last: true });

  on('failed', async ({ html }) => {
    caseEl.dataset.status = 'failed';
    skip.hidden = true;
    delete slot.dataset.state;
    slot.innerHTML = html;
    document.querySelectorAll('.tracker [data-state="active"]').forEach((el) => {
      el.dataset.state = 'failed';
      $('[data-note]', el).textContent = 'Interrupted';
    });
  }, { last: true });

  // Another tab is already holding this hearing. The server closes the stream and the browser
  // reconnects by itself every few seconds until the verdict is in.
  source.addEventListener('busy', () => say('This hearing is running in another tab. The verdict will appear here.'));

  // The case was already decided: the server-rendered page has everything.
  source.addEventListener('reload', () => {
    source.close();
    location.reload();
  });

  source.addEventListener('error', () => {
    if (source.readyState === EventSource.CLOSED && caseEl.dataset.status !== 'done') {
      say('Lost the connection to the court. Refresh the page to see the result.');
    }
  });
}

/** Counts the score up from 0, like a tally. */
function countUp(el) {
  if (!el || calm) return;
  const target = Number(el.dataset.count);
  const start = performance.now();
  const tick = (now) => {
    const progress = Math.min(1, (now - start) / 1700);
    el.textContent = Math.round(target * (1 - (1 - progress) ** 3));
    if (progress < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
