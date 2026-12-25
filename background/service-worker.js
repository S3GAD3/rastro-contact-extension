import { fetchCdx } from "../historical/cdx.js";
import { selectSnapshots } from "../historical/selector.js";
import { extractFromHtml } from "../historical/extract.js";
import { mergeEntities } from "../core/entities.js";
import { extractEntitiesFromHtml } from "../core/contact-extract.js";

const controllers = new Map();
const sleep = ms => new Promise(r => setTimeout(r, ms));

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handle(message, sender).then(sendResponse).catch(err => sendResponse({ok: false, error: err.message || String(err)}));
  return true;
});

async function handle(message) {
  switch (message.type) {
    case "GET_ACTIVE_TAB": {
      const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
      return {ok: true, tab: tab ? {id: tab.id, url: tab.url, title: tab.title} : null};
    }
    case "SCAN_TAB":
      return scanTab(message.tabId);
    case "START_HISTORICAL":
      return runJob(message.caseId, signal => runHistorical(message.domain, message.caseId, message.options || {}, signal));
    case "CANCEL_CASE": {
      controllers.get(message.caseId)?.abort();

      return {ok: true};
    }
    case "FETCH_INTERNAL":
      return runJob(message.caseId, signal => fetchInternalPages(message.urls || [], signal));
    case "CRAWL_SITE":
      return runJob(message.caseId, signal => crawlSite(message.startUrl, message.options || {}, signal, message.caseId));
    case "SAVE_CASE":
      await chrome.storage.local.set({[`case:${message.caseData.id}`]: message.caseData});
      return {ok: true};
    case "LOAD_CASE": {
      const key = `case:${message.caseId}`;
      const result = await chrome.storage.local.get(key);
      return {ok: true, caseData: result[key] || null};
    }
    default:
      return {ok: false, error: "Mensaje desconocido"};
  }
}

async function runJob(caseId, work) {
  if (controllers.has(caseId)) throw new Error("Hay un análisis en curso en este caso.");
  const controller = new AbortController();
  controllers.set(caseId, controller);
  try {
    const result = await work(controller.signal);
    controller.signal.throwIfAborted();
    return result;
  } catch (error) {
    if (controller.signal.aborted) throw new Error("Investigación cancelada");
    throw error;
  } finally {
    controllers.delete(caseId);
  }
}

async function readLimited(response, limit = 3_000_000) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) return text + decoder.decode();
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error("Contenido demasiado grande");
      }
      text += decoder.decode(value, {stream:true});
    }
  } finally {
    reader.releaseLock();
  }
}

const CRAWL_PRIORITY = [
  /contact|contacto|kontakt|contatti/i,
  /aviso[-_]?legal|legal|impressum/i,
  /about|quienes[-_]?somos|empresa|company|team|equipo/i,
  /support|soporte|help|ayuda|customer[-_]?service/i,
  /privacy|privacidad|terms|terminos|cookies/i,
  /location|ubicacion|delegacion|oficina|office|store|tienda/i
];

