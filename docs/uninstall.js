'use strict';

// Apps Script web app URL (ends in /exec).
const FEEDBACK_URL = 'https://script.google.com/macros/s/AKfycbyktWXzJLMH9ePv6Ol3T_JIuBOQq-uVHrIBJTehp5wBnn6pgJc6XSOKGsjnnGCDtio/exec';
const ISSUES_URL = 'https://github.com/ayaan-qadri/page-anchor/issues';
const BROWSERS = ['chrome', 'firefox', 'edge', 'safari', 'opera'];
const MAX_FILES = 3;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const FILE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime'];

// Values must match REASONS in the feedback Apps Script. No question means it sends on click.
const REASONS = [
  { value: 'Just trying it out', label: 'Just trying it out' },
  { value: 'Only needed it once', label: 'Only needed it once' },
  { value: 'Not what I needed', label: 'Not what I needed', question: 'What were you hoping it would do?' },
  { value: 'Did not work on a site', label: "Didn't work on a site", question: 'Which site, and what went wrong?', placeholder: 'e.g. example.com - drawings disappeared after scrolling', files: true },
  { value: 'Slowed pages down', label: 'Slowed pages down', question: 'Which site felt slow, and when?', placeholder: 'e.g. long pages while drawing', files: true },
  { value: 'Missing a feature', label: 'Missing a feature', question: 'Which feature would have made you stay?', files: true },
  { value: 'Hard to use', label: 'Hard to use', question: 'What was confusing?', files: true },
  { value: 'Switched to another tool', label: 'Switched to another tool', question: 'Which tool, and what does it do better?' },
  { value: 'Other', label: 'Other', question: 'What happened?', required: true, files: true },
];

const params = new URLSearchParams(location.search);
const rawVersion = params.get('v') || '';
const rawBrowser = (params.get('browser') || '').toLowerCase();
const version = /^[0-9.]{1,20}$/.test(rawVersion) ? rawVersion : 'unknown';
const browser = BROWSERS.includes(rawBrowser) ? rawBrowser : 'unknown';

const $ = (id) => document.getElementById(id);
const stepReason = $('step-reason');
const stepDetails = $('step-details');
const reasonsBox = $('reasons');
const prompt = $('prompt');
const thanks = $('thanks');
const details = $('details');
const detailsLabel = $('details-label');
const detailsHint = $('details-hint');
const attach = $('attach');
const fileInput = $('files');
const drop = $('drop');
const fileList = $('file-list');
const send = $('send');
const status = $('status');
const reasonStatus = $('reason-status');

let current = null;
let files = [];
let sending = false;

for (const reason of REASONS) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'chip';
  button.textContent = reason.label;
  button.addEventListener('click', () => pick(reason, button));
  reasonsBox.append(button);
}

function pick(reason, button) {
  if (sending) return;
  current = reason;
  if (!reason.question) {
    button.classList.add('chip-active');
    submit(reasonStatus, button);
    return;
  }
  $('picked-reason').textContent = reason.label;
  detailsLabel.textContent = reason.question;
  details.placeholder = reason.placeholder || '';
  details.required = Boolean(reason.required);
  detailsHint.textContent = reason.required ? '' : 'Optional, but it helps a lot.';
  attach.hidden = !reason.files;
  if (!reason.files) setFiles([]);
  status.textContent = '';
  prompt.hidden = true;
  stepReason.hidden = true;
  stepDetails.hidden = false;
  details.focus();
}

$('change').addEventListener('click', () => {
  stepDetails.hidden = true;
  stepReason.hidden = false;
  prompt.hidden = false;
  reasonsBox.querySelector('.chip')?.focus();
});

function formatSize(bytes) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function setFiles(next) {
  files = next;
  fileList.replaceChildren(
    ...files.map((file, index) => {
      const item = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'file-name';
      name.textContent = `${file.name} (${formatSize(file.size)})`;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'link-btn';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', `Remove ${file.name}`);
      remove.addEventListener('click', () => {
        setFiles(files.filter((_, i) => i !== index));
        fileInput.focus();
      });
      item.append(name, remove);
      return item;
    }),
  );
}

function addFiles(incoming) {
  const next = [...files];
  let problem = '';
  for (const file of incoming) {
    if (!FILE_TYPES.includes(file.type)) problem = `${file.name} is not a supported image or video.`;
    else if (next.length >= MAX_FILES) problem = `You can attach up to ${MAX_FILES} files.`;
    else if (next.reduce((sum, f) => sum + f.size, file.size) > MAX_TOTAL_BYTES) problem = 'Files must be 25 MB or less in total.';
    else next.push(file);
  }
  setFiles(next);
  status.textContent = problem;
}

fileInput.addEventListener('change', () => {
  addFiles([...fileInput.files]);
  fileInput.value = '';
});

for (const type of ['dragenter', 'dragover']) {
  drop.addEventListener(type, (event) => {
    event.preventDefault();
    drop.classList.add('drop-active');
  });
}
for (const type of ['dragleave', 'drop']) {
  drop.addEventListener(type, () => drop.classList.remove('drop-active'));
}
drop.addEventListener('drop', (event) => {
  event.preventDefault();
  addFiles([...event.dataTransfer.files]);
});

function toBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function showThanks() {
  prompt.hidden = true;
  stepReason.hidden = true;
  stepDetails.hidden = true;
  thanks.hidden = false;
  thanks.focus();
}

function showError(target, retry) {
  target.textContent = 'Could not send right now. You can also ';
  const link = document.createElement('a');
  link.href = ISSUES_URL;
  link.textContent = 'leave feedback on GitHub';
  link.rel = 'noopener noreferrer';
  target.append(link, '.');
  if (retry) {
    retry.disabled = false;
    retry.textContent = 'Try again';
  }
}

async function submit(target, trigger) {
  if (!current || sending) return;
  if (stepDetails.website.value) {
    showThanks();
    return;
  }
  const text = current.question ? details.value.trim() : '';
  if (current.required && !text) {
    target.textContent = 'Please tell us a little about what happened.';
    details.focus();
    return;
  }

  sending = true;
  target.textContent = '';
  if (trigger === send) {
    send.disabled = true;
    send.textContent = files.length ? 'Uploading...' : 'Sending...';
  } else {
    reasonsBox.setAttribute('aria-busy', 'true');
    target.textContent = 'Sending...';
  }

  try {
    if (!FEEDBACK_URL) throw new Error('Feedback address not set');
    const encoded = current.files ? await Promise.all(files.map(async (file) => ({ data: await toBase64(file) }))) : [];
    // A plain-text body avoids a CORS preflight, which Apps Script cannot answer.
    const response = await fetch(FEEDBACK_URL, {
      method: 'POST',
      body: JSON.stringify({ reason: current.value, details: text, version, browser, files: encoded }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.ok) throw new Error('Rejected');
    showThanks();
  } catch {
    if (trigger === send) {
      showError(target, send);
    } else {
      trigger.classList.remove('chip-active');
      showError(target);
    }
  } finally {
    sending = false;
    reasonsBox.removeAttribute('aria-busy');
  }
}

stepDetails.addEventListener('submit', (event) => {
  event.preventDefault();
  submit(status, send);
});
