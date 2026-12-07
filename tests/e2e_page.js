// Page script for the ffclaude end-to-end test page.
window.appState = { count: 0, nameEvents: [], keyLog: [], submitted: null };

document.getElementById('counter').addEventListener('click', () => {
  window.appState.count += 1;
  document.getElementById('count').textContent = String(window.appState.count);
});

// Like a React controlled input: record what input events report.
document.getElementById('name').addEventListener('input', (e) => {
  window.appState.nameEvents.push(e.target.value);
});

document.getElementById('keys').addEventListener('keydown', (e) => {
  window.appState.keyLog.push({ key: e.key, keyCode: e.keyCode });
});

document.getElementById('form').addEventListener('submit', (e) => {
  e.preventDefault();
  const data = {
    name: document.getElementById('name').value,
    color: document.getElementById('color').value,
    agree: document.getElementById('agree').checked,
  };
  window.appState.submitted = data;
  document.getElementById('out-form').textContent = `Submitted: ${JSON.stringify(data)}`;
});

document.getElementById('upload').addEventListener('change', (e) => {
  const f = e.target.files[0];
  document.getElementById('out-file').textContent = f ? `File: ${f.name} (${f.size} bytes)` : 'No file';
});

console.log('page loaded', { ok: true });
console.error('test error from page');
fetch('/api/data?token=secret123&q=1').then((r) => r.json()).then((j) => console.info('api says', j.message));

// Dialogs and popovers for the Escape checks.
window.appState.dialogEvents = [];
const dlg = document.getElementById('dlg');
dlg.addEventListener('cancel', () => window.appState.dialogEvents.push('cancel'));
dlg.addEventListener('close', () => window.appState.dialogEvents.push('close'));
document.getElementById('dlg-keep').addEventListener('cancel', (e) => e.preventDefault());
document.getElementById('open-dialog').addEventListener('click', () => {
  dlg.showModal();
  document.getElementById('dlg-input').focus();
});
// Like many sites: cancel the instant close, animate out, then close it.
const anim = document.getElementById('dlg-anim');
anim.addEventListener('cancel', (e) => { e.preventDefault(); setTimeout(() => anim.close(), 300); });
