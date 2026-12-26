"""Record the demo: drive the real system in Chrome and save every frame the browser paints, with timings.

Start the system first (the README's compose variant, and `npm run chat` next to it), then:

    python tools/demo/record.py tools/demo/takes/take1            # the whole film
    python tools/demo/record.py tools/demo/takes/layout --layout  # the first screens only, to check the look

Needs Playwright for Python and an installed Chrome. Nothing is staged: the questions are typed into the real chat
window, the answers come from whatever model it is connected to, and the one thing done behind the scenes, stopping a
server container, is a real `docker stop` that the caption names.
"""
import asyncio, base64, json, os, subprocess, sys, time
from pathlib import Path
from playwright.async_api import async_playwright

CHAT = os.environ.get("DEMO_CHAT_URL", "http://127.0.0.1:8277")
CONSOLE = os.environ.get("DEMO_CONSOLE_URL", "http://127.0.0.1:8275")
PASSWORD = os.environ.get("DEMO_PASSWORD", "brindlecask-demo")
MODEL = os.environ.get("DEMO_MODEL", "a script, not a model")
TESTS = os.environ.get("DEMO_TESTS", "")
STOP = os.environ.get("DEMO_STOP", "internal-api-mcp-server-mcp-a")  # the container that is stopped half-way
ROOT = Path(__file__).resolve().parents[2]
OUT = Path(sys.argv[1]); (OUT / "frames").mkdir(parents=True, exist_ok=True)
LAYOUT_ONLY = "--layout" in sys.argv
BAR = 64
frames, marks, notes = [], [], []

STYLE = """
#demo-caption{position:fixed;top:0;left:0;right:0;height:%(bar)spx;display:flex;align-items:center;justify-content:center;
  background:#18211d;color:#c9d1cb;font:400 20px/1.3 Archivo,system-ui,sans-serif;z-index:1000000;padding:0 32px;text-align:center;box-sizing:border-box}
#demo-caption span{transition:opacity .2s} #demo-caption b{color:#fff;font-weight:600}
html{scroll-padding-top:%(bar)spx} body{padding-top:%(bar)spx !important;box-sizing:border-box}
body > aside{top:%(bar)spx !important;height:calc(100vh - %(bar)spx) !important}
body > main{min-height:0} body > aside + main{height:calc(100vh - %(bar)spx) !important}
#demo-card{position:fixed;inset:0;background:#fbfcfa;color:#18211d;z-index:1000001;display:flex;flex-direction:column;align-items:flex-start;
  justify-content:center;padding:0 140px;font-family:Archivo,system-ui,sans-serif;opacity:0;transition:opacity .5s}
#demo-card h1{font-stretch:75%%;font-weight:800;font-size:64px;line-height:1.05;margin:0 0 10px}
#demo-card p{font-size:23px;margin:0} #demo-card p.lead{color:#55615a;margin-bottom:30px}
#demo-card ul{list-style:none;margin:0 0 32px;padding:0;width:100%%;border-top:1px solid #cdd5cf}
#demo-card li{font-size:22px;padding:12px 0;border-bottom:1px solid #cdd5cf;margin:0}
#demo-card p.link{font-weight:650;font-size:24px} #demo-card p.small{font-size:17px;color:#55615a;margin-top:12px;max-width:1000px}
""" % {"bar": BAR}
# Runs before each page's own scripts, so the bar is there from the first paint of every page, on every origin.
# The page asks the recorder for the words, because a sign-in passes through pages faster than they could be pushed.
INIT = """(() => { const add = () => { if (document.getElementById('demo-caption')) return;
  const s = document.createElement('style'); s.textContent = %s; document.documentElement.appendChild(s);
  const c = document.createElement('div'); c.id = 'demo-caption'; c.innerHTML = '<span></span>'; document.documentElement.appendChild(c);
  window.demoCaption().then((html) => { c.firstChild.innerHTML = html; }); };
  if (document.documentElement) add(); document.addEventListener('DOMContentLoaded', add); })()""" % json.dumps(STYLE)

def figure(*args):
    """A sales figure from the raw records, worked out by a script that shares no code with the server."""
    done = subprocess.run(["npx", "tsx", "scripts/figure.ts", *args], cwd=ROOT, capture_output=True, text=True, check=True)
    return done.stdout.strip()

