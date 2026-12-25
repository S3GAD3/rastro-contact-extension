import { buildEntity, mergeEntities } from "../core/entities.js";
import { pivotLinks } from "../core/pivots.js";


const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const send = msg => chrome.runtime.sendMessage(msg);
function hostPattern(value) {
  const url = new URL(value);
  return url.protocol + "//" + url.hostname + "/*";
}
function emptyCase() {
  return {id:"case-" + crypto.randomUUID(), current:null, historical:[], currentEntities:[],
    allEntities:[], snapshotsFound:0, snapshotsAnalyzed:0, snapshotFailures:[], crawledPages:[],
    running:false, createdAt:new Date().toISOString()};
}
let state = emptyCase();

init().catch(reportError);
function reportError(error) {
  $("#caseStatus").textContent = error.message || String(error);
  alert(error.message || String(error));
}

async function init() {
  const id = new URLSearchParams(location.search).get("case");
  const key = "pending:" + id;
  const pending = id && (await chrome.storage.session.get(key))[key];
  if (pending) {
    state = {...state, ...pending};
    processCurrent();
    await chrome.storage.session.remove(key);
  } else if (id) {
    await restore(id);
  }
  bind();
  await listCases();
  render();
  if (pending?.autoCrawl) await withJob(() => crawlSite(true));
}

async function restore(id) {
  const response = await send({type:"LOAD_CASE", caseId:id});
  if (!response.ok) throw new Error(response.error);
  if (!response.caseData) { alert("Este caso no está guardado. Puedes iniciar una nueva investigación."); return; }
  state = {...emptyCase(), ...response.caseData, running:false};
  correlate();
  history.replaceState(null, "", "?case=" + encodeURIComponent(id));
}