async function crawlSite(startUrl, options, signal, caseId) {
  const start = new URL(startUrl);
  if (!/^https?:$/.test(start.protocol)) throw new Error("La URL inicial no es compatible");
  const maxPages = Math.min(Math.max(Number(options.maxPages) || 30, 1), 60);
  const maxDepth = Math.min(Math.max(Number(options.maxDepth) || 2, 0), 3);
  const maxBytes = 3_000_000;
  const origin = start.origin;
  const queue = [];
  const queued = new Set();
  const visited = new Set();
  const pages = [];
  let attempts = 0;
  let successful = 0;

  const enqueue = (value, depth, score = 0, source = "link") => {
    try {
      const url = new URL(value, start.href);
      url.hash = "";
      if (url.origin !== origin || !/^https?:$/.test(url.protocol)) return;
      if (/\.(?:jpe?g|png|gif|svg|webp|ico|pdf|zip|rar|7z|docx?|xlsx?|pptx?|mp[34]|avi|mov|css|js|woff2?|ttf)(?:$|\?)/i.test(url.href)) return;
      const key = canonicalUrl(url);
      if (queued.has(key) || visited.has(key)) return;
      queued.add(key);
      queue.push({url: url.href, key, depth, score: score + priorityScore(url.href), source});
      queue.sort((a, b) => b.score - a.score || a.depth - b.depth);
    } catch {}
  };

  enqueue(start.href, 0, 1000, "initial");
  for (const path of ["/contact", "/contacto", "/aviso-legal", "/legal", "/about", "/quienes-somos", "/empresa", "/equipo", "/support", "/soporte", "/privacy", "/privacidad"]) {
    enqueue(new URL(path, origin).href, 1, 35, "common-path");
  }
  for (const sitemapUrl of [new URL("/sitemap.xml", origin).href, new URL("/sitemap_index.xml", origin).href]) {
    try {
      signal.throwIfAborted();
      const res = await fetch(sitemapUrl, {signal, credentials:"omit", redirect:"follow", cache:"no-store"});
      if (!res.ok) continue;
      if (new URL(res.url || sitemapUrl).origin !== origin) continue;
      const xml = await readLimited(res);
      for (const loc of extractSitemapLocations(xml).slice(0, 300)) enqueue(loc, 1, 90, "sitemap");
    } catch { signal.throwIfAborted(); }
  }

  while (queue.length && successful < maxPages && attempts < maxPages * 2) {
    signal.throwIfAborted();
    const item = queue.shift();
    queued.delete(item.key);
    if (visited.has(item.key)) continue;
    visited.add(item.key);
    attempts += 1;
    try {
      const res = await fetch(item.url, {signal, credentials:"omit", redirect:"follow", cache:"no-store"});
      const finalUrl = new URL(res.url || item.url);
      if (finalUrl.origin !== origin) throw new Error("Redirección fuera del sitio");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const type = (res.headers.get("content-type") || "").toLowerCase();
      if (type && !type.includes("text/html") && !type.includes("application/xhtml+xml")) throw new Error(`Contenido no HTML (${type})`);
      const length = Number(res.headers.get("content-length") || 0);
      if (length > maxBytes) throw new Error("Página demasiado grande");
      const html = await readLimited(res);
      pages.push({url: finalUrl.href, requestedUrl:item.url, depth:item.depth, source:item.source, ok:true, entities:mergeEntities(extractEntitiesFromHtml(html, finalUrl.href))});
      successful += 1;
      if (item.depth < maxDepth) {
        for (const link of extractHtmlLinks(html, finalUrl.href)) enqueue(link.url, item.depth + 1, link.score, "link");
      }
    } catch (e) {
      pages.push({url:item.url, depth:item.depth, source:item.source, ok:false, error:e.message || String(e)});
    }
    chrome.runtime.sendMessage({type:"CRAWL_PROGRESS", caseId, completed:successful, total:maxPages, attempts}).catch(() => {});
  }
  return {ok:true, pages, visited:visited.size, pending:queue.length, maxPages, maxDepth};
}

function canonicalUrl(url) {
  const copy = new URL(url.href);
  for (const key of [...copy.searchParams.keys()]) if (/^(?:utm_|fbclid|gclid|mc_)/i.test(key)) copy.searchParams.delete(key);
  copy.pathname = copy.pathname.replace(/\/{2,}/g, "/");
  if (copy.pathname.length > 1) copy.pathname = copy.pathname.replace(/\/$/, "");
  return copy.href;
}

function priorityScore(value) {
  return CRAWL_PRIORITY.reduce((score, rx, index) => rx.test(value) ? Math.max(score, 100 - index * 10) : score, 0);
}

