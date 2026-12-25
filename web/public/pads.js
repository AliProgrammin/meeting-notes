// The notes that a person types. They stay in this browser until the server has them, so no word is lost.
import { api, me, signedIn } from './ui.js';

const NAME = 'pad ';
const read = key => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
const unsaved = new Map(Object.keys(localStorage).filter(k => k.startsWith(NAME)).map(k => [k.slice(NAME.length), read(k)]).filter(([, p]) => p));
let timer = null, tell = () => {};

const mine = () => [...unsaved].filter(([, p]) => p.owner === me.email);
export const unsavedPad = id => (unsaved.get(id)?.owner === me.email ? unsaved.get(id).text : undefined);
/** Call `run` with 'Saving', 'Saved' or 'Not saved' after each change. */
export const onPad = run => { tell = run; };

export function typed(id, text) {
  const pad = { text, owner: me.email };
  unsaved.set(id, pad);
  try { localStorage.setItem(NAME + id, JSON.stringify(pad)); } catch { /* full or blocked: the server gets it soon */ }
  tell('Saving');
  clearTimeout(timer);
  timer = setTimeout(sendPads, 700);
}

/** Send what the server does not have. Never fails: it tries again until it works. */
export async function sendPads({ keepalive = false } = {}) {
  clearTimeout(timer);
  let failed = false;
  for (const [id, pad] of mine()) {
    try { await api('PUT', `/meetings/${id}/pad`, { text: pad.text }, { owner: pad.owner, keepalive: keepalive && pad.text.length < 15_000 }); } catch (e) {
      if (e.status !== 404) { failed = true; continue; } // 404: the meeting was deleted
    }
    if (unsaved.get(id) === pad) { unsaved.delete(id); localStorage.removeItem(NAME + id); }
  }
  if (failed) { tell('Not saved'); timer = setTimeout(sendPads, 4000); } else if (!mine().length) tell('Saved');
}

addEventListener('online', () => sendPads());
addEventListener('pagehide', () => sendPads({ keepalive: true }));
document.addEventListener('visibilitychange', () => { if (document.hidden && mine().length) sendPads({ keepalive: true }); });
signedIn.then(async () => {
  // Typed before the page knew the person. Only the owner of a meeting can open it.
  for (const [id, pad] of unsaved) if (!pad.owner) try { await api('GET', `/meetings/${id}`); typed(id, unsaved.get(id).text); } catch { /* not theirs */ }
  if (mine().length) sendPads();
}, () => {});
