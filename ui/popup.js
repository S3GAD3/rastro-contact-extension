const target = document.querySelector("#target");
const analyze = document.querySelector("#analyze");
const openConsole = id => chrome.tabs.create({
  url: chrome.runtime.getURL("ui/investigation.html" + (id ? "?case=" + encodeURIComponent(id) : ""))
});
let activeTab;

async function init() {
  analyze.disabled = true;
  try {
    [activeTab] = await chrome.tabs.query({active: true, currentWindow: true});
    const supported = /^https?:\/\//i.test(activeTab?.url || "");
    target.textContent = supported ? activeTab.url : "Abre una página HTTP o HTTPS para analizarla.";
    target.title = target.textContent;
    analyze.disabled = !supported;
  } catch (error) {
    target.textContent = error.message;
  }
}

document.querySelector("#open").addEventListener("click", () => openConsole());
analyze.addEventListener("click", async () => {
  analyze.disabled = true;
  try {
    const origin = new URL(activeTab.url);
    const autoCrawl = await chrome.permissions.request({origins: [origin.protocol + "//" + origin.hostname + "/*"]});
    const scan = await chrome.runtime.sendMessage({type: "SCAN_TAB", tabId: activeTab.id});
    if (!scan.ok || !scan.data) throw new Error(scan.error || "La página no respondió.");
    if (new URL(scan.data.url).origin !== origin.origin) throw new Error("La pestaña ha cambiado. Abre de nuevo la extensión.");
    const id = "case-" + crypto.randomUUID();
    await chrome.storage.session.set({["pending:" + id]: {
      id, current: scan.data, tabId: activeTab.id, autoCrawl, createdAt: new Date().toISOString()
    }});
    await openConsole(id);
    window.close();
  } catch (error) {
    target.textContent = error.message;
    analyze.disabled = false;
  }
});
init();
