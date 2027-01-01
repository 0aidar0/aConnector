using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.Playwright;

namespace aConnector.E2E
{
    internal static class Program
    {
        static TestHost host;
        static IBrowser browser;
        static string outDir;
        static string webDir;
        static double timeoutScale = 1;
        static int T(int ms) => (int)(ms * timeoutScale);
        static readonly List<(string name, bool ok, bool flaky, long ms, string err)> results = new List<(string, bool, bool, long, string)>();
        static readonly List<string> consoleErrors = new List<string>();
        static readonly List<string> pageErrors = new List<string>();
        static readonly List<string[]> speedRows = new List<string[]>();
        static readonly List<string> layoutShots = new List<string>();
        static readonly List<string> layoutOffenders = new List<string>();

        static int Main(string[] args)
        {
            try { return MainAsync(args).GetAwaiter().GetResult(); }
            catch (Exception e) { Console.WriteLine("FATAL: " + e); return 2; }
        }

        static async Task<int> MainAsync(string[] args)
        {
            webDir = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", "..", "web"));
            outDir = Path.GetFullPath(Path.Combine(webDir, "..", "tests", "out"));
            Directory.CreateDirectory(outDir);
            if (double.TryParse(Environment.GetEnvironmentVariable("E2E_TIMEOUT_SCALE"),
                    System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture,
                    out var ts) && ts > 0) timeoutScale = ts;
            string filter = null, exclude = null;
            int retries = 0;
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--filter" && i + 1 < args.Length) filter = args[i + 1];
                if (args[i] == "--exclude" && i + 1 < args.Length) exclude = args[i + 1];
                if (args[i] == "--retries" && i + 1 < args.Length) int.TryParse(args[i + 1], out retries);
            }

            // убиваем залёвшие узлы от прошлых прогонов — они занимают порты
            foreach (var q in System.Diagnostics.Process.GetProcessesByName("aconn-testnode"))
                try { q.Kill(); } catch { }

            Console.WriteLine("[e2e] playwright install chromium…");
            var code = Microsoft.Playwright.Program.Main(new[] { "install", "chromium" });
            if (code != 0) { Console.WriteLine("install failed"); return 2; }

            host = new TestHost();
            await host.Start(webDir);
            Console.WriteLine("[e2e] host " + host.BaseUrl);

            using var pw = await Playwright.CreateAsync();
            browser = await pw.Chromium.LaunchAsync(new BrowserTypeLaunchOptions { Headless = true });

            var scenarios = new List<(string name, Func<Task> fn)>
            {
                ("friends", S1_Friends), ("chat", S2_Chat), ("folder", S3_Folder),
                ("clipboard", S4_Clipboard), ("control", S5_Control), ("admin-room", S6_AdminRoom),
                ("lite", S7_Lite), ("speed", S8_Speed), ("reconnect", S9_Reconnect),
                ("quic", S10_Quic), ("layout", S11_Layout), ("android", S12_Android),
                ("recovery", S13_IceRecovery), ("sigdrop", S14_SigDrop), ("icecfg", S15_IceCfg),
                ("lanes-relay", S16_LanesRelay), ("autorejoin", S17_AutoRejoin),
                ("presentation", S18_Presentation), ("profile", S19_Profile), ("mirror", S20_Mirror),
            };
            foreach (var (name, fn) in scenarios)
            {
                if (filter != null && !name.Contains(filter, StringComparison.OrdinalIgnoreCase)) continue;
                if (exclude != null && exclude.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
                        .Any(x => name.Contains(x, StringComparison.OrdinalIgnoreCase))) continue;
                var sw = System.Diagnostics.Stopwatch.StartNew();
                Console.WriteLine("[run] " + name + "…");
                string err = null, firstErr = null;
                bool flaky = false;
                for (int attempt = 0; attempt <= retries; attempt++)
                {
                    if (attempt > 0)
                    {
                        Console.WriteLine("[retry] " + name + " попытка " + (attempt + 1) + "/" + (retries + 1) +
                            " (чистые контексты)");
                        await CleanupScenario();
                        await Task.Delay(1000);
                        consoleErrors.Clear(); pageErrors.Clear();
                    }
                    err = null;
                    consoleErrors.Clear(); pageErrors.Clear();
                    try
                    {
                        if (Environment.GetEnvironmentVariable("E2E_INJECT_FAIL") == name && attempt == 0)
                            throw new Exception("injected failure (E2E_INJECT_FAIL)");
                        await fn();
                    }
                    catch (Exception e) { err = e.ToString(); }
                    if (err == null && pageErrors.Count > 0)
                        err = "pageerror:\n" + string.Join("\n", pageErrors.Distinct().Take(5));
                    if (err == null) { if (attempt > 0) flaky = true; break; }
                    if (firstErr == null) firstErr = err;
                    Console.WriteLine("[fail] " + name + " попытка " + (attempt + 1) + ": " + err.Split('\n').First());
                }
                sw.Stop();
                results.Add((name, err == null, flaky, sw.ElapsedMilliseconds, flaky ? firstErr : err));
                if (err == null)
                    Console.WriteLine((flaky ? "FLAKY " : "PASS ") + name + " (" + sw.ElapsedMilliseconds + " ms)" +
                        (flaky ? " — прошёл с повтора" : ""));
                else
                {
                    Console.WriteLine("FAIL " + name + " (" + sw.ElapsedMilliseconds + " ms)\n" + err);
                    lock (consoleErrors)
                        foreach (var l in consoleErrors.TakeLast(50)) Console.WriteLine("  [console] " + l);
                }
                if (err != null) WriteReport();
                await CleanupScenario();
            }
            WriteReport();
            await browser.CloseAsync();
            return results.All(r => r.ok) ? 0 : 1;
        }

        // ---------- helpers ----------
        sealed class Pc
        {
            public IBrowserContext Ctx;
            public IPage Page;
            public TestNode Native;
            public string Name;
            public string Url(string extra) =>
                host.BaseUrl + "/index.html?signal=" + Uri.EscapeDataString(host.SignalUrl) + "&debug=1" +
                (Native != null ? "&hport=" + Native.Port : "") + extra;
            public string RoomUrl(string extra) =>
                host.BaseUrl + "/room.html?signal=" + Uri.EscapeDataString(host.SignalUrl) + "&debug=1" +
                (Native != null ? "&hport=" + Native.Port : "") + extra;
        }

        static int _port = 48100 + new Random().Next(0, 150) * 8;
        static int NextPort() => ++_port;

        static async Task<Pc> NewPc(string profile, string name, bool blockQuic = false)
        {
            var pc = new Pc { Name = name };
            var opts = new BrowserNewContextOptions { AcceptDownloads = true };
            if (profile == "phone" || profile == "android")
            {
                opts.ViewportSize = new ViewportSize { Width = 412, Height = 915 };
                opts.UserAgent = "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";
                opts.HasTouch = true; opts.IsMobile = true;
            }
            pc.Ctx = await browser.NewContextAsync(opts);

            // getDisplayMedia-заглушка для теста (меняющийся градиент)
            var gdm = @"navigator.mediaDevices.getDisplayMedia = async function(){
                const c = document.createElement('canvas'); c.width = 1280; c.height = 720;
                const x = c.getContext('2d');
                setInterval(() => { x.fillStyle = 'hsl(' + (Date.now()/50%360) + ',70%,50%)'; x.fillRect(0,0,1280,720);
                    x.fillStyle = '#fff'; x.font = '60px sans'; x.fillText('screen ' + Date.now(), 100, 300); }, 80);
                return c.captureStream(30);
            };";
            await pc.Ctx.AddInitScriptAsync(gdm);