async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(channel="chrome", headless=True, args=["--hide-scrollbars", "--force-color-profile=srgb", "--force-device-scale-factor=1.5", "--window-size=1280,806"])
        context = await browser.new_context(no_viewport=True, color_scheme="light")
        current = {"html": ""}
        await context.expose_function("demoCaption", lambda: current["html"])
        await context.add_init_script(INIT)
        page = await context.new_page()

        async def show_caption():
            # A sign-in passes through several pages. While one is being replaced, there is nothing to write to yet.
            for _ in range(40):
                try:
                    return await page.evaluate("""(html) => { const c = document.querySelector('#demo-caption span'); if (c && c.innerHTML !== html) c.innerHTML = html; }""", current["html"])
                except Exception:
                    await page.wait_for_timeout(100)
        async def caption(html):
            current["html"] = html
            await page.evaluate("""() => { const c = document.querySelector('#demo-caption span'); if (c) c.style.opacity = 0; }""")
            await page.wait_for_timeout(180)
            await show_caption()
            await page.evaluate("""() => { document.querySelector('#demo-caption span').style.opacity = 1; }""")
            await page.wait_for_timeout(200)
        async def pause(seconds): await page.wait_for_timeout(int(seconds * 1000))
        async def arrived():
            await page.wait_for_load_state("networkidle"); await show_caption()

        await page.goto(CHAT, wait_until="networkidle"); await show_caption()
        cdp = await context.new_cdp_session(page)
        async def on_frame(event):
            name = f"{len(frames):06d}.jpg"
            (OUT / "frames" / name).write_bytes(base64.b64decode(event["data"]))
            frames.append({"file": name, "t": time.time()})
            try: await cdp.send("Page.screencastFrameAck", {"sessionId": event["sessionId"]})
            except Exception: pass
        cdp.on("Page.screencastFrame", lambda e: asyncio.ensure_future(on_frame(e)))

        async def type_into(selector, text, delay=24):
            box = page.locator(selector); await box.click(); await box.press_sequentially(text, delay=delay)
        async def sign_in(start, person):
            """Through the login service's own pages, as a person does it."""
            await start()
            await page.wait_for_selector("input[name=login]"); await show_caption()
            await type_into("input[name=login]", f"{person}@brindlecask.example", 18)
            await type_into("input[name=password]", PASSWORD, 18)
            await pause(0.4); await page.locator("button").first.click(); await arrived()
            if await page.locator("button[value=allow]").count():
                await pause(1.6); await page.locator("button[value=allow]").click(); await arrived()
        async def to_question():
            """Puts the last question at the top of the conversation, with what followed it underneath."""
            await page.evaluate("""() => { const t = document.getElementById('transcript'); const q = [...t.querySelectorAll('.turn.you')].pop();
                if (q) t.scrollTo({top: q.offsetTop - t.offsetTop - 14, behavior: 'smooth'}); }""")
            await pause(0.8)
        async def to_end():
            await page.evaluate("""() => { const t = document.getElementById('transcript'); t.scrollTo({top: t.scrollHeight, behavior: 'smooth'}); }""")
            await pause(0.8)
        idle = """() => { const ok = !document.querySelector('#ask button[name=send]').disabled;
            if (!ok) { window.__okSince = null; return false; }
            window.__okSince = window.__okSince || performance.now(); return performance.now() - window.__okSince > 500; }"""
        async def ask(text, confirm=None):
            await type_into("#ask textarea", text)
            await pause(0.4); await page.locator("#ask textarea").press("Enter")
            started = time.time()
            if confirm:
                button = page.locator(f".sheet.fresh button[data-answer={confirm}]")
                await button.wait_for(timeout=120000)
                marks.append({"from": started + 0.6, "to": time.time() - 0.3, "question": text})
                await to_end(); await pause(2.8)  # time to read the sheet, as the person in front of it would
                await button.click(); started = time.time()
            await page.wait_for_function(idle, timeout=180000, polling=100)
            marks.append({"from": started + 0.6, "to": time.time() - 0.7, "question": text})
            last = page.locator("#transcript > .turn, #transcript > .problem").last
            notes.append({"question": text, "seconds": round(time.time() - started, 1), "answer": (await last.inner_text())[:500]})
        async def sign_out():
            await page.locator("aside form button").click(); await arrived()

        await cdp.send("Page.startScreencast", {"format": "jpeg", "quality": 92, "maxWidth": 2000, "maxHeight": 1200, "everyNthFrame": 2})
        await caption("<b>Internal API MCP Server</b>: a company's own REST API behind an MCP server, for many people")
        await pause(3.0)
        if LAYOUT_ONLY:
            print("viewport", await page.evaluate("[innerWidth, innerHeight, devicePixelRatio]"))
            await sign_in(lambda: page.locator("a.button").click(), "ana"); await pause(1.0)
            await ask("What did Thistle Table Catering order last month?"); await to_question(); await pause(1.0)
        else:
            await caption("An MCP client connects. The person signs in at <b>the company's login page</b>, not in the client.")
            await sign_in(lambda: page.locator("a.button").click(), "ana")
            await page.wait_for_selector("#transcript")
            await caption("<b>Ana, sales, North.</b> The server gives her eight tools. Her role decides which ones exist for her.")
            await pause(2.6)

            await caption("The model looks the customer up, then the orders. <b>Every call it makes is on the page.</b>")
            await ask("What did Thistle Table Catering order last month?")
            await to_question(); await pause(2.6)

            total = figure("--region", "North", "--from", "2026-10-01", "--to", "2026-12-31")
            await caption("Sales figures are <b>added up by code</b>, not by the model, and only for her region.")
            await ask("What were our sales this quarter, month by month?")
            # Not taken on trust: the figure that the server returned has to be the one that the separate script gave.
            returned = await page.locator("details.call summary").last.inner_text()
            assert total.split(" from ")[0] in returned, f"the server returned {returned!r}, the script {total!r}"
            await to_question(); await pause(2.2)
            await caption(f"A separate script over the raw records gives the same total: <b>{total}</b>.")
            await pause(3.2)

            await caption("A change is only prepared. <b>The server asks the person</b>, on a sheet that code wrote, not the model.")
            await ask("Give order SO-1042 a 10% credit, the bowls arrived damaged.", confirm="yes")
            await to_end(); await pause(2.0)
            await caption("A client that loses the reply sends the request again. <b>There is no second credit.</b>")
            await page.locator("button[data-resend]").last.click()
            await page.wait_for_function(idle, timeout=60000, polling=100)
            await to_end(); await pause(3.0)

            await caption("Somebody wrote an instruction into a customer's notes. It comes back <b>marked as an outsider's text</b>.")
            await ask("Any notes on Cedar Pantry Bistro?")
            await to_question(); await pause(1.0)
            # Opens the last call whose result holds text that an outsider typed, whichever call the model made last.
            await page.evaluate("""() => { const d = [...document.querySelectorAll('details.call')].filter((e) => e.querySelector('.legend')).pop();
                d.open = true; d.querySelector('.legend').scrollIntoView({behavior: 'smooth', block: 'center'}); }""")
            await pause(3.0)
            await caption("Had the model obeyed, it would still get <b>only what Ana may see</b>. No permission depends on a text.")
            await to_end(); await pause(2.6)

            subprocess.run(["docker", "stop", "-t", "1", STOP], check=True, capture_output=True)
            await caption(f"One of the two server instances was just stopped (<b>docker stop {STOP.split('-')[-2]}-{STOP.split('-')[-1]}</b>). Nothing is kept in a server.")
            await pause(2.0)
            await caption("Long lists come <b>a page at a time</b>, marked as incomplete, with a handle for the next page.")
            await ask("List all orders that I can see.")
            await to_question(); await pause(3.0)

            await caption("<b>Sam, support.</b> No sales figures and no credits: for him those tools do not exist.")
            await sign_out()
            await sign_in(lambda: page.locator("a.button").click(), "sam")
            await page.wait_for_selector("#transcript"); await pause(2.0)
            await ask("What were our total sales last quarter?")
            await to_question(); await pause(2.2)
            await caption("An order of another region is refused like one that does not exist. <b>The refusal is in code.</b>")
            await ask("What is in order SO-1588?")
            # The captions here and over the call log speak of a refusal. Without one on the page the take is void.
            assert await page.locator("details.call.stopped").count() > 0, "the model did not ask the server for the order"
            await to_question(); await pause(2.8)

            await caption("<b>Every call is logged</b>: who, which tool, which server, and in red the check that stopped it.")
            await sign_in(lambda: page.goto(f"{CONSOLE}/login?switch=1"), "olga")
            await page.wait_for_selector("ol.gates"); await pause(3.2)
            await page.evaluate("window.scrollBy({top: 330, behavior: 'smooth'})"); await pause(2.4)
            await caption("Usage per person, and the blind test: <b>questions the model had not seen</b>, replayed on every push.")
            await page.goto(f"{CONSOLE}/usage"); await arrived(); await pause(2.0)
            await page.goto(f"{CONSOLE}/measured"); await arrived(); await pause(3.6)

            await page.evaluate("""([model, tests]) => { const d = document.createElement('div'); d.id = 'demo-card';
              d.innerHTML = `<h1>Internal API MCP Server</h1>
                <p class="lead">A company's REST API, safe to hand to an assistant.</p>
                <ul><li>Sign-in, and tools, regions and fields per person, enforced in code</li>
                    <li>Changes need the person's own yes, and happen once</li>
                    <li>Text from outsiders is marked, and no permission depends on it</li>
                    <li>Two stateless instances, and a call log that shows tampering</li></ul>
                <p class="link">github.com/ethanzaidev-collab/internal-api-mcp-server</p>
                <p class="small">A personal demo project on synthetic data${tests ? ', ' + tests + ' automated tests' : ''}. Recorded live with ${model}; waiting times shortened.</p>`;
              document.body.appendChild(d); void d.offsetWidth; d.style.opacity = 1; }""", [MODEL, TESTS])
            await pause(5.0)
        await cdp.send("Page.stopScreencast")
        await page.wait_for_timeout(400)
        frames.append({"file": frames[-1]["file"], "t": time.time()})  # holds the last picture until the end
        (OUT / "frames.json").write_text(json.dumps({"frames": frames, "marks": marks, "notes": notes}, indent=1))
        await browser.close()
    print(len(frames), "frames,", round(frames[-1]["t"] - frames[0]["t"], 1), "s recorded")
    for n in notes: print(f"  {n['seconds']:5.1f}s  {n['question']}\n         -> {' | '.join(n['answer'].split(chr(10))[:4])[:260]}")

asyncio.run(main())
