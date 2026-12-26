// Regression suite: each case reproduces a bug seen on a real site, against a minimal
// page with the same structure. Runs in an isolated Chrome (see rig.ts).
//
//   npm test              all cases, in parallel shards
//   npm test -- iframe    only cases whose name contains "iframe"

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { freemem, tmpdir } from "node:os";
import { Bridge } from "../src/bridge";
import { Doppel } from "../src/tools";
import { launch, PORT, Route, serve } from "./rig";

// Every page reports what happened to it as `GOT <x>` lines, readable in a snapshot.
const page = (body: string): string =>
  `<!doctype html><meta charset=utf-8><title>fixture</title><style>body{margin:20px;font:16px sans-serif}.gap{height:1500px}.hide{position:absolute;opacity:0;width:0;height:0}</style><p id=log>GOT nothing</p><script>const got=t=>{const l=document.getElementById("log");l.textContent=(l.textContent==="GOT nothing"?"":l.textContent+", ")+"GOT "+t}</script>${body}`;

interface Ctx {
  d: Doppel;
  bridge: Bridge;
  dropExtension(): Promise<void>; // restart the extension's worker, as an update or crash does
  dir: string;
  url(path: string, host?: string): string;
  open(body: string): Promise<string>; // serve this body, go there, return the snapshot
  route(path: string, r: Route): void;
  ref(snap: string, text: string): number;
  got(): Promise<string>;
  eval(js: string): Promise<unknown>; // what the page itself says, to check against
  click(snap: string, text: string): Promise<string>;
}
type Case = [name: string, run: (c: Ctx) => Promise<void>];

function check(ok: unknown, why: string): void {
  if (!ok) throw new Error(why);
}
function eq(actual: unknown, want: unknown): void {
  check(JSON.stringify(actual) === JSON.stringify(want), `expected ${JSON.stringify(want)}, got ${JSON.stringify(actual)}`);
}
async function fails(p: Promise<unknown>, needle: string): Promise<void> {
  const e = await p.then(() => null, (x: Error) => x);
  check(e, `expected a failure mentioning "${needle}"`);
  check(e!.message.includes(needle), `expected "${needle}" in: ${e!.message}`);
}
const until = async (f: () => Promise<boolean>, ms = 3000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await f()) return true;
  return false;
};