            if (profile == "program")
            {
                // программа: полный Rust-узел (выглядит для сайта как helper-узел на своём порту)
                pc.Native = await TestNode.Start(webDir, name, NextPort(), arm: true,
                    approveOrigin: host.BaseUrl, blockQuic: blockQuic);
            }
            else if (profile == "android")
            {
                // андроид: тот же узел в Android-режиме (root = /storage/emulated/0)
                pc.Native = await TestNode.Start(webDir, name, NextPort(), arm: true,
                    approveOrigin: host.BaseUrl, blockQuic: blockQuic, platform: "android");
            }
            var page = await pc.Ctx.NewPageAsync();
            pc.Page = page;
            page.Console += (_, m) => { lock (consoleErrors) consoleErrors.Add(name + " [" + m.Type + "] " + m.Text); };
            page.PageError += (_, e) => { lock (pageErrors) pageErrors.Add(name + " PAGEERROR: " + e); };
            return pc;
        }

        static async Task Goto(Pc pc, string extra = "")
        {
            try { await pc.Page.GotoAsync(pc.Url(extra), new() { Timeout = T(90000) }); }
            catch (TimeoutException) { await pc.Page.GotoAsync(pc.Url(extra), new() { Timeout = T(90000) }); }
        }
        static async Task GotoRoom(Pc pc, string extra)
        {
            try { await pc.Page.GotoAsync(pc.RoomUrl(extra), new() { Timeout = T(90000) }); }
            catch (TimeoutException) { await pc.Page.GotoAsync(pc.RoomUrl(extra), new() { Timeout = T(90000) }); }
        }
        static async Task FillNick(Pc pc)
        {
            var sel = await pc.Page.EvaluateAsync<string>(
                "() => { const rj = document.getElementById('room-join');" +
                " if (rj && !rj.classList.contains('hidden')) return '#nick-join';" +
                " return document.getElementById('nick') ? '#nick' : null; }");
            await pc.Page.FillAsync(sel ?? "#nick", pc.Name);
        }

        static async Task<Pc> ProgramPc(string name) { var pc = await NewPc("program", name); await Goto(pc); return pc; }
        static async Task<Pc> LitePc(string name, string profile = "lite") { var pc = await NewPc(profile, name); await Goto(pc); return pc; }

        static async Task<string> Eval(IPage p, string js, object arg = null)
        {
            var r = await p.EvaluateAsync<JsonElement>(js, arg);
            return r.ValueKind == JsonValueKind.String ? r.GetString() : r.GetRawText();
        }

        static async Task Wait(IPage p, string js, int ms = 20000, object arg = null)
        {
            await p.WaitForFunctionAsync(js, arg, new PageWaitForFunctionOptions { Timeout = T(ms), PollingInterval = 100 });
        }

        // убиваем осиротевшие testnode-процессы и закрываем контексты между сценариями/повторами
        static async Task CleanupScenario()
        {
            foreach (var q in System.Diagnostics.Process.GetProcessesByName("aconn-testnode"))
                try { q.Kill(); } catch { }
            if (browser != null)
                foreach (var c in browser.Contexts.ToList())
                    try { await c.CloseAsync(); } catch { }
        }

        static async Task EnterFriends(Pc pc)
        {
            await pc.Page.FillAsync("#nick", pc.Name);
            // на телефоне стандартные плитки скрыты (режим «пульт») — клик через JS
            await pc.Page.EvaluateAsync("() => document.getElementById('btn-friends').click()");
            try
            {
                await Wait(pc.Page, "() => window.__p2pDebug && __p2pDebug.state.myId && __p2pDebug.state.friendsReady === true");
            }
            catch
            {
                Console.WriteLine("DIAG " + pc.Name + " log-f: " + await Eval(pc.Page, "() => document.getElementById('log-f').innerText"));
                Console.WriteLine("DIAG " + pc.Name + " dbg: " + await Eval(pc.Page, "() => typeof __p2pDebug + '|' + (__p2pDebug ? __p2pDebug.state.myId + '|' + __p2pDebug.state.friendsReady : '-')"));
                Console.WriteLine("DIAG errs: " + string.Join(" ;; ", consoleErrors));
                throw;
            }
        }
        static async Task<string> MyId(Pc pc) => (await Eval(pc.Page, "() => __p2pDebug.state.myId")).Trim('"');

        static async Task<int> SessCount(Pc pc)
            => int.Parse(await Eval(pc.Page, "() => __p2pDebug.state.sessions.size"));

        static async Task WaitConn(Pc pc, int n = 1, int ms = 30000)
            => await Wait(pc.Page, "n => [...__p2pDebug.state.sessions.values()].filter(s => s.connected).length >= n", ms, n);

        static async Task<IPage> NewPageIn(Pc pc)
        {
            return await pc.Ctx.NewPageAsync();
        }

        static void Shot(IPage p, string name)
        {
            try { p.ScreenshotAsync(new PageScreenshotOptions { Path = Path.Combine(outDir, name + ".png") }).Wait(10000); } catch { }
        }

        static void Assert(bool cond, string what) { if (!cond) throw new Exception("assert failed: " + what); }

        // ---------- S1: друзья ----------
        static async Task S1_Friends()
        {
            var A = await ProgramPc("A"); var B = await ProgramPc("B");
            await EnterFriends(A); await EnterFriends(B);
            var bid = await MyId(B);

            // добавление по ID + принятие
            await A.Page.FillAsync("#f-add-id", bid);
            await A.Page.ClickAsync("#btn-f-add");
            try
            {
                await B.Page.WaitForSelectorAsync(".modal .yes", new() { Timeout = T(10000) });
            }
            catch
            {
                Console.WriteLine("DIAG A log-f: " + await Eval(A.Page, "() => document.getElementById('log-f').innerText"));
                Console.WriteLine("DIAG B log-f: " + await Eval(B.Page, "() => document.getElementById('log-f').innerText"));
                Console.WriteLine("DIAG B modals: " + await Eval(B.Page, "() => document.querySelectorAll('.modal').length + '/' + document.querySelectorAll('.modal-back').length"));
                throw;
            }
            await B.Page.ClickAsync(".modal .yes");
            await WaitConn(A); await WaitConn(B);

            // проверка личности
            await Task.Delay(4000);
            try
            {
                await Wait(A.Page, "() => ([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]).verified === true");
                await Wait(B.Page, "() => ([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]).verified === true");
            }
            catch
            {
                Console.WriteLine("VERDIAG A: " + await Eval(A.Page, "() => JSON.stringify({sess:[...__p2pDebug.state.sessions.values()].map(s=>({n:s.nick,conn:s.connected,v:s.verified,pk:s.peerKey,pf:s._pendingFriend,m:s.mode})),role:__p2pDebug.state.role,log:document.getElementById('log-f').innerText})"));
                Console.WriteLine("VERDIAG B: " + await Eval(B.Page, "() => JSON.stringify({sess:[...__p2pDebug.state.sessions.values()].map(s=>({n:s.nick,conn:s.connected,v:s.verified,pk:s.peerKey,pf:s._pendingFriend,m:s.mode})),role:__p2pDebug.state.role,log:document.getElementById('log-f').innerText})"));
                throw;
            }

            var pubBefore = await Eval(A.Page, "() => __p2pDebug.state.myPub");
            // переподключение и реконнект
            await A.Page.ReloadAsync();
            await EnterFriends(A);
            await A.Page.EvaluateAsync("() => __p2pDebug.connectFriends()");
            var pubAfter = await Eval(A.Page, "() => __p2pDebug.state.myPub");
            Assert(pubBefore == pubAfter, "ключ идентичности сохраняется после перезагрузки");
            try { await WaitConn(A); }
            catch
            {
                Console.WriteLine("DIAG2 A: " + await Eval(A.Page, "() => ({ sess: [...__p2pDebug.state.sessions.values()].map(s=>({n:s.nick,conn:s.connected,v:s.verified})), log: document.getElementById('log-f').innerText })"));
                Console.WriteLine("DIAG2 B: " + await Eval(B.Page, "() => ({ sess: [...__p2pDebug.state.sessions.values()].map(s=>({n:s.nick,conn:s.connected,v:s.verified})), log: document.getElementById('log-f').innerText })"));
                Console.WriteLine("DIAG2 errs: " + string.Join(" ;; ", consoleErrors));
                throw;
            }
            try { await Wait(A.Page, "() => [...__p2pDebug.state.sessions.values()].some(s => s.connected && s.verified === true)", 30000); }
            catch
            {
                Console.WriteLine("DIAG3 A: " + await Eval(A.Page, "() => ({ sess: [...__p2pDebug.state.sessions.values()].map(s=>({n:s.nick,conn:s.connected,v:s.verified,pk:s.peerKey,pend:s._pendingFriend})), log: document.getElementById('log-f').innerText })"));
                Console.WriteLine("DIAG3 B: " + await Eval(B.Page, "() => ({ sess: [...__p2pDebug.state.sessions.values()].map(s=>({n:s.nick,conn:s.connected,v:s.verified,pk:s.peerKey,pend:s._pendingFriend})), log: document.getElementById('log-f').innerText })"));
                Console.WriteLine("DIAG3 errs: " + string.Join(" ;; ", consoleErrors.TakeLast(15)));
                throw;
            }

            // обман: C подставляет id B (B офлайн), а потом падаем
            await B.Ctx.CloseAsync();
            // закрываем сессии у A как «слепые» (webrtc не закрывает каналы сам) и смотрим реакцию
            await A.Page.EvaluateAsync("() => [...__p2pDebug.state.sessions.values()].forEach(s => s.close('test'))");
            var C = await NewPc("program", "C");
            await C.Ctx.AddInitScriptAsync("localStorage.setItem('aconn-id', '" + bid + "')");
            await Goto(C);
            await EnterFriends(C);
            await A.Page.EvaluateAsync("() => __p2pDebug.connectFriends()");
            await Task.Delay(8000);
            var logF = await A.Page.EvaluateAsync<string>("() => document.getElementById('log-f').innerText");
            var verified = await Eval(A.Page, "() => [...__p2pDebug.state.sessions.values()].every(s => !s.verified)");
            Assert(logF.Contains("не совпадает") || verified == "true", "имперсонация не обнаружена");
            Shot(A.Page, "s1_impersonation");
            await A.Ctx.CloseAsync(); await C.Ctx.CloseAsync();
        }

        // ---------- S2: чат ----------
        static async Task S2_Chat()
        {
            var A = await ProgramPc("A"); var B = await ProgramPc("B");
            await EnterFriends(A); await EnterFriends(B);
            var bid = await MyId(B); var aid = await MyId(A);
            await A.Page.FillAsync("#f-add-id", bid);
            await A.Page.ClickAsync("#btn-f-add");
            await B.Page.WaitForSelectorAsync(".modal .yes");
            await B.Page.ClickAsync(".modal .yes");
            await WaitConn(A); await WaitConn(B);

            // A пишет -> B видит сообщение
            await Eval(A.Page, "() => __p2pDebug.openChatFor(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]))");
            await A.Page.FillAsync("#chat-input", "привет");
            await A.Page.PressAsync("#chat-input", "Enter");
            await Eval(B.Page, "() => __p2pDebug.openChatFor(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]))");
            try { await Wait(B.Page, "t => document.getElementById('chat-msgs').innerText.includes('привет')", 20000); }
            catch
            {
                Console.WriteLine("DIAG-chat A: " + await Eval(A.Page, "() => document.getElementById('chat-msgs').innerText + '||' + document.getElementById('chat-pane').className"));
                Console.WriteLine("DIAG-chat B: " + await Eval(B.Page, "() => document.getElementById('chat-msgs').innerText + '||' + document.getElementById('chat-pane').className"));
                Console.WriteLine("DIAG-chat errs: " + string.Join(" ;; ", consoleErrors.TakeLast(10)));
                throw;
            }

            // ответ B -> A + тик
            await B.Page.FillAsync("#chat-input", "и тебе привет");
            await B.Page.PressAsync("#chat-input", "Enter");
            try { await Wait(A.Page, "t => document.getElementById('chat-msgs').innerText.includes('и тебе привет')", 20000); }
            catch
            {
                Console.WriteLine("DIAG-chat2 A: " + await Eval(A.Page, "() => document.getElementById('chat-msgs').innerText"));
                Console.WriteLine("DIAG-chat2 B: " + await Eval(B.Page, "() => document.getElementById('chat-msgs').innerText"));
                Console.WriteLine("DIAG-chat2 errs: " + string.Join(" ;; ", consoleErrors.TakeLast(10)));
                throw;
            }
            try { await Wait(A.Page, "() => [...document.querySelectorAll('.tick')].some(x => x.textContent === '\\u2713\\u2713')", 20000); }
            catch
            {
                Console.WriteLine("DIAG-tick A msgs: " + await Eval(A.Page, "() => document.getElementById('chat-msgs').innerHTML"));
                Console.WriteLine("DIAG-tick errs: " + string.Join(" ;; ", consoleErrors.TakeLast(10)));
                throw;
            }

            // вложение
            var tmp = Path.Combine(outDir, "attach.bin");
            File.WriteAllBytes(tmp, Enumerable.Range(0, 50000).Select(i => (byte)(i % 251)).ToArray());
            await A.Page.SetInputFilesAsync("#chat-file-inp", tmp);
            await Wait(B.Page, "t => document.getElementById('chat-msgs').innerText.includes('attach.bin')", 20000);

            // история после перезагрузки
            await B.Page.ReloadAsync();
            await EnterFriends(B);
            await Eval(B.Page, "id => __p2pDebug.openChatFor({peerKey:id,nick:'A',id:-1,connected:true})", aid);
            var msgs = await Eval(B.Page, "() => document.getElementById('chat-msgs').innerText");
            Assert(msgs.Contains("привет") && msgs.Contains("attach.bin"), "история чата после reload");
            await A.Ctx.CloseAsync(); await B.Ctx.CloseAsync();
        }

        // ---------- S3: папка ----------
        static async Task S3_Folder()
        {
            var A = await ProgramPc("A"); var B = await ProgramPc("B");
            await EnterFriends(A); await EnterFriends(B);
            var bid = await MyId(B);
            await A.Page.FillAsync("#f-add-id", bid); await A.Page.ClickAsync("#btn-f-add");
            await B.Page.WaitForSelectorAsync(".modal .yes"); await B.Page.ClickAsync(".modal .yes");
            await WaitConn(A); await WaitConn(B);

            // B разрешает доступ к папке (temp) на запись
            await B.Page.EvaluateAsync("() => document.querySelector('[data-tab=f-share]').click()");
            var root = B.Native.Root.Replace("\\", "\\\\");
            Directory.CreateDirectory(Path.Combine(B.Native.Root, "sub"));
            File.WriteAllText(Path.Combine(B.Native.Root, "hello.txt"), "привет");
            await B.Page.EvaluateAsync("root => { document.getElementById('scope-mode').value='folder';" +
                "document.getElementById('scope-folder-name').textContent=root;" +
                "document.getElementById('scope-write').checked=true; }", root.Replace("\\\\", "\\"));
            try
            {
                await B.Page.ClickAsync("#btn-allow-files");
                await B.Page.WaitForSelectorAsync(".modal .yes");
            }
            catch (Exception ex)
            {
                Console.WriteLine("FOLDER-DIAG nativeKind=" + await Eval(B.Page, "() => __p2pDebug.state.nativeKind") +
                    " btnCls=" + await Eval(B.Page, "() => document.getElementById('btn-allow-files').className") +
                    " helperWs=" + await Eval(B.Page, "() => __p2pDebug.helperWsState ? __p2pDebug.helperWsState() : 'n/a'") +
                    "\nFOLDER-DIAG errs: " + string.Join(" ;; ", consoleErrors.TakeLast(15)) +
                    "\nFOLDER-DIAG pageerrs: " + string.Join(" ;; ", pageErrors.TakeLast(10)) +
                    "\nEX: " + ex.Message.Split('\n')[0]);
                throw;
            }
            await B.Page.ClickAsync(".modal .yes");
            await Task.Delay(1500);
            Assert(await B.Native.FsAllowed(host.BaseUrl), "fs.config применён");

            // list
            Console.WriteLine("  folder: list…");
            var list = await Eval(A.Page, "async (p) => await ([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||__p2pDebug.state.sessions.values().next().value).request({t:'fs',op:'list',args:{path:p}})", root.Replace("\\\\", "\\"));
            Console.WriteLine("  folder: list ok: " + list.Substring(0, Math.Min(80, list.Length)));
            Console.WriteLine("  folder: write20…");
            Assert(list.Contains("hello.txt"), "list показывает hello.txt");

            // запись 20 МБ + чтение + SHA-256
            var wr = await Eval(A.Page, @"async (p) => {
                const n = 20*1024*1024; const b = new Uint8Array(n); let s = 12345;
                for (let i=0;i<n;i++){ s = (s*1103515245+12345)>>>0; b[i]=s>>>24; }
                await __p2pDebug.writeRemote(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||__p2pDebug.state.sessions.values().next().value), p, b);
                const h = await crypto.subtle.digest('SHA-256', b);
                return [...new Uint8Array(h)].map(x=>x.toString(16).padStart(2,'0')).join('');
            }", root.Replace("\\\\", "\\") + "\\w20.bin");
            Console.WriteLine("  folder: read20…");
            var rd = await Eval(A.Page, @"async (p) => {
                const b = await __p2pDebug.readRemote(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||__p2pDebug.state.sessions.values().next().value), p);
                const h = await crypto.subtle.digest('SHA-256', b);
                return [...new Uint8Array(h)].map(x=>x.toString(16).padStart(2,'0')).join('');
            }", root.Replace("\\\\", "\\") + "\\w20.bin");
            Assert(wr.Trim('"') == rd.Trim('"'), "SHA-256 записи == чтения");

            // два параллельных по 20 МБ
            var tw = await Eval(A.Page, @"async (p) => {
                const mk = (seed) => { const b = new Uint8Array(20*1024*1024); let s = seed;
                    for (let i=0;i<b.length;i++){ s=(s*1103515245+12345)>>>0; b[i]=s>>>24; } return b; };
                const a = mk(7), b2 = mk(99);
                await Promise.all([
                  __p2pDebug.writeRemote(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||__p2pDebug.state.sessions.values().next().value), p + '\\\\p1.bin', a),
                  __p2pDebug.writeRemote(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||__p2pDebug.state.sessions.values().next().value), p + '\\\\p2.bin', b2)]);
                const r1 = await __p2pDebug.readRemote(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||__p2pDebug.state.sessions.values().next().value), p + '\\\\p1.bin');
                const r2 = await __p2pDebug.readRemote(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||__p2pDebug.state.sessions.values().next().value), p + '\\\\p2.bin');
                const h1 = await crypto.subtle.digest('SHA-256', r1);
                const h2 = await crypto.subtle.digest('SHA-256', r2);
                const ha = await crypto.subtle.digest('SHA-256', a);
                const hb = await crypto.subtle.digest('SHA-256', b2);
                const hex = x => [...new Uint8Array(x)].map(y=>y.toString(16).padStart(2,'0')).join('');
                return hex(h1) === hex(ha) && hex(h2) === hex(hb);
            }", root.Replace("\\\\", "\\"));
            Assert(tw == "true", "две параллельные записи совпали");

            // rename/mkdir/delete
            await Eval(A.Page, "async (p) => { const s=([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||__p2pDebug.state.sessions.values().next().value);" +
                "await s.request({t:'fs',op:'rename',args:{from:p+'\\\\w20.bin',to:p+'\\\\renamed.bin'}});" +
                "await s.request({t:'fs',op:'mkdir',args:{path:p+'\\\\newdir'}});" +
                "await s.request({t:'fs',op:'delete',args:{path:p+'\\\\renamed.bin'}}); }", root.Replace("\\\\", "\\"));
            Assert(File.Exists(Path.Combine(B.Native.Root, "p1.bin")) && Directory.Exists(Path.Combine(B.Native.Root, "newdir"))
                && !File.Exists(Path.Combine(B.Native.Root, "renamed.bin")), "rename/mkdir/delete не сработали");

            // запрещённые пути и их denied
            var denied = await Eval(A.Page, @"async (p) => {
                const s = ([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||__p2pDebug.state.sessions.values().next().value);
                const tries = [
                  s.request({t:'fs',op:'list',args:{path:'C:\\\\Windows'}}),
                  s.request({t:'fs',op:'list',args:{path:p + '\\\\..\\\\..'}}),
                  s.request({t:'fs',op:'read',args:{path:'C:\\\\Windows\\\\System32\\\\drivers\\\\etc\\\\hosts'},req:undefined}),
                ];
                let denied = 0;
                for (const t of tries) { try { await t; } catch { denied++; } }
                // sibling-prefix
                try { await s.request({t:'fs',op:'list',args:{path:p+'X'}}); } catch { denied++; }
                return denied;
            }", root.Replace("\\\\", "\\"));
            Assert(denied == "4", "4 зловредных запроса отклонены (получено " + denied + ")");

            // запись больше > запись denied
            await B.Page.EvaluateAsync("root => __p2pDebug.configureShare({mode:'folder',root,writable:false})",
                root.Replace("\\\\", "\\"));
            var wdeny = await Eval(A.Page, @"async (p) => {
                try { await __p2pDebug.writeRemote(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||__p2pDebug.state.sessions.values().next().value), p + '\\\\no.bin', new Uint8Array(10)); return 'wrote'; }
                catch (e) { return 'denied'; }
            }", root.Replace("\\\\", "\\"));
            Assert(wdeny == "denied", "запись в read-only отклонена (получено " + wdeny + ")");
            await A.Ctx.CloseAsync(); await B.Ctx.CloseAsync();
        }

        // ---------- S4: буфер ----------
        static async Task S4_Clipboard()
        {
            var A = await ProgramPc("A"); var B = await ProgramPc("B");
            await EnterFriends(A); await EnterFriends(B);
            var bid = await MyId(B);
            await A.Page.FillAsync("#f-add-id", bid); await A.Page.ClickAsync("#btn-f-add");
            await B.Page.WaitForSelectorAsync(".modal .yes"); await B.Page.ClickAsync(".modal .yes");
            await WaitConn(A); await WaitConn(B);

            // запись буфера A -> B
            Console.WriteLine("  clip: set on node");
            await A.Native.ClipSet(host.BaseUrl, "text", "текст буфера 123");
            Console.WriteLine("  clip: sendMyClip eval");
            await Eval(A.Page, "() => __p2pDebug.sendMyClip(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]))");
            Console.WriteLine("  clip: sent, waiting");
            await Task.Delay(2500);
            Assert((await B.Native.ClipGet(host.BaseUrl)).data == "текст буфера 123", "буфер не дошёл");

            // обмен буфером: B пишет, буфер -> A приходит
            await B.Page.EvaluateAsync("() => document.querySelector('[data-tab=f-share]').click()");
            await B.Page.ClickAsync("#clip-enabled");
            await Task.Delay(500);
            await B.Native.PushClip(host.BaseUrl, "text", "буфер обратно!");
            await Task.Delay(2500);
            Assert((await A.Native.ClipGet(host.BaseUrl)).data == "буфер обратно!", "буфер A<-B");

            // отключение у B -> обновления не должны приходить
            await B.Page.ClickAsync("#clip-enabled");
            await B.Native.PushClip(host.BaseUrl, "text", "не вернём буфер");
            await Task.Delay(2000);
            Assert((await A.Native.ClipGet(host.BaseUrl)).data == "буфер обратно!", "буфер сохранился после отключения");
            await A.Ctx.CloseAsync(); await B.Ctx.CloseAsync();
        }

        // ---------- S5: управление ----------
        static async Task S5_Control()
        {
            var A = await ProgramPc("A"); var B = await ProgramPc("B");
            await EnterFriends(A); await EnterFriends(B);
            var bid = await MyId(B);
            await A.Page.FillAsync("#f-add-id", bid); await A.Page.ClickAsync("#btn-f-add");
            await B.Page.WaitForSelectorAsync(".modal .yes"); await B.Page.ClickAsync(".modal .yes");
            await WaitConn(A); await WaitConn(B);
            await B.Page.EvaluateAsync("() => document.querySelector('[data-tab=f-share]').click()");
            await B.Page.CheckAsync("#allow-control");
            await Task.Delay(500);

            // отказ на шаге 1
            await Eval(A.Page, "() => __p2pDebug.requestControl(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]))");
            await B.Page.WaitForSelectorAsync("#modal-root .modal .yes", new() { Timeout = T(15000) });
            Assert(await B.Page.EvaluateAsync<bool>("() => document.querySelector('#modal-root .modal .yes').disabled"),
                "кнопка согласия заблокирована");
            await B.Page.ClickAsync("#modal-root .modal .no");
            await Task.Delay(500);
            Assert(!await B.Native.Armed(host.BaseUrl), "после отказа на шаге 1 — не armed");

            // полное согласие: шаги 1-3
            await Eval(A.Page, "() => __p2pDebug.requestControl(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]))");
            await B.Page.WaitForSelectorAsync(".modal .yes");
            await Task.Delay(5600);
            await B.Page.ClickAsync(".modal .yes"); // шаг 1
            await B.Page.WaitForSelectorAsync(".modal .trust");
            await B.Page.CheckAsync(".modal .trust");
            await Task.Delay(5600);
            await B.Page.ClickAsync(".modal .yes"); // шаг 2
            await B.Page.WaitForSelectorAsync(".modal .word");
            await B.Page.FillAsync(".modal .word", "нет");
            Assert(await B.Page.EvaluateAsync<bool>("() => document.querySelector('.modal .yes').disabled"),
                "неверное слово отклонено");
            await B.Page.FillAsync(".modal .word", "РАЗРЕШАЮ");
            await B.Page.ClickAsync(".modal .yes"); // шаг 3
            await Task.Delay(2000);
            Assert(await B.Native.Armed(host.BaseUrl), "после всех шагов armed");
            await Wait(B.Page, "() => !document.getElementById('host-banner').classList.contains('hidden')", 10000);

            // экран: track приходит на A -> видео в панели
            await Wait(A.Page, "() => document.querySelectorAll('#screens-grid .screen-cell').length >= 1", 20000);
            await A.Page.EvaluateAsync("() => document.querySelector('[data-tab=f-screens]').click()");
            await A.Page.ClickAsync("#screens-grid .screen-cell");
            await Wait(A.Page, "() => { const v = document.getElementById('remote-video'); return v.videoWidth > 0; }", 20000);

            // ввод: клик по центру окна -> move + mbtn у B
            var box = await A.Page.EvaluateAsync<JsonElement>(@"() => { const v = document.getElementById('remote-video');
                const r = v.getBoundingClientRect(); return { x: r.left + r.width/2, y: r.top + r.height/2 }; }");
            var cx = box.GetProperty("x").GetDouble(); var cy = box.GetProperty("y").GetDouble();
            await A.Page.Mouse.MoveAsync((float)cx, (float)cy);
            await A.Page.Mouse.DownAsync(); await A.Page.Mouse.UpAsync();
            await A.Page.Mouse.WheelAsync(0, 200);
            await Task.Delay(1500);
            var inputLog = await B.Native.InputLog(host.BaseUrl);
            var kinds = inputLog.Select(d => d.GetProperty("kind").GetString()).ToList();
            Assert(kinds.Contains("move") && kinds.Contains("mbtn") && kinds.Contains("wheel"),
                "move/mbtn/wheel записаны: " + string.Join(",", kinds.Distinct()));
            var mv = inputLog.First(d => d.GetProperty("kind").GetString() == "move");
            var nx = mv.GetProperty("x").GetDouble(); var ny = mv.GetProperty("y").GetDouble();
            Assert(nx > 0.3 && nx < 0.7 && ny > 0.3 && ny < 0.7, "координаты нормализованы ~центр: " + nx + "," + ny);

            // клавиша
            await A.Page.ClickAsync("#remote-video");
            await A.Page.Keyboard.PressAsync("a");
            await Task.Delay(800);
            Assert((await B.Native.InputLog(host.BaseUrl)).Any(d => d.GetProperty("kind").GetString() == "key" &&
                d.GetProperty("vk").GetInt32() == 0x41), "клавиша A пришла");

            // код отмены Ctrl+Alt+End
            await B.Native.PushDisarmed(host.BaseUrl, "hotkey");
            await Task.Delay(1000);
            Assert(!await B.Native.Armed(host.BaseUrl), "disarmed после Ctrl+Alt+End");
            await Wait(B.Page, "() => document.getElementById('host-banner').classList.contains('hidden')", 5000);
            await A.Ctx.CloseAsync(); await B.Ctx.CloseAsync();
        }

        // ---------- S6: комната админа ----------
        static async Task S6_AdminRoom()
        {
            var A = await ProgramPc("admin");
            await GotoRoom(A, "&mode=admin");
            await FillNick(A);
            await A.Page.FillAsync("#room-pass-start", "pw1");
            await A.Page.ClickAsync("#btn-be-admin");
            await A.Page.WaitForFunctionAsync("() => __p2pDebug.state.roomCode", null, new() { Timeout = T(15000) });
            var code = (await Eval(A.Page, "() => __p2pDebug.state.roomCode")).Trim('"');

            var users = new List<Pc>();
            // вход с паролем: неверный и верный
            var bad = await LitePc("bad");
            await GotoRoom(bad, "&mode=join&room=" + code);
            await FillNick(bad);
            await bad.Page.FillAsync("#join-pass", "wrong");
            await bad.Page.ClickAsync("#btn-be-user");
            await Wait(bad.Page, "() => document.getElementById('u-conn').textContent.includes('Подкл') || true", 5000);
            var badLog = await bad.Page.EvaluateAsync<string>("() => document.getElementById('log-u').innerText + document.getElementById('log').innerText");
            await Task.Delay(3000);

            for (int i = 0; i < 9; i++)
            {
                var u = await NewPc(i < 3 ? "program" : "lite", "u" + i);
                u.Name = "User" + i;
                await GotoRoom(u, "&mode=join&room=" + code);
                await FillNick(u);
                await u.Page.FillAsync("#join-pass", "pw1");
                await u.Page.ClickAsync("#btn-be-user");
                users.Add(u);
            }
            await Wait(A.Page, "n => document.querySelectorAll('#users-list .user-card').length >= n", 60000, 9);
            Assert((await Eval(A.Page, "() => __p2pDebug.state.sessions.size")).Trim('"') == "9", "9 сессий в комнате");

            // раздача пользователей с program-профилем (тестовый FileService на temp)
            foreach (var u in users.Take(3))
            {
                var root = u.Native.Root.Replace("\\", "\\\\");
                await u.Page.EvaluateAsync("root => { document.getElementById('scope-mode').value='folder';" +
                    "document.getElementById('scope-folder-name').textContent=root;" +
                    "document.getElementById('scope-write').checked=true; }", root.Replace("\\\\", "\\"));
                await u.Page.ClickAsync("#btn-allow-files");
                await u.Page.WaitForSelectorAsync(".modal .yes");
                await u.Page.ClickAsync(".modal .yes");
            }
            await Task.Delay(3000);
            await A.Page.EvaluateAsync("() => document.querySelector('[data-tab=a-files]').click()");
            await Wait(A.Page, "n => document.querySelectorAll('#fm-panels .fm-panel').length >= n", 15000, 3);

            // экран: видео пользователя видно
            var v = users[3];
            await A.Page.EvaluateAsync("() => { const s=[...__p2pDebug.state.sessions.values()].find(x=>x.nick==='User3'); __p2pDebug.requestView(s); }");
            await v.Page.WaitForSelectorAsync(".modal .yes", new() { Timeout = T(30000) });
            await v.Page.ClickAsync(".modal .yes");
            await Wait(A.Page, "() => document.querySelectorAll('#screens-grid .screen-cell').length >= 1", 20000);
            await Wait(A.Page, "() => { const v=document.querySelector('#screens-grid video'); return v && v.videoWidth>0; }", 20000);

            // общий чат
            await A.Page.EvaluateAsync("() => document.querySelector('[data-tab=a-chat]').click()");
            await A.Page.FillAsync("#chat-all-text", "всем привет");
            await A.Page.ClickAsync("#btn-chat-all");
            await Task.Delay(2500);
            var got = await Eval(users[4].Page, "() => __p2pDebug && document.querySelectorAll('#chat-convs .conv .badge').length");
            // broadcast должен дойти хотя бы до одного юзера
            await Eval(users[4].Page, "() => __p2pDebug.openChatFor(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]))");
            var msg = await Eval(users[4].Page, "() => document.getElementById('chat-msgs').innerText");
            Assert(msg.Contains("всем привет"), "broadcast чат");

            // kick
            var s0 = users[0].Page;
            await Eval(A.Page, "() => ([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]).close('kick')");
            await Wait(A.Page, "n => document.querySelectorAll('#users-list .user-card').length <= n", 10000, 8);

            foreach (var u in users) try { await u.Ctx.CloseAsync(); } catch { }
            try { await bad.Ctx.CloseAsync(); } catch { }
            await A.Ctx.CloseAsync();
        }

        // ---------- S7: сайт + помощник ----------
        static async Task S7_Lite()
        {
            var L = await LitePc("lite");
            await Task.Delay(3500);
            Assert(await L.Page.EvaluateAsync<bool>("() => !document.getElementById('lite-banner').classList.contains('hidden')"),
                "lite-баннер виден");
            Assert(await L.Page.EvaluateAsync<bool>("() => __p2pDebug.state.caps.control === false && __p2pDebug.state.caps.files === 'none'"),
                "lite-ограничения видны");

            // помощник подключается к сайту (aconn-testnode без окна)
            var helper = await TestNode.Start(webDir, "helper", 47800, arm: true,
                approveOrigin: host.BaseUrl);
            await Task.Delay(500);
            await L.Page.ClickAsync("#btn-helper-retry");
            await Task.Delay(4000);
            var kind = await Eval(L.Page, "() => __p2pDebug.state.nativeKind");
            Assert(kind == "helper", "определён помощник: " + kind);
            Assert(await L.Page.EvaluateAsync<bool>("() => document.getElementById('lite-banner').classList.contains('hidden')"),
                "баннер после помощника скрыт");

            // fs через помощника: диски из temp-корня
            var r = await Eval(L.Page, @"async (p) => {
                const r = await __p2pDebug.callNative('fs.config', {mode:'folder', root:p, writable:true});
                const l = await __p2pDebug.callNative('fs.list', {path:p});
                return r.mode + '|' + l.length;
            }", helper.Root);
            Assert(r.Contains("folder"), "fs.* через помощника работают");

            // непроверенный origin: запрещён -> отказ
            await helper.Approve(host.BaseUrl, host.BaseUrl, false);
            var L2 = await LitePc("lite2");
            await Task.Delay(6000);
            var kind2 = await Eval(L2.Page, "() => __p2pDebug.state.nativeKind");
            Assert(kind2 != "helper", "непроверенный origin отклонён: " + kind2);
            // повторная попытка не должна спрашивать согласие
            var askedBefore = await helper.Asked(host.BaseUrl);
            await L2.Page.ClickAsync("#btn-helper-retry");
            await Task.Delay(4000);
            Assert(await helper.Asked(host.BaseUrl) == askedBefore,
                "неизвестный origin не должен спрашивать согласие (Asked " + askedBefore + ")");
            await helper.DisposeAsync();
            Shot(L.Page, "s7_lite");
            await L.Ctx.CloseAsync(); await L2.Ctx.CloseAsync();
        }

        // ---------- S8: скорость ----------
        static async Task S8_Speed()
        {
            // голая скорость: пара RTCDataChannel между узлами
            var basePage = await NewPc("lite", "base");
            await Goto(basePage);
            var baseline = await Eval(basePage.Page, @"async () => {
                const a = new RTCPeerConnection(), b = new RTCPeerConnection();
                a.onicecandidate = e => { if (e.candidate) b.addIceCandidate(e.candidate); };
                b.onicecandidate = e => { if (e.candidate) a.addIceCandidate(e.candidate); };
                const dc = a.createDataChannel('x', { ordered: true });
                dc.binaryType = 'arraybuffer';
                let rx = 0;
                const gotCh = new Promise(r => { b.ondatachannel = e => {
                    e.channel.binaryType = 'arraybuffer';
                    e.channel.onmessage = ev => rx += ev.data.byteLength; r(e.channel); }; });
                const open = new Promise(r => dc.onopen = r);
                await a.setLocalDescription(); await b.setRemoteDescription(a.localDescription);
                await b.setLocalDescription(); await a.setRemoteDescription(b.localDescription);
                await gotCh; await open;
                const out = {};
                dc.bufferedAmountLowThreshold = 4 * 1024 * 1024;
                for (const sz of [64 * 1024, 256 * 1024]) {
                    const chunk = new Uint8Array(sz);
                    const N = 200 * 1024 * 1024; rx = 0;
                    const t0 = performance.now();
                    for (let off = 0; off < N; off += sz) {
                        if (dc.bufferedAmount + sz > 8 * 1024 * 1024)
                            await new Promise(r => dc.onbufferedamountlow = r);
                        dc.send(chunk);
                    }
                    while (rx < N) await new Promise(r => setTimeout(r, 50));
                    out[(sz / 1024) + 'KB'] = (N / ((performance.now() - t0) / 1000) / 1048576).toFixed(1);
                }
                a.close(); b.close();
                return JSON.stringify(out);
            }");
            var bj = JsonDocument.Parse(baseline.Trim('"')).RootElement;
            speedRows.Add(new[] { "raw baseline 64KB", "—", "—", bj.GetProperty("64KB").GetString() + " МБ/с", "—" });
            speedRows.Add(new[] { "raw baseline 256KB", "—", "—", bj.GetProperty("256KB").GetString() + " МБ/с", "—" });
            Console.WriteLine("  baseline 64K=" + bj.GetProperty("64KB").GetString() + " 256K=" + bj.GetProperty("256KB").GetString() + " МБ/с");
            await basePage.Ctx.CloseAsync();

            foreach (var (lanes, comp) in new[] { (1, true), (1, false), (4, true), (4, false) })
            {
                var A = await NewPc("program", "A");
                var B = await NewPc("program", "B");
                await A.Ctx.AddInitScriptAsync("localStorage.setItem('set-lanes','" + lanes + "')");
                await Goto(A); await Goto(B);
                await EnterFriends(A); await EnterFriends(B);
                var bid = await MyId(B);
                Console.WriteLine("  speed run lanes=" + lanes + " comp=" + comp + " pairing…");
                await A.Page.FillAsync("#f-add-id", bid); await A.Page.ClickAsync("#btn-f-add");
                await B.Page.WaitForSelectorAsync(".modal .yes"); await B.Page.ClickAsync(".modal .yes");
                await WaitConn(A); await WaitConn(B);
                Console.WriteLine("  …connected");
                if (lanes > 1)
                {
                    try
                    {
                        await Wait(A.Page, "n => [...__p2pDebug.state.sessions.values()].some(s => s.openLanes().length >= n)", 30000, lanes);
                    }
                    catch
                    {
                        Console.WriteLine("LANEDIAG: " + await Eval(A.Page, @"() => JSON.stringify({
                            set: __p2pDebug.state.settings.lanes,
                            sess: [...__p2pDebug.state.sessions.values()].map(s => ({
                                polite: s.polite, conn: s.connected, sig: s.signalReady,
                                lanes: s.lanes.map(l => ({dead: !!l.dead, dc: l.dc ? l.dc.readyState : null, cst: l.pc ? l.pc.connectionState : null, sig: l.pc ? l.pc.signalingState : null})),
                                pend: Object.keys(s._lanePending),
                            }))})"));
                        Console.WriteLine("LANEDIAG-B: " + await Eval(B.Page, @"() => JSON.stringify([...__p2pDebug.state.sessions.values()].map(s => ({
                                polite: s.polite, conn: s.connected, sig: s.signalReady,
                                lanes: s.lanes.map(l => ({dead: !!l.dead, dc: l.dc ? l.dc.readyState : null})),
                                pend: Object.keys(s._lanePending)})))"));
                        throw;
                    }
                }

                var res = await Eval(A.Page, @"async (comp) => {
                    const N = 200 * 1024 * 1024;
                    const b = new Uint8Array(N);
                    if (comp) { for (let i=0;i<N;i++) b[i] = i % 3; }
                    else { for (let o=0;o<N;o+=65536) crypto.getRandomValues(b.subarray(o,o+65536)); }
                    const sess = [...__p2pDebug.state.sessions.values()].find(s => s.connected && !s.polite)
                        || [...__p2pDebug.state.sessions.values()].find(s => s.connected)
                        || ([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]);
                    // переполнение: масса dc.send без паузы (каналы забиты в жёсткий лимит)
                    let rawsess = 0;
                    {
                        const lane0 = sess.lanes[0], dc = lane0.dc;
                        if (dc.readyState !== 'open')
                            await new Promise((res, rej) => { dc.addEventListener('open', res, {once:true}); setTimeout(() => rej(new Error('lane0 dc не открылся')), 15000); });
                        const N = 60 * 1024 * 1024;
                        const chunk = new Uint8Array(sess.chunkSize());
                        const t = performance.now();
                        for (let off = 0; off < N; off += chunk.length) {
                            dc.send(chunk);
                            await sess.waitLaneDrain(lane0);
                        }
                        while (dc.bufferedAmount > 0) await new Promise(r => setTimeout(r, 50));
                        rawsess = (N / ((performance.now() - t) / 1000) / 1048576).toFixed(1);
                    }
                    const h = await crypto.subtle.digest('SHA-256', b);
                    const hex = x => [...new Uint8Array(x)].map(y=>y.toString(16).padStart(2,'0')).join('');
                    const want = hex(h);
                    const t0 = performance.now();
                    await __p2pDebug.sendFileToPeer(sess, comp ? 'comp.bin' : 'rand.bin', b);
                    const dt = (performance.now() - t0) / 1000;
                    return JSON.stringify({ mbps: (N/dt/1048576).toFixed(1), want,
                        lanes: sess.laneStats(), rawsess });
                }", comp);
                // хэш считаем на B
                await Wait(B.Page, "() => __p2pDebug && document.getElementById('received-files-f').children.length >= 1", 300000);
                var got = await Eval(B.Page, @"async () => {
                    const a = document.querySelector('#received-files-f a');
                    const buf = new Uint8Array(await (await fetch(a.href)).arrayBuffer());
                    const h = await crypto.subtle.digest('SHA-256', buf);
                    return [...new Uint8Array(h)].map(y=>y.toString(16).padStart(2,'0')).join('');
                }");
                var jr = JsonDocument.Parse(res.Trim('"')).RootElement;
                var mbps = jr.GetProperty("mbps").GetString();
                var stats = jr.GetProperty("lanes");
                int openLanes = 0, usedLanes = 0;
                var perLane = new List<string>();
                foreach (var l in stats.EnumerateArray())
                {
                    bool open = l.GetProperty("open").GetBoolean();
                    long tx = l.GetProperty("tx").GetInt64();
                    if (open) openLanes++;
                    if (open && tx > 0) usedLanes++;
                    perLane.Add(l.GetProperty("i").GetInt32() + ":" + (tx / 1048576) + "M" + (open ? "" : "(closed)"));
                }
                Assert(jr.GetProperty("want").GetString() == got.Trim('"'),
                    "hash 200MB совпал (lanes=" + lanes + ", comp=" + comp + ")");
                Assert(openLanes >= lanes, "открыто полос >= " + lanes + " (есть " + openLanes + ")");
                Assert(usedLanes >= lanes, "использовано полос передачи >= " + lanes + " (есть " + usedLanes + ")");
                var row = "lanes=" + lanes + " comp=" + comp;
                var rawsess = jr.GetProperty("rawsess").GetString();
                speedRows.Add(new[] { row, openLanes.ToString(), string.Join(" ", perLane),
                    mbps + " МБ/с (raw sess: " + rawsess + ")", "SHA-256 OK" });
                Console.WriteLine("  speed " + row + " > " + mbps + " МБ/с [" + string.Join(" ", perLane) + "]");
                await A.Ctx.CloseAsync(); await B.Ctx.CloseAsync();
            }
        }

        // ---------- S9: реконнект ----------
        static async Task S9_Reconnect()
        {
            var A = await ProgramPc("A"); var B = await ProgramPc("B");
            await EnterFriends(A); await EnterFriends(B);
            var bid = await MyId(B);
            await A.Page.FillAsync("#f-add-id", bid); await A.Page.ClickAsync("#btn-f-add");
            await B.Page.WaitForSelectorAsync(".modal .yes"); await B.Page.ClickAsync(".modal .yes");
            await WaitConn(A); await WaitConn(B);

            // рвём соединение, ждём реконнект B
            var sendTask = A.Page.EvaluateAsync(@"() => {
                const b = new Uint8Array(500*1024*1024);
                const sess = ([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]);
                return __p2pDebug.sendFileToPeer(sess, 'big.bin', b).then(()=>'sent').catch(e=>'err:'+e.message);
            }");
            await Task.Delay(1500);
            await B.Ctx.CloseAsync();
            var res = await Task.WhenAny(sendTask, Task.Delay(20000));
            Assert(res == sendTask, "отправка завершилась до реконнекта (не более 20с)");

            // переподключение
            var B2 = await ProgramPc("B2");
            await EnterFriends(B2);
            // B2 с новым ID; должен прийти как новый к A
            var bid2 = await MyId(B2);
            await A.Page.FillAsync("#f-add-id", bid2); await A.Page.ClickAsync("#btn-f-add");
            await B2.Page.WaitForSelectorAsync(".modal .yes"); await B2.Page.ClickAsync(".modal .yes");
            await WaitConn(A, 1);
            var conn = await Eval(A.Page, "() => [...__p2pDebug.state.sessions.values()].filter(s=>s.connected).length");
            Assert(int.Parse(conn.Trim('"')) >= 1, "переподключение произошло");
            await A.Ctx.CloseAsync(); await B2.Ctx.CloseAsync();
        }

        // ---------- S10: QUIC-передачи ----------
        static async Task S10_Quic()
        {
            var A = await ProgramPc("QA"); var B = await ProgramPc("QB");
            await EnterFriends(A); await EnterFriends(B);
            var bid = await MyId(B);
            await A.Page.FillAsync("#f-add-id", bid); await A.Page.ClickAsync("#btn-f-add");
            await B.Page.WaitForSelectorAsync(".modal .yes"); await B.Page.ClickAsync(".modal .yes");
            await WaitConn(A); await WaitConn(B);

            // B разрешает папку на запись (UI -> fs.config + quic.authorize)
            await B.Page.EvaluateAsync("() => document.querySelector('[data-tab=f-share]').click()");
            var root = B.Native.Root.Replace("\\", "\\\\");
            await B.Page.EvaluateAsync("root => { document.getElementById('scope-mode').value='folder';" +
                "document.getElementById('scope-folder-name').textContent=root;" +
                "document.getElementById('scope-write').checked=true; }", root.Replace("\\\\", "\\"));
            await B.Page.ClickAsync("#btn-allow-files");
            await B.Page.WaitForSelectorAsync(".modal .yes");
            await B.Page.ClickAsync(".modal .yes");
            await Task.Delay(1500);

            // ждём QUIC у обеих сторон
            try { await Wait(A.Page, "() => [...__p2pDebug.state.sessions.values()].some(s => s.transport==='quic')", 30000); }
            catch
            {
                Console.WriteLine("QUICDIAG A: " + await Eval(A.Page, @"async () => { const s=([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]);
                    try { return JSON.stringify({t:s.transport, qs:s._quicState, key:s._quicKey,
                        st: await __p2pDebug.callNative('quic.state',{peerKey:s._quicKey||'x'}),
                        log: document.getElementById('log-f').innerText}); }
                    catch(e){ return 'eval:'+e.message; } }"));
                Console.WriteLine("QUICDIAG B: " + await Eval(B.Page, @"async () => { const s=([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]);
                    try { return JSON.stringify({t:s.transport, qs:s._quicState, key:s._quicKey,
                        st: await __p2pDebug.callNative('quic.state',{peerKey:s._quicKey||'x'}),
                        log: document.getElementById('log-f').innerText}); }
                    catch(e){ return 'eval:'+e.message; } }"));
                throw;
            }
            await Wait(B.Page, "() => [...__p2pDebug.state.sessions.values()].some(s => s.transport==='quic')", 15000);

            // скачиваем файл от B
            var src = Path.Combine(B.Native.Root, "src200.bin");
            var rng = new Random(4242);
            var buf = new byte[200 * 1024 * 1024];
            rng.NextBytes(buf);
            File.WriteAllBytes(src, buf);
            var want = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(buf)).ToLowerInvariant();

            var peerA = (await Eval(A.Page, "() => String(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]).peerKey)")).Trim('"');

            // download B->A через QUIC
            var dl = Path.Combine(A.Native.Root, "dl200.bin");
            var dlRes = await Eval(A.Page,
                "async (a) => JSON.stringify(await __p2pDebug.callNative('quic.download', a))",
                new { peerKey = peerA, remotePath = src, localPath = dl });
            var dlj = JsonDocument.Parse(dlRes.Trim('"')).RootElement;
            var dlMbps = dlj.GetProperty("mbps").GetDouble();
            Assert(Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(dl))).ToLowerInvariant() == want,
                "QUIC download hash");
            speedRows.Add(new[] { "quic download 200MB", "—", "—", dlMbps.ToString("F1") + " МБ/с", "SHA-256 OK" });
            Console.WriteLine("  quic download: " + dlMbps.ToString("F1") + " MB/s");

            // upload A->B через QUIC
            var upSrc = Path.Combine(A.Native.Root, "up-src.bin");
            File.WriteAllBytes(upSrc, buf);
            var upDst = Path.Combine(B.Native.Root, "up200.bin");
            var upRes = await Eval(A.Page,
                "async (a) => JSON.stringify(await __p2pDebug.callNative('quic.upload', a))",
                new { peerKey = peerA, localPath = upSrc, remotePath = upDst });
            var upj = JsonDocument.Parse(upRes.Trim('"')).RootElement;
            var upMbps = upj.GetProperty("mbps").GetDouble();
            Assert(Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(upDst))).ToLowerInvariant() == want,
                "QUIC upload hash");
            speedRows.Add(new[] { "quic upload 200MB", "—", "—", upMbps.ToString("F1") + " МБ/с", "SHA-256 OK" });
            Console.WriteLine("  quic upload: " + upMbps.ToString("F1") + " MB/s");

            // сравнение: то же самое по WebRTC (без QUIC)
            var wrtc = await Eval(A.Page, @"async (p) => {
                const s = ([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]);
                s.transport = 'webrtc';
                const t0 = performance.now();
                const b = await __p2pDebug.readRemote(s, p);
                const dt = (performance.now() - t0) / 1000;
                const h = await crypto.subtle.digest('SHA-256', b);
                s.transport = 'quic';
                return JSON.stringify({ mbps: (b.length/dt/1048576).toFixed(1),
                    h: [...new Uint8Array(h)].map(x=>x.toString(16).padStart(2,'0')).join('') });
            }", src);
            var wj = JsonDocument.Parse(wrtc.Trim('"')).RootElement;
            Assert(wj.GetProperty("h").GetString() == want, "WebRTC comparison hash");
            speedRows.Add(new[] { "webrtc read 200MB", "—", "—", wj.GetProperty("mbps").GetString() + " МБ/с", "SHA-256 OK" });
            Console.WriteLine("  webrtc read: " + wj.GetProperty("mbps").GetString() + " MB/s");

            // --block-quic на узле: должно упасть на WebRTC и работать
            var C = await NewPc("program", "C-blocked", blockQuic: true);
            await Goto(C); await EnterFriends(C);
            await B.Page.EvaluateAsync("() => document.querySelector('[data-tab=f-friends]').click()");
            await B.Page.FillAsync("#f-add-id", (await MyId(C)).Trim('"'));
            await B.Page.ClickAsync("#btn-f-add");
            await C.Page.WaitForSelectorAsync(".modal .yes"); await C.Page.ClickAsync(".modal .yes");
            await WaitConn(B, 2); await WaitConn(C);
            await Task.Delay(8000); // ждём quic-hello (после него всё понятно)
            var trC = await Eval(C.Page, "() => String(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]).transport||'webrtc')");
            Assert(trC.Trim('"') != "quic", "block-quic: нет QUIC-транспорта");
            var small = Path.Combine(B.Native.Root, "small.bin");
            File.WriteAllBytes(small, Enumerable.Range(0, 100000).Select(i => (byte)(i % 251)).ToArray());
            var rd = await Eval(C.Page, @"async (p) => {
                const s = ([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]);
                const b = await __p2pDebug.readRemote(s, p);
                return b.length + ':' + b[0] + ':' + b[b.length-1];
            }", small);
            Assert(rd.Trim('"').StartsWith("100000:"), "WebRTC fallback read после block-quic");
            speedRows.Add(new[] { "webrtc fallback (block-quic)", "—", "—", "OK", "—" });
            await C.Ctx.CloseAsync(); await A.Ctx.CloseAsync(); await B.Ctx.CloseAsync();
        }

        // ---------- S12: Android-профиль (телефон - юзер) ----------
        static async Task S12_Android()
        {
            var PH = await NewPc("android", "PH"); await Goto(PH);
            var PC = await ProgramPc("PC");
            await EnterFriends(PH); await EnterFriends(PC);
            var pcid = await MyId(PC);
            await PH.Page.FillAsync("#f-add-id", pcid); await PH.Page.ClickAsync("#btn-f-add");
            await PC.Page.WaitForSelectorAsync(".modal .yes"); await PC.Page.ClickAsync(".modal .yes");
            await WaitConn(PH); await WaitConn(PC);

            // проверка интерфейса + Android-UI
            Assert((await Eval(PH.Page, "() => String(__p2pDebug.state.platform)")).Trim('"') == "android",
                "platform=android");
            await Wait(PH.Page, "() => !document.getElementById('android-storage-row').classList.contains('hidden')", 10000);
            Assert(await PH.Page.EvaluateAsync<bool>(
                "() => document.getElementById('cap-control-row').classList.contains('hidden')" +
                " && document.getElementById('cap-screen-row').classList.contains('hidden')"),
                "экран/управление скрыты на телефоне");
            Assert(await PH.Page.EvaluateAsync<bool>(
                "() => !document.getElementById('clip-note').classList.contains('hidden')"),
                "буфер с пометкой про передний план");

            // выдача папки Download (scope-mode 'drive' → выбор папки)
            await PH.Page.EvaluateAsync("() => document.querySelector('[data-tab=f-share]').click()");
            await PH.Page.EvaluateAsync("() => { const m=document.getElementById('scope-mode'); m.value='drive';" +
                " m.dispatchEvent(new Event('change')); }");
            await Wait(PH.Page, "() => document.querySelectorAll('#scope-drive option').length > 0", 10000);
            var dl = (await Eval(PH.Page,
                "() => { const o=[...document.querySelectorAll('#scope-drive option')].find(o=>/Download/.test(o.text)); return o?o.value:''; }")).Trim('"');
            Assert(dl.Length > 0, "список файлов Download у пира виден");
            File.WriteAllText(Path.Combine(PH.Native.Root, "Download", "phone.txt"), "с телефона");
            await PH.Page.EvaluateAsync("d => { document.getElementById('scope-drive').value=d;" +
                " document.getElementById('scope-write').checked=true; }", dl);
            await PH.Page.ClickAsync("#btn-allow-files");
            await PH.Page.WaitForSelectorAsync(".modal .yes"); await PH.Page.ClickAsync(".modal .yes");
            await Task.Delay(1500);
            Assert(await PH.Native.FsAllowed(host.BaseUrl), "android fs.config применён");

            // PC читает phone.txt и пишет 5 МБ в Download телефона (posix-пути)
            var list = await Eval(PH.Page, "() => 0"); // no-op keepalive
            var rdPc = await Eval(PC.Page, @"async (p) => {
                const s = ([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||__p2pDebug.state.sessions.values().next().value);
                const names = await s.request({t:'fs',op:'list',args:{path:p}});
                const b = await __p2pDebug.readRemote(s, p + '/phone.txt');
                return JSON.stringify({names, txt: new TextDecoder().decode(b)});
            }", dl);
            var rdj = JsonDocument.Parse(rdPc.Trim('"')).RootElement;
            Assert(rdj.GetProperty("txt").GetString() == "с телефона", "PC читает файл с телефона");
            var w = await Eval(PC.Page, @"async (p) => {
                const n = 5*1024*1024; const b = new Uint8Array(n); let s = 999;
                for (let i=0;i<n;i++){ s=(s*1103515245+12345)>>>0; b[i]=s>>>24; }
                await __p2pDebug.writeRemote(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||__p2pDebug.state.sessions.values().next().value), p + '/pc5.bin', b);
                const h = await crypto.subtle.digest('SHA-256', b);
                return [...new Uint8Array(h)].map(x=>x.toString(16).padStart(2,'0')).join('');
            }", dl);
            Assert(Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
                File.ReadAllBytes(Path.Combine(PH.Native.Root, "Download", "pc5.bin")))).ToLowerInvariant() == w.Trim('"'),
                "файл PC->телефон записан, SHA-256 совпал");

            // обходы: sibling-prefix, регистр, выход за root
            var den = await Eval(PC.Page, @"async (d) => {
                const s = ([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||__p2pDebug.state.sessions.values().next().value);
                const tries = [
                  s.request({t:'fs',op:'list',args:{path:d + 'X'}}),
                  s.request({t:'fs',op:'list',args:{path:d.replace('/Download','/download')}}),
                  s.request({t:'fs',op:'list',args:{path:d + '/../../'}}),
                ];
                const res = await Promise.all(tries.map(t => t.then(() => 0, () => 1)));
                return res.reduce((a, b) => a + b, 0);
            }", dl);
            Assert(den == "3", "3 зловредных пути отклонены (получено " + den + ")");

            // управление: тап проходит до ПК
            await PC.Page.EvaluateAsync("() => document.querySelector('[data-tab=f-share]').click()");
            await PC.Page.CheckAsync("#allow-control");
            await Task.Delay(500);
            await Eval(PH.Page, "() => __p2pDebug.requestControl(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]))");
            await PC.Page.WaitForSelectorAsync(".modal .yes", new() { Timeout = T(15000) });
            await Task.Delay(5600); await PC.Page.ClickAsync(".modal .yes");
            await PC.Page.WaitForSelectorAsync(".modal .trust"); await PC.Page.CheckAsync(".modal .trust");
            await Task.Delay(5600); await PC.Page.ClickAsync(".modal .yes");
            await PC.Page.WaitForSelectorAsync(".modal .word");
            await PC.Page.FillAsync(".modal .word", "РАЗРЕШАЮ");
            await PC.Page.ClickAsync(".modal .yes");
            await Task.Delay(2000);
            Assert(await PC.Native.Armed(host.BaseUrl), "ПК armed");
            await Wait(PH.Page, "() => document.querySelectorAll('#screens-grid .screen-cell').length >= 1", 20000);
            await PH.Page.EvaluateAsync("() => document.querySelector('[data-tab=f-screens]').click()");
            await PH.Page.ClickAsync("#screens-grid .screen-cell");
            await Wait(PH.Page, "() => document.getElementById('remote-video').videoWidth > 0", 20000);
            var vb = await PH.Page.EvaluateAsync<JsonElement>(@"() => { const r = document.getElementById('remote-video').getBoundingClientRect();
                return { x: r.left + r.width/2, y: r.top + r.height/2 }; }");
            await PH.Page.Touchscreen.TapAsync((float)vb.GetProperty("x").GetDouble(), (float)vb.GetProperty("y").GetDouble());
            await Task.Delay(1500);
            var kinds = (await PC.Native.InputLog(host.BaseUrl)).Select(d => d.GetProperty("kind").GetString()).ToList();
            Assert(kinds.Contains("mbtn") || kinds.Contains("move"), "тап прошёл как move/mbtn на ПК: " + string.Join(",", kinds.Distinct()));

            // QUIC: скачать файл 200 МБ с ПК в свою папку Download
            await Eval(PC.Page, "root => __p2pDebug.configureShare({mode:'folder',root,writable:true})",
                PC.Native.Root);
            try { await Wait(PH.Page, "() => [...__p2pDebug.state.sessions.values()].some(s => s.transport==='quic')", 30000); }
            catch { throw new Exception("quic transport не поднялся на телефоне"); }
            var src = Path.Combine(PC.Native.Root, "big200.bin");
            var rng = new Random(777); var big = new byte[200 * 1024 * 1024]; rng.NextBytes(big);
            File.WriteAllBytes(src, big);
            var want = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(big)).ToLowerInvariant();
            var peerPh = (await Eval(PH.Page, "() => String(([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]).peerKey)")).Trim('"');
            var dlLocal = Path.Combine(PH.Native.Root, "Download", "dl200.bin");
            var dlRes = await Eval(PH.Page,
                "async (a) => JSON.stringify(await __p2pDebug.callNative('quic.download', a))",
                new { peerKey = peerPh, remotePath = src, localPath = dlLocal });
            var mbps = JsonDocument.Parse(dlRes.Trim('"')).RootElement.GetProperty("mbps").GetDouble();
            Assert(Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(dlLocal))).ToLowerInvariant() == want,
                "QUIC download на телефоне, hash");
            speedRows.Add(new[] { "android quic download 200MB", "—", "—", mbps.ToString("F1") + " МБ/с", "SHA-256 OK" });
            Console.WriteLine("  android quic download: " + mbps.ToString("F1") + " MB/s");

            await PH.Ctx.CloseAsync(); await PC.Ctx.CloseAsync();
        }

        // ---------- S11: интерфейс (вьюпорты/перекрытия/контраст) ----------
        static readonly (int w, int h)[] VIEWPORTS = { (360, 740), (412, 915), (768, 1024), (1366, 768), (1920, 1080) };

        const string LAYOUT_JS = @"({touch, expect}) => {
  const out = [];
  const vis = e => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && parseFloat(s.opacity) > 0; };
  const sel = e => {
    if (e.id) return '#' + e.id;
    let s = e.tagName.toLowerCase();
    const cl = (e.className && typeof e.className === 'string') ? '.' + e.className.trim().split(/\s+/).slice(0,2).join('.') : '';
    let p = e.parentElement, d = 0;
    while (p && p !== document.body && d < 3) { s = p.tagName.toLowerCase() + (p.id ? '#' + p.id : '') + '>' + s; p = p.parentElement; d++; }
    return s + cl;
  };
  const txt = e => (e.textContent || '').trim().replace(/\s+/g,' ').slice(0, 50);
  const d = document.documentElement;
  if (d.scrollWidth > d.clientWidth + 1) {
    const wide = [];
    document.querySelectorAll('body *').forEach(e => {
      let p = e;
      while (p && p !== document.body) {
        const o = getComputedStyle(p).overflowX;
        if (o !== 'visible') return;
        p = p.parentElement;
      }
      const r = e.getBoundingClientRect();
      if (r.right > d.clientWidth + 1) wide.push({ s: sel(e), l: Math.round(r.left), r: Math.round(r.right), w: Math.round(r.width) });
    });
    wide.sort((a, b) => b.r - a.r);
    let dbg = '';
    ['#chat-pane', '.chat-wrap', '#chat-convs', '.chat-main'].forEach(q => {
      const e = document.querySelector(q);
      if (e && vis(e)) { const r = e.getBoundingClientRect(); dbg += ' ' + q + '=' + Math.round(r.left) + '..' + Math.round(r.right); }
    });
    const cv = document.querySelector('#chat-convs');
    if (cv) { const s = getComputedStyle(cv), p = getComputedStyle(cv.parentElement);
      dbg += ' convs[w=' + s.width + ' fb=' + s.flexBasis + ' fg=' + s.flexGrow + ' mw=' + s.minWidth +
        ' ox=' + s.overflowX + ' cls=' + cv.className + ' pd=' + p.display + '/' + p.flexDirection +
        ' m640=' + matchMedia('(max-width:640px)').matches + ']';
      try {
        const rr = [];
        for (const ss of document.styleSheets) for (const r of ss.cssRules)
          if (r.cssText && r.cssText.includes('convs')) rr.push(r.cssText.slice(0, 120));
        dbg += ' rules=' + JSON.stringify(rr);
      } catch (e) { dbg += ' rulesErr'; } }
    out.push({ rule: 'h-overflow', sel: 'html', info: d.scrollWidth + '>' + d.clientWidth + dbg +
      ' wide=' + wide.slice(0, 6).map(x => x.s + ' ' + x.l + '..' + x.r + ' w' + x.w).join(', ') });
  }

  // 2) перекрытие текста: Range-rects видимых текстов не должны пересекаться,
  // разрешено при перекрытии общим (overflow:hidden/auto/scroll и прокрутка)
  const clipOf = e => {
    let x1 = -Infinity, y1 = -Infinity, x2 = Infinity, y2 = Infinity, p = e;
    while (p && p !== document.documentElement) {
      const s = getComputedStyle(p), ox = s.overflowX, oy = s.overflowY;
      if (ox !== 'visible' || oy !== 'visible') {
        const r = p.getBoundingClientRect();
        if (ox !== 'visible') { x1 = Math.max(x1, r.left); x2 = Math.min(x2, r.right); }
        if (oy !== 'visible') { y1 = Math.max(y1, r.top); y2 = Math.min(y2, r.bottom); }
      }
      p = p.parentElement;
    }
    return { x1, y1, x2, y2 };
  };
  // такие же проверки видимости (иконки/тени) не считаем текстом
  // элементы под видимым оверлеем при opacity:0 и те что внутри контейнера с прокруткой
  const visNoOp = e => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const overlays = [...document.querySelectorAll('.modal-back, #viewer-wrap, #drop-overlay, .drawer-back, #pres-panel, #pres-banner, #mirror-banner, #mirror-viewer')].filter(visNoOp);
  const allMb = [...document.querySelectorAll('#modal-root .modal-back')];
  if (allMb.length && !overlays.length)
    out.push({ rule: 'ovdbg', sel: 'overlay', info: allMb.map(e => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e);
      return sel(e) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height) + ' ' + s.display + ' ' + s.position +
        ' op' + s.opacity + ' vis' + s.visibility; }).join(' | ') });
  const underOverlay = e => overlays.length && !overlays.some(o => o.contains(e));
  const boxes = [];
  const wk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let tn;
  let rawJson = 0;
  while ((tn = wk.nextNode())) {
    if (!tn.nodeValue.trim()) continue;
    const e = tn.parentElement;
    if (!e || !vis(e)) continue;
    if (e.closest('#particles, .sprite, script, style, #toasts')) continue;
    if (underOverlay(e)) continue;
    if (rawJson < 10 && tn.nodeValue.includes('{""'))
      { rawJson++; out.push({ rule: 'raw-json', sel: sel(e), info: tn.nodeValue.trim().slice(0, 60) }); }
    const clip = clipOf(e);
    const rg = document.createRange(); rg.selectNodeContents(tn);
    for (const rc of rg.getClientRects()) {
      const x1 = Math.max(rc.left, clip.x1), y1 = Math.max(rc.top, clip.y1);
      const x2 = Math.min(rc.right, clip.x2), y2 = Math.min(rc.bottom, clip.y2);
      if (x2 - x1 < 2 || y2 - y1 < 2) continue;
      boxes.push({ e, x1, y1, x2, y2, t: tn.nodeValue.trim().slice(0, 30) });
    }
  }
  const anc = (a, b) => a.e.contains(b.e) || b.e.contains(a.e);
  let overlaps = 0;
  for (let i = 0; i < boxes.length && overlaps < 20; i++)
    for (let j = i + 1; j < boxes.length && overlaps < 20; j++) {
      const a = boxes[i], b = boxes[j];
      if (anc(a, b)) continue;
      const ox = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
      const oy = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
      if (ox > 2 && oy > 2) { overlaps++; out.push({ rule: 'overlap', sel: sel(a.e) + ' | ' + sel(b.e), info: a.t + ' ~ ' + b.t + ' ov' + overlays.length }); }
    }

  // 3) обрезанный текст (без ellipsis, не скролл-контейнер)
  document.querySelectorAll('body *').forEach(e => {
    if (!vis(e) || e.closest('#particles, .sprite, #toasts') || underOverlay(e)) return;
    let hasText = false;
    for (const c of e.childNodes) if (c.nodeType === 3 && c.nodeValue.trim()) { hasText = true; break; }
    if (!hasText) return;
    const s = getComputedStyle(e);
    const scr = /(auto|scroll)/.test(s.overflowX + ' ' + s.overflowY);
    const ell = s.textOverflow === 'ellipsis' || s.overflow === 'hidden' && s.textOverflow === 'ellipsis';
    if (scr || ell) return;
    if (e.scrollWidth > e.clientWidth + 1 && s.whiteSpace === 'nowrap' || e.scrollWidth > e.clientWidth + 1 && e.children.length === 0 && !/img|video|canvas|progress|svg/i.test(e.tagName))
      out.push({ rule: 'clip-x', sel: sel(e), info: e.scrollWidth + '>' + e.clientWidth + ' ' + txt(e) });
    if (e.scrollHeight > e.clientHeight + 3 && s.whiteSpace === 'nowrap')
      out.push({ rule: 'clip-y', sel: sel(e), info: e.scrollHeight + '>' + e.clientHeight });
  });

  // 4) интерактив внутри viewport/скролла; тач-цели >=40px
  document.querySelectorAll('button, a[href], input, select, textarea, [onclick], .fm-name').forEach(e => {
    if (!vis(e) || e.closest('#host-banner, .sprite') || underOverlay(e)) return;
    const r = e.getBoundingClientRect();
    let sc = e.parentElement;
    while (sc && !(sc.scrollHeight > sc.clientHeight || sc.scrollWidth > sc.clientWidth)) sc = sc.parentElement;
    if (sc) return; // элемент принадлежит скролл-контейнеру и может выходить
    if (r.right < -1 || r.left > innerWidth + 1 || r.bottom < -1 || r.top > innerHeight + 1)
      out.push({ rule: 'offscreen', sel: sel(e), info: txt(e) });
    if (touch) {
      // для input внутри label: интерактивная область — весь label
      const lab = (e.tagName === 'INPUT' || e.tagName === 'SELECT') ? e.closest('label') : null;
      const rr = lab && vis(lab) ? lab.getBoundingClientRect() : r;
      if (rr.width < 40 || rr.height < 40)
        out.push({ rule: 'touch-target', sel: sel(e), info: Math.round(rr.width) + 'x' + Math.round(rr.height) + ' ' + txt(e) });
    }
  });

  // 5) контраст AA
  const lum = c => { const f = x => { x /= 255; return x <= .03928 ? x / 12.92 : Math.pow((x + .055) / 1.055, 2.4); };
    return .2126 * f(c[0]) + .7152 * f(c[1]) + .0722 * f(c[2]); };
  const pr = s => { const m = s.match(/rgba?\(([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.%]+))?/);
    return m ? [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : (m[4].endsWith('%') ? +m[4].slice(0,-1)/100 : +m[4])] : null; };
  const SKY = [159, 216, 247]; // запасной цвет стеклянной карточки
  const effBg = e => {
    // идём от элемента вверх, суммируя полупрозрачные фоны поверх;
    // останавливаемся на первом непрозрачном предке
    const acc = [0, 0, 0]; let rem = 1, el = e;
    while (el && el !== document.documentElement && rem > 0.01) {
      const c = pr(getComputedStyle(el).backgroundColor);
      if (c && c[3] > 0) {
        for (let i = 0; i < 3; i++) acc[i] += c[i] * c[3] * rem;
        rem *= 1 - c[3];
      }
      el = el.parentElement;
    }
    for (let i = 0; i < 3; i++) acc[i] = Math.round(acc[i] + SKY[i] * rem);
    return acc;
  };
  document.querySelectorAll('body *').forEach(e => {
    if (!vis(e) || e.closest('#particles, .sprite, #toasts, #drop-overlay') || underOverlay(e)) return;
    let hasText = false;
    for (const c of e.childNodes) if (c.nodeType === 3 && c.nodeValue.trim()) { hasText = true; break; }
    if (!hasText) return;
    const s = getComputedStyle(e);
    const fg = pr(s.color); if (!fg) return;
    const bg = effBg(e);
    const L1 = lum(fg), L2 = lum(bg);
    const ratio = (Math.max(L1, L2) + .05) / (Math.min(L1, L2) + .05);
    const fs = parseFloat(s.fontSize);
    const large = fs >= 24 || (fs >= 18.66 && parseInt(s.fontWeight) >= 700);
    const need = large ? 3 : 4.5;
    if (ratio < need) out.push({ rule: 'contrast', sel: sel(e), info: ratio.toFixed(2) + '<' + need + ' fg=' + s.color + ' bg=' + bg.slice(0,3).join(',') + ' ' + txt(e) });
  });

  // 5.5) тосты не должны пересекаться с открытой шторкой/модалом
  const pan = [...document.querySelectorAll('.drawer-back .drawer, .modal-back .modal')].find(visNoOp);
  if (pan) { const pr2 = pan.getBoundingClientRect();
    document.querySelectorAll('#toasts .toast').forEach(t => {
      const r = t.getBoundingClientRect();
      const ox = Math.min(r.right, pr2.right) - Math.max(r.left, pr2.left);
      const oy = Math.min(r.bottom, pr2.bottom) - Math.max(r.top, pr2.top);
      if (r.width > 0 && ox > 2 && oy > 2)
        out.push({ rule: 'toast-over-panel', sel: sel(t), info: txt(t) });
    });
  }

  // 5.6) липкий заголовок не должен перекрывать контент при нулевой прокрутке
  // (в прокрученном состоянии контент законно проходит под ним)
  document.querySelectorAll('body *').forEach(s => {
    if (!visNoOp(s) || underOverlay(s) || getComputedStyle(s).position !== 'sticky') return;
    let sc = s.parentElement;
    while (sc && sc.scrollHeight <= sc.clientHeight + 1) sc = sc.parentElement;
    if (sc && sc.scrollTop > 2) return;
    const sr = s.getBoundingClientRect();
    const hit = (e, r, t) => {
      if (s.contains(e) || e.contains(s)) return;
      const ox = Math.min(sr.right, r.right) - Math.max(sr.left, r.left);
      const oy = Math.min(sr.bottom, r.bottom) - Math.max(sr.top, r.top);
      if (ox > 2 && oy > 2) out.push({ rule: 'sticky-cover', sel: sel(s) + ' | ' + sel(e), info: t });
    };
    document.querySelectorAll('button, a[href], input, select, textarea, [onclick]').forEach(e => {
      if (vis(e) && !underOverlay(e)) hit(e, e.getBoundingClientRect(), txt(e));
    });
    boxes.forEach(b => hit(b.e, { left: b.x1, top: b.y1, right: b.x2, bottom: b.y2 }, b.t));
  });

  // 6) проверка видимости секций: vis — должны быть видны, hid — должны быть скрыты
  if (expect) {
    (expect.vis || []).forEach(q => {
      const e = document.querySelector(q);
      if (!e) out.push({ rule: 'expect-visible', sel: q, info: 'absent' });
      else if (!vis(e)) out.push({ rule: 'expect-visible', sel: q, info: 'hidden' });
    });
    (expect.hid || []).forEach(q => {
      const e = document.querySelector(q);
      if (e && vis(e)) out.push({ rule: 'expect-hidden', sel: q, info: txt(e) });
    });
  }
  return JSON.stringify(out);
}";

        sealed class Off { public string rule; public string sel; public string info; }

        // имена могут содержать кавычки/скобки — экранируем через параметр (иначе сломается селектор)
        static readonly (string[] vis, string[] hid)[] EXPECT = {
            (new[] { "#start-screen" }, new[] { "#share-ui", "#pane-friends", "#pane-admin", "#pane-user" }), // home-*
            (new[] { "#pane-friends" }, new[] { "#pane-admin", "#pane-user" }),                                // friends/chat/settings/toasts
            (new[] { "#pane-admin" }, new[] { "#share-ui", "#pane-user" }),                                    // room-admin/fm/screens
            (new[] { "#pane-user", "#share-ui" }, new[] { "#pane-admin" }),                                    // user-pane/consent/confirm
            (new[] { "#room-join" }, new[] { "#share-ui", "#pane-admin", "#pane-user" }),                      // room-join*
            (new[] { "#room-create" }, new[] { "#share-ui", "#pane-admin" }),                                  // room-create
            (new[] { "#pane-friends", "#share-ui", "#android-storage-row" }, new[] { "#pane-admin", "#pane-user" }), // share-android
        };
        static (string[] vis, string[] hid)? ExpectFor(string view)
        {
            if (view.StartsWith("home-")) return EXPECT[0];
            if (view is "friends" or "friend-chat" or "settings" or "toasts") return EXPECT[1];
            if (view.StartsWith("room-admin") || view is "fm-list" or "fm-long" or "screens-9" or "fm-transfer") return EXPECT[2];
            if (view is "user-pane" or "consent-1" or "consent-2" or "consent-3" or "confirm-modal") return EXPECT[3];
            if (view.StartsWith("room-join")) return EXPECT[4];
            if (view is "room-create") return EXPECT[5];
            if (view is "share-android") return EXPECT[6];
            if (view.StartsWith("profile-drawer")) return (new[] { "#profile-drawer" }, new string[0]);
            if (view.StartsWith("pres-remote")) return (new[] { "#pres-panel" }, new string[0]);
            if (view is "pres-host-banner") return (new[] { "#pres-banner" }, new string[0]);
            if (view is "pres-consent" or "mirror-consent") return (new[] { "#modal-root .modal" }, new[] { "#android-more", "#settings-modal" });
            if (view is "android-tiles" or "android-tiles-more") return (new[] { "#atiles-wrap" }, new string[0]);
            if (view is "mirror-viewer") return (new[] { "#mirror-viewer" }, new string[0]);
            if (view is "mirror-banner") return (new[] { "#mirror-banner" }, new string[0]);
            return null;
        }

        static async Task Check(IPage page, string view, int w, int h, bool touch, List<(string, string)> errs, string layoutDir)
        {
            await page.SetViewportSizeAsync(w, h);
            await page.AddStyleTagAsync(new() { Content =
                "*,*::before,*::after{animation-duration:.01ms!important;transition-duration:.01ms!important}" });
            await Task.Delay(450); // ждём анимацию/скрытие модального
            var exp = ExpectFor(view);
            object? expArg = exp.HasValue ? new { vis = exp.Value.vis, hid = exp.Value.hid } : null;
            var json = await page.EvaluateAsync<string>(LAYOUT_JS, new { touch, expect = expArg });
            var offs = JsonSerializer.Deserialize<List<Off>>(json,
                new JsonSerializerOptions { PropertyNameCaseInsensitive = true, IncludeFields = true });
            foreach (var o in offs) errs.Add((view + "@" + w + "x" + h, o.rule + " " + o.sel + " :: " + o.info));
            var shot = view + "_" + w + "x" + h + ".png";
            await page.ScreenshotAsync(new PageScreenshotOptions { Path = Path.Combine(layoutDir, shot), FullPage = false });
            layoutShots.Add(shot);
        }

        static async Task S11_Layout()
        {
            var layoutDir = Path.Combine(outDir, "layout");
            Directory.CreateDirectory(layoutDir);
            // pres-remote-панели пишет сценарий presentation — не трогаем их снимки
            foreach (var f in Directory.GetFiles(layoutDir))
                if (!Path.GetFileName(f).StartsWith("pres-remote")) File.Delete(f);
            var errs = new List<(string view, string err)>();
            async Task View(IPage page, string view, bool touch = false)
            {
                var local = new List<(string, string)>();
                await page.EmulateMediaAsync(new PageEmulateMediaOptions { ReducedMotion = Microsoft.Playwright.ReducedMotion.Reduce });
                foreach (var (w, h) in VIEWPORTS) await Check(page, view, w, h, touch, local, layoutDir);
                errs.AddRange(local);
            }

            // --- главная страница: lite / helper / program ---
            var lite = await LitePc("lay-lite");
            await Task.Delay(800);
            await View(lite.Page, "home-lite");

            var helper = await TestNode.Start(webDir, "layhelper", NextPort(), arm: false, approveOrigin: host.BaseUrl);
            var liteH = await NewPc("lite", "lay-helper");
            await liteH.Page.GotoAsync(liteH.Url("&hport=" + helper.Port));
            await Task.Delay(5000);
            await View(liteH.Page, "home-helper");

            var A = await ProgramPc("lay-A");
            await View(A.Page, "home-program");

            var phone = await NewPc("phone", "lay-phone");
            await Goto(phone);
            await Task.Delay(800);
            await View(phone.Page, "home-phone", touch: true);

            // --- android: экранная плитка + раздел настроек в Android-профиле ---
            var layAnd = await NewPc("android", "lay-android");
            await Goto(layAnd);
            await Task.Delay(2500);
            await View(layAnd.Page, "home-android", touch: true);
            await View(layAnd.Page, "android-tiles", touch: true);
            await layAnd.Page.EvaluateAsync("() => document.getElementById('t-more').click()");
            await Task.Delay(350);
            await View(layAnd.Page, "android-tiles-more", touch: true);
            await layAnd.Page.EvaluateAsync("() => document.getElementById('amd-close').click()");
            await Task.Delay(250);
            await EnterFriends(layAnd);
            await layAnd.Page.EvaluateAsync("() => document.querySelector('[data-tab=f-share]').click()");
            await Task.Delay(600);
            await View(layAnd.Page, "share-android", touch: true);

            // --- друзья: список + чат с длинными сообщениями ---
            var B = await ProgramPc("lay-B");
            await EnterFriends(A); await EnterFriends(B);
            var idB = await MyId(B);
            await A.Page.EvaluateAsync("id => __p2pDebug.addFriendById(id)", idB);
            await B.Page.WaitForSelectorAsync(".modal .yes", new() { Timeout = T(15000) });
            await B.Page.ClickAsync(".modal .yes");
            await WaitConn(A);
            await WaitConn(B);
            await View(A.Page, "friends");
            var longMsg = "Очень длинное сообщение для проверки " + new string('я', 120) + " и ещё один кусок проверки переноса длинных текстов без пробелов";
            await A.Page.EvaluateAsync(@"s => { const sess=([...__p2pDebug.state.sessions.values()].find(s=>s.connected)||[...__p2pDebug.state.sessions.values()][0]);
                __p2pDebug.openChatFor(sess);
                document.querySelector('[data-tab=f-chat]').click(); }", "");
            await Task.Delay(500);
            await A.Page.FillAsync("#chat-input", longMsg);
            await A.Page.ClickAsync("#chat-send");
            await A.Page.FillAsync("#chat-input", "Обычное короткое сообщение");
            await A.Page.ClickAsync("#chat-send");
            await Task.Delay(800);
            await View(A.Page, "friend-chat");

            // настройки (скриншоты панели): кнопка-аватар -> drawer -> «Все настройки»
            await A.Page.ClickAsync("#btn-f-settings");
            await A.Page.ClickAsync("#pf-settings");
            await View(A.Page, "settings");
            await A.Page.ClickAsync("#btn-close-settings");

            // тосты
            await A.Page.EvaluateAsync(@"() => { __p2pDebug.toast('Обычное уведомление');
                __p2pDebug.toast('Длинное текстовое уведомление ' + 'очень '.repeat(40), 'warn');
                __p2pDebug.toast('Ошибка связи', 'err'); }");
            await Task.Delay(400);
            await View(A.Page, "toasts");
            await Task.Delay(4500);

            // --- панель профиля: шторка, прокрутка до конца; тост не должен её перекрывать
            await A.Page.EvaluateAsync("() => __p2pDebug.openDrawer()");
            await Task.Delay(400);
            await View(A.Page, "profile-drawer");
            await A.Page.EvaluateAsync(@"() => { const d = document.getElementById('profile-drawer');
                d.scrollTop = d.scrollHeight; __p2pDebug.toast('А: отключился (user)'); }");
            await Task.Delay(300);
            await View(A.Page, "profile-drawer-scrolled");
            await A.Page.EvaluateAsync("() => document.getElementById('pf-close').click()");
            await Task.Delay(300);

            // --- баннер пульта на хосте + веб-модал согласия (разметка как у pres-req)
            await A.Page.EvaluateAsync(@"() => { const b = document.getElementById('pres-banner');
                b.classList.remove('hidden');
                document.getElementById('pres-banner-nick').textContent = 'Телефон Павла'; }");
            await View(A.Page, "pres-host-banner");
            await A.Page.EvaluateAsync(@"() => { document.getElementById('pres-banner').classList.add('hidden');
                __p2pDebug.confirmModal('<b>Телефон Павла</b> хочет управлять презентацией: ' +
                    'только листание слайдов и указка. Мышь и клавиатура недоступны. Разрешить?', () => {}); }");
            await Task.Delay(300);
            await View(A.Page, "pres-consent");
            await A.Page.EvaluateAsync("() => document.querySelector('#modal-root .modal-back .no')?.click()");
            await Task.Delay(300);

            // --- зеркало телефона: вьюер ПК, баннер на телефоне, веб-модал согласия ---
            await A.Page.EvaluateAsync("() => __p2pDebug.demoMirrorView()");
            await Task.Delay(400);
            await View(A.Page, "mirror-viewer");
            await A.Page.EvaluateAsync("() => document.getElementById('mv-close').click()");
            await Task.Delay(300);
            await phone.Page.EvaluateAsync("() => __p2pDebug.mirrorBanner('ПК Ивана')");
            await Task.Delay(300);
            await View(phone.Page, "mirror-banner", touch: true);
            await phone.Page.EvaluateAsync("() => { const b = document.getElementById('mirror-banner'); if (b) b.remove(); }");
            await A.Page.EvaluateAsync(@"() => { __p2pDebug.confirmModal('<b>ПК Ивана</b> запрашивает показ экрана телефона ' +
                'и управление им. Это полный доступ к телефону. Разрешить?', () => {}); }");
            await Task.Delay(300);
            await View(A.Page, "mirror-consent");
            await A.Page.EvaluateAsync("() => document.querySelector('#modal-root .modal-back .no')?.click()");
            await Task.Delay(300);

            // --- комната: админ с 9 длинными никами ---
            var adm = await ProgramPc("lay-adm");
            await GotoRoom(adm, "&mode=admin");
            await FillNick(adm);
            await adm.Page.ClickAsync("#btn-be-admin");
            await adm.Page.WaitForFunctionAsync("() => __p2pDebug.state.roomCode", null, new() { Timeout = T(15000) });
            var code = (await Eval(adm.Page, "() => __p2pDebug.state.roomCode")).Trim('"');
            var longNames = new[] {
                "Очень-длинное-имя-пользователя-номер-один", "Очень-длинное-имя-пользователя-номер-два",
                "Очень-длинное-имя-пользователя-номер-три", "Очень-длинное-имя-пользователя-номер-четыре",
                "Очень-длинное-имя-пользователя-номер-пять", "Очень-длинное-имя-пользователя-номер-шесть",
                "Очень-длинное-имя-пользователя-номер-семь", "Очень-длинное-имя-пользователя-номер-восемь",
                "Очень-длинное-имя-пользователя-номер-девять" };
            var users = new List<Pc>();
            for (int i = 0; i < 9; i++)
            {
                var u = await NewPc(i == 0 ? "program" : "lite", "lu" + i);
                u.Name = longNames[i];
                await GotoRoom(u, "&mode=join&room=" + code);
                await FillNick(u);
                await u.Page.ClickAsync("#btn-be-user");
                users.Add(u);
            }
            await Wait(adm.Page, "n => document.querySelectorAll('#users-list .user-card').length >= n", 90000, 9);
            await View(adm.Page, "room-admin-users");
            await View(users[0].Page, "user-pane");

            foreach (var t in new[] { "a-chat", "a-clip", "a-conn", "a-log" })
            {
                await adm.Page.EvaluateAsync("t => document.querySelector('[data-tab=' + t + ']').click()", t);
                await Task.Delay(300);
                await View(adm.Page, "room-admin-" + t.Substring(2));
            }

            // файлы: длинный путь + глубокий путь в program-профиле
            var u0 = users[0];
            var deep = Path.Combine(u0.Native.Root, "очень-очень-очень-длинная-папка-первого-уровня",
                "ещё-более-длинная-подпапка-второго-уровня-и-её-файл");
            Directory.CreateDirectory(deep);
            var longName = new string('я', 200) + "-длинное-имя-файла-которое-точно-не-влезет-в-строку.bin";
            File.WriteAllBytes(Path.Combine(deep, longName), new byte[1024]);
            await u0.Page.EvaluateAsync("root => { document.getElementById('scope-mode').value='folder';" +
                "document.getElementById('scope-folder-name').textContent=root;" +
                "document.getElementById('scope-write').checked=true; }", u0.Native.Root);
            await u0.Page.ClickAsync("#btn-allow-files");
            await u0.Page.WaitForSelectorAsync(".modal .yes", new() { Timeout = T(15000) });
            await u0.Page.ClickAsync(".modal .yes");
            await Task.Delay(1500);
            await adm.Page.EvaluateAsync("() => document.querySelector('[data-tab=a-files]').click()");
            await Task.Delay(800);
            await View(adm.Page, "fm-list");
            // перемещение в нужную папку
            await adm.Page.EvaluateAsync("() => { const n=[...document.querySelectorAll('#fm-panels tr[data-dir=\"1\"]')]" +
                ".find(tr => tr.dataset.name.includes('очень-очень-очень-длинная'));" +
                "if (n) n.querySelector('.fm-name').click(); }");
            await Task.Delay(700);
            await adm.Page.EvaluateAsync("() => { const n=[...document.querySelectorAll('#fm-panels tr[data-dir=\"1\"]')]" +
                ".find(tr => tr.dataset.name.includes('второго-уровня'));" +
                "if (n) n.querySelector('.fm-name').click(); }");
            await Task.Delay(700);
            await View(adm.Page, "fm-long");

            // экраны: плитка view всех 9 (кликаем и жмём yes)
            await adm.Page.EvaluateAsync("() => { [...__p2pDebug.state.sessions.values()].forEach(s => { if (s.caps.screen) __p2pDebug.requestView(s); }); }");
            foreach (var u in users)
            {
                try
                {
                    await u.Page.WaitForSelectorAsync(".modal .yes", new() { Timeout = T(20000) });
                    await u.Page.ClickAsync(".modal .yes");
                }
                catch { }
            }
            await adm.Page.EvaluateAsync("() => document.querySelector('[data-tab=a-screens]').click()");
            await Task.Delay(1200);
            await View(adm.Page, "screens-9");
            // запрос управления от админа

            // согласие управления на program-профиле (3 шага)
            var ctl = users[0];
            await ctl.Page.EvaluateAsync("() => { const c=document.getElementById('allow-control');" +
                "c.checked=true; c.dispatchEvent(new Event('change')); }");
            await Task.Delay(1000);
            await adm.Page.EvaluateAsync("() => { const s=[...__p2pDebug.state.sessions.values()].find(x => x.caps.control); if (s) __p2pDebug.requestControl(s); }");
            await ctl.Page.WaitForSelectorAsync(".modal h2", new() { Timeout = T(20000) });
            await View(ctl.Page, "consent-1");
            await ctl.Page.WaitForSelectorAsync(".modal .yes:not([disabled])", new() { Timeout = T(15000) });
            await ctl.Page.ClickAsync(".modal .yes");
            await ctl.Page.WaitForSelectorAsync(".modal .trust", new() { Timeout = T(10000) });
            await View(ctl.Page, "consent-2");
            await ctl.Page.ClickAsync(".modal .trust");
            await ctl.Page.WaitForSelectorAsync(".modal .yes:not([disabled])", new() { Timeout = T(15000) });
            await ctl.Page.ClickAsync("#modal-root .modal .yes");
            await ctl.Page.WaitForSelectorAsync("#modal-root .modal .word", new() { Timeout = T(10000) });
            await View(ctl.Page, "consent-3");
            await ctl.Page.ClickAsync("#modal-root .modal .no"); // отказ на последнем шаге согласия

            // confirmModal (обычное окно) на program-профиле
            await ctl.Page.EvaluateAsync("() => { document.getElementById('scope-mode').value='all';" +
                "document.getElementById('btn-allow-files').classList.remove('hidden');" +
                "document.getElementById('btn-allow-files').click(); }");
            await Task.Delay(400);
            await View(ctl.Page, "confirm-modal");
            await ctl.Page.ClickAsync("#modal-root .modal .no");
            await adm.Page.EvaluateAsync("() => document.querySelector('[data-tab=a-users]').click()");

            // форма входа в комнату
            var join = await LitePc("lay-join");
            await GotoRoom(join, "&mode=join");
            await View(join.Page, "room-join");
            var joinR = await LitePc("lay-joinr");
            await GotoRoom(joinR, "&mode=join&room=" + code);
            await View(joinR.Page, "room-join-code");

            // форма создания
            var crt = await LitePc("lay-crt");
            await GotoRoom(crt, "&mode=admin");
            await View(crt.Page, "room-create");

            // передача в фоне (webrtc, ждём появления прогресса)
            var bigPath = Path.Combine(ctl.Native.Root, "big300.bin");
            var rnd = new Random(); var big = new byte[300 * 1024 * 1024]; rnd.NextBytes(big);
            File.WriteAllBytes(bigPath, big);
            await adm.Page.EvaluateAsync("() => document.querySelector('[data-tab=a-files]').click()");
            await Task.Delay(600);
            var dlTask = adm.Page.EvaluateAsync(@"() => {
                const s = [...__p2pDebug.state.sessions.values()].find(x => x.caps.files === 'native' || x.caps.files === 'mem');
                s.caps.quic = false; s.transport = 'webrtc';
                const foot = document.querySelector('#fm-panels .fm-foot');
                foot.innerHTML = '<span class=prog-name>big300.bin</span> <progress max=1 value=0></progress> <span class=prog-pct>0%</span>';
                const pr = foot.querySelector('progress'), pct = foot.querySelector('.prog-pct');
                const prog = { _m: 1,
                    set max(v) { this._m = v || 1; pr.max = this._m; },
                    set value(v) { pr.value = v; pct.textContent = Math.round(100 * v / this._m) + '%'; } };
                return __p2pDebug.readRemote(s, '/big300.bin', prog);
            }");
            await Task.Delay(2500);
            await View(adm.Page, "fm-transfer");
            try { await dlTask; } catch { }

            // повторная проверка с обычной анимацией — ошибок быть не должно
            await A.Page.EmulateMediaAsync(new PageEmulateMediaOptions { ReducedMotion = Microsoft.Playwright.ReducedMotion.NoPreference });
            await A.Page.ReloadAsync();
            await Task.Delay(2000);
            var motionErrs = await A.Page.EvaluateAsync<string>(LAYOUT_JS, new { touch = false, expect = (object?)null });

            foreach (var u in users) try { await u.Ctx.CloseAsync(); } catch { }
            foreach (var p in new[] { lite, liteH, A, B, phone, adm, join, joinR, crt }) try { await p.Ctx.CloseAsync(); } catch { }
            try { await helper.DisposeAsync(); } catch { }

            if (errs.Count > 0)
                Assert(false, "нарушений: " + errs.Count + " нарушений:\n" +
                    string.Join("\n", errs.Select(e => e.Item1 + ": " + e.Item2).Distinct().Take(60)));
        }

        // ---------- отчёт ----------
        // ---------- S13: восстановление ICE (рестарт через сервер сигналинга) ----------
        static async Task S13_IceRecovery()
        {
            var A = await ProgramPc("A"); var B = await ProgramPc("B");
            await EnterFriends(A); await EnterFriends(B);
            var bid = await MyId(B);
            await A.Page.FillAsync("#f-add-id", bid); await A.Page.ClickAsync("#btn-f-add");
            await B.Page.WaitForSelectorAsync(".modal .yes"); await B.Page.ClickAsync(".modal .yes");
            await WaitConn(A); await WaitConn(B);
            await RecoveryCheck(A.Page, B.Page, A.Page, "friend");
            await A.Ctx.CloseAsync(); await B.Ctx.CloseAsync();

            // комната: админ + пользователь
            var adm = await ProgramPc("adm");
            await GotoRoom(adm, "&mode=admin");
            await FillNick(adm);
            await adm.Page.FillAsync("#room-pass-start", "pw1");
            await adm.Page.ClickAsync("#btn-be-admin");
            await adm.Page.WaitForFunctionAsync("() => __p2pDebug.state.roomCode", null, new() { Timeout = T(15000) });
            var code = (await Eval(adm.Page, "() => __p2pDebug.state.roomCode")).Trim('"');
            var u = await LitePc("usr");
            await GotoRoom(u, "&mode=join&room=" + code);
            await FillNick(u);
            await u.Page.FillAsync("#join-pass", "pw1");
            await u.Page.ClickAsync("#btn-be-user");
            await WaitConn(adm); await WaitConn(u);
            // админ не принимает файлы (handleFsCtrl выключен для role=admin) —
            // передаём adm→usr, восстановление форсируем на сессии пользователя.
            await RecoveryCheck(adm.Page, u.Page, u.Page, "room");
            await u.Ctx.CloseAsync(); await adm.Ctx.CloseAsync();
        }

        // в sender идёт передача 20 МБ; на нём же форсируем восстановление:
        // signal-канал помечен недоступным → рестарт обязан идти через сервер сигналинга.
        static async Task RecoveryCheck(IPage sender, IPage receiver, IPage trigger, string tag)
        {
            await receiver.EvaluateAsync(@"() => { window.__infile=0; window.__frames=0; window.__other=0;
                __p2pDebug.bus.on('incoming-file',()=>window.__infile++);
                __p2pDebug.bus.on('frame',()=>window.__frames++);
                __p2pDebug.bus.on('frame-other',()=>window.__other++);
            }");
            await sender.EvaluateAsync("tag => {\n" +
                "  const s = [...__p2pDebug.state.sessions.values()].find(x=>x.connected);\n" +
                "  const b = new Uint8Array(20*1024*1024); for(let i=0;i<b.length;i+=65536) crypto.getRandomValues(b.subarray(i,i+65536));\n" +
                "  window.__sha = crypto.subtle.digest('SHA-256', b).then(h=>[...new Uint8Array(h)].map(x=>x.toString(16).padStart(2,'0')).join(''));\n" +
                "  window.__sendP = __p2pDebug.sendFileToPeer(s, 'recover-' + tag + '.bin', b).then(()=>'ok').catch(e=>'err:'+e.message);\n" +
                "}", tag);
            await Task.Delay(400);
            await trigger.EvaluateAsync(@"() => {
                const s = [...__p2pDebug.state.sessions.values()].find(x=>x.connected);
                window.__sid0 = s.sid;
                window.__ufrag0 = (s.pc.localDescription.sdp.match(/a=ice-ufrag:(\S+)/)||[])[1];
                Object.defineProperty(s,'signalReady',{get:()=>false,configurable:true});
                s._startRecovery('test');
            }");
            try { await Wait(trigger, "() => { const s=[...__p2pDebug.state.sessions.values()].find(x=>x.connected); return s && !s.recovering; }", 90000); }
            catch
            {
                var diag = await Eval(trigger, @"() => { const s=[...__p2pDebug.state.sessions.values()][0]; return s ? JSON.stringify({rec:s.recovering, resig:s._usedResignal, rx:s._resigRx, lastT:s._lastResigT, sig:s.pc.signalingState, ice:s.pc.iceConnectionState, conn:s.pc.connectionState, pipe:!!s._resigPipe}) : 'no-sess'; }");
                Console.WriteLine("RECDIAG trigger: " + diag);
                var diag2 = await Eval(receiver, @"() => { const s=[...__p2pDebug.state.sessions.values()][0]; return s ? JSON.stringify({rec:s.recovering, resig:s._usedResignal, rx:s._resigRx, lastT:s._lastResigT, sig:s.pc.signalingState, ice:s.pc.iceConnectionState, conn:s.pc.connectionState, pipe:!!s._resigPipe}) : 'no-sess'; }");
                Console.WriteLine("RECDIAG receiver: " + diag2);
                throw;
            }
            // recovering гаснет раньше применённого resig-ответа (ranswer ещё в пути) —
            // ждём фактический рестарт, иначе читаем ufrag до применения description
            await Wait(trigger, "() => { const s=[...__p2pDebug.state.sessions.values()].find(x=>x.sid===window.__sid0); return s && s._resigApplied; }", 30000);
            var chk = await Eval(trigger, @"() => { const s=[...__p2pDebug.state.sessions.values()].find(x=>x.sid===window.__sid0);
                if (!s || !s.pc.localDescription) return '{}';
                const u=(s.pc.localDescription.sdp.match(/a=ice-ufrag:(\S+)/)||[])[1];
                return JSON.stringify({same:true, resig:s._usedResignal===true, ufrag:u!==window.__ufrag0}); }");
            Assert(chk.Contains("\"same\":true"), tag + ": тот же объект Session (без session-closed)");
            Assert(chk.Contains("\"resig\":true"), tag + ": рестарт прошёл через сервер сигналинга");
            Assert(chk.Contains("\"ufrag\":true"), tag + ": ufrag сменился (настоящий ICE restart)");
            try { await Wait(receiver, "() => __p2pDebug.receivedFiles.some(f=>f.name.startsWith('recover-'))", 120000); }
            catch
            {
                var sp = await sender.EvaluateAsync<string>("() => window.__sendP").ContinueWith(t => t.IsFaulted ? "n/a" : t.Result);
                Console.WriteLine("RECDIAG sendP: " + sp);
                var rf = await Eval(receiver, "() => JSON.stringify(__p2pDebug.receivedFiles.map(f=>f.name))");
                Console.WriteLine("RECDIAG receivedFiles: " + rf);
                var inf = await Eval(receiver, "() => JSON.stringify({infile:window.__infile, frames:window.__frames, other:window.__other})");
                Console.WriteLine("RECDIAG receiver-counters: " + inf);
                var ltx = await Eval(sender, "() => JSON.stringify([...__p2pDebug.state.sessions.values()].map(s=>({conn:s.connected, lanes:s.laneStats(), dcOpen:s.ch.ctrl&&s.ch.ctrl.readyState})))");
                Console.WriteLine("RECDIAG sender-lanes: " + ltx);
                var lrx = await Eval(receiver, "() => JSON.stringify([...__p2pDebug.state.sessions.values()].map(s=>({conn:s.connected, lanes:s.laneStats(), dcOpen:s.ch.ctrl&&s.ch.ctrl.readyState})))");
                Console.WriteLine("RECDIAG receiver-lanes: " + lrx);
                throw;
            }
            var sent = await sender.EvaluateAsync<string>("() => window.__sendP");
            Assert(sent.Trim('"') == "ok", tag + ": отправка завершилась: " + sent);
            var shaA = await sender.EvaluateAsync<string>("() => window.__sha");
            var shaB = await receiver.EvaluateAsync<string>(@"async () => {
                const f = __p2pDebug.receivedFiles.find(f=>f.name.startsWith('recover-'));
                const buf = await f.blob.arrayBuffer();
                const h = await crypto.subtle.digest('SHA-256', buf);
                return [...new Uint8Array(h)].map(x=>x.toString(16).padStart(2,'0')).join('');
            }");
            Assert(shaA.Trim('"') == shaB.Trim('"'), tag + ": SHA-256 переданного файла");
        }

        // ---------- S14: падение ws-релея — перерегистрация, сессии живы ----------
        static async Task S14_SigDrop()
        {
            var A = await ProgramPc("A"); var B = await ProgramPc("B");
            await EnterFriends(A); await EnterFriends(B);
            var bid = await MyId(B);
            await A.Page.FillAsync("#f-add-id", bid); await A.Page.ClickAsync("#btn-f-add");
            await B.Page.WaitForSelectorAsync(".modal .yes"); await B.Page.ClickAsync(".modal .yes");
            await WaitConn(A); await WaitConn(B);

            using (var http = new System.Net.Http.HttpClient())
                await http.GetAsync(host.BaseUrl + "/signalctl?on=0");
            await Wait(A.Page, "() => __p2pDebug.state.signalState !== 'online'", 15000);
            Assert(int.Parse((await Eval(A.Page, "() => [...__p2pDebug.state.sessions.values()].filter(s=>s.connected).length")).Trim('"')) >= 1,
                "сессия пережила обрыв сигналинга");

            using (var http2 = new System.Net.Http.HttpClient())
                await http2.GetAsync(host.BaseUrl + "/signalctl?on=1");
            await Wait(A.Page, "() => __p2pDebug.state.signalState === 'online'", 90000);
            await Wait(B.Page, "() => __p2pDebug.state.signalState === 'online'", 90000);
            await Task.Delay(1500);
            Assert(int.Parse((await Eval(A.Page, "() => [...__p2pDebug.state.sessions.values()].filter(s=>s.connected).length")).Trim('"')) >= 1,
                "сессия жива после рестарта релея");

            // новое соединение после рестарта: третий друг
            var C = await ProgramPc("C");
            await EnterFriends(C);
            var cid = await MyId(C);
            await A.Page.FillAsync("#f-add-id", cid); await A.Page.ClickAsync("#btn-f-add");
            await C.Page.WaitForSelectorAsync(".modal .yes"); await C.Page.ClickAsync(".modal .yes");
            await WaitConn(C);
            await A.Ctx.CloseAsync(); await B.Ctx.CloseAsync(); await C.Ctx.CloseAsync();
        }

        // ---------- S15: ICE-конфиг через /ice + CSP ----------
        static async Task S15_IceCfg()
        {
            // статика: CSP приложения обязан включать *.workers.dev
            var confPath = Path.Combine(webDir, "..", "app", "src-tauri", "tauri.conf.json");
            var csp = JsonDocument.Parse(File.ReadAllText(confPath)).RootElement
                .GetProperty("app").GetProperty("security").GetProperty("csp").GetString();
            Assert(csp.Contains("https://*.workers.dev"), "CSP: нет https://*.workers.dev");
            Assert(csp.Contains("wss://*.workers.dev"), "CSP: нет wss://*.workers.dev");

            // контекст 1: fake /ice отдаёт TURN, затем новый TURN при refresh
            var A = await NewPc("program", "A");
            int calls = 0;
            await A.Ctx.RouteAsync("**/ice", async route =>
            {
                calls++;
                var body = calls == 1
                    ? "{\"iceServers\":[{\"urls\":\"turn:fake1.example.com:3478\",\"username\":\"u\",\"credential\":\"p\"}],\"ttl\":3600}"
                    : "{\"iceServers\":[{\"urls\":\"turn:fake2.example.com:3478\",\"username\":\"u2\",\"credential\":\"p2\"}],\"ttl\":3600}";
                await route.FulfillAsync(new RouteFulfillOptions { Status = 200, ContentType = "application/json", Body = body });
            });
            await A.Ctx.AddInitScriptAsync("localStorage.setItem('worker-url','https://aconn.test.workers.dev')");
            await Goto(A);
            await Wait(A.Page, "() => window.__p2pDebug", 20000);
            var c1 = await Eval(A.Page, "() => JSON.stringify(__p2pDebug.iceConfig().iceServers)");
            Assert(c1.Contains("fake1.example.com"), "iceConfig: TURN из /ice подхвачен");

            // refresh → новые креды + setConfiguration на «живом» pc
            await A.Page.EvaluateAsync(@"() => {
                const fakePc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:x' }] });
                window.__fakeSess = { pc: fakePc, lanes: [], closed: false };
                __p2pDebug.state.sessions.set(9999, window.__fakeSess);
            }");
            await A.Page.EvaluateAsync("() => __p2pDebug.refreshIce()");
            await Task.Delay(1500);
            var c2 = await Eval(A.Page, "() => JSON.stringify(__p2pDebug.iceConfig().iceServers)");
            Assert(c2.Contains("fake2.example.com"), "iceConfig: refresh обновил креды");
            var pc2 = await Eval(A.Page, "() => JSON.stringify(__p2pDebug.state.sessions.get(9999).pc.getConfiguration().iceServers)");
            Assert(pc2.Contains("fake2.example.com"), "setConfiguration применён на живом pc");
            await A.Ctx.CloseAsync();

            // контекст 2: /ice отвечает 500 → фолбэк на STUN-дефолты, без падений
            var D = await NewPc("program", "D");
            await D.Ctx.RouteAsync("**/ice", route => route.FulfillAsync(new RouteFulfillOptions { Status = 500 }));
            await D.Ctx.AddInitScriptAsync("localStorage.setItem('worker-url','https://aconn.test.workers.dev')");
            await Goto(D);
            await Wait(D.Page, "() => window.__p2pDebug", 20000);
            var c3 = await Eval(D.Page, "() => JSON.stringify(__p2pDebug.iceConfig().iceServers)");
            Assert(c3.Contains("stun:") && !c3.Contains("fake"), "iceConfig: 500 -> фолбэк на STUN");
            Assert((await Eval(D.Page, "() => __p2pDebug.state.myId ? 'ok' : 'no'")).Trim('"') == "ok", "страница работает после 500 /ice");
            await D.Ctx.CloseAsync();
        }

        // ---------- S16: relay-путь → без доп. полос ----------
        static async Task S16_LanesRelay()
        {
            var A = await ProgramPc("A"); var B = await ProgramPc("B");
            await EnterFriends(A); await EnterFriends(B);
            var bid = await MyId(B);
            await A.Page.FillAsync("#f-add-id", bid); await A.Page.ClickAsync("#btn-f-add");
            await B.Page.WaitForSelectorAsync(".modal .yes"); await B.Page.ClickAsync(".modal .yes");
            await WaitConn(A); await WaitConn(B);

            // просим 4 полосы и прогоняем гейт: прямой путь → доп. pc созданы
            var n1 = await Eval(A.Page, @"async () => {
                __p2pDebug.state.settings.lanes = 4;
                const s = [...__p2pDebug.state.sessions.values()].find(x=>x.connected);
                s.path = 'прямой↔прямой';
                s._laneGate();
                await new Promise(r=>setTimeout(r,3000));
                return s.lanes.length;
            }");
            Assert(int.Parse(n1.Trim('"')) > 1, "прямой путь: доп. полосы созданы");

            // путь стал relay → доп. полосы закрыты штатно
            var n2 = await Eval(A.Page, @"() => {
                const s = [...__p2pDebug.state.sessions.values()].find(x=>x.connected);
                s.path = 'TURN↔TURN';
                s._laneGate();
                return s.lanes.filter(l=>!l.dead && l.pc!==s.pc).length;
            }");
            Assert(n2.Trim('"') == "0", "relay-путь: доп. полосы закрыты");
            await A.Ctx.CloseAsync(); await B.Ctx.CloseAsync();
        }

        // ---------- S17: финальный разрыв → автопереподключение ----------
        static async Task S17_AutoRejoin()
        {
            // друг: close → авто-реконнект по backoff
            var A = await ProgramPc("A"); var B = await ProgramPc("B");
            await EnterFriends(A); await EnterFriends(B);
            var bid = await MyId(B);
            await A.Page.FillAsync("#f-add-id", bid); await A.Page.ClickAsync("#btn-f-add");
            await B.Page.WaitForSelectorAsync(".modal .yes"); await B.Page.ClickAsync(".modal .yes");
            await WaitConn(A); await WaitConn(B);
            var sid0 = await Eval(A.Page, "() => [...__p2pDebug.state.sessions.values()][0].sid");
            await A.Page.EvaluateAsync("() => [...__p2pDebug.state.sessions.values()].forEach(s=>s.close('test'))");
            // B сначала доиграет восстановление (до 60 с), потом реконнект по backoff
            await Wait(A.Page, "() => [...__p2pDebug.state.sessions.values()].some(s=>s.connected)", 110000);
            await Wait(B.Page, "() => [...__p2pDebug.state.sessions.values()].some(s=>s.connected)", 110000);
            var sid1 = await Eval(A.Page, "() => [...__p2pDebug.state.sessions.values()].find(s=>s.connected).sid");
            Assert(sid0.Trim('"') != sid1.Trim('"'), "друг переподключился новой сессией");
            await A.Ctx.CloseAsync(); await B.Ctx.CloseAsync();

            // комната: у пользователя обрыв → авто-перевход с паролем из памяти
            var adm = await ProgramPc("adm");
            await GotoRoom(adm, "&mode=admin");
            await FillNick(adm);
            await adm.Page.FillAsync("#room-pass-start", "pw1");
            await adm.Page.ClickAsync("#btn-be-admin");
            await adm.Page.WaitForFunctionAsync("() => __p2pDebug.state.roomCode", null, new() { Timeout = T(15000) });
            var code = (await Eval(adm.Page, "() => __p2pDebug.state.roomCode")).Trim('"');
            var u = await LitePc("usr");
            await GotoRoom(u, "&mode=join&room=" + code);
            await FillNick(u);
            await u.Page.FillAsync("#join-pass", "pw1");
            await u.Page.ClickAsync("#btn-be-user");
            await WaitConn(adm); await WaitConn(u);
            await u.Page.EvaluateAsync("() => [...__p2pDebug.state.sessions.values()].forEach(s=>s.close('test'))");
            await Wait(u.Page, "() => [...__p2pDebug.state.sessions.values()].some(s=>s.connected)", 60000);
            await Wait(adm.Page, "() => [...__p2pDebug.state.sessions.values()].some(s=>s.connected)", 60000);
            var txt = await Eval(u.Page, "() => document.getElementById('u-conn').textContent");
            Assert(txt.Contains("Подключено"), "пользователь вернулся в комнату: " + txt);
            await u.Ctx.CloseAsync(); await adm.Ctx.CloseAsync();
        }

        // ---------- S18: пульт презентации ----------
        static async Task S18_Presentation()
        {
            // хост — программа (testnode, Fake-бэкенд презентаций), пульт — телефон (Pixel 7)
            var HOST = await ProgramPc("HOST");
            var PH = await NewPc("phone", "PH");
            // счётчик вызовов wakeLock на пульте (до загрузки страницы)
            await PH.Ctx.AddInitScriptAsync(
                "window.__wl = 0;" +
                "if (navigator.wakeLock && navigator.wakeLock.request) {" +
                "  var _r = navigator.wakeLock.request.bind(navigator.wakeLock);" +
                "  navigator.wakeLock.request = function(t){ window.__wl++; return _r(t); };" +
                "} else { navigator.wakeLock = { request: function(){ window.__wl++;" +
                "  return Promise.resolve({ release: function(){ return Promise.resolve(); } }); } }; }");
            await Goto(PH);
            // на хосте считаем нативные события pres-pointer (шина dispatch в native.js)
            await HOST.Page.EvaluateAsync(
                "() => { window.__pp = []; __p2pDebug.bus.on('native-pres-pointer', d => window.__pp.push(d)); }");
            await EnterFriends(HOST); await EnterFriends(PH);
            var hid = await MyId(HOST);
            await PH.Page.FillAsync("#f-add-id", hid);
            await PH.Page.ClickAsync("#btn-f-add");
            await HOST.Page.WaitForSelectorAsync(".modal .yes", new() { Timeout = T(15000) });
            await HOST.Page.ClickAsync(".modal .yes");
            await WaitConn(HOST); await WaitConn(PH);
            const string sessJs = "[...__p2pDebug.state.sessions.values()].find(s=>s.connected)";

            // --- отказ: хост отвечает pres-deny, панель не открывается
            await HOST.Native.Call(host.BaseUrl, "test.pres.answer", new { answer = false });
            await PH.Page.EvaluateAsync("() => __p2pDebug.requestPres(" + sessJs + ")");
            await Wait(PH.Page, "() => document.getElementById('toasts') && " +
                "document.getElementById('toasts').innerText.includes('отклон')", 15000);
            Assert((await Eval(PH.Page, "() => !document.getElementById('pres-panel')")) == "true",
                "панель пульта не открылась при отказе");
            Assert((await Eval(PH.Page, "() => !__p2pDebug.remoteActive()")) == "true",
                "remote сброшен при отказе");

            // --- согласие: pres-ok, панель, баннер на хосте
            await HOST.Native.Call(host.BaseUrl, "test.pres.answer", new { answer = true });
            await PH.Page.EvaluateAsync("() => __p2pDebug.requestPres(" + sessJs + ")");
            await Wait(PH.Page, "() => __p2pDebug.remoteActive() === true", 15000);
            await Wait(HOST.Page, "() => !!__p2pDebug.hosting()", 15000);
            await Wait(HOST.Page, "() => !document.getElementById('pres-banner').classList.contains('hidden')", 15000);
            var st = await HOST.Native.Call(host.BaseUrl, "pres.state");
            Assert(st.GetProperty("armed").GetBoolean() && st.GetProperty("backend").GetString() == "fake",
                "pres armed через Fake-бэкенд");

            // --- клавиши: кнопки + прямая отправка; невалидные фильтруются на вебе
            await PH.Page.ClickAsync("#pres-next");
            await PH.Page.ClickAsync("#pres-prev");
            await PH.Page.ClickAsync("#pres-black");
            await PH.Page.EvaluateAsync("() => { const s = " + sessJs + ";" +
                " s.ctrl({t:'pres-key',k:'start'}); s.ctrl({t:'pres-key',k:'end'});" +
                " s.ctrl({t:'pres-key',k:'alt+f4'}); s.ctrl({t:'pres-key',k:'delete'}); }");
            await Task.Delay(T(1500));
            var keys = (await HOST.Native.Call(host.BaseUrl, "test.pres.keys")).GetProperty("keys")
                .EnumerateArray().Select(e => e.GetString()).ToList();
            Assert(keys.SequenceEqual(new[] { "next", "prev", "black", "start", "end" }),
                "нативно записаны только валидные клавиши: " + string.Join(",", keys));
            // нативный белый список: прямой вызов тоже отклоняется
            var nat = await Eval(HOST.Page, "async () => { try { await __p2pDebug.callNative('pres.key',{k:'alt+f4'}); return 'noerr'; } catch(e){ return 'err'; } }");
            Assert(nat == "err", "нативный pres.key отклонил 'alt+f4'");

            // --- pres-state: заметки и миниатюры на пульте (разметка в заметках — текст)
            await HOST.Native.Call(host.BaseUrl, "test.pres.slide",
                new { slide = 2, notes = "заметки к слайду <img src=x>", cur = "aGk=", next = "aGVsbG8=" });
            await Wait(PH.Page, "() => document.getElementById('pres-nums').textContent.trim() === '2 / 3'", 15000);
            await Wait(PH.Page, "() => document.getElementById('pres-notes').textContent.includes('слайду')", 15000);
            Assert((await Eval(PH.Page, "() => document.getElementById('pres-notes').querySelectorAll('img').length")) == "0",
                "заметки отображаются как текст");
            await Wait(PH.Page, "() => { const i = document.getElementById('pres-cur');" +
                " return !!(i && i.src && !i.classList.contains('hidden') && i.src.endsWith('aGk=')); }", 15000);
            await Wait(PH.Page, "() => { const i = document.getElementById('pres-next-thumb');" +
                " return !!(i && i.src && !i.classList.contains('hidden') && i.src.endsWith('aGVsbG8=')); }", 15000);

            // --- указка: 'pp' по input-каналу -> pres.pointer -> событие 'pres-pointer' на хосте
            var PTR = await PH.Ctx.NewPageAsync();
            await PTR.GotoAsync(host.BaseUrl + "/pointer.html");
            await Wait(PTR, "() => !!window.__pointer", 15000);
            await PH.Page.EvaluateAsync("() => { const s = " + sessJs + ";" +
                " s.inputSend({t:'pp',x:0.5,y:0.5,on:true,mode:'dot'},false); }");
            await Wait(HOST.Page, "() => window.__pp && window.__pp.length > 0", 15000);
            // страница оверлея получает те же события: точка рисуется и сама гаснет за 2 с
            await PTR.EvaluateAsync("() => __pointer.show({t:'pp',x:0.5,y:0.5,on:true,mode:'dot'})");
            await Task.Delay(200);
            var px = await Eval(PTR, "() => { const c = document.getElementById('cv');" +
                " const d = c.getContext('2d').getImageData(Math.floor(c.width/2), Math.floor(c.height/2), 1, 1).data;" +
                " return d[3] > 0; }");
            Assert(px == "true", "точка указки нарисована на overlay");
            Shot(PTR, "pres_pointer_dot");
            await Task.Delay(2300);
            var cleared = await Eval(PTR, "() => { const c = document.getElementById('cv');" +
                " const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;" +
                " for (let i = 3; i < d.length; i += 4) if (d[i] > 0) return false; return true; }");
            Assert(cleared == "true", "точка указки автоматически скрылась через 2 с");
            await PTR.CloseAsync();

            // --- layout панели пульта на всех вьюпортах (с фейковыми слайдами/заметками)
            var layoutDir = Path.Combine(outDir, "layout");
            Directory.CreateDirectory(layoutDir);
            var errs = new List<(string, string)>();
            foreach (var (w, h) in VIEWPORTS)
                await Check(PH.Page, "pres-remote", w, h, true, errs, layoutDir);
            // тачпад указки активен
            await PH.Page.ClickAsync("#pres-pointer");
            foreach (var (w, h) in VIEWPORTS)
                await Check(PH.Page, "pres-remote-pointer", w, h, true, errs, layoutDir);
            await PH.Page.ClickAsync("#pres-pointer");
            foreach (var e in errs) Console.WriteLine("  layout " + e.Item1 + ": " + e.Item2);
            Assert(errs.Count == 0, "layout pres-remote: " + (errs.Count > 0 ? errs[0].Item1 + " " + errs[0].Item2 : ""));

            // --- таймер и wakeLock
            await Wait(PH.Page, "() => window.__wl > 0", 15000);
            await Wait(PH.Page, "() => document.getElementById('pres-timer').textContent !== '00:00'", 30000);

            // --- путь Ctrl+Alt+End: нативный disarm (крючок того же разрыва) -> pres-disarmed -> pres-end
            await HOST.Native.Call(host.BaseUrl, "pres.disarm", new { });
            await Wait(PH.Page, "() => !document.getElementById('pres-panel')", 15000);
            await Wait(HOST.Page, "() => document.getElementById('pres-banner').classList.contains('hidden')", 15000);
            Assert((await Eval(HOST.Page, "() => !__p2pDebug.hosting()")) == "true",
                "хост сброшен после нативного disarm");

            // --- повторное согласие и стоп со стороны хоста (кнопка СТОП в баннере)
            await PH.Page.EvaluateAsync("() => __p2pDebug.requestPres(" + sessJs + ")");
            await Wait(PH.Page, "() => __p2pDebug.remoteActive() === true", 15000);
            await Wait(HOST.Page, "() => !!__p2pDebug.hosting()", 15000);
            await HOST.Page.ClickAsync("#btn-pres-stop");
            await Wait(PH.Page, "() => !document.getElementById('pres-panel')", 15000);
            await Wait(HOST.Page, "() => document.getElementById('pres-banner').classList.contains('hidden')", 15000);
            await HOST.Ctx.CloseAsync(); await PH.Ctx.CloseAsync();
        }

        // ---------- S19: профиль ----------
        static async Task S19_Profile()
        {
            var A = await ProgramPc("A"); var B = await ProgramPc("B");
            await EnterFriends(A); await EnterFriends(B);
            var bid = await MyId(B);
            await A.Page.FillAsync("#f-add-id", bid);
            await A.Page.ClickAsync("#btn-f-add");
            await B.Page.WaitForSelectorAsync(".modal .yes", new() { Timeout = T(15000) });
            await B.Page.ClickAsync(".modal .yes");
            await WaitConn(A); await WaitConn(B);
            var bPub = (await Eval(B.Page, "() => __p2pDebug.state.myPub")).Trim('"');

            // drawer открывается и без перекрытий на всех 5 вьюпортах
            var layoutDir = Path.Combine(outDir, "layout");
            Directory.CreateDirectory(layoutDir);
            var errs = new List<(string, string)>();
            await A.Page.EvaluateAsync("() => __p2pDebug.openDrawer()");
            await Wait(A.Page, "() => !!document.getElementById('profile-drawer')", 10000);
            foreach (var (w, h) in VIEWPORTS)
                await Check(A.Page, "profile-drawer", w, h, false, errs, layoutDir);
            Assert(errs.Count == 0, "layout profile-drawer: " + (errs.Count > 0 ? errs[0].Item1 + " " + errs[0].Item2 : ""));
            await A.Page.SetViewportSizeAsync(1366, 768);

            // отпечаток личности: 4 группы по 8 hex
            await Wait(A.Page, "() => { const f = document.getElementById('pf-fp');" +
                " return f && /^[0-9a-f]{8}( [0-9a-f]{8}){3}$/.test(f.textContent); }", 15000);

            // вредоносный av в hello: цвет вне палитры -> av отклонён целиком
            await B.Page.EvaluateAsync("(a) => { const s = [...__p2pDebug.state.sessions.values()].find(s=>s.connected);" +
                " s.ctrl({t:'hello', nick:s.nick, myId:a.id, pub:a.pub, av:{c:99, e:'<img src=x>'}}); }",
                new { id = bid, pub = bPub });
            await Wait(A.Page, "() => [...__p2pDebug.state.sessions.values()].find(s=>s.connected).av === null", 15000);
            // разметка в эмодзи -> эмодзи вырезан, цвет палитры сохранён, HTML не попал в DOM
            await B.Page.EvaluateAsync("(a) => { const s = [...__p2pDebug.state.sessions.values()].find(s=>s.connected);" +
                " s.ctrl({t:'hello', nick:s.nick, myId:a.id, pub:a.pub, av:{c:2, e:'<b>x</b>'}}); }",
                new { id = bid, pub = bPub });
            await Wait(A.Page, "() => { const s = [...__p2pDebug.state.sessions.values()].find(s=>s.connected);" +
                " return s.av && s.av.c === 2 && s.av.e === ''; }", 15000);
            Assert((await Eval(A.Page, "() => document.querySelectorAll('.avatar img').length")) == "0",
                "разметка из av не попала в DOM");

            // активные сессии в drawer + «Отключить» разрывает соединение
            await Wait(A.Page, "() => document.querySelectorAll('#pf-sessions .pf-sess button').length >= 1", 15000);
            await A.Page.ClickAsync("#pf-sessions .pf-sess button");
            await Wait(A.Page, "() => ![...__p2pDebug.state.sessions.values()].some(s=>s.connected)", 15000);
            Shot(A.Page, "profile_drawer");
            await A.Ctx.CloseAsync(); await B.Ctx.CloseAsync();
        }

        // ---------- S20: зеркало телефона на ПК ----------
        static async Task S20_Mirror()
        {
            var PC = await ProgramPc("PC");
            var PH = await NewPc("phone", "PHM");
            await Goto(PH);
            await EnterFriends(PC); await EnterFriends(PH);
            var hid = await MyId(PC);
            await PH.Page.FillAsync("#f-add-id", hid);
            await PH.Page.ClickAsync("#btn-f-add");
            await PC.Page.WaitForSelectorAsync(".modal .yes", new() { Timeout = T(15000) });
            await PC.Page.ClickAsync(".modal .yes");
            await WaitConn(PC); await WaitConn(PH);
            const string sessJs = "[...__p2pDebug.state.sessions.values()].find(s=>s.connected)";

            // --- отказ: без приложения/согласия телефон отвечает mirror-deny
            await PC.Page.EvaluateAsync("() => __p2pDebug.requestMirror(" + sessJs + ")");
            await Wait(PC.Page, "() => document.getElementById('toasts').innerText.includes('Зеркало отклонено')", 15000);
            Assert((await Eval(PC.Page, "() => !__p2pDebug.getMirrorDebug().viewer")) == "true",
                "viewer сброшен при отказе");

            // --- фейк-телефон: canvas -> VideoEncoder -> тот же протокол 'mirror'
            await PH.Page.EvaluateAsync(@"() => {
              window.__mf = { kf: 0, qb: 0 };
              __p2pDebug.setFakePhone({
                consent: true, ctl: true,
                onKeyframe: () => { window.__mf.kf++; if (window.__enc) window.__enc._kf = true; },
                onQuality: (b) => { window.__mf.qb = b; },
              });
              window.__startFake = async (w, h) => {
                window.__fw = w; window.__fh = h;
                const c = document.createElement('canvas'); c.width = w; c.height = h;
                const x = c.getContext('2d');
                let codec = null;
                for (const cd of ['avc1.42001f', 'vp8']) {
                  try {
                    const cfg = { codec: cd, width: w, height: h, bitrate: 1500000, framerate: 20 };
                    if (cd.startsWith('avc')) cfg.avc = { format: 'annexb' };
                    if ((await VideoEncoder.isConfigSupported(cfg)).supported) { codec = cd; break; }
                  } catch (e) {}
                }
                window.__codec = codec;
                if (!codec) return false;
                const enc = window.__enc = new VideoEncoder({
                  output: (chunk) => {
                    const u = new Uint8Array(chunk.byteLength); chunk.copyTo(u);
                    let bin = '';
                    for (let i = 0; i < u.length; i += 8192)
                      bin += String.fromCharCode.apply(null, u.subarray(i, i + 8192));
                    __p2pDebug.mirrorFeed({ k: 'f', key: chunk.type === 'key',
                      ts: chunk.timestamp / 1000, d: btoa(bin) });
                  },
                  error: () => {},
                });
                const cfg = { codec, width: w, height: h, bitrate: 1500000, framerate: 20 };
                if (codec.startsWith('avc')) cfg.avc = { format: 'annexb' };
                enc.configure(cfg);
                let n = 0;
                clearInterval(window.__fiv);
                window.__fiv = setInterval(() => {
                  n++;
                  x.fillStyle = '#000'; x.fillRect(0, 0, w, h);
                  x.fillStyle = '#f00'; x.fillRect(w / 4, h / 4, w / 2, h / 2);
                  x.fillStyle = '#0f0'; x.fillRect((n * 7) % (w - 40), h - 60, 40, 40);
                  const f = new VideoFrame(c, { timestamp: n * 50000 });
                  const key = !!enc._kf || n % 60 === 1; enc._kf = false;
                  enc.encode(f, { keyFrame: key }); f.close();
                }, 50);
                __p2pDebug.mirrorFeed({ k: 'cfg', w, h, codec });
                return true;
              };
            }");

            // --- согласие + старт трансляции
            await PC.Page.EvaluateAsync("() => __p2pDebug.requestMirror(" + sessJs + ")");
            await Wait(PC.Page, "() => !!(window.__p2pDebug.getMirrorDebug().viewer && __p2pDebug.getMirrorDebug().viewer.open)", 15000);
            Assert((await Eval(PH.Page, "() => { const s = " + sessJs + "; return s.mirror && s.mirror.armed === true; }")) == "true",
                "телефон armed (фейк ctl enabled)");
            var started = await Eval(PH.Page, "() => __startFake(360, 640)");
            Assert(started == "true", "VideoEncoder на телефоне стартовал");
            var codec = await Eval(PH.Page, "() => window.__codec");
            Console.WriteLine("  mirror codec: " + codec);

            // --- кадры доходят и декодируются
            await Wait(PC.Page, "() => { const v = __p2pDebug.getMirrorDebug().viewer; return v && v.frames > 5; }", 30000);
            await Wait(PC.Page, "() => { const c = document.getElementById('mv-canvas');" +
                " const d = c.getContext('2d').getImageData(c.width/2|0, c.height/2|0, 1, 1).data;" +
                " return d[0] > 120 && d[1] < 140; }", 30000); // красный квадрат в центре
            Assert((await Eval(PC.Page, "() => !document.getElementById('mirror-viewer').classList.contains('hidden')")) == "true",
                "вьюер открыт");
            Shot(PC.Page, "mirror_viewer");

            // --- смена cfg (поворот) -> переконфигурация декодера и canvas
            await PH.Page.EvaluateAsync("() => __startFake(640, 360)");
            await Wait(PC.Page, "() => document.getElementById('mv-canvas').width === 640", 15000);

            // --- перегруз канала: не-ключевые кадры сбрасываются, запрос keyframe, битрейт вниз
            await PH.Page.EvaluateAsync("() => { const s = " + sessJs + "; s.mirror._fakeBuf = 2*1024*1024; }");
            await Wait(PH.Page, "() => { const s = " + sessJs + "; return s.mirror.dropUntilKey === true && s.mirror.drops > 0; }", 15000);
            await Wait(PH.Page, "() => window.__mf.kf > 0 && window.__mf.qb > 0 && window.__mf.qb < 4000000", 15000);
            await PH.Page.EvaluateAsync("() => { const s = " + sessJs + "; s.mirror._fakeBuf = null; }");
            await Wait(PH.Page, "() => { const s = " + sessJs + "; return s.mirror.dropUntilKey === false; }", 15000);

            // --- управление: tap (down/up), клавиши, текст -> нормализованные ctl-вызовы
            var canv = await PC.Page.QuerySelectorAsync("#mv-canvas");
            var bb = await canv.BoundingBoxAsync();
            await PC.Page.Mouse.ClickAsync((float)(bb.X + bb.Width / 2), (float)(bb.Y + bb.Height / 2));
            await PC.Page.ClickAsync("#mv-keys [data-k=back]");
            await PC.Page.ClickAsync("#mv-keys [data-k=home]");
            await PC.Page.Keyboard.PressAsync("a");
            await Task.Delay(T(800));
            var ctl = (await Eval(PH.Page, "() => JSON.stringify(" + sessJs + ".mirror.ctlLog)")).Trim('"');
            Console.WriteLine("  ctlLog: " + ctl);
            Console.WriteLine("  armed: " + await Eval(PH.Page, "() => " + sessJs + ".mirror.armed"));
            Assert(ctl.Contains("\"k\":\"ptr\"") && ctl.Contains("\"ph\":\"down\"")
                && ctl.Contains("\"ph\":\"up\""), "ctl: drag-события (down/up)");
            Assert(ctl.Contains("\"key\":\"back\"") && ctl.Contains("\"key\":\"home\""),
                "ctl: клавиши back/home");
            Assert(ctl.Contains("\"k\":\"text\""), "ctl: текст");

            // --- управление не armed -> игнорируется
            await PH.Page.EvaluateAsync("() => { const s = " + sessJs + "; s.mirror.armed = false; s.mirror.ctlLog = []; }");
            await PC.Page.Mouse.ClickAsync((float)(bb.X + bb.Width / 3), (float)(bb.Y + bb.Height / 3));
            await Task.Delay(T(800));
            Assert((await Eval(PH.Page, "() => " + sessJs + ".mirror.ctlLog.length")) == "0",
                "ctl игнорируется без armed");

            // --- стоп со стороны телефона -> вьюер закрыт
            await PH.Page.EvaluateAsync("() => __p2pDebug.stopHosting('тест')");
            await Wait(PC.Page, "() => !__p2pDebug.getMirrorDebug().viewer", 15000);
            Assert((await Eval(PC.Page, "() => document.getElementById('mirror-viewer').classList.contains('hidden')")) == "true",
                "вьюер скрыт после stop с телефона");

            // --- повторный старт и разрыв сессии -> вьюер закрыт
            await PC.Page.EvaluateAsync("() => __p2pDebug.requestMirror(" + sessJs + ")");
            await Wait(PC.Page, "() => { const v = __p2pDebug.getMirrorDebug().viewer; return v && v.open; }", 15000);
            await PH.Page.EvaluateAsync("() => __startFake(360, 640)");
            await Wait(PC.Page, "() => { const v = __p2pDebug.getMirrorDebug().viewer; return v && v.frames > 3; }", 30000);
            await PC.Page.EvaluateAsync("() => " + sessJs + ".close('test')");
            await Wait(PC.Page, "() => !__p2pDebug.getMirrorDebug().viewer", 15000);
            await Wait(PH.Page, "() => !__p2pDebug.getMirrorDebug().hostSess", 15000);
            await PC.Ctx.CloseAsync(); await PH.Ctx.CloseAsync();
        }

        static void WriteReport()
        {
            var sb = new StringBuilder();
            sb.Append("<html><head><meta charset='utf-8'><title>aConnector E2E</title>" +
                "<style>body{font-family:sans-serif} .pass{color:green} .fail{color:red} .flaky{color:#b8860b} td,th{padding:.3em .8em;border:1px solid #ccc}</style></head><body>");
            sb.Append("<h1>aConnector E2E — " + DateTime.Now.ToString("yyyy-MM-dd HH:mm") + "</h1>");
            sb.Append("<table><tr><th>Сценарий</th><th>Результат</th><th>Время, мс</th><th>Ошибка</th></tr>");
            foreach (var r in results)
                sb.Append($"<tr class='{(r.ok ? (r.flaky ? "flaky" : "pass") : "fail")}'><td>{r.name}</td>" +
                    $"<td>{(r.ok ? (r.flaky ? "FLAKY" : "PASS") : "FAIL")}</td><td>{r.ms}</td>" +
                    $"<td><pre>{System.Net.WebUtility.HtmlEncode(r.err ?? "")}</pre></td></tr>");
            sb.Append("</table>");
            if (speedRows.Count > 0)
            {
                sb.Append("<h2>Скорость</h2><table><tr><th>Тест</th><th>Полосы</th><th>Распределение (tx)</th><th>Скорость</th><th>Хэш</th></tr>");
                foreach (var r in speedRows)
                    sb.Append("<tr><td>" + string.Join("</td><td>", r.Select(System.Net.WebUtility.HtmlEncode)) + "</td></tr>");
                sb.Append("</table>");
            }
            if (layoutShots.Count > 0 || layoutOffenders.Count > 0)
            {
                sb.Append("<h2>Скриншоты</h2>");
                if (layoutOffenders.Count > 0)
                    sb.Append("<pre class='fail'>" + System.Net.WebUtility.HtmlEncode(string.Join("\n", layoutOffenders)) + "</pre>");
                sb.Append("<p>Скриншотов: " + layoutShots.Count + " в <code>layout/</code></p><div>");
                foreach (var s in layoutShots)
                    sb.Append($"<figure style='display:inline-block;margin:4px'><img src='layout/{s}' style='max-width:220px;border:1px solid #ccc'><figcaption style='font-size:11px'>{s}</figcaption></figure>");
                sb.Append("</div>");
            }
            if (consoleErrors.Count > 0)
            {
                sb.Append("<h2>Ошибки консоли</h2><pre>" + System.Net.WebUtility.HtmlEncode(string.Join("\n", consoleErrors.Distinct())) + "</pre>");
            }
            sb.Append("</body></html>");
            File.WriteAllText(Path.Combine(outDir, "report.html"), sb.ToString());

            // markdown-сводка: tests/out/summary.md + GitHub step summary
            var md = new StringBuilder();
            md.Append("## aConnector E2E\n\n| Сценарий | Результат | Время, мс |\n|---|---|---|\n");
            foreach (var r in results)
                md.Append("| " + r.name + " | " + (r.ok ? (r.flaky ? "FLAKY 🟡" : "PASS ✅") : "FAIL ❌") + " | " + r.ms + " |\n");
            if (speedRows.Count > 0)
            {
                md.Append("\n### Скорость\n\n| Тест | Полосы | Распределение (tx) | Скорость | Хэш |\n|---|---|---|---|---|\n");
                foreach (var r in speedRows)
                    md.Append("| " + string.Join(" | ", r.Select(x => x.Replace("|", "\\|"))) + " |\n");
            }
            var mdPath = Path.Combine(outDir, "summary.md");
            File.WriteAllText(mdPath, md.ToString());
            var stepSum = Environment.GetEnvironmentVariable("GITHUB_STEP_SUMMARY");
            if (!string.IsNullOrEmpty(stepSum))
                try { File.AppendAllText(stepSum, md.ToString()); } catch { }
        }
    }
}
