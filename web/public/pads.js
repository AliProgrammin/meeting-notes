// The notes that a person types. They stay in this browser until the server has them, so no word is lost.
import { api } from './ui.js';

const NAME = 'pad ';
const unsaved = new Map(Object.keys(localStorage).filter(k => k.startsWith(NAME)).map(k => [k.slice(NAME.length), localStorage.getItem(k)]));
let timer = null, tell = () => {};

export const unsavedPad = id => unsaved.get(id);
/** Call `run` with 'Saving', 'Saved' or 'Not saved' after each change. */
export const onPad = run => { tell = run; };

export function typed(id, text) {
  unsaved.set(id, text);
  try { localStorage.setItem(NAME + id, text); } catch { /* full or blocked: the server gets it soon */ }
  tell('Saving');
  clearTimeout(timer);
  timer = setTimeout(sendPads, 700);
}

/** Send what the server does not have. Never fails: it tries again until it works. */
export async function sendPads({ keepalive = false } = {}) {
  clearTimeout(timer);
  let failed = false;
  for (const [id, text] of [...unsaved]) {
    try { await api('PUT', `/meetings/${id}/pad`, { text }, { keepalive: keepalive && text.length < 15_000 }); } catch (e) {
      if (e.status !== 404) { failed = true; continue; } // 404: the meeting was deleted
    }
    if (unsaved.get(id) === text) { unsaved.delete(id); localStorage.removeItem(NAME + id); }
  }
  if (failed) { tell('Not saved'); timer = setTimeout(sendPads, 4000); } else if (!unsaved.size) tell('Saved');
}

addEventListener('online', () => sendPads());
addEventListener('pagehide', () => sendPads({ keepalive: true }));
document.addEventListener('visibilitychange', () => { if (document.hidden && unsaved.size) sendPads({ keepalive: true }); });
if (unsaved.size) sendPads();