async function listCases() {
  const records = await chrome.storage.local.get(null);
  const select = $("#savedCases");
  select.length = 1;
  Object.entries(records).filter(([key]) => key.startsWith("case:"))
    .map(([,record]) => record).sort((a,b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .forEach(record => select.add(new Option((record.current?.host || "Caso") + " · " +
      new Date(record.createdAt).toLocaleString("es-ES"), record.id)));
}

async function withJob(work) {
  if (state.running) return;
  state.running = true;
  toggleRunning(true);
  try { await work(); }
  catch (error) { reportError(error); }
  finally {
    state.running = false;
    toggleRunning(false);
    hideProgress();
  }
}

function bind() {
  $$(".nav").forEach(btn => btn.addEventListener("click", () => showView(btn.dataset.view)));
  $("#scanCurrent").addEventListener("click", () => withJob(scanCurrentTab));
  $("#runHistorical").addEventListener("click", () => withJob(runHistorical));
  $("#cancel").addEventListener("click", cancelCase);
  $("#scanInternal").addEventListener("click", () => withJob(scanInternal));
  $("#crawlSite").addEventListener("click", () => withJob(() => crawlSite(false)));
  $("#saveCase").addEventListener("click", () => saveCase().catch(reportError));
  $("#exportJson").addEventListener("click", exportJson);
  $("#exportCsv").addEventListener("click", exportCsv);
  $("#newCase").addEventListener("click", newCase);
  $("#useTab").addEventListener("click", () => withJob(async () => {
    const tabId = Number($("#tabChoice").value);
    $("#tabDialog").close();
    const url = $("#tabChoice").selectedOptions[0].dataset.url;
    if (!await chrome.permissions.request({origins:[hostPattern(url)]})) return;
    const response = await send({type:"SCAN_TAB", tabId});
    if (!response.ok || !response.data) throw new Error(response.error || "La página no respondió.");
    state.tabId = tabId;
    state.current = response.data;
    processCurrent();
    render();
  }));
  $("#closeTabs").addEventListener("click", () => $("#tabDialog").close());
  $("#savedCases").addEventListener("change", async event => {
    const id = event.target.value;
    event.target.selectedIndex = 0;
    if (id) await chrome.tabs.create({url:chrome.runtime.getURL("ui/investigation.html?case=" + encodeURIComponent(id))});
  });
  chrome.runtime.onMessage.addListener(msg => {
    if (msg.type === "CRAWL_PROGRESS" && msg.caseId === state.id && state.running) setProgress(msg.completed, msg.total, "Rastreando sitio · " + msg.attempts + " URL visitadas");
    if (msg.type === "HISTORICAL_PROGRESS" && msg.caseId === state.id) setProgress(msg.completed, msg.total, "Analizando snapshots históricos…");
  });
}

async function scanCurrentTab() {
  if (!state.current?.url) {
    const tabs = (await chrome.tabs.query({currentWindow:true})).filter(tab => /^https?:\/\//i.test(tab.url));
    const dialog = $("#tabDialog");
    const select = $("#tabChoice");
    select.replaceChildren(...tabs.map(tab => {
      const option = new Option(tab.title + " · " + tab.url, tab.id);
      option.dataset.url = tab.url;
      return option;
    }));
    if (!tabs.length) return alert("Abre primero la web que quieres investigar.");
    dialog.showModal();
    return;
  }
  const tabs = await chrome.tabs.query({});
  const tab = tabs.find(t => t.id === state.tabId && t.url === state.current.url) ||
    tabs.find(t => t.url === state.current.url);
  if (!tab) return alert("Abre la URL de origen en otra pestaña para actualizar su captura.");
  const res = await send({type:"SCAN_TAB", tabId:tab.id});
  if (!res.ok || !res.data) throw new Error(res.error || "La página no respondió.");
  if (res.data.url !== state.current.url) throw new Error("La página de origen ha cambiado.");
  state.tabId = tab.id;
  state.current = res.data;
  processCurrent(); render();
}

function processCurrent() {
  if (!state.current) return;
  const src = state.current.url;
  const entities = [];
  for (const email of state.current.emails || []) entities.push(buildEntity({type: "email", value: email, source: src, confidence: 0.96}));
  for (const phone of state.current.phones || []) {
    const value = typeof phone === "string" ? phone : (phone.normalized || phone.raw || "");
    const confidence = typeof phone === "string" ? 0.78 : (phone.confidence || 0.78);
    if (value) entities.push(buildEntity({type: "phone", value, source: src, confidence, context: phone.context || "", meta: {country: phone.country || "", phoneType: phone.phoneType || "", extraction: phone.extraction || "dom"}}));
  }
  for (const item of state.current.social || []) {
    let host = "social"; try { host = new URL(item.href).hostname.replace(/^www\./, ""); } catch {}
    entities.push(buildEntity({type: "username", value: item.href, source: src, context: item.text || host, confidence: 0.9, meta: {platform: host}}));
  }
  const secondary = state.currentEntities.flatMap(item => {
    const sources = (item.sources || [item.source]).filter(url => url !== src);
    return sources.length ? [{...item, source:sources[0], sources}] : [];
  });
  state.currentEntities = mergeEntities([...entities, ...secondary]);
  correlate();
}

function correlate() { state.allEntities = mergeEntities([...state.currentEntities, ...state.historical]); }

async function runHistorical() {
  if (!state.current?.host) return alert("Analiza primero una página.");
  setProgress(0, 1, "Consultando índice CDX…");
  const res = await send({type: "START_HISTORICAL", domain: state.current.host, caseId: state.id, options: {maxSnapshots: 36, cdxLimit: 1200}});
  if (!res?.ok) {
    if (res?.error !== "Investigación cancelada") alert(res?.error || "Error durante el análisis histórico.");
    return;
  }
  state.historical = res.entities || [];
  state.snapshotFailures = res.snapshotFailures || [];
  state.snapshotsFound = res.snapshotsFound || 0;
  state.snapshotsAnalyzed = res.snapshotsAnalyzed || 0;
  correlate();
  render();
  showView("historical");
}

async function scanInternal() {
  const checked = $$("#interesting input:checked").map(i => i.value).slice(0, 12);
  if (!checked.length) return alert("Marca al menos una página de interés.");
  const origins = [...new Set(checked.map(hostPattern))];
  const granted = await chrome.permissions.request({origins});
  if (!granted) return alert("No se concedió acceso al sitio.");
  setProgress(0, checked.length, "Analizando páginas internas…");
  const res = await send({type: "FETCH_INTERNAL", caseId:state.id, urls: checked});
  if (res?.error === "Investigación cancelada") return;
  if (!res?.ok) { hideProgress(); return alert(res?.error || "No se pudieron analizar las páginas internas."); }
  const extra = [];
  let n = 0;
  for (const page of res.pages || []) {
    n += 1; setProgress(n, checked.length, "Analizando páginas internas…");
    if (!page.ok) continue;
    extra.push(...page.entities);
  }
  rememberPages(res.pages.map(({entities, ...page}) => ({...page, source:"selected"})));
  state.currentEntities = mergeEntities([...state.currentEntities, ...extra]); correlate(); hideProgress(); render();
  $("#crawlStatus").textContent = res.pages.filter(p => p.ok).length + " de " + checked.length + " páginas seleccionadas analizadas. Detalle en Fuentes.";
}

async function crawlSite(permissionAlreadyGranted = false) {
  if (!state.current?.url) return alert("Analiza primero una página.");
  let origin;
  try { origin = hostPattern(state.current.url); } catch { return alert("La URL no es válida."); }
  if (!permissionAlreadyGranted) {
    const granted = await chrome.permissions.request({origins:[origin]});
    if (!granted) return alert("No se concedió acceso al sitio.");
  }
  setProgress(0, 30, "Rastreando sitio actual…");
  $("#crawlStatus").textContent = "Rastreando hasta 30 páginas y 2 niveles de profundidad…";
  const res = await send({type:"CRAWL_SITE", caseId:state.id, startUrl:state.current.url, options:{maxPages:30,maxDepth:2}});
  if (res?.error === "Investigación cancelada") { $("#crawlStatus").textContent = "Rastreo detenido."; return; }
  if (!res?.ok) throw new Error(res?.error || "No se pudo rastrear el sitio.");
  const extra = [];
  const crawled = [];
  let done = 0;
  for (const page of res.pages || []) {
    done += 1; setProgress(done, Math.max(1, res.pages.length), "Extrayendo contactos del rastreo…");
    crawled.push({url:page.url, requestedUrl:page.requestedUrl, depth:page.depth, source:page.source, ok:page.ok, error:page.error || ""});
    if (page.ok) extra.push(...page.entities);
  }
  rememberPages(crawled);
  state.currentEntities = mergeEntities([...state.currentEntities, ...extra]);
  correlate(); render(); showView("current");
  const ok = crawled.filter(p=>p.ok).length, failed = crawled.length-ok;
  $("#crawlStatus").textContent = `${ok} páginas analizadas${failed ? ` · ${failed} no accesibles` : ""}. Profundidad máxima: ${res.maxDepth}.`;
}

function rememberPages(pages) {
  const records = new Map();
  for (const page of [...state.crawledPages, ...pages]) records.set(page.requestedUrl || page.url, page);
  state.crawledPages = [...records.values()];
}

async function cancelCase() {
  $("#cancel").disabled = true;
  $("#progressText").textContent = "Deteniendo análisis…";
  await send({type:"CANCEL_CASE", caseId:state.id});
}

async function saveCase() {
  const result = await send({type:"SAVE_CASE", caseData:{...state,running:false}});
  if (!result.ok) throw new Error(result.error);
  history.replaceState(null, "", "?case=" + encodeURIComponent(state.id));
  await listCases();
  $("#caseStatus").textContent = "Caso guardado localmente";
}

function newCase() {
  state = emptyCase();
  history.replaceState(null, "", location.pathname);
  $("#crawlStatus").textContent = "Selecciona las páginas de interés o rastrea el sitio.";
  render();
  showView("summary");
}

function render() {
  $("#scanCurrent").textContent = state.current ? "Actualizar página de origen" : "Elegir pestaña web";
  $("#domain").textContent = state.current?.host || "—";
  $("#title").textContent = state.current?.title || "RASTRO-CONTACT";
  $("#url").textContent = state.current?.url || "—"; $("#url").href = state.current?.url || "#";
  $("#caseStatus").textContent = state.current ? `Caso ${state.id}` : "Sin investigación";
  $("#mEmails").textContent = state.allEntities.filter(e=>e.type==="email").length;
  $("#mPhones").textContent = state.allEntities.filter(e=>e.type==="phone").length;
  $("#mSocial").textContent = state.currentEntities.filter(e=>e.type==="username").length;
  $("#mCrawled").textContent = (state.crawledPages || []).filter(p=>p.ok).length;
  $("#snapshotBadge").textContent = state.snapshotsFound ? `${state.snapshotsAnalyzed} analizadas · ${state.snapshotFailures.length} fallidas · ${state.snapshotsFound} indexadas` : "WAYBACK";
  renderEntities("#priority", state.allEntities.slice(0, 12));
  renderEntities("#currentResults", state.currentEntities);
  renderEntities("#historicalResults", state.allEntities.filter(e=>e.sourceType==="historical"||e.sourceType==="persistent"));
  renderInteresting(); renderTimeline();
  $("#sources").textContent = JSON.stringify({metadata: state.current?.meta || [], jsonLd: state.current?.jsonLd || [], crawledPages:state.crawledPages || [], snapshotFailures:state.snapshotFailures, snapshotsFound: state.snapshotsFound, snapshotsAnalyzed: state.snapshotsAnalyzed}, null, 2);
}

function renderEntities(selector, entities) {
  const el = $(selector); if (!entities.length) { el.innerHTML='<div class="empty">No hay resultados.</div>'; return; }
  el.innerHTML = entities.map(e => {
    const pivots = pivotLinks(e).slice(0,3).map(p=>`<a class="pivot" href="${esc(p.url)}" target="_blank" rel="noreferrer">${esc(p.label)}</a>`).join("");
    const links = (e.sources || [e.source]).filter(url => /^https?:\/\//i.test(url))
      .map(url => `<a href="${esc(url)}" target="_blank" rel="noreferrer">${esc(url)}</a>`).join("");
    return `<div class="entity"><div class="entity-main"><strong>${esc(e.normalized||e.raw)}</strong><small>${esc(e.context||e.sources?.[0]||e.source||"")}</small><details><summary>Fuentes (${e.sources?.length || 0})</summary>${links}</details></div><div class="entity-meta"><span class="chip ${e.sourceType}">${esc(e.sourceType)}</span><span class="chip">${Math.round((e.confidence||0)*100)}%</span>${pivots}</div></div>`;
  }).join("");
}

function renderInteresting(){ const el=$("#interesting"); const items=state.current?.interesting||[]; if(!items.length){el.innerHTML='<div class="empty">Sin páginas detectadas.</div>';return;} el.innerHTML=items.map((x,i)=>`<div class="checkrow"><input type="checkbox" id="u${i}" value="${esc(x.href)}" ${i<6?'checked':''}><label for="u${i}"><strong>${esc(x.text||new URL(x.href).pathname)}</strong><small>${esc(x.href)}</small></label></div>`).join(""); }
function renderTimeline(){ const el=$("#timeline"); const dated=state.allEntities.filter(e=>e.firstSeen||e.lastSeen); if(!dated.length){el.innerHTML='<div class="empty">Ejecuta el análisis histórico para construir la cronología.</div>';return;} const years=dated.flatMap(e=>[e.firstSeen,e.lastSeen]).filter(Boolean).map(t=>Number(String(t).slice(0,4))).filter(Boolean); const min=Math.min(...years),max=Math.max(...years); el.innerHTML=dated.map(e=>{const a=Number(String(e.firstSeen||e.lastSeen).slice(0,4)),b=Number(String(e.lastSeen||e.firstSeen).slice(0,4));const span=Math.max(1,max-min+1);const left=((a-min)/span)*100,width=Math.max(3,((b-a+1)/span)*100);return `<div class="timeline-row"><strong>${esc(e.normalized)}</strong><div class="timeline-bar"><i style="left:${left}%;width:${width}%"></i></div><small>${a}${b!==a?` — ${b}`:""}</small></div>`}).join(""); }
function showView(name){$$(".nav").forEach(b=>b.classList.toggle("active",b.dataset.view===name));$$(".view").forEach(v=>v.classList.add("hidden"));$(`#view-${name}`).classList.remove("hidden");}
function setProgress(done,total,text){$("#progressWrap").classList.remove("hidden");$("#progressText").textContent=text;$("#progressCount").textContent=`${done}/${total}`;$("#progressBar").style.width=`${total?Math.min(100,(done/total)*100):0}%`;}
function hideProgress(){$("#progressWrap").classList.add("hidden");}
function toggleRunning(running) {
  for (const id of ["runHistorical","crawlSite","scanInternal","scanCurrent","newCase","saveCase","savedCases"])
    $("#" + id).disabled = running;
  $("#cancel").disabled = !running;
}
function exportJson() {
  download("json", JSON.stringify({...state, running:false}, null, 2), "application/json");
}

function exportCsv() {
  const rows = [["tipo", "valor", "estado", "confianza", "primera_aparicion", "ultima_aparicion", "fuentes"]];
  for (const entity of state.allEntities) {
    rows.push([entity.type, entity.normalized, entity.sourceType, entity.confidence,
      entity.firstSeen, entity.lastSeen, (entity.sources || [entity.source]).join(" | ")]);
  }
  const content = rows.map(row => row.map(csvCell).join(",")).join("\r\n");
  download("csv", "\uFEFF" + content, "text/csv;charset=utf-8");
}

async function download(extension, content, type) {
  const url = URL.createObjectURL(new Blob([content], {type}));
  const filename = "rastro-contact-" + (state.current?.host || "caso") + "." + extension;
  try {
    await chrome.downloads.download({url, filename, saveAs:true});
  } catch (error) {
    reportError(error);
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
}

function csvCell(value) {
  let text = String(value ?? "");
  if (/^\s*[=+@-]/.test(text)) text = "'" + text;
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

function esc(v){return String(v??"").replace(/[&<>\"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));}