const CASES: Case[] = [
  ["click below the fold", async (c) => eq(await c.click(await c.open(`<div class=gap></div><button onclick="got(1)">Deep</button><div class=gap></div>`), "Deep"), "GOT 1")],
  ["click a styled radio through its label", async (c) =>
    eq(await c.click(await c.open(`<style>label::before{content:"";display:inline-block;width:20px;height:20px;background:#999}</style><input class=hide type=radio id=r onchange="got(1)"><label for=r>Beads</label>`), "radio"), "GOT 1")],
  ["click a hidden checkbox that has no label", async (c) =>
    eq(await c.click(await c.open(`<input class=hide type=checkbox aria-label=Accept onchange="got(this.checked)"><span>Accept</span>`), "checkbox"), "GOT true")],
  ["label of a display:none radio is clickable", async (c) =>
    eq(await c.click(await c.open(`<label style="cursor:pointer"><input type=radio name=s style="display:none" onchange="got('S')"><span>Small</span></label><label style="cursor:pointer"><input type=radio name=s style="display:none" onchange="got('M')"><span>Medium</span></label>`), "Medium"), "GOT M")],
  ["click a button made of shadow DOM", async (c) =>
    eq(await c.click(await c.open(`<x-b role=button tabindex=0 aria-label=Shad></x-b><script>const h=document.querySelector("x-b");h.attachShadow({mode:"open"}).innerHTML="<div style='width:100px;height:40px'><i>ic</i></div>";h.onclick=()=>got(1)</script>`), "Shad"), "GOT 1")],
  ["click a component button with slotted text", async (c) =>
    eq(await c.click(await c.open(`<x-b>Slotted</x-b><script>const h=document.querySelector("x-b");h.attachShadow({mode:"open"}).innerHTML="<button><slot></slot></button>";h.shadowRoot.querySelector("button").onclick=()=>got(1)</script>`), "button"), "GOT 1")],
  ["plain elements with click listeners get refs", async (c) => {
    const s = await c.open(`<div id=a>Tile A</div><div id=b style="cursor:pointer"><b>Tile B</b></div><p>Just text</p><script>a.addEventListener("click",()=>got("A"));b.onclick=()=>got("B")</script>`);
    check(!/Just text.*\[/.test(s), "plain text must not get a ref");
    eq(await c.click(s, "Tile A"), "GOT A");
    eq(await c.click(s, "Tile B"), "GOT A, GOT B");
  }],
  ["delegated clicks: pointer elements get refs, the delegate does not", async (c) => {
    const s = await c.open(`<div id=root><span style="cursor:pointer" data-n=1>One</span> <span style="cursor:pointer" data-n=2>Two</span></div><script>root.onclick=e=>got(e.target.dataset.n)</script>`);
    eq(s.split("\n").filter((l) => l.includes("[")).length, 2);
    eq(await c.click(s, "Two"), "GOT 2");
  }],
  ["a clickable wrapper that only repeats its link gets no ref", async (c) => {
    const s = await c.open(`<p>Text<sup style="cursor:pointer" onclick="1"><a href="#n">[163]</a></sup></p>`);
    eq(s.split("\n").filter((l) => l.includes("[163]")).length, 1);
  }],
  ["clickables in collapsed or inert content get no ref", async (c) => {
    const s = await c.open(`<div hidden=until-found><a href="#a">Collapsed</a><b style="cursor:pointer">Folded</b></div><div inert><b style="cursor:pointer">Inert</b></div><b style="cursor:pointer">Live</b>`);
    c.ref(s, "Live");
    check(!/Collapsed|Folded|Inert/.test(s), s);
  }],
  ["unnamed icon button is listed", async (c) =>
    eq(await c.click(await c.open(`<div class="close-x" style="cursor:pointer;width:24px;height:24px" onclick="got('closed')"><svg width=24 height=24><path d="M0 0L24 24"/></svg></div>`), "close-x"), "GOT closed")],
  ["row link lying under its own row content", async (c) =>
    eq(await c.click(await c.open(`<ul><li><div style="position:relative" onclick="got('row')"><div role=link tabindex=0 aria-label="Flight 1" style="position:absolute;inset:0"></div><div style="position:relative;cursor:pointer"><div>8:20 AM</div><button onclick="event.stopPropagation();got('details')">Details</button></div></div></ul>`), "Flight 1"), "GOT row")],
  ["zero-size button inside a clickable card", async (c) =>
    eq(await c.click(await c.open(`<div style="cursor:pointer;width:400px;height:60px" onclick="got('card')"><div role=button tabindex=0 aria-label="Post y" style="width:0;height:0"></div><div>Body</div></div>`), "Post y"), "GOT card")],
  ["a popup over the target is refused and named", async (c) => {
    const s = await c.open(`<button onclick="got(1)">Buy</button><div role=dialog aria-label="Cookie choices" style="position:fixed;inset:0;background:#fff;cursor:pointer"><button>OK</button></div>`);
    await fails(c.d.click(c.ref(s, "Buy")), 'covered by dialog "Cookie choices"');
    eq(await c.got(), "GOT nothing");
  }],
  ["a popup with no dialog role is refused too", async (c) => {
    const s = await c.open(`<div style="position:relative"><button onclick="got(1)">Buy</button></div><div class=promo style="position:fixed;inset:0;background:#fff;cursor:pointer" onclick="got('popup')">Promo</div>`);
    await fails(c.d.click(c.ref(s, "Buy")), "covered by <div> promo");
    eq(await c.got(), "GOT nothing");
  }],
  ["native select option", async (c) => {
    const s = await c.open(`<select aria-label=Size onchange="got(this.value)"><option>S<option>M<option disabled>L<option>XL</select>`);
    eq(await c.click(s, '"XL"'), "GOT XL");
    await fails(c.d.click(c.ref(s, '"L"')), "disabled");
  }],
  ["custom dropdown whose input has no area, options rendered on open", async (c) => {
    // react-select with isSearchable={false}: options load on open, exist only while open, and a blur closes it.
    c.route("/options", (_q, r) => void setTimeout(() => r.writeHead(200).end("[]"), 500));
    const s = await c.open(`<label for=i>Visa status</label><div style="position:relative;border:1px solid;width:300px;height:38px"><div>Select...</div><input id=i role=combobox aria-expanded=false aria-readonly=true style="opacity:0;width:1px;padding:0;border:0;transform:scale(.01);position:relative"></div><p>Text around it</p><div id=m></div>
      <script>const set=o=>{i.setAttribute("aria-expanded",o);if(!o)m.innerHTML=""};i.onkeydown=e=>{if(e.key!=="ArrowDown"||m.innerHTML)return;set(true);fetch("/options").then(()=>{m.innerHTML=["Citizen","F-1 OPT","H-1B"].map(x=>'<div role=option onmousedown="event.preventDefault()" onclick="got(this.textContent);set(false)">'+x+'</div>').join("")})};i.onblur=()=>set(false)</script>`);
    check(!s.includes("option"), "options must not exist yet");
    await c.d.click(c.ref(s, "combobox"));
    eq(await c.click(await c.d.snapshot({ settle: true }), "F-1 OPT"), "GOT F-1 OPT");
  }],
  ["select option: the page cannot see or change how it is chosen", async (c) => {
    c.route("/framed", page(`<select aria-label=Inner onchange="this.nextElementSibling.textContent='PICKED '+this.value"><option>One<option>Two</select><b></b>`));
    const s = await c.open(`<select aria-label=Size oninput="got('input')" onchange="got(this.value)"><option>S<option>XL</select><iframe src=/framed></iframe><script>
      for(const [o,n] of [[Element.prototype,"closest"],[EventTarget.prototype,"dispatchEvent"]]){const f=o[n];o[n]=function(){got("trapped "+n);return f.apply(this,arguments)}}
      const d=Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype,"selected");Object.defineProperty(HTMLOptionElement.prototype,"selected",{get:d.get,set(v){got("trapped selected")}});</script>`);
    eq(await c.click(s, '"XL"'), "GOT input, GOT XL");
    await c.d.click(c.ref(s, '"Two"'));
    check((await c.d.snapshot()).includes("PICKED Two"), "option in a same-site iframe not chosen");
  }],
  ["typing over a selection replaces it", async (c) => {
    const r = c.ref(await c.open(`<input aria-label=Name value=Perplexity style="width:500px">`), "Name");
    await c.d.click(r);
    await c.d.pressKey("Control+a");
    await c.d.type(r, "Anthropic");
    check((await c.d.snapshot({ grep: "Name" })).includes('value="Anthropic"'), "selection was not replaced");
  }],
  ["typing into a filled field appends; replace overwrites", async (c) => {
    const s = await c.open(`<input aria-label=Name value="a long value that fills the box" style="width:120px"><textarea aria-label=Note>one two three four</textarea>`);
    await c.d.type(c.ref(s, "Name"), "ZZ");
    await c.d.type(c.ref(s, "Note"), "!");
    const now = await c.d.snapshot({ grep: "Name|Note" });
    check(now.includes('box' + 'ZZ"') && now.includes('four!"'), now);
    await c.d.type(c.ref(s, "Note"), "new", true);
    check((await c.d.snapshot({ grep: "Note" })).includes('value="new"'), "replace did not overwrite");
  }],
  ["details/summary, grouped and not", async (c) => {
    const s = await c.open(`<details name=g ontoggle="got('t')"><summary>More</summary>x</details><details><summary>Solo</summary>y</details>`);
    c.ref(s, "Solo");
    await c.d.click(c.ref(s, "More"));
    check((await c.d.snapshot()).includes("expanded"), "did not expand");
  }],
  ["same-site iframe", async (c) => {
    c.route("/inner", page(`<div style="height:400px"></div><button onclick="this.textContent='HIT'">Inner</button>`));
    await c.d.click(c.ref(await c.open(`<div class=gap></div><iframe src=/inner width=400 height=200></iframe>`), "Inner"));
    check((await c.d.snapshot()).includes("HIT"), "click did not land");
  }],
  ["cross-site iframe: click, type, nested, scaled", async (c) => {
    c.route("/deep", page(`<button onclick="this.textContent='HIT'">Deepest</button>`));
    c.route("/mid", page(`<div style="height:300px"></div><input aria-label=Card><button onclick="this.textContent='MID'">Middle</button><iframe src="${c.url("/deep", "third.test")}" width=300 height=120></iframe>`));
    await c.open(`<div class=gap></div><iframe src="${c.url("/mid", "other.test")}" style="border:7px solid;transform:scale(.8)" width=500 height=300></iframe><div class=gap></div>`);
    check(await until(async () => (await c.d.snapshot()).includes("Deepest")), "nested iframe never appeared");
    const s = await c.d.snapshot();
    await c.d.click(c.ref(s, "Middle"));
    await c.d.type(c.ref(s, "Card"), "4242");
    await c.d.click(c.ref(s, "Deepest"));
    const now = await c.d.snapshot();
    check(now.includes("MID") && now.includes('value="4242"') && now.includes("HIT"), now);
  }],
  ["cross-site iframe below the fold: every click lands", async (c) => {
    c.route("/in", page(`<div style="height:300px"></div><button onclick="this.textContent='HIT'">Mid</button><div style="height:300px"></div>`));
    for (let i = 0; i < 8; i++) {
      await c.open(`<div class=gap></div><iframe src="${c.url("/in", "other.test")}" width=500 height=200></iframe><div class=gap></div>`);
      check(await until(async () => (await c.d.snapshot()).includes("Mid")), "iframe never appeared");
      await c.d.click(c.ref(await c.d.snapshot(), "Mid"));
      check((await c.d.snapshot()).includes("HIT"), `click ${i + 1} was lost`);
    }
  }],
  ["page overlay above an iframe is refused", async (c) => {
    await c.open(`<iframe src="${c.url("/mid2", "other.test")}" width=500 height=200></iframe><div class=veil style="position:fixed;inset:0;background:#0008"></div>`);
    check(await until(async () => (await c.d.snapshot()).includes("Under")), "iframe never appeared");
    await fails(c.d.click(c.ref(await c.d.snapshot(), "Under")), "covered by <div> veil");
  }],
  ["popup in an iframe while the page behind is aria-hidden", async (c) => {
    c.route("/promo", page(`<button>No thanks</button>`));
    const s = await c.open(`<main aria-hidden=true><div onclick="1" style="cursor:pointer">Behind</div></main><iframe src=/promo></iframe>`);
    check(s.includes("No thanks") && !s.includes("Behind"), s);
  }],
  ...(["link", "window.open", "window.open noopener"] as const).map((how, i): Case => [
    `new tab is followed: ${how}`,
    async (c) => {
      c.route("/opened", page("<h1>Opened page</h1>"));
      const body = [
        `<a href=/opened target=_blank rel="noopener noreferrer">Go</a>`,
        `<button onclick="window.open('/opened')">Go</button>`,
        `<button onclick="window.open('/opened','_blank','noopener')">Go</button>`,
      ][i];
      const r = await c.d.click(c.ref(await c.open(body), "Go"));
      check(r.newTab, `not adopted: ${JSON.stringify(r)}`);
      check((await c.d.snapshot({ settle: true })).includes("Opened page"), "snapshot is not of the new tab");
    },
  ]),
  ["refs stay with their element and are never reused", async (c) => {
    const s = await c.open(`<div id=slot1></div><button onclick="got('a')">View all</button><button id=x onclick="slot1.innerHTML='<button onclick=&quot;got(1)&quot;>New</button><button>New2</button>'">Add</button>`);
    const viewAll = c.ref(s, "View all");
    await c.d.click(c.ref(s, "Add"));
    const after = await c.d.snapshot();
    eq(c.ref(after, "View all"), viewAll);
    eq(c.ref(await c.d.snapshot({ grep: "New2" }), "New2"), c.ref(after, "New2"));
    await c.open(`<button>Other</button>`);
    await fails(c.d.click(viewAll), "not from this tab's current page");
  }],
  ["a re-rendered element fails fast", async (c) => {
    const s = await c.open(`<div id=box><button>Old</button></div><button onclick="box.innerHTML='<button>Fresh</button>'">Swap</button>`);
    await c.d.click(c.ref(s, "Swap"));
    const t = Date.now();
    await fails(c.d.click(c.ref(s, "Old")), "no longer on the page");
    check(Date.now() - t < 1000, "too slow");
  }],
  ["snapshot after a click waits for the next page", async (c) => {
    c.route("/late", (_q, r) => void setTimeout(() => r.writeHead(200, { "content-type": "text/html" }).end(page("<button>Late</button>")), 1000));
    await c.d.click(c.ref(await c.open(`<a href=/late>Go</a>`), "Go"));
    c.ref(await c.d.snapshot(), "Late");
  }],
  ["a page that is left while being read is read again", async (c) => {
    c.route("/next", page("<button>Next</button>"));
    await c.open("<button>Before</button>");
    // Leave the page once its content was read, but before Doppel has the answer.
    const { bridge } = c, cdp = bridge.cdp;
    bridge.cdp = async (...a: any[]): Promise<any> => {
      const r = await (cdp as any).apply(bridge, a);
      if (a[0] === "Accessibility.getFullAXTree" && bridge.cdp !== cdp) {
        bridge.cdp = cdp;
        const loaded = new Promise((r) => bridge.on("cdpEvent", (m: any) => m.method === "Page.loadEventFired" && r(0)));
        await c.eval("setTimeout(() => { location.href = '/next' })");
        await loaded;
      }
      return r;
    };
    c.ref(await c.d.snapshot(), "Next");
  }],
  ["snapshot after an action waits for controls that appear one by one", async (c) => {
    const s = await c.open(`<button onclick="let n=0;const t=setInterval(()=>{document.body.insertAdjacentHTML('beforeend','<button>Late '+ ++n+'</button>');if(n===7)clearInterval(t)},70)">Load</button>`);
    await c.d.click(c.ref(s, "Load"));
    c.ref(await c.d.snapshot({ settle: true }), "Late 7");
  }],
  ["navigate follows an interstitial that forwards", async (c) => {
    c.route("/sync", `<title>Verifying</title><script>onload=()=>{location.href="/real"}</script>`);
    c.route("/real", page("<h1>Real</h1>"));
    check((await c.d.navigate(c.url("/sync"))).url.endsWith("/real"), "stopped at the interstitial");
  }],
  ["a page replaced by another extension is explained and recoverable", async (c) => {
    await c.open("<p>start</p>");
    await fails(c.d.navigate(c.url("/", "tracker.test")), "ad blocker or another extension");
    await fails(c.d.snapshot(), "does not allow control");
    check((await c.open("<h1>Back</h1>")).includes("Back"), "tab was not usable afterwards");
    eq((await c.d.listTabs()).length, 1);
  }],
  ["re-uploading the same path fires change again", async (c) => {
    const f = join(c.dir, "cv.txt");
    writeFileSync(f, "one");
    const r = c.ref(await c.open(`<button onclick="f.click()">Pick</button><input id=f type=file aria-label=Resume onchange="this.files[0].text().then(t=>got(this.files[0].name+'='+t))">`), "Resume");
    await c.d.upload(r, [f]);
    writeFileSync(f, "two");
    await c.d.upload(r, [f]);
    check(await until(async () => (await c.got()) === "GOT cv.txt=one, GOT cv.txt=two"), await c.got());
  }],
  ["scroll the page to trigger lazy content", async (c) => {
    await c.open(`<div style="height:6000px"></div><div id=end>end</div><script>new IntersectionObserver(e=>{if(e[0].isIntersecting)got("lazy")}).observe(end)</script>`);
    const a = await c.d.scrollPage("down");
    check(a.y > 300, `did not move: ${a.y}`);
    const b = await c.d.scrollPage("bottom");
    check(Math.abs(b.y - (b.height - b.viewport)) < 2, `not at the bottom: ${JSON.stringify(b)}`);
    check(await until(async () => (await c.got()) === "GOT lazy"), "lazy content did not trigger");
    eq((await c.d.scrollPage("top")).y, 0);
  }],
  ["grep: (?i) accepted, invalid pattern rejected", async (c) => {
    await c.open("<h1>Free Cancellation</h1>");
    check((await c.d.snapshot({ grep: "(?i)cancel|x" })).includes("Free Cancellation"), "(?i) broke matching");
    await fails(c.d.snapshot({ grep: "a(" }), "invalid grep pattern");
  }],
  ["within: matches a region by name across odd whitespace", async (c) => {
    await c.open(`<aside aria-label="Pickup&nbsp; location"><button>Change</button></aside><button>Else</button>`);
    const s = await c.d.snapshot({ within: "Pickup location" });
    check(s.includes("Change") && !s.includes("Else"), s);
  }],
  ["link urls: same-site path, long query cut, repeats referenced", async (c) => {
    const q = "x".repeat(300);
    await c.open(`<a href="/dp/B01?t=${q}">Title</a><a href="/dp/B01?t=${q}">Price</a>`);
    const s = await c.d.snapshot({ grep: "link" });
    check(s.includes("url=/dp/B01?…") && !s.includes("xxx"), s);
    check((await c.d.snapshot({ grep: "link", urls: true })).includes(q), "urls:true must print it all");
  }],
  ["network: large document body, credentials hidden, full urls", async (c) => {
    c.route("/big", (_q, r) => r.writeHead(200, { "content-type": "text/html", "set-cookie": "sid=topsecret" }).end(page(`<!--${"x".repeat(4e6)}-->`)));
    await c.d.navigate(c.url("/big"));
    const id = Number((await c.d.networkList({ resourceType: "doc", grep: "/big" })).match(/\[(\d+)\]/)![1]);
    check(((await c.d.networkBody(id))?.text.length ?? 0) > 4e6, "document body unavailable");
    check(!(await c.d.networkDetail(id, { body: "none" })).includes("headers"), "headers must be opt-in");
    const h = await c.d.networkDetail(id, { body: "none", headers: true });
    check(h.includes("resp headers") && !h.includes("topsecret"), h);
    check((await c.d.networkList({ resourceType: "doc", urls: true })).includes(c.url("/big")), "full url missing");
  }],
  ["dialog is reported and answerable", async (c) => {
    const r = await c.d.click(c.ref(await c.open(`<button onclick="got(confirm('Sure?'))">Ask</button>`), "Ask"));
    eq(r.dialog?.message, "Sure?");
    await fails(c.d.snapshot(), "doppel_dialog");
    await c.d.handleDialog(true);
    eq(await c.got(), "GOT true");
  }],
  ["label containing a link: the checkbox is clicked, not the link", async (c) =>
    eq(await c.click(await c.open(`<input class=hide type=checkbox id=k onchange="got('checked')"><label for=k style="display:inline-block;width:300px;text-align:center">I <a href="#" onclick="event.preventDefault();got('terms')" style="display:inline-block;width:180px">Terms</a> ok</label>`), "checkbox"), "GOT checked")],
  ["card with a button at its centre: the card is clicked", async (c) =>
    eq(await c.click(await c.open(`<div style="cursor:pointer;width:400px;height:90px;text-align:center" onclick="got('card')">Card text<br><button onclick="event.stopPropagation();got('delete')" style="width:120px;height:50px">Delete</button></div>`), "clickable"), "GOT card")],
  ["link that is filled by a button", async (c) =>
    eq(await c.click(await c.open(`<a href="#x" onclick="got('link')"><button style="padding:12px 30px">Go</button></a>`), "link"), "GOT link")],
  ["target under a sticky bar is scrolled clear of it", async (c) => {
    const s = await c.open(`<div style="position:sticky;top:0;height:90px;background:#ddd;z-index:9">Bar</div><div class=gap></div><button id=more onclick="got('more')">Read more</button><div class=gap></div><button style="position:fixed;bottom:0" onclick="const r=more.getBoundingClientRect();window.scrollBy(0,r.top-40);const q=more.getBoundingClientRect();got(document.elementFromPoint(q.left+9,q.top+9).tagName)">Hide it</button>`);
    eq(await c.click(s, "Hide it"), "GOT DIV"); // the bar is what is there now
    eq(await c.click(s, "Read more"), "GOT DIV, GOT more");
  }],
  ["target under a fixed bottom bar, inside a scrolling panel", async (c) => {
    const s = await c.open(`<div id=p style="position:fixed;inset:0;overflow:auto"><div class=gap></div><button onclick="got('in')">Inside</button><div class=gap></div></div><div style="position:fixed;bottom:0;left:0;right:0;height:120px;background:#ddd">Cookies</div><button id=go style="position:fixed;top:0;right:0" onclick="p.scrollTop=1500-innerHeight+60">Hide it</button>`);
    await c.d.click(c.ref(s, "Hide it"));
    eq(await c.click(s, "Inside"), "GOT in");
  }],
  ["button whose own text field lies over it", async (c) =>
    eq(await c.click(await c.open(`<div style="position:relative;width:170px;height:36px" onclick="got('menu')"><button aria-label="Passengers 1 Adult" style="position:absolute;inset:0;width:100%"></button><input type=text readonly tabindex=-1 value="1 Adult" style="position:absolute;inset:0;width:100%;box-sizing:border-box"></div>`), "button"), "GOT menu")],
  ["what covers a target is described, and its refs work", async (c) => {
    // No dialog role anywhere: the popup is plain divs, as many newsletter popups are.
    const s = await c.open(`<main><button onclick="got('buy')">Buy</button></main><div id=pop><div style="position:fixed;inset:0;background:#0008"><div style="background:#fff;margin:60px;padding:20px"><h2>Get 10% off</h2><input aria-label=Email><button>Sign up</button><span style="cursor:pointer" onclick="pop.remove()">No thanks</span></div></div></div>`);
    const e = await c.d.click(c.ref(s, "Buy")).then(() => null, (x: Error) => x.message);
    check(e?.includes("Get 10% off") && e.includes('textbox "Email"') && e.includes('button "Sign up"') && e.includes("No thanks"), String(e));
    check(!e!.includes('"Buy"'), "listed the page behind the popup");
    await c.d.click(c.ref(e!, '"No thanks"'));
    eq(await c.click(s, "Buy"), "GOT buy");
  }],
  ["an open dialog is reported quickly, with its controls", async (c) => {
    const s = await c.open(`<button onclick="got('buy')">Buy</button><button onclick="d.showModal()">Open</button><dialog id=d aria-label="Keep your seat?"><p>Your time is running out</p><button onclick="d.close();got('kept')">Keep it</button><button>Leave</button></dialog>`);
    await c.d.click(c.ref(s, "Open"));
    const t0 = Date.now();
    const e = await c.d.click(c.ref(s, "Buy")).then(() => null, (x: Error) => x.message);
    check(Date.now() - t0 < 3000, `took ${Date.now() - t0}ms`);
    check(e?.includes('covered by dialog "Keep your seat?"') && e.includes('button "Keep it"') && e.includes('button "Leave"'), String(e));
    await c.d.click(c.ref(e!, '"Keep it"'));
    eq(await c.click(s, "Buy"), "GOT kept, GOT buy");
  }],
  ["a cover above an iframe is described too", async (c) => {
    await c.open(`<iframe src="${c.url("/mid2", "other.test")}" width=500 height=200></iframe><div style="position:fixed;inset:0;background:#fff"><button onclick="this.parentNode.remove()">Accept cookies</button></div>`);
    check(await until(async () => (await c.d.snapshot()).includes("Under")), "iframe never appeared");
    const e = await c.d.click(c.ref(await c.d.snapshot(), "Under")).then(() => null, (x: Error) => x.message);
    check(e?.includes('button "Accept cookies"') && !e.includes("Under"), String(e));
  }],
  ["a cover that goes away by itself is waited out", async (c) => {
    const s = await c.open(`<button onclick="got(1)">Go</button><div id=sp style="position:fixed;inset:0;background:#fffc">Loading</div><script>setTimeout(()=>sp.remove(),2000)</script>`);
    eq(await c.click(s, "Go"), "GOT 1");
  }],
  ["changes: only what changed, with its surroundings", async (c) => {
    const rows = Array.from({ length: 60 }, (_, i) => `<li>Row number ${i} <button>Open ${i}</button></li>`).join("");
    await c.open(`<h2 id=sum>Subtotal (1 item): $6.99</h2><button id=add onclick="sum.textContent='Subtotal (2 items): $13.98';ul.children[5].remove();ul.insertAdjacentHTML('afterbegin','<li><button>Brand new</button></li>');qty.value=2">Add</button><input id=qty aria-label=Quantity value=1><section aria-label=Results><ul id=ul>${rows}</ul></section>`);
    const full = await c.d.snapshot();
    const refs = c.ref(full, '"Open 30"');
    await c.d.click(c.ref(full, '"Add"'));
    const { text, changesOnly } = await c.d.look();
    check(changesOnly, "expected changes only");
    check(/^~ heading "Subtotal \(2 items\): \$13.98"/m.test(text) && /^~ .*Quantity.*value="2"/m.test(text), text);
    check(/^\+ +button "Brand new" \[\d+\]/m.test(text) && /^- button "Open 5" \[\d+\]/m.test(text), text);
    check(/^ +region "Results"/m.test(text), `no surroundings: ${text}`);
    check(!text.includes("Open 30") && !text.includes("moved"), text);
    check(text.length < full.length / 4, `${text.length} of ${full.length}`);
    await c.d.click(refs); // a ref from the earlier full page still works
    await c.d.click(c.ref(text, '"Brand new"'));
  }],
  ["changes: nothing, reorder, checkbox, and what grep looked at in between", async (c) => {
    const filler = Array.from({ length: 40 }, (_, i) => `<p>Paragraph ${i}</p>`).join("");
    const s = await c.open(`<input type=checkbox aria-label=Agree><ul id=ul><li><button>A</button><li><button>B</button><li><button>C</button></ul><button onclick="ul.append(ul.firstElementChild)">Rotate</button><button onclick="1">Idle</button>${filler}`);
    await c.d.click(c.ref(s, "Idle"));
    await c.d.look();
    await c.d.click(c.ref(s, "Idle"));
    eq((await c.d.look()).text, "(nothing on the page changed)");
    await c.d.click(c.ref(s, "Agree"));
    await c.d.snapshot({ grep: "Agree" }); // a narrow look must not count as having seen the page
    check(/^~ checkbox "Agree" \[\d+\] checked/m.test((await c.d.look()).text), "tick not reported");
    await c.d.click(c.ref(s, "Rotate"));
    check((await c.d.look()).text.includes("moved"), "reorder not reported");
    // The same, by a page that rebuilds the list instead of moving its items.
    const r = await c.open(`<ul id=ul><li>Alpha<li>Beta<li>Gamma</ul><button onclick="ul.innerHTML='<li>Gamma<li>Alpha<li>Beta'">Sort</button>${filler}`);
    await c.d.click(c.ref(r, "Sort"));
    check((await c.d.look()).text.includes("moved"), "rebuilt reorder not reported");
  }],
  ["changes: a dialog that is fading out is not reported as open", async (c) => {
    const filler = Array.from({ length: 40 }, (_, i) => `<p>Paragraph ${i}</p>`).join("");
    const s = await c.open(`<style>#d{transition:opacity .25s}</style><button onclick="d.style.display='block'">Open</button><div id=d role=dialog aria-modal=true aria-label=About style="display:none;position:fixed;inset:80px;background:#fff"><p>Text</p><button onclick="d.style.opacity=0;setTimeout(()=>d.remove(),300)">Shut</button></div>${filler}`);
    await c.d.click(c.ref(s, "Open"));
    const open = await c.d.look();
    check(open.text.includes('modal open: dialog "About"'), open.text);
    await c.d.click(c.ref(open.text.split("\n").slice(1).join("\n"), '"Shut"'));
    const shut = await c.d.look();
    check(!shut.text.includes("modal open") && /^- dialog "About"/m.test(shut.text), shut.text);
  }],
  ["changes: redrawn text cancels out, removed sections are one line, values once", async (c) => {
    const filler = Array.from({ length: 40 }, (_, i) => `<p>Paragraph ${i}</p>`).join("");
    const card = `<p>FREE delivery</p><p>Monday</p><button>Proceed</button>`;
    const s = await c.open(`<div id=card>${card}</div><section id=side aria-label=Slides><h2>Cities</h2><button>Paris</button><button>Rome</button></section><input id=q aria-label=Qty value=1><button onclick="card.innerHTML=card.innerHTML;side.remove();q.value='2'">Update</button>${filler}`);
    const old = c.ref(s, "Proceed");
    await c.d.click(c.ref(s, "Update"));
    const { text } = await c.d.look();
    check(!text.includes("FREE delivery") && !text.includes("Monday"), `redrawn text reported: ${text}`);
    check(new RegExp(`^~ button "Proceed" \\[\\d+\\] \\(was \\[${old}\\]\\)`, "m").test(text), `new ref not given: ${text}`);
    check(/^- region "Slides" and \d+ inside$/m.test(text) && !text.includes("Paris"), text);
    check(/^~ textbox "Qty" \[\d+\] value="2"/m.test(text) && !/^\+ +"2"$/m.test(text), text);
  }],
  ["long text is cut in a whole-page look, whole when asked for", async (c) => {
    const long = "Lorem ipsum dolor ".repeat(60) + "THE END";
    const s = await c.open(`<section aria-label=Story><p>${long}</p></section><button>Short</button><button aria-label="Buy ${"x".repeat(300)}">b</button>`);
    check(!s.includes("THE END") && /^ *"Lorem ipsum[^"]*…" \(\+\d+ chars\)/m.test(s), s.slice(0, 500));
    check((await c.d.snapshot({ grep: "Lorem" })).includes("THE END"), "grep must print it all");
    check((await c.d.snapshot({ within: "Story" })).includes("THE END"), "within must print it all");
  }],
  ["long option lists are folded; every option can still be found and chosen", async (c) => {
    const years = Array.from({ length: 201 }, (_, i) => `<option${i === 95 ? " selected" : ""}>${1900 + i}</option>`).join("");
    const s = await c.open(`<select aria-label=Year onchange="got(this.value)">${years}</select><select aria-label=Size><option>S<option>M<option>L</select>`);
    check(s.length < 900 && s.includes('"1900"') && s.includes('"1995"') && s.includes('"2100"') && !s.includes('"1950"'), `${s.length}: ${s.slice(0, 900)}`);
    check(s.includes('option "L"'), "short lists stay whole");
    await c.d.click(c.ref(await c.d.snapshot({ grep: 'option "1950"' }), '"1950"'));
    eq(await c.got(), "GOT 1950");
  }],
  ...([["at once", 0], ["after a pause for more typing", 400]] as const).map(([when, ms]): Case => [
    `Enter after typing picks the suggestion, which appears ${when}`,
    async (c) => {
      const s = await c.open(`<form onsubmit="event.preventDefault();got('SENT EARLY')"><input id=q role=combobox aria-label=Subject aria-expanded=false><div id=l></div></form><script>let t;q.oninput=()=>{clearTimeout(t);t=setTimeout(()=>requestAnimationFrame(()=>{q.setAttribute("aria-expanded",true);l.innerHTML="<div role=option>"+q.value+"</div>"}),${ms})};q.onkeydown=e=>{if(e.key==="Enter"&&l.firstChild){e.preventDefault();got("picked "+l.textContent);l.innerHTML="";q.setAttribute("aria-expanded",false)}}</script>`);
      await c.d.batch([{ action: "type", ref: c.ref(s, "Subject"), text: "Maths" }, { action: "press_key", key: "Enter" }]);
      eq(await c.got(), "GOT picked Maths");
    },
  ]),
  ["Enter after typing in a plain field is not held up", async (c) => {
    const r = c.ref(await c.open(`<form onsubmit="event.preventDefault();got('sent')"><input aria-label=Name></form>`), "Name");
    const t0 = Date.now();
    await c.d.batch([{ action: "type", ref: r, text: "x" }, { action: "press_key", key: "Enter" }]);
    check(Date.now() - t0 < 700, `took ${Date.now() - t0}ms`);
    eq(await c.got(), "GOT sent");
  }],
  ["first look at a long page: the screen in full, then headings and controls", async (c) => {
    const body = Array.from({ length: 150 }, (_, i) => `<section aria-label="Part ${i}"><h3>Heading ${i}</h3><p>Paragraph text number ${i} that goes on for a while to take up room on the page</p><p>And a second one, ${i}</p><button>Act ${i}</button></section>`).join("");
    await c.open(`<button onclick="document.querySelector('p+section p').textContent='Changed words'">Edit</button><p></p>${body}`);
    await c.d.reload();
    const { text } = await c.d.look();
    const whole = await c.d.snapshot();
    check(text.length < 7500 && text.length < whole.length / 2, `${text.length} of ${whole.length}`);
    check(text.includes("Paragraph text number 1 ") && /button "Act 1" \[\d+\]/.test(text), `what is on screen must be there: ${text.slice(0, 700)}`);
    check(text.includes("Heading 60") && !text.includes("Paragraph text number 60"), "headings further down, without their text");
    check(/^long page: .*Left out: \d+ controls?, \d+ lines? of text/m.test(text), text.slice(0, 300));
    check((await c.d.snapshot({ grep: "Act 149" })).includes('"Act 149" ['), "what was left out must be one call away");
    await c.d.click(c.ref(text, '"Edit"'));
    const after = await c.d.look();
    check(after.changesOnly && after.text.includes("Changed words") && !after.text.includes("Heading 40"), after.text.slice(0, 400));
  }],
  ["first look: everything on screen is there, down to the bottom edge", async (c) => {
    const rows = Array.from({ length: 400 }, (_, i) => `<div style="height:40px"><button>Row ${i}</button> words about row ${i} to fill the line</div>`).join("");
    await c.open(`${rows}<div style="position:fixed;bottom:0;left:0"><button>Dismiss cookies</button></div>`);
    await c.d.reload();
    const { text } = await c.d.look();
    const last = Number(await c.eval("[...document.querySelectorAll('button')].filter(b=>b.textContent.startsWith('Row')&&b.getBoundingClientRect().bottom<=innerHeight).length")) - 1;
    check(last > 5 && text.includes(`"words about row ${last} to fill the line"`), `row ${last} is on screen but missing: ${text.slice(-500)}`);
    check(text.includes('"Dismiss cookies"'), "the bar at the bottom of the screen is missing");
  }],
  ["plain text prints compactly and is still found as StaticText", async (c) => {
    const s = await c.open(`<p><span>USD</span> <b>189</b> <i>per night</i></p><button>Go</button>`);
    check(/"USD" "189" "per night"$/m.test(s) && !s.includes("StaticText"), s);
    check((await c.d.snapshot({ grep: 'StaticText "189"' })).includes('"189"'), "grep by role");
    check((await c.d.snapshot({ grep: '^"189"$' })).includes('"189"'), "grep by the printed form");
  }],
  ["changes: a new page or a mostly new page is sent whole", async (c) => {
    const s = await c.open(`<button onclick="document.querySelector('main').innerHTML='<h1>Second</h1>'+'<p>Different text entirely here</p>'.repeat(30)">Swap</button><main>${"<p>First version of the text</p>".repeat(30)}</main>`);
    await c.d.click(c.ref(s, "Swap"));
    const a = await c.d.look();
    check(!a.changesOnly && a.text.includes("Second"), a.text.slice(0, 300));
    await c.d.reload();
    check(!(await c.d.look()).changesOnly, "a reloaded page must be sent whole");
  }],
  ["full-screen link over the page is refused", async (c) => {
    const s = await c.open(`<div id=app><button onclick="got(1)">Buy</button><a href="#ad" onclick="got('ad')" style="position:fixed;inset:0">&nbsp;</a></div>`);
    await fails(c.d.click(c.ref(s, "Buy")), "covered by <a>");
  }],
  ["full-screen link over an iframe is refused", async (c) => {
    await c.open(`<iframe src="${c.url("/mid2", "other.test")}" width=500 height=200></iframe><a href="#ad" onclick="got('ad')" style="position:fixed;inset:0">&nbsp;</a>`);
    check(await until(async () => (await c.d.snapshot()).includes("Under")), "iframe never appeared");
    await fails(c.d.click(c.ref(await c.d.snapshot(), "Under")), "covered by <a>");
    eq(await c.got(), "GOT nothing");
  }],
  ["transparent submit input over its styled button", async (c) =>
    eq(await c.click(await c.open(`<span style="position:relative;display:inline-block;width:160px;height:40px"><span role=button tabindex=0 aria-label=Cart style="position:absolute;inset:0">Cart</span><input type=submit value="" onclick="got('cart')" style="position:absolute;inset:0;width:100%;height:100%;opacity:.01"></span>`), "Cart"), "GOT cart")],
  ["an item of a menu that has closed is not redirected to its row", async (c) => {
    const s = await c.open(`<div style="cursor:pointer;width:400px;height:60px" onclick="got('row')">Row<div id=m><button onclick="event.stopPropagation();got('delete')">Delete</button></div></div><button onclick="m.style.display='none'">Close menu</button>`);
    await c.d.click(c.ref(s, "Close menu"));
    await fails(c.d.click(c.ref(s, 'button "Delete"')), "not visible");
    eq(await c.got(), "GOT nothing");
  }],
  ["stretched link inside a dialog", async (c) =>
    eq(await c.click(await c.open(`<div role=dialog aria-modal=true aria-label=Pick style="position:fixed;inset:40px;background:#fff"><div style="position:relative" onclick="got('row')"><div role=link tabindex=0 aria-label="Row 1" style="position:absolute;inset:0"></div><div style="position:relative;cursor:pointer">Row one text</div></div></div>`), "Row 1"), "GOT row")],
  ["batch: repeated clicks on a control that shows no state are not multiplied", async (c) => {
    const r = c.ref(await c.open(`<button onclick="got('n')">Next</button>`), "Next");
    await c.d.batch([{ action: "click", ref: r }, { action: "click", ref: r }]);
    eq(await c.got(), "GOT n, GOT n");
  }],
  ["batch: clicks a stepper silently drops are repeated", async (c) => {
    const r = c.ref(await c.open(`<button id=p aria-label="Add, quantity 0">+</button><script>let q=0,last=0;p.onclick=()=>{if(Date.now()-last<150)return;last=Date.now();p.setAttribute("aria-label","Add, quantity "+ ++q)}</script>`), "quantity");
    await c.d.batch(Array.from({ length: 4 }, () => ({ action: "click" as const, ref: r })));
    check((await c.d.snapshot()).includes("quantity 4"), await c.d.snapshot());
  }],
  ["number field: value shown, replaced, appended", async (c) => {
    const r = c.ref(await c.open(`<input type=number aria-label=Qty value=10 style="width:200px">`), "Qty");
    check((await c.d.snapshot()).includes('value="10"'), "value not shown");
    await c.d.type(r, "5", true);
    check((await c.d.snapshot()).includes('value="5"'), await c.d.snapshot());
  }],
  ["typing alternately into two iframes and the page", async (c) => {
    c.route("/fa", page("<input aria-label=FieldA>"));
    c.route("/fb", page("<input aria-label=FieldB>"));
    await c.open(`<input aria-label=Main><iframe src="${c.url("/fa", "other.test")}" height=120></iframe><iframe src="${c.url("/fb", "third.test")}" height=120></iframe><iframe src="/fa2" height=120></iframe>`);
    c.route("/fa2", page("<input aria-label=FieldC>"));
    await c.d.reload();
    check(await until(async () => { const s = await c.d.snapshot(); return ["FieldA", "FieldB", "FieldC"].every((f) => s.includes(f)); }), "iframes never appeared");
    const s = await c.d.snapshot();
    for (const [f, t] of [["FieldA", "a1"], ["FieldB", "b1"], ["Main", "m1"], ["FieldC", "c1"], ["FieldA", "a2"], ["FieldC", "c2"], ["Main", "m2"], ["FieldB", "b2"]]) await c.d.type(c.ref(s, f), t);
    const now = await c.d.snapshot({ grep: "Field|Main" });
    for (const v of ["a1a2", "b1b2", "c1c2", "m1m2"]) check(now.includes(`value="${v}"`), now);
  }],
  ["typing says so when nothing kept focus", async (c) => {
    const s = await c.open(`<input aria-label=Shy onclick="this.blur();getSelection().removeAllRanges()"><input aria-label=Code maxlength=2 oninput="if(this.value.length==2)this.blur()"><div role=button onclick="real.hidden=false;real.focus()">Open</div><input id=real aria-label=Real hidden>`);
    await fails(c.d.type(c.ref(s, "Shy"), "x"), "nothing was typed");
    await c.d.type(c.ref(s, "Code"), "42"); // done with its input, it lets go of focus
    await c.d.type(c.ref(s, "Open"), "hello"); // the field it opens takes the text
    const now = await c.d.snapshot();
    check(now.includes('value="42"') && now.includes('value="hello"'), now);
    const e = await c.open(`<div role=button onclick="ed.contentWindow.focus()">Write</div><iframe id=ed></iframe><script>ed.contentDocument.designMode="on"</script>`);
    await c.d.type(c.ref(e, "Write"), "letter"); // the whole document is the field
    eq(await c.eval("ed.contentDocument.body.textContent"), "letter");
  }],
  ["the first input on a page reaches it before an iframe on it", async (c) => {
    c.route("/fa", page("<input aria-label=FieldA>"));
    await c.open(`<iframe src="${c.url("/fa", "other.test")}" height=120></iframe>`);
    check(await until(async () => (await c.d.snapshot()).includes("FieldA")), "iframe never appeared");
    const { bridge } = c, cdp = bridge.cdp, sent: string[] = [];
    bridge.cdp = ((m: string, p: any, tab: number, ms: number, sid?: string, ...a: any[]) => {
      if (m === "Input.dispatchMouseEvent") sent.push(`${sid ? "iframe" : "page"} ${p.type}`);
      return (cdp as any).call(bridge, m, p, tab, ms, sid, ...a);
    }) as typeof cdp;
    const s = await c.d.snapshot();
    await c.d.type(c.ref(s, "FieldA"), "a");
    await c.d.click(c.ref(s, "FieldA"));
    bridge.cdp = cdp;
    eq(sent, ["page mouseMoved", "iframe mouseMoved", "iframe mousePressed", "iframe mouseReleased", "iframe mouseMoved", "iframe mousePressed", "iframe mouseReleased"]);
  }],
  ["an iframe that navigated drops its refs", async (c) => {
    c.route("/n1", page(`<button>First</button>`));
    c.route("/n2", page(`<button onclick="got('wrong')">Second</button>`));
    await c.open(`<iframe name=f src="${c.url("/n1", "other.test")}" height=160></iframe><a target=f href="${c.url("/n2", "third.test")}">Switch</a>`);
    check(await until(async () => (await c.d.snapshot()).includes("First")), "iframe never appeared");
    const s = await c.d.snapshot();
    await c.d.click(c.ref(s, "Switch"));
    check(await until(async () => (await c.d.snapshot()).includes("Second")), "iframe never navigated");
    await fails(c.d.click(c.ref(s, "First")), "take a fresh doppel_snapshot");
  }],
  ["a navigation that fails says so", async (c) => {
    await fails(c.d.navigate("http://127.0.0.1:9/"), "navigation failed");
    c.route("/dl", (_q, r) => r.writeHead(200, { "content-type": "application/zip", "content-disposition": "attachment" }).end("x"));
    const t = Date.now();
    await fails(c.d.navigate(c.url("/dl")), "");
    check(Date.now() - t < 5000, "a download waited out the timeout");
    c.route("/none", (_q, r) => r.writeHead(204).end());
    await fails(c.d.navigate(c.url("/none")), "");
    check(Date.now() - t < 5000, "a 204 waited out the timeout");
  }],
  ["reload and same-page navigation", async (c) => {
    await c.open(`<a id=s href="#s">x</a><p>count</p>`);
    const url = (await c.d.listTabs())[0].url!;
    check((await c.d.navigate(url + "#s")).url.endsWith("#s"), "hash navigation");
    check((await c.d.goBack()).url === url, "back across a hash");
    await c.d.reload();
    check((await c.d.snapshot()).includes("count"), "reload lost the page");
  }],
  ["reload cannot carry a script", async (c) => {
    await c.open("<p>clean</p>");
    const id = (await c.d.listTabs())[0].tabId;
    await c.bridge.cdp("Page.reload", { scriptToEvaluateOnLoad: "addEventListener('load',()=>document.title='INJECTED')" }, id);
    await new Promise((r) => setTimeout(r, 700));
    check(!(await c.d.listTabs())[0].title!.includes("INJECTED"), "script ran");
  }],
  ["recovers when the extension's connection drops", async (c) => {
    const old = c.ref(await c.open(`<button onclick="got(1)">Here</button>`), "Here");
    await c.dropExtension();
    await c.bridge.waitForExtension(20000);
    await fails(c.d.click(old), "take a fresh doppel_snapshot");
    eq(await c.click(await c.d.snapshot(), "Here"), "GOT 1");
    await c.open("<h1>Next page</h1>");
  }],
];

// Each shard runs its own browser; use only as many as the machine has memory to spare for.
const SHARDS = Number(process.env.SHARDS ?? Math.min(4, Math.max(1, Math.floor(freemem() / 1.5e9))));

async function runShard(shard: number, filter: string): Promise<void> {
  const mine = CASES.filter(([n]) => n.includes(filter)).filter((_, i) => i % SHARDS === shard);
  if (!mine.length) return;
  const routes: Record<string, Route> = { "/mid2": page("<button>Under</button>") };
  const web = await serve(routes);

  // Stands in for an ad blocker: sends one site to its own page.
  const blocker = mkdtempSync(join(tmpdir(), "doppel-blocker-"));
  mkdirSync(blocker, { recursive: true });
  const put = (n: string, v: unknown) => writeFileSync(join(blocker, n), typeof v === "string" ? v : JSON.stringify(v));
  put("manifest.json", {
    manifest_version: 3, name: "blocker", version: "1", permissions: ["declarativeNetRequest"], host_permissions: ["<all_urls>"],
    web_accessible_resources: [{ resources: ["blocked.html"], matches: ["<all_urls>"] }],
    declarative_net_request: { rule_resources: [{ id: "r", enabled: true, path: "r.json" }] },
  });
  put("r.json", [{ id: 1, action: { type: "redirect", redirect: { extensionPath: "/blocked.html" } }, condition: { urlFilter: "||tracker.test", resourceTypes: ["main_frame"] } }]);
  put("blocked.html", "<h1>blocked</h1>");

  const rig = await launch([blocker]);
  const bridge = new Bridge(PORT, process.env.DOPPEL_TOKEN);
  await bridge.waitForExtension(20000);
  // Several browsers are starting at once: begin when this one responds promptly, so that
  // the cases measure Doppel and not Chrome's startup.
  routes["/warm"] = page("<button>Warm</button>");
  const warm = new Doppel(bridge);
  const warmTab = await warm.openTab("about:blank");
  for (let ms = Infinity, i = 0; ms > 700 && i < 10; i++) {
    const t = Date.now();
    await warm.navigate(`http://main.test:${web.port}/warm`);
    await warm.click(Number((await warm.snapshot()).match(/\[(\d+)\]/)![1]));
    ms = Date.now() - t;
  }
  await warm.closeTab(warmTab);

  let n = 0;
  for (const [name, run] of mine) {
    const d = new Doppel(bridge);
    const t0 = Date.now();
    const url = (path: string, host = "main.test") => `http://${host}:${web.port}${path}`;
    const c: Ctx = {
      d, bridge, dir: rig.dir, url,
      async dropExtension() {
        const gone = new Promise((r) => bridge.once("disconnected", r));
        await rig.restartExtension();
        await gone;
      },
      route: (p, r) => void (routes[p] = r),
      async open(body) {
        const p = `/case${n++}`;
        routes[p] = page(body);
        await d.navigate(url(p));
        return d.snapshot({ settle: true });
      },
      ref(snap, text) {
        const l = snap.split("\n").find((x) => x.includes(text) && /\[\d+\]/.test(x));
        if (!l) throw new Error(`no ref for ${text} in:\n${snap}`);
        return Number(l.match(/\[(\d+)\]/)![1]);
      },
      got: async () => (await d.snapshot({ grep: "GOT" })).match(/GOT [^"]*/)?.[0] ?? "",
      async eval(js) {
        const out = await rig.evaluate((await d.listTabs()).find((t) => t.active)!.url!, js);
        return out;
      },
      async click(snap, text) {
        await d.click(c.ref(snap, text));
        return c.got();
      },
    };
    let err: Error | null = null;
    try {
      await d.openTab("about:blank");
      await run(c);
    } catch (e) {
      err = e as Error;
    }
    console.log(`${err ? "FAIL" : "pass"}  ${name} (${Date.now() - t0}ms)${err ? `\n      ${err.message.split("\n").join("\n      ")}` : ""}`);
    if (err) process.exitCode = 1;
    for (const t of await d.listTabs().catch(() => [])) await d.closeTab(t.tabId);
  }
  bridge.close();
  web.server.close();
  await rig.close();
}

if (process.env.SHARD != null) {
  runShard(Number(process.env.SHARD), process.env.FILTER ?? "").then(
    () => process.exit(),
    (e) => {
      console.error(e);
      process.exit(1);
    }
  );
} else {
  const FILTER = process.argv.slice(2).join(" ");
  const codes = await Promise.all(
    Array.from({ length: SHARDS }, (_, i) =>
      new Promise<number>((done) =>
        spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url)], {
          stdio: "inherit",
          env: { ...process.env, SHARD: String(i), SHARDS: String(SHARDS), FILTER, TEST_BRIDGE_PORT: String(9444 + i) },
        }).once("exit", (c) => done(c ?? 1))
      )
    )
  );
  process.exit(codes.some(Boolean) ? 1 : 0);
}