function decodeBasicEntities(value = "") {
  return value.replace(/&amp;/gi,"&").replace(/&#x2f;/gi,"/").replace(/&#47;/g,"/").replace(/&quot;/gi,'"').replace(/&#39;/g,"'");
}

function extractHtmlLinks(html, base) {
  const out = new Map();
  for (const match of String(html).matchAll(/<a\b[^>]*?href\s*=\s*(?:["']([^"']+)["']|([^\s>]+))/gi)) {
    const raw = decodeBasicEntities(match[1] || match[2] || "").trim();
    if (!raw || /^(?:#|mailto:|tel:|javascript:|data:)/i.test(raw)) continue;
    try {
      const url = new URL(raw, base).href;
      const score = priorityScore(`${url} ${match[0].slice(0, 300)}`);
      if (!out.has(url) || out.get(url).score < score) out.set(url, {url, score});
    } catch {}
  }
  return [...out.values()];
}

function extractSitemapLocations(xml) {
  const out = [];
  for (const match of String(xml).matchAll(/<loc\b[^>]*>([\s\S]*?)<\/loc>/gi)) out.push(decodeBasicEntities(match[1].trim()));
  return out;
}

async function scanTab(tabId) {
  const result = await chrome.scripting.executeScript({target: {tabId}, func: pageScanner});
  return {ok: true, data: result?.[0]?.result || null};
}

async function fetchInternalPages(urls, signal) {
  const out = [];
  for (const url of urls.slice(0, 12)) {
    signal.throwIfAborted();
    try {
      const res = await fetch(url, {signal, credentials: "omit", redirect: "follow", cache: "no-store"});
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      if (contentType && !contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
        throw new Error(`Contenido no HTML (${contentType})`);
      }
      const contentLength = Number(res.headers.get("content-length") || 0);
      if (contentLength > 3_000_000) throw new Error("Página demasiado grande para análisis automático");
      const html = await readLimited(res);
      const finalUrl = res.url || url;
      if (new URL(finalUrl).origin !== new URL(url).origin) throw new Error("Redirección fuera del sitio");
      out.push({url:finalUrl, requestedUrl:url, ok:true, entities:mergeEntities(extractEntitiesFromHtml(html, finalUrl))});
    } catch (e) {
      out.push({url, ok: false, error: e.message || String(e)});
    }
  }
  return {ok: true, pages: out};
}

async function runHistorical(domain, caseId, options, signal) {
  const rows = await fetchCdx(domain, {signal, limit: options.cdxLimit || 1200});
  const selected = selectSnapshots(rows, options.maxSnapshots || 36);
  const entities = [];
  let completed = 0;
  const failures = [];

  for (const snap of selected) {
    if (signal.aborted) throw new Error("Investigación cancelada");
    const archived = `https://web.archive.org/web/${snap.timestamp}id_/${snap.original}`;
    try {
      const res = await fetchWithRetry(archived, signal, 2);
      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      if (contentType && !contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
        throw new Error(`Snapshot no HTML (${contentType})`);
      }
      const contentLength = Number(res.headers.get("content-length") || 0);
      if (contentLength > 3_000_000) throw new Error("Snapshot demasiado grande para análisis automático");
      const html = await readLimited(res);
      entities.push(...extractFromHtml(html, archived, snap.timestamp));
    } catch (e) {
      if (signal.aborted) throw e;
      failures.push({url:archived, timestamp:snap.timestamp, error:e.message});
    }
    completed += 1;
    chrome.runtime.sendMessage({type: "HISTORICAL_PROGRESS", caseId, completed, total: selected.length}).catch(() => {});
    await sleep(450);
  }

  return {ok: true, snapshotsFound: rows.length, snapshotsAnalyzed: completed - failures.length, snapshotFailures: failures, entities: mergeEntities(entities)};
}

async function fetchWithRetry(url, signal, retries) {
  let last;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetch(url, {signal, cache: "no-store"});
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res;
    } catch (e) {
      last = e;
      if (signal.aborted || attempt >= retries || /^HTTP 4(?!29)/.test(e.message)) break;
      await sleep(700 * (2 ** attempt));
    }
  }
  throw last;
}

function pageScanner() {
  const SOCIAL_HOSTS = ["linkedin.com", "instagram.com", "facebook.com", "x.com", "twitter.com", "t.me", "telegram.me", "github.com", "youtube.com", "tiktok.com", "wa.me", "discord.gg", "discord.com"];
  const PRIORITY = [/(contact|contacto)/i, /(aviso-legal|legal|impressum)/i, /(about|quienes-somos|empresa|team|equipo)/i, /(privacy|privacidad|terms|terminos)/i, /(support|soporte|help|ayuda)/i];
  const EMAIL_RX = /[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+/gi;
  const PHONE_RX = /(?<![\w@])(?:\+|00)?\d[\d\s().\-/]{6,22}\d(?![\w@])/g;
  const PHONE_HINT = /\b(?:tel(?:e?f(?:ono)?)?|phone|mobile|m[oó]vil|whatsapp|fax|contacto|contact|call|llama(?:r)?|atenci[oó]n al cliente)\b/i;
  const BAD_PHONE = /\b(?:iban|bic|swift|vat|cif|nif|dni|isbn|ean|sku|pedido|order|factura|invoice|postal|cp\.?|zip|timestamp|fecha|date|id|ref(?:erencia)?|cookie|analytics|pixel|version|versi[oó]n|width|height|precio|price|importe|amount)\b/i;

  const decodeEntities = (text="") => text
    .replace(/&#x([0-9a-f]+);?/gi, (_,h)=>(parseInt(h, 16) <= 0x10ffff ? String.fromCodePoint(parseInt(h, 16)) : "�"))
    .replace(/&#([0-9]+);?/g, (_,d)=>(parseInt(d, 10) <= 0x10ffff ? String.fromCodePoint(parseInt(d, 10)) : "�"))
    .replace(/&commat;/gi,"@").replace(/&period;/gi,".").replace(/&nbsp;/gi," ").replace(/&amp;/gi,"&");
  const deobfuscate = (text="") => decodeEntities(text)
    .replace(/\s*(?:\[at\]|\(at\)|\{at\}|\[arroba\]|\(arroba\)|\sarroba\s|\sat\s)\s*/gi,"@")
    .replace(/\s*(?:\[dot\]|\(dot\)|\{dot\}|\[punto\]|\(punto\)|\spunto\s|\sdot\s)\s*/gi,".")
    .replace(/\\u0040/gi,"@").replace(/\\x40/gi,"@").replace(/\\u002e/gi,".").replace(/\\x2e/gi,".")
    .replace(/\s*@\s*/g,"@").replace(/\s*\.\s*/g,".");
  const validEmail = (v="") => {
    v=v.trim().replace(/[),.;:]+$/,'');
    if(!v||v.length>254||/\.\./.test(v)) return false;
    const parts=v.split('@'); if(parts.length!==2||!parts[0]||!parts[1]||parts[0].length>64||!parts[1].includes('.')) return false;
    if(/\.(?:png|jpe?g|gif|svg|webp|css|js|woff2?|ttf|ico)$/i.test(parts[1])) return false;
    if(/^(?:example|test|email|name|user|usuario|correo)@/i.test(v)) return false;
    return true;
  };
  const addEmails = (set, text="") => {
    const normalized=deobfuscate(text);
    for(const hit of normalized.match(EMAIL_RX)||[]){ const v=hit.replace(/[),.;:]+$/,'').toLowerCase(); if(validEmail(v)) set.add(v); }
  };
  const cfDecode = enc => {
    if(!/^[0-9a-f]+$/i.test(enc||'')||enc.length<4||enc.length%2) return '';
    try{const key=parseInt(enc.slice(0,2),16);let out='';for(let i=2;i<enc.length;i+=2)out+=String.fromCharCode(parseInt(enc.slice(i,i+2),16)^key);return validEmail(out)?out.toLowerCase():'';}catch{return '';}
  };
  const digits = v => String(v||'').replace(/\D/g,'');
  const assessPhone = (raw, context='', explicit=false) => {
    let value=String(raw||'').trim().replace(/^tel:/i,'').split(/[?;]/)[0].trim();
    if(!value||/\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(value)) return null;
    let ds=digits(value); if(ds.length<8||ds.length>15||/^(\d)\1{7,}$/.test(ds)) return null;
    if(/^(?:19|20)\d{6,}$/.test(ds)&&!explicit) return null;
    let normalized=value.replace(/[^0-9+]/g,''); if(normalized.startsWith('00')) normalized='+'+normalized.slice(2); ds=digits(normalized);
    let confidence=explicit?.99:.45, country='', phoneType='possible';
    let es=ds; if(es.startsWith('34')&&es.length===11) es=es.slice(2);
    if(es.length===9&&/^[6789]/.test(es)){normalized='+34'+es;country='ES';phoneType=/^[67]/.test(es)?'mobile':'fixed_or_service';confidence=Math.max(confidence,explicit?.99:.72);}
    else if(normalized.startsWith('+')&&ds.length>=8&&ds.length<=15){confidence=Math.max(confidence,explicit?.99:.66);}
    else if(!explicit){return null;}
    const c=String(context||'').replace(/\s+/g,' ').slice(0,300);
    if(PHONE_HINT.test(c)) confidence+=.18;
    if(BAD_PHONE.test(c)) confidence-=.30;
    confidence=Math.max(0,Math.min(1,confidence));
    if(!explicit&&confidence<.62) return null;
    return {raw:value,normalized,confidence,country,phoneType,context:c};
  };

  const bodyText = document.body?.innerText || "";
  const html = document.documentElement?.innerHTML || "";
  const emails = new Set();
  const phones = new Map();
  addEmails(emails, bodyText); addEmails(emails, html);

  // Examine attributes and data fields too; many themes hide contacts outside visible text.
  for (const el of document.querySelectorAll('[href],[data-email],[data-mail],[data-contact],[content],[value]')) {
    for (const attr of ['href','data-email','data-mail','data-contact','content','value']) {
      const v=el.getAttribute?.(attr); if(v) addEmails(emails,v);
    }
  }

  const links = [...document.querySelectorAll("a[href]")].map(a => ({href: a.href, rawHref:a.getAttribute('href')||'', text: (a.innerText || a.getAttribute("aria-label") || a.getAttribute('title') || "").trim().slice(0, 160)}));
  for(const x of links.filter(x=>/^mailto:/i.test(x.rawHref))){
    let val=x.rawHref.replace(/^mailto:/i,'').split('?')[0]; try{val=decodeURIComponent(val)}catch{}
    addEmails(emails,val);
  }

  for (const el of document.querySelectorAll("[data-cfemail]")) {
    const out=cfDecode(el.getAttribute("data-cfemail")); if(out) emails.add(out);
  }

  // High-confidence phone sources first.
  for(const x of links.filter(x=>/^tel:/i.test(x.rawHref))){
    let val=x.rawHref.replace(/^tel:/i,''); try{val=decodeURIComponent(val)}catch{}
    const p=assessPhone(val,`tel: ${x.text}`,true); if(p) phones.set(p.normalized,p);
  }
  // Structured data is usually reliable.
  for(const s of document.querySelectorAll('script[type="application/ld+json"]')){
    const raw=s.textContent||''; addEmails(emails,raw);
    try{
      const data=JSON.parse(raw); const stack=[data];
      while(stack.length){const v=stack.pop();if(Array.isArray(v)){stack.push(...v);continue;}if(!v||typeof v!=='object')continue;for(const [k,val] of Object.entries(v)){if(/^(telephone|phone|faxNumber)$/i.test(k)&&typeof val==='string'){const p=assessPhone(val,k,true);if(p)phones.set(p.normalized,p);} if(/^(email)$/i.test(k)&&typeof val==='string')addEmails(emails,val); if(val&&typeof val==='object')stack.push(val);}}
    }catch{}
  }
  // Visible-text candidates require contextual evidence and strict ES/international validation.
  for(const m of bodyText.matchAll(PHONE_RX)){
    const raw=m[0], start=Math.max(0,m.index-90), end=Math.min(bodyText.length,m.index+raw.length+90), ctx=bodyText.slice(start,end);
    const p=assessPhone(raw,ctx,false); if(p){const prev=phones.get(p.normalized);if(!prev||p.confidence>prev.confidence)phones.set(p.normalized,p);}
  }

  const social = links.filter(x => { try { return SOCIAL_HOSTS.some(h => new URL(x.href).hostname === h || new URL(x.href).hostname.endsWith("." + h)); } catch { return false; } });
  const internal = links.filter(x => { try { return new URL(x.href).origin === location.origin; } catch { return false; } });
  const interesting = internal.map(x => ({...x, score: PRIORITY.reduce((s, rx, i) => rx.test(`${x.href} ${x.text}`) ? Math.max(s, 100 - i * 10) : s, 0)})).filter(x => x.score > 0).sort((a,b) => b.score - a.score);
  const uniqueInteresting = [...new Map(interesting.map(x => [x.href.split("#")[0], x])).values()].slice(0, 20);
  const jsonLd = [...document.querySelectorAll('script[type="application/ld+json"]')].map(s => s.textContent).filter(Boolean).slice(0, 20);
  const meta = [...document.querySelectorAll("meta[name], meta[property]")].map(m => ({name: m.getAttribute("name") || m.getAttribute("property"), content: m.getAttribute("content") || ""})).filter(x => x.content).slice(0, 100);

  return {
    url: location.href,
    origin: location.origin,
    host: location.hostname.replace(/^www\./, ""),
    title: document.title,
    emails: [...emails],
    phones: [...phones.values()],
    social,
    interesting: uniqueInteresting,
    jsonLd,
    meta,
    scannedAt: new Date().toISOString()
  };
}
