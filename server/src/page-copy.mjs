// A stored page runs in a sandboxed frame with an opaque origin, where the browser may refuse
// navigator.clipboard.writeText (Safari, or a board without the frame's clipboard permission). Every served page gets
// this script before its own: writeText tries the native call, then a hidden textarea with execCommand('copy'), then
// asks the board (`{type:'forja-page-copy', text, id}` to the parent, answered by `{type:'forja-page-copied', ok, id}`).
// Plain JS (no build step): the server and the web mock (web/mock/server.mjs) serve the same script.
const SHIM = "(()=>{const nav=navigator,clip=nav.clipboard,native=clip&&typeof clip.writeText==='function'?clip.writeText.bind(clip):null;"
  + "const local=text=>{const area=document.createElement('textarea'),active=document.activeElement;area.value=text;area.setAttribute('readonly','');"
  + "area.style.cssText='position:fixed;top:0;left:0;opacity:0;pointer-events:none;font-size:16px';(document.body||document.documentElement).appendChild(area);"
  + "let ok=false;try{area.focus({preventScroll:true});area.select();area.setSelectionRange(0,text.length);ok=document.execCommand('copy')}catch(e){ok=false}"
  + "area.remove();try{active&&active.focus&&active.focus({preventScroll:true})}catch(e){}return ok};"
  + "let seq=0;const relay=text=>new Promise((resolve,reject)=>{if(parent===window)return reject(new Error('copy failed'));const id='c'+(++seq);"
  + "const done=e=>{if(e.source!==parent||!e.data||e.data.type!=='forja-page-copied'||e.data.id!==id)return;removeEventListener('message',done);clearTimeout(timer);e.data.ok?resolve():reject(new Error('copy failed'))};"
  + "const timer=setTimeout(()=>{removeEventListener('message',done);reject(new Error('copy timed out'))},5000);addEventListener('message',done);"
  + "parent.postMessage({type:'forja-page-copy',text,id},'*')});"
  + "const fallback=text=>local(text)?Promise.resolve():relay(text);"
  + "const writeText=function(text){text=String(text);if(!native)return fallback(text);let out;try{out=native(text)}catch(e){return fallback(text)}return Promise.resolve(out).catch(()=>fallback(text))};"
  + "try{if(clip)Object.defineProperty(clip,'writeText',{value:writeText,configurable:true,writable:true});else Object.defineProperty(nav,'clipboard',{value:{writeText},configurable:true})}catch(e){}})();";

export const PAGE_COPY_SHIM = `<script>${SHIM}</script>`;

/** The page with the copy script before its first script (or before </body>, or at the end when it has neither). */
export function withCopyShim(html) {
  if (/<script\b/i.test(html)) return html.replace(/<script\b/i, (tag) => PAGE_COPY_SHIM + tag);
  if (/<\/body\s*>/i.test(html)) return html.replace(/<\/body\s*>/i, (end) => PAGE_COPY_SHIM + end);
  return html + PAGE_COPY_SHIM;
}
